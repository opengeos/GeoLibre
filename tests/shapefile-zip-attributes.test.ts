import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { zipSync, strToU8 } from "fflate";
import type { FeatureCollection } from "geojson";

// shapefile-zip statically pulls in shpjs, whose bundle reads the browser
// `self` global at module-eval time; shim it before the dynamic import.
(globalThis as { self?: unknown }).self ??= globalThis;

let loadShapefileZip: (data: Uint8Array) => Promise<FeatureCollection>;
let writeShapefile: (geojson: FeatureCollection) => { shp: Uint8Array; shx: Uint8Array };

const originalTimeZone = process.env.TZ;

before(async () => {
  ({ loadShapefileZip } = await import("../apps/geolibre-desktop/src/lib/file-io/shapefile-zip"));
  ({ writeShapefile } = await import("../apps/geolibre-desktop/src/lib/shapefile-writer"));
  // Local midnight is still the day before in UTC here.
  process.env.TZ = "Europe/Berlin";
});

after(() => {
  if (originalTimeZone === undefined) delete process.env.TZ;
  else process.env.TZ = originalTimeZone;
});

/** A `.dbf` of `[name, type, width]` fields, with each cell given as its raw text. */
function dbf(fields: [string, string, number][], rows: string[][]): Uint8Array {
  const headerLength = 32 + 32 * fields.length + 1;
  const recordLength = 1 + fields.reduce((sum, [, , width]) => sum + width, 0);
  const bytes = new Uint8Array(headerLength + recordLength * rows.length + 1);
  const view = new DataView(bytes.buffer);
  bytes[0] = 3;
  view.setUint32(4, rows.length, true);
  view.setUint16(8, headerLength, true);
  view.setUint16(10, recordLength, true);
  fields.forEach(([name, type, width], index) => {
    bytes.set(strToU8(name), 32 + 32 * index);
    bytes.set(strToU8(type), 32 + 32 * index + 11);
    bytes[32 + 32 * index + 16] = width;
  });
  bytes[headerLength - 1] = 0x0d;
  const records = rows.map(
    (cells) => " " + cells.map((cell, index) => cell.padStart(fields[index][2])).join(""),
  );
  bytes.set(strToU8(records.join("") + "\x1a"), headerLength);
  return bytes;
}

describe("loadShapefileZip attributes", () => {
  it("keeps empty cells null and dates on their own day", async () => {
    const { shp, shx } = writeShapefile({
      type: "FeatureCollection",
      features: [0, 1, 2].map((x) => ({
        type: "Feature",
        properties: {},
        geometry: { type: "Point", coordinates: [x, 0] },
      })),
    });
    const zip = zipSync({
      "wells.shp": shp,
      "wells.shx": shx,
      "wells.cpg": strToU8("UTF-8"),
      "wells.dbf": dbf(
        [
          ["name", "C", 5],
          ["2020", "N", 6],
          ["geprüft", "D", 8],
          ["active", "L", 1],
        ],
        [
          ["Elm", "0", "20240131", "T"],
          // Empty cells as GDAL and QGIS write them, then as plain blanks.
          ["Oak", "******", "00000000", "?"],
          ["Ash", "", "", ""],
        ],
      ),
    });

    const { features } = await loadShapefileZip(zip);
    assert.deepEqual(
      features.map((feature) => feature.properties),
      [
        { name: "Elm", "2020": 0, geprüft: "2024-01-31", active: true },
        { name: "Oak", "2020": null, geprüft: null, active: null },
        { name: "Ash", "2020": null, geprüft: null, active: null },
      ],
    );
  });
});
