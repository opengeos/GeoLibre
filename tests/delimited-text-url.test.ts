import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { afterEach, before, describe, it, mock } from "node:test";
import * as XLSX from "@e965/xlsx";
import i18next from "i18next";
import { DEFAULT_LAYER_STYLE, type GeoLibreLayer } from "@geolibre/core";
import en from "../apps/geolibre-desktop/src/i18n/locales/en.json";
import { downloadDelimitedText } from "../apps/geolibre-desktop/src/lib/delimited-text-url";
import { embedEditedGeometry } from "../apps/geolibre-desktop/src/lib/edited-geometry-save";
import {
  isRefreshableLayer,
  refreshGeoJsonLayer,
  refreshSourceUrl,
  supportsAutoRefresh,
} from "../apps/geolibre-desktop/src/lib/layer-refresh";

// DuckDB does not load in Node. Its stand-in notes the system it would convert from.
registerHooks({
  resolve: (specifier, context, nextResolve) =>
    specifier.endsWith("/duckdb-vector-loader")
      ? {
          url: "data:text/javascript,export const reprojectFeatureCollectionToWgs84 = async (rows, from) => ({ ...rows, from });",
          shortCircuit: true,
        }
      : nextResolve(specifier, context),
});

const CSV_URL = "https://data.example.com/stations.csv";
const SHEET_URL = "https://docs.google.com/spreadsheets/d/1ExampleSheet_id/edit?usp=sharing#gid=42";
const SHEET_CSV_URL =
  "https://docs.google.com/spreadsheets/d/1ExampleSheet_id/export?format=csv&gid=42";
// Google refuses a sheet whose viewers may not download it in the same way.
const NOT_SHARED = /^Could not read this Google Sheet\. .*“Anyone with the link”.*download/;

const realFetch = globalThis.fetch;

interface Request {
  url: string;
  init: RequestInit;
}

/** Answer every request with `handler`, and record what was asked for. */
function stubFetch(handler: (request: Request) => Response | Promise<Response>): Request[] {
  const requests: Request[] = [];
  globalThis.fetch = async (input, init = {}) => {
    const request = { url: String(input), init };
    requests.push(request);
    return handler(request);
  };
  return requests;
}

const csv = (body: string, headers: Record<string, string> = {}) =>
  new Response(body, { headers: { "Content-Type": "text/csv; charset=utf-8", ...headers } });

function workbook(sheets: Record<string, unknown[][]>): Response {
  const book = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(sheets)) {
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), name);
  }
  return new Response(XLSX.write(book, { bookType: "xlsx", type: "array" }));
}

const WORKSHEETS = {
  Notes: [["remark"], ["Checked in May"]],
  North: [
    ["name", "lat", "lon"],
    ["Harbour", 1, 2],
  ],
  South: [
    ["name", "lat", "lon"],
    ["Bridge", 3, 4],
  ],
};

/** The names a refresh reads from a workbook with these worksheets. */
async function stationNames(
  sheets: Record<string, unknown[][]>,
  metadata: Record<string, unknown> = {},
): Promise<unknown[]> {
  stubFetch(() => workbook(sheets));
  const url = "https://data.example.com/stations.xlsx";
  const { geojson } = await refreshGeoJsonLayer(layer(url, metadata));
  return geojson.features.map((feature) => feature.properties?.name);
}

/** A layer as the Add Data form stores it. */
function layer(url: string, metadata: Record<string, unknown> = {}): GeoLibreLayer {
  return {
    id: "stations",
    name: "Stations",
    type: "geojson",
    source: { type: "geojson", url },
    sourcePath: url,
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {
      delimiter: ",",
      featureCount: 1,
      fields: ["name", "lat", "lon"],
      isTable: false,
      latitudeField: "lat",
      longitudeField: "lon",
      skippedRows: 0,
      sourceCrs: null,
      sourceKind: "delimited-text",
      totalRows: 1,
      ...metadata,
    },
    geojson: { type: "FeatureCollection", features: [] },
  };
}

before(async () => {
  await i18next.init({ lng: "en", resources: { en: { translation: en } } });
});
afterEach(() => {
  globalThis.fetch = realFetch;
  mock.restoreAll();
});

describe("downloadDelimitedText", () => {
  it("reads a plain URL as it is", async () => {
    const requests = stubFetch(() => csv("a,b\n1,2\n"));
    assert.deepEqual(await downloadDelimitedText(CSV_URL), { text: "a,b\n1,2\n" });
    assert.deepEqual(
      requests.map((request) => request.url),
      [CSV_URL],
    );
  });

  it("reports the status of a plain URL that fails", async () => {
    stubFetch(() => new Response("gone", { status: 410 }));
    await assert.rejects(downloadDelimitedText(CSV_URL), /^Error: Request failed with status 410$/);
  });

  it("refuses a web page sent in place of the file", async () => {
    const page = '<html lang="en">\n<body>\n<div id="root"></div>\n</body>\n</html>\n';
    for (const start of [
      "<!doctype html>\n",
      "\n<!DOCTYPE HTML>",
      "<?xml version='1.0'?>",
      "<!-- a -->",
      "",
    ]) {
      stubFetch(() => new Response(start + page));
      await assert.rejects(downloadDelimitedText(CSV_URL), {
        message: en.addData.delimitedText.webPage,
      });
    }
    stubFetch(() => csv("<5 m,name\n1,Harbour\n"));
    assert.deepEqual(await downloadDelimitedText(CSV_URL), { text: "<5 m,name\n1,Harbour\n" });
  });

  it("reads a Google Sheets link through its CSV address, with the sheet's name", async () => {
    const requests = stubFetch(() =>
      csv("name,lat,lon\nHarbour,1,2\n", {
        "Content-Disposition":
          "attachment; filename=\"Wetterstationen20242025-Kste.csv\"; filename*=UTF-8''Wetterstationen%202024%2F2025%20-%20K%C3%BCste.csv",
      }),
    );
    assert.deepEqual(await downloadDelimitedText(SHEET_URL), {
      text: "name,lat,lon\nHarbour,1,2\n",
      title: "Wetterstationen 2024/2025 - Küste",
    });
    assert.deepEqual(
      requests.map((request) => request.url),
      [SHEET_CSV_URL],
    );
  });

  it("reads a sheet Google sends without a usable name", async () => {
    for (const disposition of [undefined, "attachment", "attachment; filename*=UTF-8''%E0%A4%A"]) {
      stubFetch(() =>
        csv("a\n1\n", disposition === undefined ? {} : { "Content-Disposition": disposition }),
      );
      const { title } = await downloadDelimitedText(SHEET_URL);
      assert.equal(title, undefined, disposition);
    }
  });

  it("offers every tab of a sheet downloaded as a workbook", async () => {
    stubFetch(() => workbook({ North: [["a"], [1]], South: [["b"], [2]] }));
    const download = await downloadDelimitedText(
      "https://docs.google.com/spreadsheets/d/1ExampleSheet_id/export?format=xlsx",
    );
    assert.ok("worksheets" in download);
    assert.deepEqual(
      download.worksheets.map((worksheet) => worksheet.name),
      ["North", "South"],
    );
  });

  it("tells a sheet that is not shared from a lost connection", async () => {
    // A browser follows Google's redirect to the sign-in page, which it may not
    // read, so the request fails just as it does offline.
    const requests = stubFetch(({ init }) => {
      if (init.redirect !== "manual") throw new TypeError("Failed to fetch");
      return new Response(null, { status: 302 });
    });
    await assert.rejects(downloadDelimitedText(SHEET_URL), { message: NOT_SHARED });
    assert.deepEqual(
      requests.map((request) => request.url),
      [SHEET_CSV_URL, SHEET_CSV_URL],
    );

    stubFetch(() => {
      throw new TypeError("Failed to fetch");
    });
    await assert.rejects(downloadDelimitedText(SHEET_URL), /Could not reach Google Sheets\./);

    // A non-redirect manual probe (e.g. transient glitch recovered on retry) is not a sharing error.
    stubFetch(({ init }) => {
      if (init.redirect !== "manual") throw new TypeError("Failed to fetch");
      return new Response("ok", { status: 200 });
    });
    await assert.rejects(downloadDelimitedText(SHEET_URL), /Could not reach Google Sheets\./);
  });

  it("explains each way Google refuses a sheet", async () => {
    const page = { headers: { "Content-Type": "text/html; charset=utf-8" } };
    for (const [answer, message] of [
      [new Response("<html>", { status: 401, ...page }), NOT_SHARED],
      [new Response("<html>", { status: 403, ...page }), NOT_SHARED],
      // A sign-in page instead of the rows.
      [new Response("<html>", page), NOT_SHARED],
      [new Response("<html>", { status: 400, ...page }), /does not have the tab/],
      [new Response("<html>", { status: 404, ...page }), /was not found/],
      [new Response("<html>", { status: 410, ...page }), /was not found/],
      [new Response("<html>", { status: 503, ...page }), /^Request failed with status 503$/],
    ] as const) {
      stubFetch(() => answer);
      await assert.rejects(downloadDelimitedText(SHEET_URL), { message });
    }
  });

  it("does not blame the tab of a link that names none", async () => {
    stubFetch(() => new Response("<html>", { status: 400 }));
    await assert.rejects(
      downloadDelimitedText("https://docs.google.com/spreadsheets/d/1ExampleSheet_id/edit"),
      { message: "Request failed with status 400" },
    );
  });

  it("passes an abort on without asking Google again", async () => {
    const requests = stubFetch(({ init }) => {
      init.signal?.throwIfAborted();
      return csv("a\n1\n");
    });
    await assert.rejects(downloadDelimitedText(SHEET_URL, { signal: AbortSignal.abort() }), {
      name: "AbortError",
    });
    assert.equal(requests.length, 1);
  });
});

describe("refreshing a delimited-text layer", () => {
  it("covers layers read from a URL, but not files or geocoded addresses", () => {
    for (const url of [CSV_URL, SHEET_URL]) {
      assert.equal(isRefreshableLayer(layer(url)), true);
      assert.equal(supportsAutoRefresh(layer(url)), true);
      assert.equal(refreshSourceUrl(layer(url)), url);
    }
    assert.equal(isRefreshableLayer(layer("/home/user/stations.csv")), false);
    assert.equal(isRefreshableLayer(layer("stations.csv")), false);
    assert.equal(isRefreshableLayer(layer(CSV_URL, { addressColumns: ["street"] })), false);
  });

  it("leaves rows alone that were edited by hand and saved into the project", () => {
    const saved = embedEditedGeometry(layer(SHEET_URL, { geometryEdited: true }));
    // Still known as the layer's origin, but no longer what its rows come from.
    assert.equal(saved.sourcePath, SHEET_URL);
    assert.equal(isRefreshableLayer(saved), false);
  });

  it("shows the changed rows, read with the settings of the first load", async () => {
    const requests = stubFetch(() =>
      csv("Name;Breite;Länge;Pegel\nHarbour;53,5;9,9;4\nBridge;;;5\nLock;53,6;10,1;6\n"),
    );
    const result = await refreshGeoJsonLayer(
      layer(CSV_URL, { delimiter: ";", latitudeField: "Breite", longitudeField: "Länge" }),
    );
    assert.deepEqual(
      result.geojson.features.map((feature) => [
        feature.properties?.Name,
        (feature.geometry as { coordinates: number[] }).coordinates,
      ]),
      [
        ["Harbour", [9.9, 53.5]],
        ["Lock", [10.1, 53.6]],
      ],
    );
    assert.equal(result.featureCount, 2);
    assert.deepEqual(result.metadata, {
      fields: ["Name", "Breite", "Länge", "Pegel"],
      skippedRows: 1,
      totalRows: 3,
    });
    assert.equal(requests[0]?.url, CSV_URL);
    // Not the copy a browser may keep for minutes.
    assert.equal(requests[0]?.init.cache, "no-store");
  });

  it("reads a sheet from the link the layer keeps", async () => {
    const requests = stubFetch(() => csv("name,lat,lon\nHarbour,1,2\nBridge,3,4\n"));
    // An older layer can hold the tab of the sheet's tab-separated address.
    const tsvUrl = SHEET_CSV_URL.replace("csv", "tsv");
    for (const old of [layer(SHEET_URL), layer(tsvUrl, { delimiter: "\t" })]) {
      const result = await refreshGeoJsonLayer(old);
      assert.equal(result.featureCount, 2);
    }
    assert.deepEqual(
      requests.map((request) => request.url),
      [SHEET_CSV_URL, SHEET_CSV_URL],
    );
  });

  it("names the coordinate columns that are gone", async () => {
    stubFetch(() => csv("name,latitude,LON \nHarbour,1,2\n"));
    await assert.rejects(refreshGeoJsonLayer(layer(SHEET_URL)), {
      message: /no longer has the column “lat”/,
    });
    stubFetch(() => csv("name,latitude,longitude\nHarbour,1,2\n"));
    await assert.rejects(refreshGeoJsonLayer(layer(SHEET_URL)), {
      message: /no longer has the columns “lon” and “lat”/,
    });
  });

  it("empties the layer when only the header is left, and reports an empty source", async () => {
    stubFetch(() => csv("name,lat,lon\n"));
    const result = await refreshGeoJsonLayer(layer(SHEET_URL));
    assert.deepEqual(result.geojson.features, []);
    assert.deepEqual(result.metadata, {
      fields: ["name", "lat", "lon"],
      skippedRows: 0,
      totalRows: 0,
    });

    stubFetch(() => csv(""));
    await assert.rejects(refreshGeoJsonLayer(layer(SHEET_URL)), {
      message: "Delimited text data is missing.",
    });
  });

  it("keeps the last rows when no row has a location any more", async () => {
    stubFetch(() => csv("name,lat,lon\nHarbour,,\n"));
    await assert.rejects(refreshGeoJsonLayer(layer(SHEET_URL)), {
      message: /No rows contained valid longitude and latitude values/,
    });
  });

  it("converts projected rows from the coordinate system of the first load", async () => {
    stubFetch(() => csv("name,x,y\nHarbour,500000,5928000\n"));
    const utm = { longitudeField: "x", latitudeField: "y", sourceCrs: "EPSG:32632" };
    const { geojson } = await refreshGeoJsonLayer(layer(CSV_URL, utm));
    assert.equal(geojson.features.length, 1);
    assert.equal((geojson as { from?: string }).from, "EPSG:32632");
  });

  it("does not turn an error into the rows of an attribute table", async () => {
    // All of them sent with status 200.
    const { webPage, tableColumnsMissing } = en.addData.delimitedText;
    for (const [answer, message] of [
      ["<!doctype html>\n<title>Not found</title>\n<p>Gone</p>\n", webPage],
      ["Rate limit exceeded", tableColumnsMissing],
      ['{\n  "error": "quota",\n  "retry": 60\n}\n', tableColumnsMissing],
    ]) {
      stubFetch(() => new Response(answer));
      await assert.rejects(refreshGeoJsonLayer(layer(CSV_URL, { isTable: true })), { message });
    }
  });

  it("keeps an attribute table a table, whatever columns appear", async () => {
    stubFetch(() => csv("code,NAME ,lat,lon\nA,Harbour,1,2\n"));
    const result = await refreshGeoJsonLayer(
      layer(CSV_URL, {
        isTable: true,
        latitudeField: "",
        longitudeField: "",
        fields: ["name", "height"],
      }),
    );
    assert.equal(result.geojson.features.length, 1);
    assert.equal(result.geojson.features[0]?.geometry, null);
    assert.equal(result.geojson.features[0]?.properties?.lat, "1");
    // A project written by hand may not list the columns.
    await refreshGeoJsonLayer(layer(CSV_URL, { isTable: true, fields: [] }));
  });

  it("reads the worksheet the layer was made from", async () => {
    const { Notes, North, South } = WORKSHEETS;
    // A delimiter left over from a text file does not apply to a workbook.
    const south = { worksheet: "South", delimiter: ";" };
    assert.deepEqual(await stationNames({ Notes, North, South }, south), ["Bridge"]);
    await assert.rejects(stationNames({ Notes, North }, south), {
      message: /no longer has the worksheet “South”/,
    });
    await assert.rejects(stationNames({ Empty: [] }), {
      message: "The Excel workbook has no non-empty worksheets.",
    });
  });

  it("does not guess the worksheet of a layer made before its name was stored", async () => {
    const { Notes, North, South } = WORKSHEETS;
    // The only one, or the only one with the layer's columns.
    assert.deepEqual(await stationNames({ South }, { fields: ["name", "renamed"] }), ["Bridge"]);
    assert.deepEqual(await stationNames({ Notes, South }), ["Bridge"]);
    const unknown = { message: en.addData.delimitedText.worksheetUnknown };
    await assert.rejects(stationNames({ Notes, North, South }), unknown);
    await assert.rejects(stationNames({ Notes, Prices: [["code"], ["A"]] }), unknown);
  });

  it("retains the inferred worksheet name in refresh metadata, including header-only refreshes", async () => {
    const url = "https://data.example.com/stations.xlsx";
    const legacy = layer(url, { fields: ["name", "lat", "lon", "status"] });
    stubFetch(() =>
      workbook({
        North: [
          ["name", "lat", "lon", "status"],
          ["Harbour", 1, 2, "ok"],
        ],
        South: [
          ["name", "lat", "lon"],
          ["Bridge", 3, 4],
        ],
      }),
    );
    const first = await refreshGeoJsonLayer(legacy);
    assert.equal(first.metadata?.worksheet, "North");

    // Header-only workbook refresh also retains the inferred worksheet name.
    stubFetch(() =>
      workbook({
        North: [["name", "lat", "lon", "status"]],
        South: [["name", "lat", "lon"]],
      }),
    );
    const headerOnly = await refreshGeoJsonLayer(legacy);
    assert.equal(headerOnly.featureCount, 0);
    assert.equal(headerOnly.metadata?.worksheet, "North");
  });

  it("waits two minutes for a slow source, then says that it took too long", async () => {
    const timeout = mock.method(AbortSignal, "timeout", () =>
      AbortSignal.abort(new DOMException("The operation timed out.", "TimeoutError")),
    );
    stubFetch(({ init }) => {
      init.signal?.throwIfAborted();
      return csv("name,lat,lon\n");
    });
    await assert.rejects(refreshGeoJsonLayer(layer(SHEET_URL)), {
      message: /^The request timed out\. /,
    });
    assert.deepEqual(timeout.mock.calls[0]?.arguments, [120_000]);
  });
});
