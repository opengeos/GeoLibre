/**
 * Delimited text read from a URL: a plain CSV or TSV file, an Excel workbook, or
 * the CSV behind a Google Sheets link. The Add Data form and the layer refresh
 * both download through here, so a refresh sees the source the way the first
 * load did.
 */

import type { GeoLibreLayer } from "@geolibre/core";
import i18next from "i18next";
import { isGeographicCrs } from "./crs-utils";
import { readCappedBytes } from "./data-url";
import {
  countDelimitedTextRows,
  parseDelimitedTextFields,
  parseDelimitedTextLayer,
} from "./delimited-text";
import { type ExcelWorksheet, readDelimitedTextDownload } from "./excel-workbook";
import { googleSheetsCsvUrl } from "./google-sheets";
import type { GeoJsonRefreshResult } from "./layer-refresh";

/** What a delimited-text URL answered with: text, or a workbook's worksheets. */
export type DelimitedTextDownload = ({ text: string } | { worksheets: ExcelWorksheet[] }) & {
  /** The names of the sheet and its tab, when Google sends them with a sheet. */
  title?: string;
};

/**
 * Download the delimited text behind a URL.
 *
 * @param url - The URL as the person entered it. A Google Sheets link is read
 *   through its CSV address.
 * @param init - Request options, such as a signal or a cache mode.
 * @returns The text, or the worksheets when the answer is an Excel workbook.
 * @throws A translated error when the source does not hand over its data.
 */
export async function downloadDelimitedText(
  url: string,
  init: RequestInit = {},
): Promise<DelimitedTextDownload> {
  const sheetUrl = googleSheetsCsvUrl(url);
  const response = sheetUrl ? await fetchGoogleSheet(sheetUrl, init) : await fetch(url, init);
  if (!response.ok) {
    throw new Error(i18next.t("addData.common.requestFailed", { status: response.status }));
  }
  // Capped like a `?data=` download; a workbook is then read as one, not as text.
  const bytes = await readCappedBytes(response, url);
  const download = await readDelimitedTextDownload(url, bytes.buffer as ArrayBuffer);
  // Many servers answer for a missing file with a page of their own and status
  // 200. Read as text, its lines would become rows.
  if ("text" in download && /^\s*<(?:!doctype|!--|\?xml|html)/i.test(download.text)) {
    throw new Error(i18next.t("addData.delimitedText.webPage"));
  }
  return sheetUrl ? { ...download, title: googleSheetTitle(response) } : download;
}

/** Fetch a sheet's CSV, turning Google's refusals into something to act on. */
async function fetchGoogleSheet(url: string, init: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    // A TypeError is the browser's bare "Failed to fetch". Anything else is the
    // caller's abort or timeout.
    if (!(error instanceof TypeError)) throw error;
    throw new Error(
      (await redirectsElsewhere(url, init))
        ? i18next.t("addData.googleSheets.notShared")
        : i18next.t("addData.googleSheets.unreachable"),
      { cause: error },
    );
  }
  const isWebPage = /text\/html/i.test(response.headers.get("Content-Type") ?? "");
  if (response.status === 401 || response.status === 403 || (response.ok && isWebPage)) {
    throw new Error(i18next.t("addData.googleSheets.notShared"));
  }
  if (response.status === 400 && new URL(url).searchParams.has("gid")) {
    throw new Error(i18next.t("addData.googleSheets.tabMissing"));
  }
  if (response.status === 404 || response.status === 410) {
    throw new Error(i18next.t("addData.googleSheets.notFound"));
  }
  return response;
}

/**
 * Tell a sheet that Google will not hand over from a lost connection.
 *
 * For a sheet that is not shared, or whose viewers may not download it, Google
 * sends the browser on to its sign-in page. No other site may read that page, so
 * the request fails exactly as it does offline. Asked not to follow the redirect,
 * the browser reports that there is one.
 */
async function redirectsElsewhere(url: string, init: RequestInit): Promise<boolean> {
  try {
    const response = await fetch(url, { ...init, redirect: "manual" });
    return response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
}

/** The file name Google gives a sheet's download, "<sheet> - <tab>.csv", as a title. */
function googleSheetTitle(response: Response): string | undefined {
  const disposition = response.headers.get("Content-Disposition") ?? "";
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  if (!encoded) return undefined;
  try {
    return decodeURIComponent(encoded).replace(/\.(?:csv|xlsx)$/i, "") || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Read a delimited-text layer's source again, with the settings it was added
 * with: delimiter, worksheet, coordinate columns and coordinate system.
 *
 * A source left with only its header row gives an empty layer, since deleting
 * every row is an edit too. A source without the coordinate columns is an error,
 * so the layer keeps its last rows rather than turning into a table.
 *
 * @param layer - A layer whose `metadata.sourceKind` is `delimited-text`.
 * @param url - The address stored on the layer.
 * @param signal - Aborts the download.
 * @returns The new rows.
 * @throws A translated error when the source or one of its columns is gone.
 */
export async function refreshDelimitedTextLayer(
  layer: GeoLibreLayer,
  url: string,
  signal: AbortSignal,
): Promise<GeoJsonRefreshResult> {
  const { metadata } = layer;
  // A published sheet and many file hosts let a browser keep an answer for
  // minutes, which would hide the edits a refresh is after.
  const download = await downloadDelimitedText(url, { cache: "no-store", signal }).catch(
    (error: unknown) => {
      if (error instanceof DOMException && error.name === "TimeoutError") {
        throw new Error(i18next.t("addData.common.requestTimedOut"), { cause: error });
      }
      throw error;
    },
  );
  const worksheet = "text" in download ? undefined : storedWorksheet(download.worksheets, metadata);
  const text = "text" in download ? download.text : worksheet!.toCsv();
  const worksheetMetadata = worksheet ? { worksheet: worksheet.name } : {};
  if (!text.trim()) throw new Error(i18next.t("addData.delimitedText.errorDataMissing"));
  // A worksheet and Google's CSV have commas, even when the layer was first read
  // from the same sheet's tab-separated address.
  const usesCommas = !("text" in download) || googleSheetsCsvUrl(url) !== null;
  const delimiter =
    !usesCommas && typeof metadata.delimiter === "string" ? metadata.delimiter : ",";

  const fields = parseDelimitedTextFields(text, delimiter);
  const isTable = metadata.isTable === true;
  const longitudeField = isTable ? "" : String(metadata.longitudeField ?? "");
  const latitudeField = isTable ? "" : String(metadata.latitudeField ?? "");
  if (isTable) requireTable(fields, metadata.fields);
  else requireColumns(fields, longitudeField, latitudeField);

  if (countDelimitedTextRows(text, delimiter) === 0) {
    return {
      geojson: { type: "FeatureCollection", features: [] },
      featureCount: 0,
      metadata: { fields, skippedRows: 0, totalRows: 0, ...worksheetMetadata },
    };
  }

  const sourceCrs = typeof metadata.sourceCrs === "string" ? metadata.sourceCrs : "";
  const result = parseDelimitedTextLayer(text, {
    delimiter,
    latitudeField,
    longitudeField,
    sourceCrs,
  });
  const geojson =
    isTable || isGeographicCrs(sourceCrs)
      ? result.data
      : await (
          await import("./duckdb-vector-loader")
        ).reprojectFeatureCollectionToWgs84(result.data, sourceCrs);
  return {
    geojson,
    featureCount: geojson.features.length,
    metadata: {
      fields: result.fields,
      skippedRows: result.skippedRows,
      totalRows: result.totalRows,
      ...worksheetMetadata,
    },
  };
}

/** The worksheet a layer was read from. */
function storedWorksheet(
  worksheets: ExcelWorksheet[],
  metadata: GeoLibreLayer["metadata"],
): ExcelWorksheet {
  const [first] = worksheets;
  if (!first) throw new Error(i18next.t("addData.delimitedText.errorWorkbookEmpty"));
  if (typeof metadata.worksheet === "string") {
    const stored = worksheets.find((worksheet) => worksheet.name === metadata.worksheet);
    if (stored) return stored;
    throw new Error(
      i18next.t("addData.delimitedText.worksheetMissing", { worksheet: metadata.worksheet }),
    );
  }
  if (worksheets.length === 1) return first;
  // A layer added before the name was stored: the worksheet with all its columns,
  // if only one has them. A guess could bring in the rows of another worksheet.
  const stored = Array.isArray(metadata.fields) ? metadata.fields : [];
  const [match, other] = worksheets.filter((worksheet) => {
    const fields = new Set<unknown>(parseDelimitedTextFields(worksheet.toCsv(), ","));
    return stored.every((field) => fields.has(field));
  });
  if (match && !other) return match;
  throw new Error(i18next.t("addData.delimitedText.worksheetUnknown"));
}

/** A column name as the parser matches it: ignoring case and outer spaces. */
function columnKey(name: unknown): string {
  return String(name).trim().toLowerCase();
}

/**
 * Throw when a table has none of its columns left. Some servers report a problem
 * as plain text with status 200, which would replace the rows.
 */
function requireTable(fields: string[], stored: unknown): void {
  if (!Array.isArray(stored) || stored.length === 0) return;
  const names = new Set(fields.map(columnKey));
  if (stored.some((field) => names.has(columnKey(field)))) return;
  throw new Error(i18next.t("addData.delimitedText.tableColumnsMissing"));
}

/** Throw when a coordinate column is gone, naming the ones to put back. */
function requireColumns(fields: string[], longitude: string, latitude: string): void {
  const names = new Set(fields.map(columnKey));
  const missing = [longitude, latitude].filter((name) => !names.has(columnKey(name)));
  if (missing.length === 0) return;
  throw new Error(
    missing.length === 2
      ? i18next.t("addData.delimitedText.columnsMissing", { longitude, latitude })
      : i18next.t("addData.delimitedText.columnMissing", { column: missing[0] }),
  );
}
