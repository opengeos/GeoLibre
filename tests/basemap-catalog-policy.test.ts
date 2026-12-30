import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { DEFAULT_BASEMAPS, type BasemapDefinition } from "maplibre-gl-basemap-control";
import {
  BASEMAP_POLICY_OVERLAY,
  DEFAULT_BASEMAP_CATALOG_POLICY_INPUTS,
  applyBasemapCatalogPolicy,
  describeBasemapPolicy,
  requiresApiKey,
  getBasemapCatalogPolicyInputs,
  hasActiveBasemapPolicy,
  resetBasemapCatalogPolicyInputs,
  resolveBasemapPolicy,
  setBasemapCatalogPolicyInputs,
  staleOverlayEntryIds,
  uncoveredProviders,
  usesKeylessGoogleTiles,
  withoutKeylessGoogleTiles,
} from "../packages/plugins/src/plugins/basemap-catalog-policy";
import { parseDeploymentPolicy } from "../apps/geolibre-desktop/src/lib/deployment-policy";

const SCHEMA = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../schema/basemap-policy-overlay.schema.json", import.meta.url)),
    "utf8",
  ),
);
const KEYLESS_GOOGLE = /mt1\.google\.com/;
const google = DEFAULT_BASEMAPS.filter((basemap) => basemap.provider === "google");

describe("basemap policy overlay", () => {
  it("validates against its schema", () => {
    const ajv = new Ajv2020({ allErrors: true, strict: true });
    addFormats(ajv);
    const validate = ajv.compile(SCHEMA);
    assert.equal(validate(BASEMAP_POLICY_OVERLAY), true, JSON.stringify(validate.errors));
  });

  it("covers every provider and entry of the upstream catalog, with no stale overrides", () => {
    assert.equal(DEFAULT_BASEMAPS.length, BASEMAP_POLICY_OVERLAY.upstream.entries);
    assert.deepEqual(uncoveredProviders(DEFAULT_BASEMAPS), []);
    assert.deepEqual(staleOverlayEntryIds(DEFAULT_BASEMAPS), []);
    for (const basemap of DEFAULT_BASEMAPS) {
      assert.ok(resolveBasemapPolicy(basemap), basemap.id);
    }
  });

  it("gives every entry a license or terms URL, a key rule that matches its URL, and a cache policy", () => {
    for (const basemap of DEFAULT_BASEMAPS) {
      const record = resolveBasemapPolicy(basemap)!;
      assert.ok(record.license || record.termsUrl, basemap.id);
      assert.match(record.termsUrl, /^https:\/\//, basemap.id);
      const keyed = requiresApiKey(basemap);
      if (keyed) {
        assert.equal(record.auth, "api-key", basemap.id);
        assert.ok(record.keyEnvName, basemap.id);
      } else {
        assert.equal(record.auth, "none", basemap.id);
      }
      assert.ok(record.cachePolicy, basemap.id);
      if (record.status === "approved") {
        assert.ok(record.lastValidated, `${basemap.id} approved without lastValidated`);
      }
      // Every hosted entry leaves the machine: none may be confidential-allowed.
      assert.equal(record.confidentialAllowed, false, basemap.id);
    }
  });

  it("leaves the OSMF tile servers unreviewed and marks Google key-only, as the policy says", () => {
    assert.equal(
      resolveBasemapPolicy(DEFAULT_BASEMAPS.find((b) => b.id === "osm-standard")!)!.status,
      "unreviewed",
    );
    for (const basemap of google) {
      const record = resolveBasemapPolicy(basemap)!;
      assert.equal(record.auth, "api-key", basemap.id);
      assert.equal(record.keyEnvName, "VITE_GOOGLE_MAPS_API_KEY");
      assert.equal(record.redistribution, "forbidden");
    }
    const eox = resolveBasemapPolicy(
      DEFAULT_BASEMAPS.find((b) => b.id === "eox-s2cloudless-2024")!,
    )!;
    assert.equal(eox.license, "CC-BY-NC-SA-4.0");
    assert.equal(eox.commercial, false);
    const eoxTerrain = resolveBasemapPolicy(DEFAULT_BASEMAPS.find((b) => b.id === "eox-terrain")!)!;
    assert.equal(eoxTerrain.commercial, true);
  });

  it("describes a record in one readable line", () => {
    const line = describeBasemapPolicy(resolveBasemapPolicy(google[0])!);
    assert.match(line, /^License: see terms · Terms: https:\/\/cloud\.google\.com/);
    assert.match(line, /API key required \(VITE_GOOGLE_MAPS_API_KEY\)/);
    assert.match(line, /Redistribution: forbidden/);
    const osm = describeBasemapPolicy(resolveBasemapPolicy(DEFAULT_BASEMAPS[0])!);
    assert.match(osm, /^License: ODbL-1\.0/);
    assert.match(osm, /Status: unreviewed$/);
  });
});

describe("keyless Google removal", () => {
  it("the upstream catalog still carries the keyless fallback this guards against", () => {
    assert.ok(google.length >= 4);
    assert.ok(google.some(usesKeylessGoogleTiles), "upstream still ships mt1.google.com tiles");
  });

  it("withoutKeylessGoogleTiles keeps only the Map Tiles API template", () => {
    for (const basemap of google) {
      const stripped = withoutKeylessGoogleTiles(basemap);
      const source = stripped.source as {
        tiles: string[];
        sessionTiles?: string[];
        googleSession?: unknown;
      };
      assert.equal(usesKeylessGoogleTiles(stripped), false, basemap.id);
      assert.equal(source.sessionTiles, undefined, basemap.id);
      assert.ok(source.googleSession, `${basemap.id} keeps its session config`);
      assert.ok(
        source.tiles.every((t) => t.startsWith("https://tile.googleapis.com/")),
        basemap.id,
      );
      assert.ok(
        source.tiles.every((t) => t.includes("{session}") && t.includes("{api-key}")),
        basemap.id,
      );
    }
    // Non-Google and already key-only entries pass through untouched.
    assert.equal(withoutKeylessGoogleTiles(DEFAULT_BASEMAPS[0]), DEFAULT_BASEMAPS[0]);
    const traffic = google.find((b) => b.id === "google-traffic")!;
    assert.deepEqual(withoutKeylessGoogleTiles(traffic).source, traffic.source);
  });
});

describe("applyBasemapCatalogPolicy", () => {
  afterEach(() => resetBasemapCatalogPolicyInputs());

  it("by default returns the upstream catalog untouched", () => {
    const out = applyBasemapCatalogPolicy(DEFAULT_BASEMAPS);
    assert.deepEqual(out, [...DEFAULT_BASEMAPS]);
    assert.equal(hasActiveBasemapPolicy(DEFAULT_BASEMAP_CATALOG_POLICY_INPUTS), false);
    assert.ok(out.some(usesKeylessGoogleTiles), "upstream Google behaviour kept");
  });

  it("annotates every remaining entry while a policy input is active", () => {
    const inputs = { ...DEFAULT_BASEMAP_CATALOG_POLICY_INPUTS, keylessGoogle: false };
    assert.equal(hasActiveBasemapPolicy(inputs), true);
    const out = applyBasemapCatalogPolicy(DEFAULT_BASEMAPS, inputs);
    assert.deepEqual(
      out.map((b) => b.id),
      DEFAULT_BASEMAPS.map((b) => b.id),
    );
    for (const [index, basemap] of out.entries()) {
      assert.match(basemap.description ?? "", /Terms: https:\/\//, basemap.id);
      if (basemap.provider !== "google") {
        assert.equal(
          basemap.source,
          DEFAULT_BASEMAPS[index].source,
          `${basemap.id} source untouched`,
        );
      }
    }
    assert.equal(out.some(usesKeylessGoogleTiles), false);
  });

  it("keylessGoogle=false removes the keyless host from the whole catalog and nothing else", () => {
    const out = applyBasemapCatalogPolicy(DEFAULT_BASEMAPS, {
      ...DEFAULT_BASEMAP_CATALOG_POLICY_INPUTS,
      keylessGoogle: false,
    });
    assert.equal(out.length, DEFAULT_BASEMAPS.length);
    assert.equal(out.some(usesKeylessGoogleTiles), false);
    assert.equal(JSON.stringify(out).includes("mt1.google.com"), false);
    assert.equal(out.filter((b) => b.provider === "google").length, google.length);
  });

  it("unreviewed=false keeps approved entries only", () => {
    const out = applyBasemapCatalogPolicy(DEFAULT_BASEMAPS, {
      ...DEFAULT_BASEMAP_CATALOG_POLICY_INPUTS,
      unreviewed: false,
    });
    assert.ok(out.length > 0 && out.length < DEFAULT_BASEMAPS.length);
    for (const basemap of out)
      assert.equal(resolveBasemapPolicy(basemap)!.status, "approved", basemap.id);
    assert.equal(
      out.some((b) => b.id === "osm-standard"),
      false,
    );
    assert.ok(out.some((b) => b.id === "openfreemap-liberty"));
    assert.ok(out.some((b) => b.id === "usgs-us-topo"));
  });

  it("strict offline and confidential modes leave no hosted entry", () => {
    for (const patch of [{ strictOffline: true }, { confidential: true }]) {
      assert.deepEqual(
        applyBasemapCatalogPolicy(DEFAULT_BASEMAPS, {
          ...DEFAULT_BASEMAP_CATALOG_POLICY_INPUTS,
          ...patch,
        }),
        [],
      );
    }
    const local: BasemapDefinition = {
      ...DEFAULT_BASEMAPS[0],
      id: "local-sample",
      provider: "local-provider",
    };
    const overlay = {
      ...BASEMAP_POLICY_OVERLAY,
      providers: {
        ...BASEMAP_POLICY_OVERLAY.providers,
        "local-provider": { ...BASEMAP_POLICY_OVERLAY.providers.usgs, confidentialAllowed: true },
      },
    };
    const out = applyBasemapCatalogPolicy(
      [local, ...DEFAULT_BASEMAPS],
      { ...DEFAULT_BASEMAP_CATALOG_POLICY_INPUTS, strictOffline: true },
      overlay,
    );
    assert.deepEqual(
      out.map((b) => b.id),
      ["local-sample"],
    );
  });

  it("blocked entries never appear, and unknown providers read as unreviewed", () => {
    const overlay = {
      ...BASEMAP_POLICY_OVERLAY,
      entries: {
        ...BASEMAP_POLICY_OVERLAY.entries,
        "osm-standard": { status: "blocked" as const },
      },
    };
    const out = applyBasemapCatalogPolicy(
      DEFAULT_BASEMAPS,
      DEFAULT_BASEMAP_CATALOG_POLICY_INPUTS,
      overlay,
    );
    assert.equal(
      out.some((b) => b.id === "osm-standard"),
      false,
    );
    const foreign: BasemapDefinition = { ...DEFAULT_BASEMAPS[0], id: "x", provider: "nobody" };
    assert.deepEqual(applyBasemapCatalogPolicy([foreign]), [foreign]);
    const [annotated] = applyBasemapCatalogPolicy([foreign], {
      ...DEFAULT_BASEMAP_CATALOG_POLICY_INPUTS,
      confidential: false,
      keylessGoogle: false,
    });
    assert.match(annotated.description ?? "", /Status: unreviewed \(no policy record\)/);
    assert.deepEqual(
      applyBasemapCatalogPolicy([foreign], {
        ...DEFAULT_BASEMAP_CATALOG_POLICY_INPUTS,
        unreviewed: false,
      }),
      [],
    );
  });

  it("module inputs are what the host sets", () => {
    assert.deepEqual(getBasemapCatalogPolicyInputs(), DEFAULT_BASEMAP_CATALOG_POLICY_INPUTS);
    setBasemapCatalogPolicyInputs({ keylessGoogle: false, strictOffline: true });
    assert.deepEqual(getBasemapCatalogPolicyInputs(), {
      keylessGoogle: false,
      unreviewed: true,
      strictOffline: true,
      confidential: false,
    });
    assert.deepEqual(applyBasemapCatalogPolicy(DEFAULT_BASEMAPS), []);
  });
});

describe("deployment.json basemaps section", () => {
  it("accepts keylessGoogle and unreviewed and rejects non-booleans", () => {
    const good = parseDeploymentPolicy(
      JSON.stringify({
        version: 1,
        basemaps: { regional: false, keylessGoogle: false, unreviewed: false },
      }),
    );
    assert.deepEqual(good?.basemaps, { regional: false, keylessGoogle: false, unreviewed: false });
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      const bad = parseDeploymentPolicy(
        JSON.stringify({ version: 1, basemaps: { keylessGoogle: "no" } }),
      );
      assert.equal(bad?.basemaps, undefined);
    } finally {
      console.warn = warn;
    }
  });
});
