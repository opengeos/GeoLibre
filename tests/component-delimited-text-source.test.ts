import { fireEvent, mockFetch, screen, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { clearNotifications, useNotificationStore } from "../apps/geolibre-desktop/src/lib/notify";
import { renderAddDataSource } from "./helpers/add-data-shell";

const { DelimitedTextSource } =
  await import("../apps/geolibre-desktop/src/components/layout/add-data/sources/DelimitedTextSource");

const CSV_URL = "https://data.example.com/cities.csv";

/** Render the source inside a minimal Add Data shell that records added layers. */
function renderSource() {
  return renderAddDataSource(createElement(DelimitedTextSource));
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
const urlInput = () => screen.getByRole("textbox", { name: "Delimited text URL" });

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
      assert.ok(text().includes("Request failed with status 404"));
    });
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
});
