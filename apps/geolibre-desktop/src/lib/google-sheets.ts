/**
 * Google Sheets links, and the CSV address behind each of them.
 *
 * The link people copy opens the sheet in Google's editor, an HTML page. Google
 * serves the same tab as CSV from a sibling address, which other sites may read
 * once the sheet is shared with "Anyone with the link". A layer keeps the link
 * as it was pasted, since that is the one a person recognizes and can open, so
 * the CSV address is derived from it on every read.
 */

const SHEETS_HOST = "docs.google.com";

// `/spreadsheets/d/<id>/<page>`, where a signed-in browser may add the Workspace
// domain (`/a/<domain>`) or the account number (`/u/<n>`). A sheet published to
// the web has a second id, which follows `/d/e/`.
const SHEETS_PATH = /^(?:\/a\/[^/]+)?\/spreadsheets(?:\/u\/\d+)?\/d\/(e\/)?([\w-]+)(?:\/(.*))?$/;

// Download formats that are read as they are: a workbook offers all its tabs.
const READABLE_FORMATS = new Set(["csv", "xlsx"]);

/**
 * The address that answers with a Google Sheets link's rows.
 *
 * Any page of a sheet will do (edit, view, preview, published). The tab comes
 * from the link's `gid`; without one, Google answers with the first tab. A cell
 * range in an editor link is ignored, because it would cut off the header row.
 *
 * @param link - Any URL, such as one pasted from the browser's address bar.
 * @returns The CSV address, the link itself when it already downloads the data,
 *   or null when it is not a Google Sheets link.
 */
export function googleSheetsCsvUrl(link: string): string | null {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    return null;
  }
  if (url.hostname !== SHEETS_HOST || !/^https?:$/.test(url.protocol)) return null;
  const match = SHEETS_PATH.exec(url.pathname);
  if (!match) return null;
  const [, publishedPrefix = "", id, page = ""] = match;

  const gid = tabId(url);
  const format = url.searchParams.get(page === "pub" ? "output" : "format")?.toLowerCase();
  if ((page === "export" || page === "pub") && READABLE_FORMATS.has(format ?? "")) {
    url.protocol = "https:";
    // Made by hand from the editor's link, the address can still have the tab in
    // its fragment, which a browser does not send.
    if (gid && format === "csv" && !url.searchParams.has("gid")) url.searchParams.set("gid", gid);
    return url.href;
  }
  // A chart query's address, which can pick a tab by name, rows and columns.
  if (page === "gviz/tq") {
    url.protocol = "https:";
    if (!/\bout:csv\b/.test(url.searchParams.get("tqx") ?? "")) {
      url.searchParams.set("tqx", "out:csv");
    }
    if (gid && !url.searchParams.has("gid") && !url.searchParams.has("sheet")) {
      url.searchParams.set("gid", gid);
    }
    return url.href;
  }

  const base = `https://${SHEETS_HOST}/spreadsheets/d/${publishedPrefix}${id}`;
  if (publishedPrefix || page.startsWith("pub")) {
    const query = new URLSearchParams(gid ? { gid } : {});
    query.set("single", "true");
    query.set("output", "csv");
    return `${base}/pub?${query}`;
  }

  // `/export` rather than `/gviz/tq`, which answers with the first tab when the
  // one asked for is gone.
  const query = new URLSearchParams({ format: "csv" });
  if (gid) query.set("gid", gid);
  // An uploaded Excel file opens in Sheets too. The link to an older one holds a
  // key, without which Google answers as if the file were not shared.
  const resourceKey = url.searchParams.get("resourcekey");
  if (resourceKey) query.set("resourcekey", resourceKey);
  return `${base}/export?${query}`;
}

/** The tab a link points at. The editor keeps the open tab in the fragment. */
function tabId(url: URL): string | null {
  const fragment = new URLSearchParams(url.hash.slice(1));
  for (const gid of [fragment.get("gid"), url.searchParams.get("gid")]) {
    if (gid && /^\d+$/.test(gid)) return gid;
  }
  return null;
}
