import { cleanup, fireEvent, mockFetch, screen, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as XLSX from "@e965/xlsx";
import { createElement } from "react";
import { clearNotifications, useNotificationStore } from "../apps/geolibre-desktop/src/lib/notify";
import { renderAddDataSource } from "./helpers/add-data-shell";

const { DelimitedTextSource } =
  await import("../apps/geolibre-desktop/src/components/layout/add-data/sources/DelimitedTextSource");

const CSV_URL = "https://data.example.com/cities.csv";
const SHEET_URL = "https://docs.google.com/spreadsheets/d/1ExampleSheet_id/edit?usp=sharing";
const SHEET_CSV_URL = "https://docs.google.com/spreadsheets/d/1ExampleSheet_id/export?format=csv";

/** Render the source inside a minimal Add Data shell that records added layers. */
function renderSource(initialUrl?: string) {
  return renderAddDataSource(createElement(DelimitedTextSource, { initialUrl }));
}

/** Answer as Google does for the CSV of a sheet called `title`. */
function sheetCsv(title: string, body: string) {
  return new Response(body, {
    headers: {
      "Content-Type": "text/csv",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(title)}.csv`,
    },
  });
}

function serve(body: string, status = 200) {
  const requested: string[] = [];
  mockFetch(async (input) => {
    requested.push(String(input));
    return new Response(body, { status, headers: { "Content-Type": "text/csv" } });
  });
  return requested;
}

const text = () => document.body.textContent ?? "";
const urlInput = () =>
  screen.getByRole<HTMLInputElement>("textbox", { name: "Delimited text URL" });
const nameInput = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Layer name" });
const select = (label: string) => screen.getByLabelText<HTMLSelectElement>(label);
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const retrieve = () => fireEvent.click(button("Retrieve columns"));
const addLayer = () => fireEvent.click(button("Add layer"));

describe("DelimitedTextSource", () => {
  it("retrieves columns, detects coordinates and adds a point layer", async () => {
    const requested = serve(
      "city,lat,lon,pop\nAmes,42.03,-93.62,66000\nOmaha,41.26,-95.94,486000\n",
    );
    const { added, closed } = renderSource();
    fireEvent.change(urlInput(), { target: { value: CSV_URL } });
    fireEvent.click(screen.getByRole("button", { name: "Retrieve columns" }));
    await waitFor(() => assert.ok(text().includes("Retrieved 4 columns.")));
    assert.deepEqual(requested, [CSV_URL]);
    assert.equal((screen.getByLabelText("Longitude field") as HTMLSelectElement).value, "lon");
    assert.equal((screen.getByLabelText("Latitude field") as HTMLSelectElement).value, "lat");

    fireEvent.click(screen.getByRole("button", { name: "Add layer" }));
    await waitFor(() => assert.equal(added.length, 1));
    const layer = added[0]!;
    assert.equal(layer.geojson?.features.length, 2);
    const first = layer.geojson!.features[0]!;
    assert.deepEqual((first.geometry as { coordinates: number[] }).coordinates, [-93.62, 42.03]);
    assert.equal(first.properties?.city, "Ames");
    assert.equal(closed(), 1);
  });

  it("adds a file without coordinate columns as an attribute table", async () => {
    serve("code;label\nA;Alpha\nB;Beta\n");
    const { added } = renderSource();
    fireEvent.change(urlInput(), { target: { value: CSV_URL } });
    fireEvent.change(screen.getByLabelText("Delimiter"), { target: { value: "semicolon" } });
    fireEvent.click(screen.getByRole("button", { name: "Retrieve columns" }));
    await waitFor(() => assert.ok(text().includes("No coordinate columns detected")));
    fireEvent.click(screen.getByRole("button", { name: "Add layer" }));
    await waitFor(() => assert.equal(added.length, 1));
    const features = added[0]!.geojson?.features ?? [];
    assert.equal(features.length, 2);
    assert.equal(features[0]!.geometry, null);
    assert.equal(features[1]!.properties?.label, "Beta");
  });

  it("needs a URL and reports a failed download", async () => {
    const requested = serve("nope", 404);
    const { added } = renderSource();
    const retrieve = screen.getByRole("button", { name: "Retrieve columns" });
    assert.equal(retrieve.hasAttribute("disabled"), true);
    fireEvent.change(urlInput(), { target: { value: CSV_URL } });
    fireEvent.click(retrieve);
    await waitFor(() => assert.ok(text().includes("Request failed with status 404")));
    fireEvent.click(screen.getByRole("button", { name: "Add layer" }));
    // Add clears the error and downloads again; wait for that request and its 404.
    await waitFor(() => {
      assert.equal(requested.length, 2);
      assert.equal(button("Add layer").disabled, false);
    });
    assert.equal(screen.getByRole("alert").textContent, "Request failed with status 404");
    assert.equal(added.length, 0);
  });

  it("stops geocoding when the service keeps refusing, and keeps every row", async () => {
    const geocoderRequests: string[] = [];
    mockFetch(async (input) => {
      const url = String(input);
      if (url === CSV_URL) {
        return new Response("name,address\nA,1 Rua Augusta\nB,2 Rua do Ouro\nC,3 Rua da Prata\n", {
          headers: { "Content-Type": "text/csv" },
        });
      }
      geocoderRequests.push(url);
      // Asking for a wait of over a minute ends the retries at once.
      return new Response("Too many requests", {
        status: 429,
        headers: { "Retry-After": "120" },
      });
    });
    clearNotifications();
    const { added } = renderSource();
    fireEvent.change(urlInput(), { target: { value: CSV_URL } });
    fireEvent.click(screen.getByRole("button", { name: "Retrieve columns" }));
    await waitFor(() => assert.ok(text().includes("Retrieved 2 columns.")));
    fireEvent.change(screen.getByLabelText("Import as"), { target: { value: "addresses" } });
    fireEvent.click(screen.getByLabelText("address"));
    fireEvent.click(screen.getByRole("button", { name: "Add layer" }));
    await waitFor(() => assert.equal(added.length, 1));

    // Only the first row reached the geocoder; the other two were not sent.
    assert.equal(geocoderRequests.length, 1);
    const features = added[0]!.geojson?.features ?? [];
    assert.deepEqual(
      features.map((feature) => feature.properties?.name),
      ["A", "B", "C"],
    );
    for (const feature of features) {
      assert.equal(feature.geometry, null);
      assert.equal(feature.properties?.geocode_status, "unmatched");
    }
    // The layer records the early stop, not just a run with three misses.
    assert.equal(added[0]!.metadata?.geocodeNotSent, 2);
    assert.equal(added[0]!.metadata?.geocodeUnmatched, 3);
    // The form has closed with its log, so a notification says why.
    const warning = useNotificationStore.getState().notifications.at(-1);
    assert.equal(warning?.kind, "warning");
    assert.match(
      warning?.description ?? "",
      /HTTP 429\), so 2 rows were not sent and were added without a location/,
    );
    clearNotifications();
  });

  it("reads the columns of the link it opens with, and keeps that link on the layer", async () => {
    const requested: string[] = [];
    mockFetch(async (input) => {
      requested.push(String(input));
      return sheetCsv("Field stations - 2026", "station,lat,lon\nHarbour,53.5,9.9\n");
    });
    const { added } = renderSource(SHEET_URL);
    await waitFor(() => assert.ok(text().includes("Retrieved 3 columns.")));
    assert.equal(urlInput().value, SHEET_URL);
    assert.equal(nameInput().value, "Field stations - 2026");
    // Google always sends commas.
    assert.equal(select("Delimiter").disabled, true);

    addLayer();
    await waitFor(() => assert.equal(added.length, 1));
    const layer = added[0]!;
    assert.equal(layer.name, "Field stations - 2026");
    assert.equal(layer.source.url, SHEET_URL);
    assert.equal(layer.sourcePath, SHEET_URL);
    assert.equal(layer.metadata.delimiter, ",");
    assert.equal(layer.geojson?.features.length, 1);
    assert.deepEqual(requested, [SHEET_CSV_URL, SHEET_CSV_URL]);
  });

  it("says at once when the sheet it opens with is not shared", async () => {
    mockFetch(async () => new Response("<html>", { status: 401 }));
    const { added } = renderSource(SHEET_URL);
    const error = await screen.findByRole("alert");
    assert.match(error.textContent ?? "", /^Could not read this Google Sheet\./);
    // Beside the link it is about, not at the far end of the form.
    assert.ok(button("Retrieve columns").nextElementSibling === error);
    assert.equal(nameInput().value, "Delimited text layer");
    assert.equal(added.length, 0);
    fireEvent.change(urlInput(), { target: { value: CSV_URL } });
    assert.equal(screen.queryAllByRole("alert").length, 0);
  });

  it("ignores the form's delimiter for a sheet, and goes back to it for another source", async () => {
    mockFetch(async () => sheetCsv("Stations", "station,lat,lon\nHarbour,53.5,9.9\n"));
    renderSource();
    fireEvent.change(select("Delimiter"), { target: { value: "custom" } });
    assert.ok(screen.getByLabelText("Custom delimiter"));
    fireEvent.change(urlInput(), { target: { value: SHEET_URL } });
    assert.equal(select("Delimiter").value, "comma");
    assert.equal(screen.queryAllByLabelText("Custom delimiter").length, 0);
    retrieve();
    await waitFor(() => assert.ok(text().includes("Retrieved 3 columns.")));
    fireEvent.change(urlInput(), { target: { value: CSV_URL } });
    assert.equal(select("Delimiter").value, "custom");
    assert.equal(select("Delimiter").disabled, false);
  });

  it("works out the delimiter of a file it opens with", async () => {
    serve("station\tlat\tlon\nHarbour\t53.5\t9.9\n");
    renderSource("https://data.example.com/stations.tsv");
    await waitFor(() => assert.ok(text().includes("Retrieved 3 columns.")));
    assert.equal(select("Delimiter").value, "tab");
  });

  it("names the layer after the sheet until the user types a name", async () => {
    mockFetch(async (input) => {
      const url = String(input);
      if (url === CSV_URL) return new Response("station,lat,lon\nHarbour,53.5,9.9\n");
      return sheetCsv(url.includes("2ndSheet") ? "Buoys" : "Stations", "station,lat,lon\nA,1,2\n");
    });
    const { added } = renderSource(SHEET_URL);
    await waitFor(() => assert.equal(nameInput().value, "Stations"));
    // Another sheet brings its own name, and a file without one the default.
    fireEvent.change(urlInput(), {
      target: { value: "https://docs.google.com/spreadsheets/d/2ndSheet/edit" },
    });
    retrieve();
    await waitFor(() => assert.equal(nameInput().value, "Buoys"));
    fireEvent.change(urlInput(), { target: { value: CSV_URL } });
    addLayer();
    await waitFor(() => assert.equal(added.length, 1));
    assert.equal(added[0]!.name, "Delimited text layer");

    fireEvent.change(nameInput(), { target: { value: "Tide gauges" } });
    fireEvent.change(urlInput(), { target: { value: SHEET_URL } });
    addLayer();
    await waitFor(() => assert.equal(added.length, 2));
    assert.equal(added[1]!.name, "Tide gauges");
    assert.equal(nameInput().value, "Tide gauges");
  });

  it("keeps a layer name typed while Add layer is still downloading", async () => {
    let answer = (_response: Response) => {};
    mockFetch(() => new Promise((resolve) => (answer = resolve)));
    const { added } = renderSource();
    fireEvent.change(urlInput(), { target: { value: SHEET_URL } });
    fireEvent.change(select("Longitude field"), { target: { value: "lon" } });
    fireEvent.change(select("Latitude field"), { target: { value: "lat" } });
    addLayer();
    // User types a custom name while the sheet is still downloading.
    fireEvent.change(nameInput(), { target: { value: "Custom gauges" } });
    answer(sheetCsv("Field stations", "station,lat,lon\nHarbour,53.5,9.9\n"));
    await waitFor(() => assert.equal(added.length, 1));
    assert.equal(added[0]!.name, "Custom gauges");
    assert.equal(nameInput().value, "Custom gauges");
  });

  it("stops reading a link that is replaced while it loads", async () => {
    const signals = new Map<string, AbortSignal>();
    mockFetch(
      (input, init) =>
        new Promise((_resolve, reject) => {
          const signal = init!.signal!;
          signals.set(String(input), signal);
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    renderSource(SHEET_URL);
    assert.ok(button("Retrieving…"));
    fireEvent.change(urlInput(), { target: { value: CSV_URL } });
    assert.equal(signals.get(SHEET_CSV_URL)?.aborted, true);
    // The new link can be read at once, and the old one leaves no error behind.
    await waitFor(() => assert.equal(button("Retrieve columns").disabled, false));
    assert.equal(text().includes("aborted"), false);
    retrieve();
    assert.equal(signals.get(CSV_URL)?.aborted, false);
    // Closing the form stops it as well.
    cleanup();
    assert.equal(signals.get(CSV_URL)?.aborted, true);
  });

  it("drops an answer that arrives after the link was replaced, good or bad", async () => {
    for (const late of [
      new Response("<html>", { status: 401 }),
      sheetCsv("Stations", "station,lat,lon\nHarbour,53.5,9.9\n"),
    ]) {
      let answer = (_response: Response) => {};
      mockFetch(() => new Promise((resolve) => (answer = resolve)));
      renderSource(SHEET_URL);
      fireEvent.change(urlInput(), { target: { value: CSV_URL } });
      answer(late);
      await waitFor(() => assert.equal(button("Retrieve columns").disabled, false));
      assert.equal(text().includes("Could not read this Google Sheet."), false);
      assert.equal(text().includes("Retrieved 3 columns."), false);
      assert.equal(nameInput().value, "Delimited text layer");
      cleanup();
    }
  });

  it("stores the worksheet of a workbook, so a refresh can find it again", async () => {
    const book = XLSX.utils.book_new();
    for (const [name, station] of [
      ["North", "Harbour"],
      ["South", "Bridge"],
    ] as const) {
      const rows = [
        ["station", "lat", "lon"],
        [station, 53.5, 9.9],
      ];
      XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), name);
    }
    const bytes = XLSX.write(book, { bookType: "xlsx", type: "array" });
    mockFetch(async () => new Response(bytes));
    const { added } = renderSource("https://data.example.com/stations.xlsx");
    await waitFor(() => assert.equal(select("Worksheet").value, "North"));
    fireEvent.change(select("Worksheet"), { target: { value: "South" } });
    addLayer();
    await waitFor(() => assert.equal(added.length, 1));
    assert.equal(added[0]!.metadata.worksheet, "South");
    assert.equal(added[0]!.geojson?.features[0]?.properties?.station, "Bridge");
  });

  it("says that addresses from a URL are not refreshed", () => {
    renderSource();
    const note = "A layer made from addresses cannot be refreshed";
    assert.equal(text().includes(note), false);
    fireEvent.change(select("Import as"), { target: { value: "addresses" } });
    assert.equal(text().includes(note), true);
    // A file on disk has no refresh to miss.
    fireEvent.change(select("Source type"), { target: { value: "file" } });
    assert.equal(text().includes(note), false);
  });
});
