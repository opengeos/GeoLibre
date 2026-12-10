import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  readChosenRegionalBasemap,
  readLastBasemap,
  writeChosenRegionalBasemap,
  writeLastBasemap,
} from "../apps/geolibre-desktop/src/lib/last-basemap";
import {
  CHOSEN_REGIONAL_BASEMAP_STORAGE_KEY,
  LAST_BASEMAP_STORAGE_KEY,
} from "../apps/geolibre-desktop/src/lib/storage-keys";

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => values.delete(key),
    setItem: (key, value) => values.set(key, value),
  };
}

describe("last basemap persistence", () => {
  it("round-trips a selected basemap", () => {
    const storage = memoryStorage();
    writeLastBasemap("https://example.com/style.json", storage);
    assert.equal(readLastBasemap(storage), "https://example.com/style.json");
    assert.equal(storage.getItem(LAST_BASEMAP_STORAGE_KEY), "https://example.com/style.json");
  });

  it("preserves the empty string used by the blank basemap", () => {
    const storage = memoryStorage();
    writeLastBasemap("", storage);
    assert.equal(readLastBasemap(storage), "");
  });

  it("clears stored basemap rather than persisting URLs carrying provider API keys", () => {
    const storage = memoryStorage();
    for (const keyedUrl of [
      "https://api.maptiler.com/maps/streets-v2/style.json?key=secret-mt",
      "https://api.protomaps.com/styles/v5/light/en.json?key=secret-pm",
      "https://tiles.stadiamaps.com/styles/alidade_smooth.json?api_key=secret-stadia",
      "https://api.mapbox.com/styles/v1/mapbox/streets-v12?access_token=pk.secret",
      "https://t0.tianditu.gov.cn/DataServer?T=vec_w&tk=secret-tdt",
      "https://user:pass@tiles.example.com/style.json",
    ]) {
      writeLastBasemap("https://tiles.openfreemap.org/styles/liberty", storage);
      assert.equal(
        storage.getItem(LAST_BASEMAP_STORAGE_KEY),
        "https://tiles.openfreemap.org/styles/liberty",
      );
      writeLastBasemap(keyedUrl, storage);
      assert.equal(storage.getItem(LAST_BASEMAP_STORAGE_KEY), null);
    }
  });

  it("preserves credential-free URLs even with trailing or repeated query separators", () => {
    const storage = memoryStorage();
    for (const url of [
      "https://example.com/style.json?variant=day&",
      "https://example.com/style.json?a=1&&b=2",
    ]) {
      writeLastBasemap(url, storage);
      assert.equal(storage.getItem(LAST_BASEMAP_STORAGE_KEY), url);
      assert.equal(readLastBasemap(storage), url);
    }
  });

  it("scrubs legacy credential-bearing URLs on read and clears regional entries on keyed write", () => {
    const storage = memoryStorage();
    storage.setItem(
      LAST_BASEMAP_STORAGE_KEY,
      "https://api.maptiler.com/maps/streets-v2/style.json?key=legacy-secret",
    );
    assert.equal(readLastBasemap(storage), null);
    assert.equal(storage.getItem(LAST_BASEMAP_STORAGE_KEY), null);

    storage.setItem(
      CHOSEN_REGIONAL_BASEMAP_STORAGE_KEY,
      "https://t0.tianditu.gov.cn/DataServer?T=vec_w&tk=legacy-tdt",
    );
    assert.equal(readChosenRegionalBasemap(storage), null);
    assert.equal(storage.getItem(CHOSEN_REGIONAL_BASEMAP_STORAGE_KEY), null);

    writeChosenRegionalBasemap("https://example.com/regional.json", storage);
    writeChosenRegionalBasemap(
      "https://t0.tianditu.gov.cn/DataServer?T=vec_w&tk=legacy-tdt",
      storage,
    );
    assert.equal(storage.getItem(CHOSEN_REGIONAL_BASEMAP_STORAGE_KEY), null);
  });

  it("treats unavailable storage as no saved preference", () => {
    const storage = memoryStorage();
    storage.getItem = () => {
      throw new Error("blocked");
    };
    assert.equal(readLastBasemap(storage), null);
  });
});
