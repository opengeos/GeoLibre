import {
  act,
  fireEvent,
  mockFetch,
  render,
  screen,
  useAppStore,
  waitFor,
  within,
} from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createElement } from "react";

const { GeocodeDialog } =
  await import("../apps/geolibre-desktop/src/components/processing/GeocodeDialog");
const { browserProjectCredentialKey, hydrateBrowserProjectCredentials } =
  await import("../apps/geolibre-desktop/src/lib/project-credentials");

/**
 * A self-hosted Nominatim, so the batch neither paces its requests nor caps its
 * rows, and a retry waits only as long as `Retry-After` asks.
 */
const ENDPOINT = "https://geocoder.example.com/search";

// The dialog's file picker clicks a file input it never adds to the page, so
// stand in for the person picking a file.
const realClick = HTMLInputElement.prototype.click;
let pickedFile: File | null = null;
beforeEach(() => {
  HTMLInputElement.prototype.click = function click(this: HTMLInputElement) {
    if (this.type !== "file") return realClick.call(this);
    if (pickedFile) fireEvent.change(this, { target: { files: [pickedFile] } });
  };
});
afterEach(() => {
  HTMLInputElement.prototype.click = realClick;
  pickedFile = null;
});

const text = () => document.body.textContent ?? "";

/** Open the dialog with Nominatim on {@link ENDPOINT} and load `csv` into it. */
async function openWithCsv(csv: string) {
  useAppStore.setState((state) => ({
    preferences: {
      ...state.preferences,
      geocoding: { providerId: "nominatim", apiKeys: {}, forwardEndpoint: ENDPOINT },
    },
  }));
  render(createElement(GeocodeDialog, { mapControllerRef: { current: null } }));
  act(() => useAppStore.getState().setGeocodeOpen(true));
  pickedFile = new File([csv], "addresses.csv", { type: "text/csv" });
  fireEvent.click(screen.getByRole("button", { name: "Choose CSV file" }));
  await waitFor(() => assert.ok(text().includes("addresses.csv (3 rows)")));
}

/** Answer each geocoder request with the next of `responses`, in order. */
function serveGeocoder(responses: Array<() => Response>) {
  const requested: string[] = [];
  mockFetch(async (input) => {
    requested.push(String(input));
    const next = responses.shift();
    if (!next) throw new Error(`No response left for ${String(input)}`);
    return next();
  });
  return requested;
}

const refused = (retryAfter: string) => () =>
  new Response("Too many requests", { status: 429, headers: { "Retry-After": retryAfter } });

describe("GeocodeDialog", () => {
  it("retries a refused row, then stops and counts the rows not sent as misses", async () => {
    const requested = serveGeocoder([
      refused("0"),
      () =>
        new Response(
          JSON.stringify([{ lat: "38.7101", lon: "-9.1366", display_name: "Rua Augusta, Lisboa" }]),
          { headers: { "Content-Type": "application/json" } },
        ),
      // Asking for a wait of over a minute ends the retries at once.
      refused("120"),
    ]);
    await openWithCsv("address,name\n1 Rua Augusta,A\n2 Rua do Ouro,B\n3 Rua da Prata,C\n");
    fireEvent.click(screen.getByRole("button", { name: "Start geocoding" }));
    await waitFor(() => assert.ok(text().includes("Rows with no match:")));

    // Row 1 was refused once and matched on the retry. Row 2 was refused for
    // good, and row 3 was never sent.
    assert.equal(requested.length, 3);
    assert.ok(
      text().includes(
        "The geocoder is refusing requests for now (HTTP 429). Trying again in 1 second.",
      ),
    );
    assert.ok(
      text().includes(
        "Stopped because the geocoder kept refusing requests (HTTP 429). 1 row was not sent; try again later.",
      ),
    );
    assert.ok(text().includes("Geocoded 1 of 3 row(s); 2 had no match."));
    assert.ok(text().includes("Rows with no match: 2, 3"));
    const layers = useAppStore.getState().layers;
    assert.equal(layers.length, 1);
    assert.equal(layers[0]!.geojson?.features.length, 1);
  });

  it("uses geocoding API keys persisted in browser localStorage", () => {
    window.localStorage.setItem(
      browserProjectCredentialKey("project.geocoding.apiKey.mapbox"),
      "pk.stored-in-browser",
    );
    hydrateBrowserProjectCredentials();
    try {
      act(() => useAppStore.getState().setGeocodeOpen(true));
      render(createElement(GeocodeDialog, { mapControllerRef: { current: null } }));
      const dialog = screen.getByRole("dialog");
      const providerSelect = within(dialog).getByRole("combobox");
      fireEvent.change(providerSelect, { target: { value: "mapbox" } });

      assert.doesNotMatch(dialog.textContent ?? "", /requires an API key|needs an API key/i);

      // Clearing the stored key surfaces the missing-key notice reactively.
      window.localStorage.clear();
      act(() => hydrateBrowserProjectCredentials());
      assert.match(dialog.textContent ?? "", /requires an API key|needs an API key/i);
    } finally {
      window.localStorage.clear();
      hydrateBrowserProjectCredentials();
    }
  });
});
