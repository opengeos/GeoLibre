import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  boundsContain,
  buildCrsRegistry,
  crsDisplayName,
  crsEnterStep,
  crsFieldAccepts,
  crsRecordFor,
  crsSridLabel,
  formatCrsRecordLabel,
  parseCrsId,
  searchCrsRegistry,
  type CrsRegistryDocument,
} from "../apps/geolibre-desktop/src/lib/crs-registry";

const REGISTRY_PATH = new URL(
  "../apps/geolibre-desktop/src/data/crs-registry.json",
  import.meta.url,
);

// A small registry whose answers can be checked by hand.
const fixture: CrsRegistryDocument = {
  version: 1,
  source: { project: "t", file: "f" },
  authorities: ["EPSG", "ESRI"],
  kinds: ["geographic", "projected"],
  areas: [
    ["World."],
    ["Colombia - onshore between 1°30'W and 1°30'E of Bogota.", -75.59, -2.51, -72.58, 11.82],
    ["New Zealand - Chatham Islands", 172.5, -45, -175, -42],
    ["Colombia - Bogota", -74.3, 4.4, -73.9, 4.9],
  ],
  methods: ["Transverse Mercator", "Popular Visualisation Pseudo-Mercator"],
  crs: [
    [0, 3116, 1, 1, 0, "MAGNA-SIRGAS / Colombia Bogota zone"],
    [0, 3857, 1, 0, 1, "WGS 84 / Pseudo-Mercator"],
    [0, 4326, 0, 0, -1, "WGS 84"],
    [0, 3793, 1, 2, 0, "NZGD2000 / Chatham Islands TM 2000"],
    [0, 4686, 0, 1, -1, "MAGNA-SIRGAS"],
    [1, 102100, 1, 0, 1, "WGS_1984_Web_Mercator_Auxiliary_Sphere"],
    [1, 103000, 1, -1, 0, "Unplaced projected"],
  ],
};
const registry = buildCrsRegistry(fixture);
const ids = (records: { id: string }[]) => records.map((record) => record.id);

describe("buildCrsRegistry", () => {
  it("resolves the indexes into full records", () => {
    const record = registry.byId.get("EPSG:3116");
    assert.equal(record?.name, "MAGNA-SIRGAS / Colombia Bogota zone");
    assert.equal(record?.kind, "projected");
    assert.equal(record?.method, "Transverse Mercator");
    assert.deepEqual(record?.area?.bounds, [-75.59, -2.51, -72.58, 11.82]);
    assert.equal(registry.byId.get("EPSG:4326")?.method, null);
    assert.equal(registry.byId.get("ESRI:103000")?.area, null);
    assert.equal(registry.byId.get("EPSG:4326")?.area?.bounds, null);
  });
});

describe("parseCrsId", () => {
  it("reads the forms people type", () => {
    assert.deepEqual(parseCrsId("EPSG:3116"), { authority: "EPSG", code: 3116 });
    assert.deepEqual(parseCrsId("epsg 3116"), { authority: "EPSG", code: 3116 });
    assert.deepEqual(parseCrsId("esri:102100"), { authority: "ESRI", code: 102100 });
    assert.deepEqual(parseCrsId("urn:ogc:def:crs:EPSG::3116"), { authority: "EPSG", code: 3116 });
    assert.deepEqual(parseCrsId("urn:ogc:def:crs:EPSG:6.3:3116"), {
      authority: "EPSG",
      code: 3116,
    });
    assert.deepEqual(parseCrsId(" 4326 "), { authority: "EPSG", code: 4326 });
  });

  it("refuses anything else, so a half-typed field is left alone", () => {
    for (const value of ["", "EPSG:", "WGS 84", "layer4326", "EPSG:4326 EPSG:3857", "12", null]) {
      assert.equal(parseCrsId(value as string | null), null, String(value));
    }
  });
});

describe("crsRecordFor", () => {
  it("finds a record from a typed value and from a number", () => {
    assert.equal(crsRecordFor(registry, "epsg:3857")?.id, "EPSG:3857");
    assert.equal(crsRecordFor(registry, 4326)?.id, "EPSG:4326");
    assert.equal(crsRecordFor(registry, "esri:102100")?.id, "ESRI:102100");
    assert.equal(crsRecordFor(registry, "EPSG:999999"), undefined);
    assert.equal(crsRecordFor(registry, null), undefined);
  });

  it("reads a bare number as EPSG first and as an ESRI code second", () => {
    // 102100 is no EPSG system, so a bare WKID finds the ESRI one.
    assert.equal(crsRecordFor(registry, "102100")?.id, "ESRI:102100");
    assert.equal(crsRecordFor(registry, 3857)?.id, "EPSG:3857");
    // A typed authority is never second-guessed.
    assert.equal(crsRecordFor(registry, "epsg:102100"), undefined);
  });

  it("labels a record with its id", () => {
    assert.equal(formatCrsRecordLabel(registry.byId.get("EPSG:4326")!), "WGS 84 (EPSG:4326)");
  });
});

describe("searchCrsRegistry", () => {
  it("returns everything for a blank query, in registry order", () => {
    assert.equal(searchCrsRegistry(registry, { text: "  " }).length, registry.records.length);
  });

  it("ranks an exact code first, then a code prefix, then a name hit", () => {
    assert.equal(searchCrsRegistry(registry, { text: "3857" })[0].id, "EPSG:3857");
    // "37" is a code prefix of 3793 only; "wgs" is a name prefix of 3857 and 4326.
    assert.deepEqual(ids(searchCrsRegistry(registry, { text: "37" })), ["EPSG:3793"]);
    assert.deepEqual(ids(searchCrsRegistry(registry, { text: "wgs" })).slice(0, 2), [
      "EPSG:3857",
      "EPSG:4326",
    ]);
  });

  it("finds a system by the place or method it names, not only by its name", () => {
    assert.ok(ids(searchCrsRegistry(registry, { text: "chatham" })).includes("EPSG:3793"));
    assert.deepEqual(ids(searchCrsRegistry(registry, { text: "colombia transverse" })), [
      "EPSG:3116",
    ]);
  });

  it("ranks a name hit above a hit only in the area", () => {
    // "bogota" is in 3116's name and in the area of 4686 (not in its name).
    assert.deepEqual(ids(searchCrsRegistry(registry, { text: "bogota" })), [
      "EPSG:3116",
      "EPSG:4686",
    ]);
  });

  it("requires every token to match", () => {
    assert.deepEqual(searchCrsRegistry(registry, { text: "wgs nonsense" }), []);
  });

  it("reads an authority prefix as a filter, not as a word", () => {
    assert.deepEqual(ids(searchCrsRegistry(registry, { text: "esri 102100" })), ["ESRI:102100"]);
    assert.deepEqual(ids(searchCrsRegistry(registry, { text: "epsg:3857" })), ["EPSG:3857"]);
    // The same code under the other authority is not returned.
    assert.deepEqual(searchCrsRegistry(registry, { text: "esri:3857" }), []);
    assert.deepEqual(ids(searchCrsRegistry(registry, { text: "epsg3857" })), ["EPSG:3857"]);
  });

  it("keeps the authority filter for a prefix typed before its code or name", () => {
    const epsgOnly = searchCrsRegistry(registry, { text: "epsg:" });
    assert.ok(epsgOnly.length > 0 && epsgOnly.every((r) => r.authority === "EPSG"));
    const esriOnly = searchCrsRegistry(registry, { text: "esri:" });
    assert.ok(esriOnly.length > 0 && esriOnly.every((r) => r.authority === "ESRI"));
    // An ESRI prefix must not let the EPSG "WGS 84" systems through on a name hit.
    assert.deepEqual(ids(searchCrsRegistry(registry, { text: "esri:wgs" })), ["ESRI:102100"]);
    assert.deepEqual(ids(searchCrsRegistry(registry, { text: "epsg:wgs" })), [
      "EPSG:3857",
      "EPSG:4326",
    ]);
    // A bare word filters too, rather than matching nothing.
    assert.deepEqual(ids(searchCrsRegistry(registry, { text: "esri web" })), ["ESRI:102100"]);
    assert.ok(searchCrsRegistry(registry, { text: "epsg" }).every((r) => r.authority === "EPSG"));
    // The prefix removed is the one that matched, not an earlier look-alike.
    assert.deepEqual(ids(searchCrsRegistry(registry, { text: "xepsg:3857 epsg:3857" })), []);
    assert.deepEqual(ids(searchCrsRegistry(registry, { text: "wgs epsg:3857" })), ["EPSG:3857"]);
    for (const urn of [
      "urn:ogc:def:crs:EPSG::3857",
      "urn:ogc:def:crs:EPSG:6.3:3857",
      "  urn:ogc:def:crs:EPSG::3857 ",
    ]) {
      assert.deepEqual(ids(searchCrsRegistry(registry, { text: urn })), ["EPSG:3857"], urn);
    }
    // A longer word is not a prefix.
    assert.deepEqual(searchCrsRegistry(registry, { text: "epsgx" }), []);
  });

  it("filters by kind and authority", () => {
    assert.deepEqual(ids(searchCrsRegistry(registry, { kinds: ["geographic"] })), [
      "EPSG:4326",
      "EPSG:4686",
    ]);
    assert.deepEqual(ids(searchCrsRegistry(registry, { authorities: ["ESRI"] })), [
      "ESRI:102100",
      "ESRI:103000",
    ]);
  });

  it("keeps only favorites when asked", () => {
    assert.deepEqual(ids(searchCrsRegistry(registry, { onlyIds: new Set(["EPSG:4326"]) })), [
      "EPSG:4326",
    ]);
    assert.deepEqual(searchCrsRegistry(registry, { onlyIds: new Set() }), []);
  });

  it("keeps only systems that cover a point, across the antimeridian too", () => {
    assert.deepEqual(ids(searchCrsRegistry(registry, { coversPoint: [-74.1, 4.6] })), [
      "EPSG:3116",
      "EPSG:4686",
    ]);
    assert.deepEqual(ids(searchCrsRegistry(registry, { coversPoint: [-176, -43] })), ["EPSG:3793"]);
    // A system with no box never covers a point.
    assert.deepEqual(searchCrsRegistry(registry, { coversPoint: [0, 0], text: "unplaced" }), []);
  });
});

describe("crsDisplayName", () => {
  it("names a system for a read-only place, and falls back to the id", () => {
    assert.equal(crsDisplayName(registry, "EPSG", 4326), "WGS 84 (EPSG:4326)");
    assert.equal(crsDisplayName(registry, "EPSG", 999999), "EPSG:999999");
    assert.equal(crsDisplayName(null, "EPSG", 4326), "EPSG:4326");
  });
});

describe("crsSridLabel", () => {
  it("names a database SRID by the registry that lists it, and guesses no authority otherwise", () => {
    assert.equal(crsSridLabel(registry, 4326), "WGS 84 (EPSG:4326)");
    assert.match(crsSridLabel(registry, 102100), /\(ESRI:102100\)$/);
    assert.equal(crsSridLabel(registry, 999999), "SRID 999999");
    assert.equal(crsSridLabel(null, 4326), "SRID 4326");
  });
});

describe("crsFieldAccepts", () => {
  it("lets one rule decide what a field takes", () => {
    const geographic = registry.byId.get("EPSG:4326")!;
    const projected = registry.byId.get("EPSG:3857")!;
    assert.equal(crsFieldAccepts(geographic), true);
    assert.equal(crsFieldAccepts(geographic, { kinds: ["projected"] }), false);
    assert.equal(crsFieldAccepts(projected, { kinds: ["projected"] }), true);
    assert.equal(crsFieldAccepts(projected, { kinds: [] }), true);
  });

  it("refuses another registry than the field reads, even for a typed id", () => {
    const esri = registry.byId.get("ESRI:102100")!;
    const epsg = registry.byId.get("EPSG:3857")!;
    assert.equal(crsFieldAccepts(esri, { authorities: ["EPSG"] }), false);
    assert.equal(crsFieldAccepts(epsg, { authorities: ["EPSG"] }), true);
    assert.equal(crsFieldAccepts(esri, { authorities: [] }), true);
    assert.equal(crsFieldAccepts(esri, { kinds: ["projected"], authorities: ["ESRI"] }), true);
    assert.equal(crsFieldAccepts(epsg, { kinds: ["projected"], authorities: ["ESRI"] }), false);
  });
});

describe("boundsContain", () => {
  const chathamBox = [172.5, -45, -175, -42] as const;

  it("handles a box that crosses the antimeridian and an unwrapped longitude", () => {
    assert.equal(boundsContain(chathamBox, 179, -43), true);
    assert.equal(boundsContain(chathamBox, -178, -43), true);
    assert.equal(boundsContain(chathamBox, 182, -43), true); // 182° is -178°
    assert.equal(boundsContain(chathamBox, 0, -43), false);
    assert.equal(boundsContain(chathamBox, 179, -10), false);
  });

  it("includes a point on an edge, including the one at 180° and a drifting decimal", () => {
    // EPSG:2135 ends at 180°; Anguilla's west edge is a decimal the wrap used to nudge.
    assert.equal(boundsContain([174, -54.32, 180, -26.42], 180, -40), true);
    assert.equal(boundsContain([174, -54.32, 180, -26.42], -180, -40), true);
    assert.equal(boundsContain([-63.22, 18.11, -62.92, 18.33], -63.22, 18.2), true);
    assert.equal(boundsContain([-63.22, 18.11, -62.92, 18.33], -62.92, 18.2), true);
    assert.equal(boundsContain(chathamBox, 180, -43), true);
  });
});

describe("the generated crs-registry.json", () => {
  const doc = JSON.parse(readFileSync(REGISTRY_PATH, "utf8")) as CrsRegistryDocument;
  const real = buildCrsRegistry(doc);

  it("is traceable to its source", () => {
    // Read from the `terrio-crs` npm package, whose version the document records.
    assert.equal(doc.source.project, "terrio-crs");
    assert.ok(Boolean(doc.source.version), "the source names no package version");
  });

  it("holds well-known systems with the right name and kind", () => {
    const expected: [string, string, string][] = [
      ["EPSG:4326", "WGS 84", "geographic"],
      ["EPSG:3857", "WGS 84 / Pseudo-Mercator", "projected"],
      ["EPSG:3116", "MAGNA-SIRGAS / Colombia Bogota zone", "projected"],
      ["EPSG:32618", "WGS 84 / UTM zone 18N", "projected"],
      ["EPSG:27700", "OSGB36 / British National Grid", "projected"],
    ];
    for (const [id, name, kind] of expected) {
      const record = real.byId.get(id);
      assert.equal(record?.name, name, id);
      assert.equal(record?.kind, kind, id);
    }
  });

  it("keeps only geographic and projected systems with sane boxes", () => {
    assert.ok(real.records.length > 6000, `only ${real.records.length} systems`);
    for (const record of real.records) {
      assert.ok(record.kind === "geographic" || record.kind === "projected", record.id);
      const bounds = record.area?.bounds;
      if (!bounds) continue;
      const [west, south, east, north] = bounds;
      assert.ok(south >= -90 && north <= 90 && south <= north, `${record.id} latitudes`);
      assert.ok(west >= -180 && west <= 180 && east >= -180 && east <= 180, `${record.id} lons`);
    }
  });

  it("gives every projected EPSG system a method", () => {
    // Some ESRI systems (the 53xxx world projections) carry none in the source,
    // so the explorer must not assume a method is present.
    const missing = real.records.filter(
      (r) => r.authority === "EPSG" && r.kind === "projected" && !r.method,
    );
    assert.equal(
      missing.length,
      0,
      missing
        .slice(0, 5)
        .map((r) => r.id)
        .join(", "),
    );
  });

  it("has unique ids", () => {
    assert.equal(new Set(real.records.map((record) => record.id)).size, real.records.length);
  });

  // Fields that store a bare number read it as EPSG first, so a number in both registries
  // would name a different system after the round trip.
  it("never uses one code in both EPSG and ESRI", () => {
    const codes = real.records.map((record) => record.code);
    assert.equal(new Set(codes).size, codes.length);
  });

  it("decides what Enter does for every row of its table", () => {
    const get = (id: string) => real.byId.get(id)!;
    const bogota = get("EPSG:3116");
    const wgs = get("EPSG:4326");
    const web = get("EPSG:3857");
    const listed = [bogota, wgs];
    // typed text names no system (a word or a numeric prefix)
    assert.deepEqual(crsEnterStep(undefined, listed, wgs), { action: "activate", record: wgs });
    assert.deepEqual(crsEnterStep(undefined, [], undefined), { action: "none" });
    // a complete id the list does not show: refused by the field or hidden by a filter
    assert.deepEqual(crsEnterStep(web, listed, bogota), { action: "none" });
    assert.deepEqual(crsEnterStep(web, [], undefined), { action: "none" });
    // a complete id in the list: straight away on its own row, the highlighted row elsewhere
    assert.deepEqual(crsEnterStep(bogota, listed, bogota), { action: "apply", record: bogota });
    assert.deepEqual(crsEnterStep(bogota, listed, wgs), { action: "activate", record: wgs });
  });

  it("finds Bogota by what a person would type", () => {
    const found = ids(searchCrsRegistry(real, { text: "bogota", kinds: ["projected"] }));
    assert.ok(found.includes("EPSG:3116"));
  });
});
