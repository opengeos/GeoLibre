import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  addCrsRecent,
  clearCrsRecent,
  CRS_FAVORITES_STORAGE_KEY,
  CRS_LISTS_CHANGED_EVENT,
  CRS_RECENT_STORAGE_KEY,
  MAX_CRS_FAVORITES,
  MAX_CRS_RECENT,
  readCrsFavorites,
  readCrsRecent,
  toggleCrsFavorite,
} from "../apps/geolibre-desktop/src/lib/crs-favorites";

class MemoryStorage {
  private store = new Map<string, string>();
  getItem(k: string) {
    return this.store.has(k) ? this.store.get(k)! : null;
  }
  setItem(k: string, v: string) {
    this.store.set(k, v);
  }
  removeItem(k: string) {
    this.store.delete(k);
  }
}

type FakeWindow = { localStorage: MemoryStorage; __events: Event[] };
const fakeWindow = () => (globalThis as unknown as { window: FakeWindow }).window;

beforeEach(() => {
  const events: Event[] = [];
  (globalThis as unknown as { window: unknown }).window = {
    localStorage: new MemoryStorage(),
    dispatchEvent: (e: Event) => {
      events.push(e);
      return true;
    },
    __events: events,
  };
});

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
});

describe("CRS favorites", () => {
  it("stars and unstars a system, newest first", () => {
    assert.deepEqual(toggleCrsFavorite("EPSG:3116"), ["EPSG:3116"]);
    assert.deepEqual(toggleCrsFavorite("ESRI:102100"), ["ESRI:102100", "EPSG:3116"]);
    assert.deepEqual(toggleCrsFavorite("EPSG:3116"), ["ESRI:102100"]);
    assert.deepEqual(readCrsFavorites(), ["ESRI:102100"]);
  });

  it("announces a change so another view refreshes", () => {
    toggleCrsFavorite("EPSG:4326");
    assert.equal(fakeWindow().__events.at(-1)?.type, CRS_LISTS_CHANGED_EVENT);
  });

  it("drops junk, duplicates and unknown authorities on read", () => {
    fakeWindow().localStorage.setItem(
      CRS_FAVORITES_STORAGE_KEY,
      JSON.stringify(["EPSG:4326", "EPSG:4326", "FOO:1234", 5, "EPSG:", "ESRI:102100"]),
    );
    assert.deepEqual(readCrsFavorites(), ["EPSG:4326", "ESRI:102100"]);
  });

  it("survives corrupt storage", () => {
    fakeWindow().localStorage.setItem(CRS_FAVORITES_STORAGE_KEY, "{not json");
    assert.deepEqual(readCrsFavorites(), []);
    fakeWindow().localStorage.setItem(CRS_FAVORITES_STORAGE_KEY, JSON.stringify({ a: 1 }));
    assert.deepEqual(readCrsFavorites(), []);
  });

  it("keeps only MAX_CRS_FAVORITES on write and on read", () => {
    for (let code = 1000; code < 1000 + MAX_CRS_FAVORITES + 5; code += 1)
      toggleCrsFavorite(`EPSG:${code}`);
    assert.equal(readCrsFavorites().length, MAX_CRS_FAVORITES);
    const many = Array.from({ length: MAX_CRS_FAVORITES + 50 }, (_, i) => `EPSG:${1000 + i}`);
    fakeWindow().localStorage.setItem(CRS_FAVORITES_STORAGE_KEY, JSON.stringify(many));
    assert.equal(readCrsFavorites().length, MAX_CRS_FAVORITES);
  });

  it("reports the stored list when the write fails", () => {
    toggleCrsFavorite("EPSG:4326");
    fakeWindow().localStorage.setItem = () => {
      throw new Error("quota");
    };
    assert.deepEqual(toggleCrsFavorite("EPSG:3857"), ["EPSG:4326"]);
  });

  it("works without a window (server rendering)", () => {
    delete (globalThis as unknown as { window?: unknown }).window;
    assert.deepEqual(readCrsFavorites(), []);
    assert.deepEqual(toggleCrsFavorite("EPSG:4326"), ["EPSG:4326"]);
  });
});

describe("CRS recents", () => {
  it("moves a reused system to the front without duplicating it", () => {
    addCrsRecent("EPSG:4326");
    addCrsRecent("EPSG:3857");
    assert.deepEqual(addCrsRecent("EPSG:4326"), ["EPSG:4326", "EPSG:3857"]);
  });

  it("keeps only the most recent entries", () => {
    for (let code = 1000; code < 1000 + MAX_CRS_RECENT + 5; code += 1) addCrsRecent(`EPSG:${code}`);
    const recent = readCrsRecent();
    assert.equal(recent.length, MAX_CRS_RECENT);
    assert.equal(recent[0], `EPSG:${1000 + MAX_CRS_RECENT + 4}`);
  });

  it("clears the list and leaves favorites alone", () => {
    toggleCrsFavorite("EPSG:4326");
    addCrsRecent("EPSG:3857");
    assert.deepEqual(clearCrsRecent(), []);
    assert.equal(fakeWindow().localStorage.getItem(CRS_RECENT_STORAGE_KEY), "[]");
    assert.deepEqual(readCrsFavorites(), ["EPSG:4326"]);
  });
});
