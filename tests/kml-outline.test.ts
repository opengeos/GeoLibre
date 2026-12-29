import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DOMParser } from "linkedom";
import { parseKmlText } from "../apps/geolibre-desktop/src/lib/kml";
import { writeKml } from "../apps/geolibre-desktop/src/lib/kml-writer";

globalThis.DOMParser = DOMParser as unknown as typeof globalThis.DOMParser;

const RING =
  "<outerBoundaryIs><LinearRing><coordinates>0,0 1,0 1,1 0,0</coordinates></LinearRing></outerBoundaryIs>";
const POLYGON = `<Polygon>${RING}</Polygon>`;
const LINE = "<LineString><coordinates>0,0 1,1</coordinates></LineString>";
const POINT = "<Point><coordinates>0,0</coordinates></Point>";
const LINEAR_RING = "<LinearRing><coordinates>0,0 1,0 1,1 0,0</coordinates></LinearRing>";

function parse(document: string) {
  return parseKmlText(
    `<kml xmlns="http://www.opengis.net/kml/2.2"><Document>${document}</Document></kml>`,
  );
}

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

  it("keeps a standalone LinearRing visible, which KML draws as a line", () => {
    for (const geometry of [
      LINEAR_RING,
      `<MultiGeometry>${POLYGON}${LINEAR_RING}</MultiGeometry>`,
    ]) {
      assert.equal(properties("<outline>0</outline>", geometry)?.["stroke-opacity"], 1);
    }
  });

  it("hides the border of a polygon grouped with a label point", () => {
    const geometry = `<MultiGeometry>${POINT}<MultiGeometry>${POLYGON}</MultiGeometry></MultiGeometry>`;
    assert.equal(properties("<outline>0</outline>", geometry)?.["stroke-opacity"], 0);
  });

  it("keeps the shared stroke of a MultiGeometry that mixes polygons and lines", () => {
    const geometry = `<MultiGeometry>${POLYGON}${LINE}</MultiGeometry>`;
    assert.equal(properties("<outline>0</outline>", geometry)?.["stroke-opacity"], 1);
  });

  it("reads false as well as 0, for the fill too", () => {
    const style = properties("<fill>false</fill><outline>false</outline>", POLYGON);
    assert.equal(style?.["stroke-opacity"], 0);
    assert.equal(style?.["fill-opacity"], 0);
  });

  it("keeps the border of an unfilled polygon", () => {
    const style = properties("<fill>0</fill>", POLYGON);
    assert.equal(style?.["stroke-opacity"], 1);
    assert.equal(style?.["fill-opacity"], 0);
  });

  it("reads the outline through a StyleMap and an inline Style", () => {
    const style = "<PolyStyle><outline>0</outline></PolyStyle>";
    const { features } = parse(`
      <Style id="off">${style}</Style>
      <StyleMap id="linked"><Pair><key>normal</key><styleUrl>#off</styleUrl></Pair></StyleMap>
      <StyleMap id="nested"><Pair><key>normal</key><Style>${style}</Style></Pair></StyleMap>
      <Placemark><styleUrl>#linked</styleUrl>${POLYGON}</Placemark>
      <Placemark><styleUrl>#nested</styleUrl>${POLYGON}</Placemark>
      <Placemark><Style>${style}</Style>${POLYGON}</Placemark>`);
    for (const feature of features) {
      assert.deepEqual(feature.properties, { "stroke-opacity": 0 });
    }
    assert.equal(features.length, 3);
  });

  it("writes a hidden border back to KML, with or without a stroke color", () => {
    for (const line of ["", "<LineStyle><color>ff0000ff</color></LineStyle>"]) {
      const collection = parse(`<Placemark>
        <Style>${line}<PolyStyle><color>ff00ff00</color><outline>0</outline></PolyStyle></Style>
        ${POLYGON}
      </Placemark>`);
      assert.match(
        writeKml(collection, "zones"),
        /<PolyStyle><color>ff00ff00<\/color><outline>0<\/outline><\/PolyStyle>/,
      );
    }
  });
});
