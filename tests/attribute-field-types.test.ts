// Declared attribute field types (integer, date) on layers.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  coerceToFieldType,
  createEmptyProject,
  DEFAULT_LAYER_STYLE,
  effectiveFieldType,
  isIsoDate,
  normalizeFieldTypes,
  parseProject,
  serializeProject,
  toIsoDate,
  valueMatchesFieldType,
  type GeoLibreLayer,
  type GeoLibreProject,
} from "@geolibre/core";
import type { FeatureCollection } from "geojson";
import {
  addColumn,
  calculateField,
  deleteColumn,
  renameColumn,
} from "../apps/geolibre-desktop/src/lib/attribute-columns";
import {
  applyDraftsToFeatures,
  computeTypedDraftErrors,
  draftCandidate,
} from "../apps/geolibre-desktop/src/components/panels/attribute-table/attribute-drafts";

function fc(features: FeatureCollection["features"]): FeatureCollection {
  return { type: "FeatureCollection", features };
}

function makeLayer(patch: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  return {
    id: "survey-sites",
    name: "Survey sites",
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    geojson: fc([
      {
        type: "Feature",
        id: "f0",
        geometry: { type: "Point", coordinates: [42.55, 16.9] },
        properties: { name: "جازان", pop: 1500.7 },
      },
      {
        type: "Feature",
        id: "f1",
        geometry: { type: "Point", coordinates: [42.63, 17.15] },
        properties: { name: "صبيا", pop: 820.2 },
      },
    ]),
    ...patch,
  };
}

const noForm = () => ({ fields: new Map() });

describe("attribute field types", () => {
  it("coerces drafts to each declared type and rejects what does not fit", () => {
    assert.deepEqual(coerceToFieldType("42", "integer"), { ok: true, value: 42 });
    assert.deepEqual(coerceToFieldType(" -7 ", "integer"), { ok: true, value: -7 });
    assert.deepEqual(coerceToFieldType("4.5", "integer"), { ok: false, reason: "not-integer" });
    assert.deepEqual(coerceToFieldType("1e3", "integer"), { ok: false, reason: "not-integer" });
    assert.deepEqual(coerceToFieldType("4.5", "number"), { ok: true, value: 4.5 });
    assert.deepEqual(coerceToFieldType("abc", "number"), { ok: false, reason: "not-number" });
    assert.deepEqual(coerceToFieldType("2026-12-27", "date"), { ok: true, value: "2026-12-27" });
    assert.deepEqual(coerceToFieldType("27/12/2026", "date"), { ok: false, reason: "not-date" });
    assert.deepEqual(coerceToFieldType("2026-02-30", "date"), { ok: false, reason: "not-date" });
    assert.deepEqual(coerceToFieldType("12/27/2026", "date"), { ok: false, reason: "not-date" });
    assert.deepEqual(coerceToFieldType("2026-12-27T10:30:00Z", "date"), {
      ok: true,
      value: "2026-12-27",
    });
    assert.deepEqual(coerceToFieldType("yes", "boolean"), { ok: true, value: true });
    assert.deepEqual(coerceToFieldType("maybe", "boolean"), { ok: false, reason: "not-boolean" });
    assert.deepEqual(coerceToFieldType("", "integer"), { ok: true, value: null });
    assert.deepEqual(coerceToFieldType(" x ", "text"), { ok: true, value: " x " });

    assert.ok(isIsoDate("2024-02-29"));
    assert.ok(!isIsoDate("2023-02-29"));
    assert.equal(toIsoDate(new Date(Date.UTC(2026, 11, 27, 23, 59))), "2026-12-27");
    assert.ok(valueMatchesFieldType(3, "integer"));
    assert.ok(!valueMatchesFieldType(3.5, "integer"));
    assert.ok(valueMatchesFieldType(null, "date"));
    assert.ok(!valueMatchesFieldType("tomorrow", "date"));
    assert.equal(effectiveFieldType({ a: "date" }, "a", "string"), "date");
    assert.equal(effectiveFieldType(undefined, "a", "number"), "number");
    assert.equal(effectiveFieldType(undefined, "a", undefined), undefined);
  });

  it("declares the type of an added field and coerces its default", () => {
    const layer = makeLayer();
    const intPatch = addColumn(layer, ["name", "pop"], "floors", "integer", "3");
    assert.ok(intPatch);
    assert.deepEqual(intPatch.fieldTypes, { floors: "integer" });
    assert.equal(intPatch.geojson?.features[0].properties?.floors, 3);

    const datePatch = addColumn(layer, ["name", "pop"], "surveyed", "date", "2026-12-27");
    assert.deepEqual(datePatch?.fieldTypes, { surveyed: "date" });
    assert.equal(datePatch?.geojson?.features[1].properties?.surveyed, "2026-12-27");

    // An unusable default is dropped, not stored as text in a typed column.
    const badDefault = addColumn(layer, ["name", "pop"], "floors", "integer", "2.5");
    assert.equal(badDefault?.geojson?.features[0].properties?.floors, null);
  });

  it("follows the declared type through rename and delete", () => {
    const layer = makeLayer({ fieldTypes: { pop: "integer", name: "text" } });
    const renamed = renameColumn(layer, ["name", "pop"], "pop", "population");
    assert.deepEqual(renamed?.fieldTypes, { name: "text", population: "integer" });
    const deleted = deleteColumn(layer, "pop");
    assert.deepEqual(deleted?.fieldTypes, { name: "text" });
    const untouched = renameColumn(makeLayer(), ["name", "pop"], "pop", "population");
    assert.ok(untouched && !("fieldTypes" in untouched));
  });

  it("makes the calculator honour a declared integer type under auto output", () => {
    const layer = makeLayer({ fieldTypes: { pop: "integer" } });
    const result = calculateField(layer, ["name", "pop"], "pop", false, "pop * 2", "auto");
    assert.ok(result && "patch" in result);
    const pops = result.patch.geojson?.features.map((f) => f.properties?.pop);
    assert.deepEqual(pops, [3001, 1640]);
    assert.ok(!("fieldTypes" in result.patch));

    const created = calculateField(layer, ["name", "pop"], "when", true, '"2026-12-27"', "date");
    assert.ok(created && "patch" in created);
    assert.deepEqual(created.patch.fieldTypes, { pop: "integer", when: "date" });
    assert.equal(created.patch.geojson?.features[0].properties?.when, "2026-12-27");

    // An explicit output type into a declared column replaces the declaration,
    // so the next edit is validated against what the column now holds.
    const asText = calculateField(layer, ["name", "pop"], "pop", false, '"n/a"', "text");
    assert.ok(asText && "patch" in asText);
    assert.deepEqual(asText.patch.fieldTypes, { pop: "text" });
    assert.equal(asText.patch.geojson?.features[0].properties?.pop, "n/a");
    const asNumber = calculateField(layer, ["name", "pop"], "pop", false, "pop / 2", "number");
    assert.ok(asNumber && "patch" in asNumber);
    assert.deepEqual(asNumber.patch.fieldTypes, { pop: "number" });
    // An undeclared existing column written as text or number stays undeclared.
    const plain = calculateField(layer, ["name", "pop"], "name", false, "upper(name)", "text");
    assert.ok(plain && "patch" in plain);
    assert.ok(!("fieldTypes" in plain.patch));
  });

  it("coerces cell drafts by declared type and flags the ones it rejects", () => {
    const fieldTypes = { pop: "integer" as const, surveyed: "date" as const };
    const layer = makeLayer({ fieldTypes });
    const features = layer.geojson!.features;
    const drafts = {
      f0: { pop: "1600", surveyed: "2026-12-27" },
      f1: { pop: "12.5", surveyed: "soon" },
    };
    const rows = new Map(
      features.map((f) => [String(f.id), (f.properties ?? {}) as Record<string, unknown>]),
    );
    const errors = computeTypedDraftErrors(fieldTypes, drafts, noForm, rows);
    assert.deepEqual(errors, { f1: { pop: { code: "integer" }, surveyed: { code: "date" } } });

    const good = draftCandidate(rows.get("f0")!, drafts.f0, noForm, undefined, fieldTypes);
    assert.equal(good.candidate.pop, 1600);
    assert.equal(good.candidate.surveyed, "2026-12-27");

    const applied = applyDraftsToFeatures(
      features,
      { f0: drafts.f0 },
      noForm,
      undefined,
      fieldTypes,
    );
    assert.equal(applied[0].properties?.pop, 1600);
    assert.equal(applied[1].properties?.pop, 820.2);

    // No declared types: the inferred behaviour is unchanged.
    assert.deepEqual(computeTypedDraftErrors(undefined, drafts, noForm, rows), {});
    const inferred = draftCandidate(rows.get("f0")!, { pop: "12.5" }, noForm);
    assert.equal(inferred.candidate.pop, 12.5);
  });

  it("persists fieldTypes in the project and drops malformed entries", () => {
    assert.deepEqual(normalizeFieldTypes({ a: "integer", b: "nope", "": "date", c: 3 }), {
      a: "integer",
    });
    assert.equal(normalizeFieldTypes({ b: "nope" }), undefined);
    assert.equal(normalizeFieldTypes("integer"), undefined);

    const project: GeoLibreProject = {
      ...createEmptyProject(),
      layers: [makeLayer({ fieldTypes: { pop: "integer", surveyed: "date" } })],
    };
    const roundTripped = parseProject(serializeProject(project));
    assert.deepEqual(roundTripped.layers[0].fieldTypes, { pop: "integer", surveyed: "date" });

    const dirty = JSON.parse(serializeProject(project));
    dirty.layers[0].fieldTypes = { pop: "bigint", surveyed: "date" };
    assert.deepEqual(parseProject(JSON.stringify(dirty)).layers[0].fieldTypes, {
      surveyed: "date",
    });
    dirty.layers[0].fieldTypes = [];
    assert.ok(!("fieldTypes" in parseProject(JSON.stringify(dirty)).layers[0]));
  });
});
