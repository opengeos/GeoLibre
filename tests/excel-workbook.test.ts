import assert from "node:assert/strict";
import test from "node:test";
import * as XLSX from "@e965/xlsx";
import {
  isExcelBytes,
  isExcelFile,
  readDelimitedTextDownload,
  readExcelWorksheets,
} from "../apps/geolibre-desktop/src/lib/excel-workbook";

for (const bookType of ["xls", "xlsx"] as const) {
  test(`reads ${bookType} worksheets as delimited text`, async () => {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      workbook,
      XLSX.utils.aoa_to_sheet([
        ["site", "X", "Y", "surveyed"],
        ["Alpha", -77.0365, 38.8977, new Date(2024, 0, 15)],
      ]),
      "Survey",
    );
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([]), "Empty");
    const formulaSheet = XLSX.utils.aoa_to_sheet([[null]]);
    formulaSheet.A1 = { f: "1+1", t: "n" };
    formulaSheet["!ref"] = "A1";
    XLSX.utils.book_append_sheet(workbook, formulaSheet, "Formula");
    // A format that rounds what Excel displays, so the assertion below fails if
    // the CSV ever falls back to formatted text instead of the raw coordinate.
    const surveySheet = workbook.Sheets.Survey;
    if (surveySheet?.B2) surveySheet.B2.z = "0.00";
    const bytes = XLSX.write(workbook, { bookType, type: "array" });

    const worksheets = await readExcelWorksheets(bytes);

    assert.deepEqual(
      worksheets.map((worksheet) => ({ name: worksheet.name, csv: worksheet.toCsv() })),
      [
        // The date stays a date rather than its serial number, even though
        // every other number comes through raw.
        { name: "Survey", csv: "site,X,Y,surveyed\nAlpha,-77.0365,38.8977,2024-01-15" },
        ...(bookType === "xlsx" ? [{ name: "Formula", csv: "=1+1" }] : []),
      ],
    );
  });
}

for (const bookType of ["xls", "xlsx"] as const) {
  test(`writes the dates of ${bookType} worksheets in ISO form, whatever their format`, async () => {
    const evening = 45356 + (18 * 3600 + 27) / 86_400; // 5 March 2024, 18:00:27
    const cells: [value: number, format: string, text: string][] = [
      [evening, "m/d/yy", "2024-03-05"],
      [evening, "dd.mm.yyyy", "2024-03-05"],
      // Just before midnight is still the same day.
      [45356.999999999, "yyyy-mm-dd", "2024-03-05"],
      [evening, "dd\\.mm\\.yyyy;@", "2024-03-05"],
      [evening, "mmm-yy", "2024-03-05"],
      [evening, "[$-409]mmmm\\ d\\,\\ yyyy;@", "2024-03-05"],
      [evening, 'yyyy"年"m"月"d"日"', "2024-03-05"],
      [evening, "m/d/yy h:mm", "2024-03-05T18:00:27"],
      [evening, "[$-409]m/d/yy h:mm AM/PM;@", "2024-03-05T18:00:27"],
      [evening, "dd.mm.yyyy hh:mm:ss", "2024-03-05T18:00:27"],
      [evening + 0.25 / 86_400, "yyyy-mm-dd hh:mm:ss.000", "2024-03-05T18:00:27.250"],
      [45382.0208333333, "yyyy-mm-dd hh:mm", "2024-03-31T00:30:00"],
      // Formatted text drops the century of these: `4/18/06` and `5/8/45`.
      [2300, "m/d/yy", "1906-04-18"],
      [16565, "m/d/yy", "1945-05-08"],
      // Excel's days run from 1 January 1900, with a 29 February that year.
      [1, "m/d/yy", "1900-01-01"],
      [59, "m/d/yy", "1900-02-28"],
      [61, "m/d/yy", "1900-03-01"],
      // These hold no date, so they stay as shown.
      [0, "m/d/yy", "1/0/00"],
      [3_000_000, "dd.mm.yyyy", "3000000"],
      [0.75, "h:mm", "18:00"],
      [0.75, "hh.mm", "18:00:00"],
      [0.75, "[$-F400]h:mm:ss\\ AM/PM", "6:00:00 PM"],
      [5 / 1440, "mm:ss", "05:00"],
      [1.5, "[h]:mm:ss", "36:00:00"],
      [1.5, 'd"d" h"h"', "1d 12h"],
      [3, 'd\\ "days"', "3 days"],
      [1.5, "[h].mm", "36:00:00"],
      [1.5, "[m].ss", "36:00:00"],
      // Only the first part of a format is for positive numbers.
      [1.75, "h:mm;yyyy-mm-dd", "18:00"],
      [12.5, "0.0;yyyy-mm-dd", "12.5"],
      // The same format on a real date still gives the date.
      [evening, "d", "2024-03-05"],
      [1.5, "ddd", "1900-01-01"],
      // And these are plain numbers.
      [45356, "General", "45356"],
      [12.5, '0\\ "days"', "12.5"],
    ];
    const sheet = XLSX.utils.aoa_to_sheet([["value"], ...cells.map(([value]) => [value])]);
    cells.forEach(([, format], index) => {
      sheet[`A${index + 2}`].z = format;
    });
    const workbook = XLSX.utils.book_new(sheet, "Dates");

    const [worksheet] = await readExcelWorksheets(
      XLSX.write(workbook, { bookType, type: "array" }),
    );

    assert.deepEqual(worksheet?.toCsv().split("\n"), ["value", ...cells.map(([, , text]) => text)]);
  });

  test(`counts the days of ${bookType} workbooks that start in 1904`, async () => {
    const sheet = XLSX.utils.aoa_to_sheet([["surveyed"], [43894], [0], [-1]]);
    for (const address of ["A2", "A3", "A4"]) sheet[address].z = "m/d/yy";
    const workbook = XLSX.utils.book_new(sheet, "Dates");
    workbook.Workbook = { WBProps: { date1904: true } };

    const [worksheet] = await readExcelWorksheets(
      XLSX.write(workbook, { bookType, type: "array" }),
    );

    const [name, date, first, before] = worksheet?.toCsv().split("\n") ?? [];
    assert.deepEqual([name, date, first], ["surveyed", "2024-03-05", "1904-01-01"]);
    // No date comes before the first day.
    assert.doesNotMatch(before, /^\d{4}-/);
  });
}

test("keeps column names that are dates as Excel shows them", async () => {
  const sheet = XLSX.utils.aoa_to_sheet([
    ["station", 45292, 45323],
    ["Alpha", 12.5, 8],
  ]);
  sheet.B1.z = "mmm-yy";
  sheet.C1.z = "mmm-yy";
  const workbook = XLSX.utils.book_new(sheet, "Rain");

  const [worksheet] = await readExcelWorksheets(
    XLSX.write(workbook, { bookType: "xlsx", type: "array" }),
  );

  assert.equal(worksheet?.toCsv(), "station,Jan-24,Feb-24\nAlpha,12.5,8");
});

test("skips a blank first row when looking for the column names", async () => {
  const sheet = XLSX.utils.aoa_to_sheet([[" "], [45292], ["Alpha"]]);
  sheet.A2.z = "mmm-yy";

  const [worksheet] = await readExcelWorksheets(
    XLSX.write(XLSX.utils.book_new(sheet, "Rain"), { bookType: "xlsx", type: "array" }),
  );

  assert.deepEqual(worksheet?.toCsv().trim().split("\n"), ["Jan-24", "Alpha"]);
});

test("keeps the dates of an HTML table saved as .xls as they are written", async () => {
  const html =
    "<table><tr><td>site</td><td>seen</td></tr><tr><td>A</td><td>2024-03-05 18:00:27</td></tr>" +
    "<tr><td>B</td><td>03/05/1945</td></tr></table>";

  const [worksheet] = await readExcelWorksheets(new TextEncoder().encode(html).buffer);

  assert.equal(worksheet?.toCsv(), "site,seen\nA,2024-03-05 18:00:27\nB,03/05/1945");
});

test("recognizes Excel extensions case-insensitively", () => {
  assert.equal(isExcelFile("survey.xls"), true);
  assert.equal(isExcelFile("SURVEY.XLSX"), true);
  assert.equal(isExcelFile("survey.csv"), false);
});

test("recognizes xls and xlsx workbooks by their bytes, not delimited text", () => {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["a"], [1]]), "Sheet1");
  for (const bookType of ["xls", "xlsx"] as const) {
    const bytes = new Uint8Array(XLSX.write(workbook, { bookType, type: "array" }));
    assert.equal(isExcelBytes(bytes), true, bookType);
  }
  assert.equal(isExcelBytes(new TextEncoder().encode("name,lon,lat\nA,1,2\n")), false);
  assert.equal(isExcelBytes(new Uint8Array([0x50, 0x4b])), false);
});

test("reads a downloaded workbook as worksheets and anything else as text", async () => {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.aoa_to_sheet([
      ["lon", "lat"],
      [1, 2],
    ]),
    "Places",
  );
  const xlsx = XLSX.write(workbook, { bookType: "xlsx", type: "array" }) as ArrayBuffer;
  // An extensionless endpoint is recognized by the bytes.
  const sheets = await readDelimitedTextDownload("https://example.com/export?id=1", xlsx);
  assert.ok("worksheets" in sheets);
  if ("worksheets" in sheets) assert.equal(sheets.worksheets[0]?.toCsv(), "lon,lat\n1,2");
  const csv = new TextEncoder().encode("lon,lat\n1,2\n");
  assert.deepEqual(await readDelimitedTextDownload("https://example.com/a.csv", csv.buffer), {
    text: "lon,lat\n1,2\n",
  });
});
