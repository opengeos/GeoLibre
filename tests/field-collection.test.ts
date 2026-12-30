import { geojsonLayer } from "./helpers/layer-fixtures";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  appendFeature,
  createCollectionLayerSelector,
  buildGeometryFeature,
  buildProperties,
  buildPropertiesWithForm,
  buildPhotoProperties,
  buildSchema,
  collectionMetadata,
  COLLECTION_GEOMETRY_KEY,
  COLLECTION_SCHEMA_KEY,
  coerceValue,
  emptyFeatureCollection,
  FIELD_COLLECTION_FLAG,
  getGeometryType,
  getSchema,
  isCollectionLayer,
  makeLineFeature,
  makePointFeature,
  makePolygonFeature,
  minVertices,
  parseOptions,
  PHOTO_PROPERTY,
  PHOTOS_PROPERTY,
  PHOTO_NAMES_PROPERTY,
  resolveTargetLayer,
  slugifyKey,
  validateForm,
} from "../apps/geolibre-desktop/src/lib/field-collection";

describe("slugifyKey", () => {
  it("slugifies labels to safe keys", () => {
    assert.equal(slugifyKey("Tree Species"), "tree_species");
    assert.equal(slugifyKey("  Height (m) "), "height_m");
    assert.equal(slugifyKey("Area (m²)"), "area_m");
    assert.equal(slugifyKey("123 Café!"), "123_café");
  });

  it("keeps letters of any script", () => {
    assert.equal(slugifyKey("Высота, м"), "высота_м");
    assert.equal(slugifyKey("Größe"), "größe");
    assert.equal(slugifyKey("樹木 名稱"), "樹木_名稱");
    // Vowel signs are marks on a letter, not separators.
    assert.equal(slugifyKey("पेड़ की ऊँचाई"), "पेड़_की_ऊँचाई".normalize("NFC"));
    assert.equal(slugifyKey("ความสูง"), "ความสูง");
  });

  it("gives one key for the same word however it is encoded or capitalized", () => {
    assert.equal(slugifyKey("Größe".normalize("NFD")), "größe");
    assert.equal(slugifyKey("İSİM"), "isim");
    // "İ" with a dot below, composed and decomposed, is a capital "ị".
    assert.equal(slugifyKey("\u0130\u0323"), "\u1ecb");
    assert.equal(slugifyKey("I\u0323\u0307"), "\u1ecb");
    // A Greek word keeps the "ς" it is spelled with at its end.
    assert.equal(slugifyKey("Είδος"), "είδος");
    assert.equal(slugifyKey("ΥΨΟΣ ΔΕΝΤΡΟΥ"), "υψος_δεντρου");
  });

  it("ignores the invisible mark that many emoji end in", () => {
    // U+FE0F, which counts as a mark like an accent does.
    assert.equal(slugifyKey("✏️"), "field");
    assert.equal(slugifyKey("✏️ Note"), "note");
    assert.equal(slugifyKey("1️⃣ Name"), "1_name");
    assert.equal(slugifyKey("Note\ufe0f"), "note");
    // A Chinese letter can be followed by one that picks its shape.
    assert.equal(slugifyKey("葛\u{e0100}城"), "葛城");
  });

  it("does not split a word at a zero-width joiner or non-joiner", () => {
    assert.equal(slugifyKey("\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645"), "میخواهم");
    assert.equal(slugifyKey("\u0dc1\u0dca\u200d\u0dbb\u0dd3 ලංකා"), "ශ්රී_ලංකා");
    assert.equal(slugifyKey("👨\u200d👩\u200d👧 Family"), "family");
  });

  it("falls back to 'field' for empty/symbol-only labels", () => {
    assert.equal(slugifyKey(""), "field");
    assert.equal(slugifyKey("!!!"), "field");
  });

  it("de-duplicates against taken keys", () => {
    assert.equal(slugifyKey("Name", ["name"]), "name_2");
    assert.equal(slugifyKey("Name", ["name", "name_2"]), "name_3");
  });
});

describe("buildSchema", () => {
  it("drops blank labels and assigns unique keys", () => {
    const schema = buildSchema([
      { label: "Name", type: "text" },
      { label: "", type: "text" },
      { label: "Name", type: "number" },
    ]);
    assert.deepEqual(
      schema.fields.map((f) => f.key),
      ["name", "name_2"],
    );
  });

  it("avoids the reserved photo key for a user 'Photo' field", () => {
    const schema = buildSchema([{ label: "Photo", type: "text" }]);
    // "Photo" would slug to "photo", which is reserved for the attached image.
    assert.notEqual(schema.fields[0].key, PHOTO_PROPERTY);
    assert.equal(schema.fields[0].key, "photo_2");
  });

  it("keeps required and choice options only where relevant", () => {
    const schema = buildSchema([
      { label: "Status", type: "choice", required: true, options: ["a", "b"] },
      { label: "Note", type: "text", required: false },
    ]);
    assert.deepEqual(schema.fields[0], {
      key: "status",
      label: "Status",
      type: "choice",
      required: true,
      options: ["a", "b"],
    });
    // Non-required text field carries neither `required` nor `options`.
    assert.deepEqual(schema.fields[1], {
      key: "note",
      label: "Note",
      type: "text",
    });
  });
});

describe("parseOptions", () => {
  it("trims, drops blanks, and de-duplicates", () => {
    assert.deepEqual(parseOptions(" a, b ,a, ,c"), ["a", "b", "c"]);
    assert.deepEqual(parseOptions(""), []);
  });
});

describe("coerceValue", () => {
  it("returns null for blank input", () => {
    assert.equal(coerceValue("text", "  "), null);
    assert.equal(coerceValue("number", ""), null);
  });

  it("parses numbers and rejects non-numeric", () => {
    assert.equal(coerceValue("number", "42"), 42);
    assert.equal(coerceValue("number", "-3.5"), -3.5);
    assert.equal(coerceValue("number", "abc"), null);
  });

  it("keeps text/date/choice verbatim (trimmed)", () => {
    assert.equal(coerceValue("text", "  hi "), "hi");
    assert.equal(coerceValue("date", "2026-06-15"), "2026-06-15");
    assert.equal(coerceValue("choice", "b"), "b");
  });
});

describe("validateForm", () => {
  const schema = buildSchema([
    { label: "Name", type: "text", required: true },
    { label: "Count", type: "number" },
    { label: "Status", type: "choice", options: ["open", "closed"] },
  ]);

  it("passes a valid form", () => {
    const r = validateForm(schema, {
      name: "Oak",
      count: "3",
      status: "open",
    });
    assert.equal(r.ok, true);
    assert.deepEqual(r.errors, {});
  });

  it("flags missing required fields", () => {
    const r = validateForm(schema, { name: "  ", count: "3" });
    assert.equal(r.ok, false);
    assert.equal(r.errors.name, "required");
  });

  it("flags bad numbers and out-of-list choices", () => {
    const r = validateForm(schema, {
      name: "Oak",
      count: "not-a-number",
      status: "maybe",
    });
    assert.equal(r.errors.count, "number");
    assert.equal(r.errors.status, "choice");
  });

  it("allows an empty optional field", () => {
    const r = validateForm(schema, { name: "Oak" });
    assert.equal(r.ok, true);
  });

  it("checks a field by the layer's declared type when it has one", () => {
    const declared = { count: "integer", name: "boolean", status: "date" } as const;
    const r = validateForm(schema, { name: "yes", count: "1.5", status: "maybe" }, declared);
    assert.equal(r.ok, false);
    assert.equal(r.errors.count, "integer");
    // A choice field keeps its own list: the declaration does not apply.
    assert.equal(r.errors.status, "choice");
    assert.equal(r.errors.name, undefined);
    const ok = validateForm(schema, { name: "no", count: "42", status: "closed" }, declared);
    assert.equal(ok.ok, true);
    // Required still applies to a declared field left blank.
    assert.equal(validateForm(schema, { name: " ", count: "1" }, declared).errors.name, "required");
    assert.equal(validateForm(schema, { name: "x", count: "1" }, declared).errors.name, "boolean");
  });
});

describe("buildProperties", () => {
  const schema = buildSchema([
    { label: "Name", type: "text" },
    { label: "Count", type: "number" },
  ]);

  it("coerces values and omits blanks, merging extras", () => {
    const props = buildProperties(
      schema,
      { name: "Oak", count: "5" },
      { [PHOTO_PROPERTY]: "data:image/png;base64,AAAA" },
    );
    assert.deepEqual(props, {
      name: "Oak",
      count: 5,
      photo: "data:image/png;base64,AAAA",
    });
  });

  it("omits fields left blank", () => {
    const props = buildProperties(schema, { name: "Oak", count: "" });
    assert.deepEqual(props, { name: "Oak" });
  });

  it("stores values by the layer's declared types", () => {
    const declared = { count: "integer", name: "date" } as const;
    assert.deepEqual(
      buildProperties(schema, { name: "2026-06-15T10:30", count: " 7 " }, {}, declared),
      { name: "2026-06-15", count: 7 },
    );
    // A value the declared type rejects is left out, like a bad number.
    assert.deepEqual(buildProperties(schema, { name: "June", count: "1.5" }, {}, declared), {});
    assert.deepEqual(
      buildPropertiesWithForm(schema, { name: "2026-06-15", count: "3" }, undefined, {}, declared),
      { name: "2026-06-15", count: 3 },
    );
  });
});

describe("buildPhotoProperties", () => {
  it("preserves all photos and names while retaining the legacy first photo", () => {
    const photos = [
      { src: "data:image/png;base64,AAAA", name: "first.png" },
      { src: "data:image/png;base64,BBBB", name: "second.png" },
    ];
    assert.deepEqual(buildPhotoProperties(photos), {
      [PHOTO_PROPERTY]: photos[0].src,
      [PHOTOS_PROPERTY]: photos.map((photo) => photo.src),
      [PHOTO_NAMES_PROPERTY]: ["first.png", "second.png"],
    });
    assert.deepEqual(buildPhotoProperties(photos.slice(1)), {
      [PHOTO_PROPERTY]: photos[1].src,
      [PHOTOS_PROPERTY]: [photos[1].src],
      [PHOTO_NAMES_PROPERTY]: ["second.png"],
    });
    assert.equal(photos.length, 2);
  });

  it("omits empty attachments and allows unnamed photos", () => {
    assert.deepEqual(buildPhotoProperties([]), {});
    assert.deepEqual(buildPhotoProperties([{ src: "data:image/png;base64,AAAA" }]), {
      [PHOTO_PROPERTY]: "data:image/png;base64,AAAA",
      [PHOTOS_PROPERTY]: ["data:image/png;base64,AAAA"],
      [PHOTO_NAMES_PROPERTY]: [""],
    });
  });

  it("reserves the multi-photo property keys against custom form fields", () => {
    const schema = buildSchema([
      { label: PHOTOS_PROPERTY, type: "text" },
      { label: PHOTO_NAMES_PROPERTY, type: "text" },
    ]);
    assert.deepEqual(
      schema.fields.map((field) => field.key),
      [`${PHOTOS_PROPERTY}_2`, `${PHOTO_NAMES_PROPERTY}_2`],
    );
  });
});

describe("collection layer helpers", () => {
  it("round-trips the schema and geometry through metadata", () => {
    const schema = buildSchema([{ label: "Name", type: "text" }]);
    const meta = collectionMetadata(schema, "polygon", { existing: 1 });
    assert.equal(meta[FIELD_COLLECTION_FLAG], true);
    assert.equal(meta.existing, 1);
    assert.deepEqual(meta[COLLECTION_SCHEMA_KEY], schema);
    assert.equal(meta[COLLECTION_GEOMETRY_KEY], "polygon");

    const layer = { type: "geojson", metadata: meta };
    assert.equal(isCollectionLayer(layer), true);
    assert.deepEqual(getSchema(layer), schema);
    assert.equal(getGeometryType(layer), "polygon");
  });

  it("defaults geometry to point when unset or invalid", () => {
    assert.equal(getGeometryType({ type: "geojson", metadata: {} }), "point");
    assert.equal(
      getGeometryType({ type: "geojson", metadata: { collectionGeometry: "blob" } }),
      "point",
    );
  });

  it("does not treat ordinary layers as collection layers", () => {
    assert.equal(isCollectionLayer({ type: "geojson", metadata: {} }), false);
    assert.equal(isCollectionLayer({ type: "raster", metadata: { fieldCollection: true } }), false);
  });

  it("getSchema defaults to empty for a malformed schema", () => {
    assert.deepEqual(getSchema({ type: "geojson", metadata: { collectionSchema: 42 } }), {
      fields: [],
    });
  });
});

describe("resolveTargetLayer", () => {
  it("keeps the session's current target across reopening the dialog", () => {
    assert.equal(resolveTargetLayer(["culverts", "water", "signs"], "water"), "water");
  });

  it("falls back to the first collection layer when there is no target yet", () => {
    assert.equal(resolveTargetLayer(["culverts", "water"], null), "culverts");
  });

  it("falls back to the first layer when the target was removed", () => {
    assert.equal(resolveTargetLayer(["culverts", "water"], "gone"), "culverts");
  });

  it("returns the new-layer setup step when the project has no collection layers", () => {
    assert.equal(resolveTargetLayer([], null), "");
    assert.equal(resolveTargetLayer([], ""), "");
    assert.equal(resolveTargetLayer([], "gone"), "");
  });

  it("keeps a deliberately chosen new-layer setup step even when layers exist", () => {
    // "" is the user having picked "New collection layer…"; null is a session
    // that has not chosen a target at all. Only the latter takes the fallback.
    assert.equal(resolveTargetLayer(["culverts", "water"], ""), "");
    assert.equal(resolveTargetLayer(["culverts", "water"], null), "culverts");
  });
});

describe("feature builders", () => {
  it("makes a point feature with the given coordinate and props", () => {
    const f = makePointFeature(-83.5, 35.6, { name: "Oak" });
    assert.deepEqual(f.geometry, { type: "Point", coordinates: [-83.5, 35.6] });
    assert.deepEqual(f.properties, { name: "Oak" });
  });

  it("appends immutably", () => {
    const fc = emptyFeatureCollection();
    const next = appendFeature(fc, makePointFeature(0, 0, {}));
    assert.equal(fc.features.length, 0);
    assert.equal(next.features.length, 1);
  });
});

describe("line/polygon geometry", () => {
  it("minVertices is 1/2/3 for point/line/polygon", () => {
    assert.equal(minVertices("point"), 1);
    assert.equal(minVertices("line"), 2);
    assert.equal(minVertices("polygon"), 3);
  });

  it("makeLineFeature keeps the vertex order", () => {
    const f = makeLineFeature(
      [
        [0, 0],
        [1, 1],
        [2, 0],
      ],
      { name: "Trail" },
    );
    assert.equal(f.geometry.type, "LineString");
    assert.deepEqual(f.geometry.coordinates, [
      [0, 0],
      [1, 1],
      [2, 0],
    ]);
  });

  it("makePolygonFeature closes an open ring", () => {
    const f = makePolygonFeature(
      [
        [0, 0],
        [2, 0],
        [2, 2],
      ],
      {},
    );
    assert.equal(f.geometry.type, "Polygon");
    const ring = f.geometry.coordinates[0];
    assert.deepEqual(ring[0], ring[ring.length - 1]); // closed
    assert.equal(ring.length, 4);
  });

  it("makePolygonFeature does not double-close an already-closed ring", () => {
    const ring = [
      [0, 0],
      [2, 0],
      [2, 2],
      [0, 0],
    ] as [number, number][];
    const f = makePolygonFeature(ring, {});
    assert.equal(f.geometry.coordinates[0].length, 4);
  });

  it("buildGeometryFeature throws on empty point coords", () => {
    assert.throws(() => buildGeometryFeature("point", [], {}));
  });

  it("buildGeometryFeature dispatches on geometry type", () => {
    assert.equal(buildGeometryFeature("point", [[1, 2]], {}).geometry.type, "Point");
    assert.equal(
      buildGeometryFeature(
        "line",
        [
          [0, 0],
          [1, 1],
        ],
        {},
      ).geometry.type,
      "LineString",
    );
    assert.equal(
      buildGeometryFeature(
        "polygon",
        [
          [0, 0],
          [1, 0],
          [1, 1],
        ],
        {},
      ).geometry.type,
      "Polygon",
    );
  });
});

it("selects collection layer names without invalidating on style edits", () => {
  const layer = geojsonLayer({ metadata: { fieldCollection: true } });
  const select = createCollectionLayerSelector();
  const first = select({ layers: [layer, geojsonLayer({ id: "other" })] });
  assert.deepEqual(first, [{ id: layer.id, name: layer.name }]);
  assert.equal(select({ layers: [{ ...layer, opacity: 0.2 }] })[0], first[0]);
  assert.deepEqual(select({ layers: [] }), []);
});
