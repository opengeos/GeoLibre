import assert from "node:assert/strict";
import { test } from "node:test";
import { spreadsheetSafeText } from "../apps/geolibre-desktop/src/lib/csv";
import { parseDelimitedTextLayer } from "../apps/geolibre-desktop/src/lib/delimited-text";
import { geojsonToCsv } from "../apps/geolibre-desktop/src/lib/vector-csv";

test("point exports carry longitude and latitude, preserving colliding attributes", () => {
  assert.equal(
    geojsonToCsv({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "site-1",
          properties: { feature_id: "original", longitude: "old", longitude_2: 9, site: 'A, "B"' },
          geometry: { type: "Point", coordinates: [-84.5, 35.9, 100] },
        },
      ],
    }),
    'feature_id_2,feature_id,longitude,longitude_2,site,longitude_3,latitude\nsite-1,original,old,9,"A, ""B""",-84.5,35.9',
  );
});

test("mixed geometry and missing geometries leave coordinates empty without dropping rows", () => {
  assert.equal(
    geojsonToCsv({
      type: "FeatureCollection",
      features: [
        { type: "Feature", properties: null, geometry: { type: "Point", coordinates: [0, 0] } },
        { type: "Feature", properties: {}, geometry: null },
        {
          type: "Feature",
          properties: {},
          geometry: {
            type: "LineString",
            coordinates: [
              [1, 2],
              [3, 4],
            ],
          },
        },
      ],
    }),
    "feature_id,longitude,latitude\n0,0,0\n1,,\n2,,",
  );
});

test("non-point and empty exports keep attribute-only columns", () => {
  assert.equal(geojsonToCsv({ type: "FeatureCollection", features: [] }), "feature_id");
  assert.equal(
    geojsonToCsv({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { name: "line" },
          geometry: {
            type: "LineString",
            coordinates: [
              [1, 2],
              [3, 4],
            ],
          },
        },
      ],
    }),
    "feature_id,name\n0,line",
  );
});

test("escapes spreadsheet formulas in text and headers while retaining numeric coordinates", () => {
  assert.equal(
    geojsonToCsv({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "=1+1",
          properties: { "@column": "+SUM(1)", note: "-text", amount: -3 },
          geometry: { type: "Point", coordinates: [-84, -35] },
        },
      ],
    }),
    "feature_id,'@column,note,amount,longitude,latitude\n'=1+1,'+SUM(1),'-text,-3,-84,-35",
  );
});

test("signed numbers held as text stay numbers, so an exported CSV imports again", () => {
  const options = { delimiter: ",", latitudeField: "latitude", longitudeField: "longitude" };
  const imported = parseDelimitedTextLayer(
    "city,latitude,longitude,elevation\nNew York,40.71,-74.01,10\nSantiago,-33.45,-70.66,+570",
    options,
  );
  const csv = geojsonToCsv(imported.data);
  assert.equal(
    csv,
    "feature_id,city,latitude,longitude,elevation,longitude_2,latitude_2\n" +
      "0,New York,40.71,-74.01,10,-74.01,40.71\n" +
      "1,Santiago,-33.45,-70.66,+570,-70.66,-33.45",
  );
  const again = parseDelimitedTextLayer(csv, options);
  assert.equal(again.skippedRows, 0);
  assert.deepEqual(
    again.data.features.map((feature) => feature.geometry),
    imported.data.features.map((feature) => feature.geometry),
  );
});

test("only a whole signed number is exempt from the formula guard", () => {
  for (const number of [
    "-3",
    "+1",
    "-.5",
    "-,5",
    "-74,01",
    "-1,234.5",
    "-1.234,5",
    "-1,234,567",
    "-1.234.567",
    "-1e-7",
    "+1.5E+3",
  ]) {
    assert.equal(spreadsheetSafeText(number), number);
  }
  for (const text of [
    "-1+1",
    "-1-SUM(A1)",
    "-A1",
    "+1 cmd",
    "-",
    "-.",
    "-1.",
    "-1,",
    "+1..2",
    "-1,,",
    "-1.2.3",
    "-1,2,3",
    "-1,234,56",
    "-1.23,4",
    "-1,e1",
    "-1e",
    "-1\n",
    "=1",
    "@1",
    "\t-1",
  ]) {
    assert.equal(spreadsheetSafeText(text), `'${text}`);
  }
});

test("missing attributes that match Object prototype names stay empty", () => {
  assert.equal(
    geojsonToCsv({
      type: "FeatureCollection",
      features: [
        { type: "Feature", properties: { constructor: "builder", toString: "A" }, geometry: null },
        { type: "Feature", properties: {}, geometry: null },
        { type: "Feature", properties: null, geometry: null },
      ],
    }),
    "feature_id,constructor,toString\n0,builder,A\n1,,\n2,,",
  );
});
