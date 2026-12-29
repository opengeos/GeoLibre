import type { WorkSheet } from "@e965/xlsx";

export interface ExcelWorksheet {
  name: string;
  toCsv: () => string;
}

/** Milliseconds in a day, the unit Excel saves dates in. */
const DAY_MS = 86_400_000;

/** Days from the start of the 1900 date system to that of the 1904 one. */
const DAYS_TO_1904 = 1462;

/** The first day after 31 December 9999, Excel's last date. */
const DAYS_END = 2_958_466;

/**
 * The part of a number format that applies to dates. A format can hold more
 * parts for negative numbers, zero and text, such as `h:mm;yyyy-mm-dd`. One that
 * picks its parts by conditions (`[<1]h:mm;d/m/yy`) is returned whole.
 */
function mainSection(format: string): string {
  if (/\[[<>=]/.test(format)) return format;
  return /^(?:"[^"]*"|\\.|[^;"\\])*/.exec(format)?.[0] || format;
}

/**
 * Whether an Excel number format shows a time, a date, or both. An `m` next to
 * hours or seconds stands for minutes, any other one for the month. `dayOnly`
 * marks a format without a year, a month or a weekday, such as `d "days" h:mm`.
 */
function dateFormatParts(format: string): { date: boolean; time: boolean; dayOnly: boolean } {
  const codes = format
    .replace(/"[^"]*"|\\.|[_*]./g, "")
    // `[h]` counts the hours past 24. Other brackets hold a color or a locale.
    .replace(/\[(?:h+|m+|s+)\]/gi, "h")
    .replace(/\[[^\]]*\]|AM\/PM|A\/P/gi, "")
    .replace(/h[^a-z]*m+|m+[^a-z]*s/gi, "h");
  const time = /[hs]/i.test(codes);
  return {
    date: !time || /[ymd]/i.test(codes),
    time,
    dayOnly: !/[ymeg]|d{3}/i.test(codes),
  };
}

/**
 * The text of a date cell: the date in ISO form, whatever the cell's format.
 * The formatted text can lack the day (`Jan-24`) or the century (`5/8/45`), and
 * the app reads `05.03.2024` as 3 May. A time or a duration on its own has no
 * date to write, so it stays as Excel shows it.
 *
 * @param serial - The number Excel saves for the date.
 * @param format - The number format of the cell.
 * @param shown - The formatted text, if SheetJS could format the number.
 * @param date1904 - Whether the workbook counts its days from 1904.
 * @returns The text for the CSV.
 */
function dateCellText(
  serial: number,
  format: string,
  shown: string | undefined,
  date1904: boolean,
): string {
  const days = date1904 ? serial + DAYS_TO_1904 : serial;
  const { date, time, dayOnly } = dateFormatParts(format);
  // Day 0 is no date, it is what a formula shows for an empty cell.
  const lowest = date && !date1904 ? 1 : 0;
  if (days >= DAYS_END || serial < lowest) return shown || String(serial);
  if (!date && shown) return shown;
  // A small number that shows no more than its day is a duration: `1d 12h`.
  if (dayOnly && serial < 32 && shown) return shown;
  if (!date && /\[(?:h+|m+|s+)\]/i.test(format)) {
    // A duration in a format that SheetJS can't use (`[h].mm`), past 24 hours too.
    const seconds = Math.round(serial * 86_400);
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${Math.floor(seconds / 3600)}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
  }
  // Excel counts a 29 February 1900, so the days before it start one day later.
  const start = Date.UTC(1899, 11, days < 60 ? 31 : 30);
  const iso = new Date(
    start + (time ? Math.round(days * DAY_MS) : Math.floor(days) * DAY_MS),
  ).toISOString();
  const day = iso.slice(0, 10);
  const clock = iso.slice(11, iso.endsWith(".000Z") ? 19 : 23);
  if (!date) return clock;
  return time ? `${day}T${clock}` : day;
}

/**
 * Put text in place of the number of every date in a sheet.
 *
 * @param xlsx - The SheetJS module.
 * @param worksheet - The sheet, changed in place.
 * @param dateText - The text for a date's number, number format and formatted text.
 */
function writeDates(
  xlsx: typeof import("@e965/xlsx"),
  worksheet: WorkSheet,
  dateText: (serial: number, format: string, shown: string | undefined) => string,
): void {
  const addresses = Object.keys(worksheet).filter((address) => !address.startsWith("!"));
  // The first row with a value holds the column names. They keep the text Excel
  // shows, so a column of a monthly table is still called `Jan-24`.
  let headerRow = Number.POSITIVE_INFINITY;
  for (const address of addresses) {
    const value = worksheet[address].v;
    if (value == null || (typeof value === "string" && !value.trim())) continue;
    headerRow = Math.min(headerRow, xlsx.utils.decode_cell(address).r);
  }
  for (const address of addresses) {
    const { t: type, v: serial, w: shown, z } = worksheet[address];
    if (type !== "n" || typeof z !== "string") continue;
    const format = mainSection(z);
    if (!xlsx.SSF.is_date(format)) continue;
    const isName = xlsx.utils.decode_cell(address).r === headerRow;
    const text = isName && shown ? shown : dateText(serial, format, shown);
    worksheet[address] = { t: "s", v: text, w: text };
  }
}

/** Read workbook metadata and lazily convert a selected sheet to CSV. */
export async function readExcelWorksheets(data: ArrayBuffer): Promise<ExcelWorksheet[]> {
  const XLSX = await import("@e965/xlsx");
  // `cellNF` keeps the number formats, which tell a date from any other number.
  const workbook = XLSX.read(data, { type: "array", cellNF: true });
  const date1904 = workbook.Workbook?.WBProps?.date1904 === true;
  // Text or HTML can also be saved under an `.xls` name. It has no number
  // formats, so its dates stay as they are written there.
  const hasFormats = isExcelBytes(new Uint8Array(data)) || workbook.bookType === "xlml";

  return workbook.SheetNames.flatMap((name) => {
    const worksheet = workbook.Sheets[name];
    const hasValues =
      worksheet &&
      Object.entries(worksheet).some(([cell, entry]) => {
        if (cell.startsWith("!")) return false;
        const { f: formula, v: value } = entry as { f?: string; v?: unknown };
        if (formula?.trim()) return true;
        return typeof value === "string" ? value.trim().length > 0 : value != null;
      });
    if (!worksheet || !hasValues) return [];
    // Retrieving the columns and importing the layer each ask for the CSV, so
    // cache it rather than walking every row of a large sheet twice.
    let csv: string | undefined;
    return [
      {
        name,
        // `rawNumbers` keeps a display format (thousands separators, rounding)
        // from reaching the delimited-text parser as `1,234.5678` or a
        // truncated coordinate.
        toCsv: () => {
          if (csv === undefined) {
            writeDates(XLSX, worksheet, (serial, format, shown) =>
              !hasFormats && shown ? shown : dateCellText(serial, format, shown, date1904),
            );
            csv = XLSX.utils.sheet_to_csv(worksheet, { blankrows: false, rawNumbers: true });
          }
          return csv;
        },
      },
    ];
  });
}

export function isExcelFile(path: string): boolean {
  return /\.(?:xls|xlsx)$/i.test(path);
}

/**
 * Whether downloaded bytes are an Excel workbook, by signature: an `.xlsx` is
 * a ZIP archive (`PK\x03\x04`) and a legacy `.xls` an OLE compound document
 * (`D0 CF 11 E0`). Lets a URL without an `.xlsx` suffix still be read as a
 * workbook rather than decoded as text. No delimited text file starts with
 * either signature.
 *
 * @param bytes - The downloaded payload.
 * @returns True when the payload is a ZIP or OLE container.
 */
export function isExcelBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  const zip = bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  const ole = bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0;
  return zip || ole;
}

/** A URL's path, so a query string cannot hide its extension; the input when it does not parse. */
function urlPathname(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/**
 * Interprets a download from the Delimited text URL source. An Excel workbook
 * (by its URL's extension or its bytes) is read as worksheets, since decoding
 * it as text would yield the ZIP's bytes as CSV; anything else is UTF-8 text.
 *
 * @param url - The URL the bytes came from.
 * @param buffer - The downloaded payload.
 * @returns The workbook's non-empty worksheets, or the decoded text.
 */
export async function readDelimitedTextDownload(
  url: string,
  buffer: ArrayBuffer,
): Promise<{ worksheets: ExcelWorksheet[] } | { text: string }> {
  const bytes = new Uint8Array(buffer);
  if (isExcelFile(urlPathname(url)) || isExcelBytes(bytes)) {
    return { worksheets: await readExcelWorksheets(buffer) };
  }
  return { text: new TextDecoder().decode(bytes) };
}
