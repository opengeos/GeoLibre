import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DOMParser } from "linkedom";
import { parseKmlText } from "../apps/geolibre-desktop/src/lib/kml";

globalThis.DOMParser = DOMParser as unknown as typeof globalThis.DOMParser;

const RING =
  "<outerBoundaryIs><LinearRing><coordinates>0,0 1,0 1,1 0,0</coordinates></LinearRing></outerBoundaryIs>";
const POLYGON = `<Polygon>${RING}</Polygon>`;
const LINE = "<LineString><coordinates>0,0 1,1</coordinates></LineString>";

function properties(outline: string, geometry: string) {
  const { features } = parseKmlText(`<kml xmlns="http://www.opengis.net/kml/2.2"><Document>
    <Style id="zone">
      <LineStyle><color>ff0000ff</color><width>3</width></LineStyle>
      <PolyStyle><color>7f00ff00</color>${outline}</PolyStyle>
    </Style>
    <Placemark><styleUrl>#zone</styleUrl>${geometry}</Placemark>
  </Document></kml>`);
  return features[0].properties;
}

describe("KML PolyStyle outline", () => {
  it("hides the border of a polygon with <outline>0</outline>", () => {
    for (const geometry of [POLYGON, `<MultiGeometry>${POLYGON}${POLYGON}</MultiGeometry>`]) {
      assert.deepEqual(properties("<outline>0</outline>", geometry), {
        stroke: "#ff0000",
        "stroke-opacity": 0,
        "stroke-width": 3,
        fill: "#00ff00",
        "fill-opacity": 0.5,
      });
    }
  });

  it("keeps the border by default and with <outline>1</outline>", () => {
    for (const outline of ["", "<outline>1</outline>"]) {
      assert.equal(properties(outline, POLYGON)?.["stroke-opacity"], 1);
    }
  });

  it("keeps a line that shares the style visible", () => {
    const line = properties("<outline>0</outline>", LINE);
    assert.equal(line?.["stroke-opacity"], 1);
    assert.equal("noOutline" in (line ?? {}), false);
  });
});
