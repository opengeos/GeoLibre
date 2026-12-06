import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { DOMParser } from "linkedom";
import { type CityJsonError, isCityModelFile } from "../apps/geolibre-desktop/src/lib/cityjson";
import { parseCityGml } from "../apps/geolibre-desktop/src/lib/citygml";
import { orientCityGml } from "../apps/geolibre-desktop/src/lib/citygml-crs";

before(() => {
  (globalThis as { DOMParser?: unknown }).DOMParser = DOMParser;
});

const polygon = (id: string, positions: string) =>
  `<gml:Polygon gml:id="${id}"><gml:exterior><gml:LinearRing>` +
  `<gml:posList srsDimension="3">${positions}</gml:posList>` +
  `</gml:LinearRing></gml:exterior></gml:Polygon>`;

const model = (members: string, version = "2.0", srsName = "urn:ogc:def:crs:EPSG::28992") =>
  `<?xml version="1.0"?><core:CityModel xmlns:core="http://www.opengis.net/citygml/${version}" ` +
  `xmlns:bldg="http://www.opengis.net/citygml/building/${version}" ` +
  `xmlns:gen="http://www.opengis.net/citygml/generics/${version}" ` +
  `xmlns:gml="http://www.opengis.net/gml" xmlns:xlink="http://www.w3.org/1999/xlink">` +
  `<gml:boundedBy><gml:Envelope srsName="${srsName}"/></gml:boundedBy>${members}</core:CityModel>`;

const BUILDING = `<core:cityObjectMember><bldg:Building gml:id="b">
  <gml:name>House</gml:name>
  <gen:intAttribute name="floors"><gen:value>2</gen:value></gen:intAttribute>
  <bldg:measuredHeight uom="m">5.5</bldg:measuredHeight>
  <bldg:lod2Solid><gml:Solid><gml:exterior><gml:CompositeSurface>
    <gml:surfaceMember xlink:href="#roof"/>
    <gml:surfaceMember xlink:href="#missing"/>
  </gml:CompositeSurface></gml:exterior></gml:Solid></bldg:lod2Solid>
  <bldg:boundedBy><bldg:RoofSurface><bldg:lod2MultiSurface><gml:MultiSurface><gml:surfaceMember>
    ${polygon("roof", "100 200 5 110 200 5 110 210 6 100 200 5")}
  </gml:surfaceMember></gml:MultiSurface></bldg:lod2MultiSurface></bldg:RoofSurface></bldg:boundedBy>
  <bldg:consistsOfBuildingPart><bldg:BuildingPart gml:id="part">
    <bldg:lod1MultiSurface><gml:MultiSurface><gml:surfaceMember>
      ${polygon("wall", "100 200 0 110 200 0 110 200 5 100 200 0")}
    </gml:surfaceMember></gml:MultiSurface></bldg:lod1MultiSurface>
  </bldg:BuildingPart></bldg:consistsOfBuildingPart>
</bldg:Building></core:cityObjectMember>`;

describe("parseCityGml", () => {
  it("reads objects, attributes, semantics and parts", () => {
    const read = parseCityGml(model(BUILDING));
    const [building, part] = read.objects;
    assert.equal(read.referenceSystem, "urn:ogc:def:crs:EPSG::28992");
    assert.deepEqual({ ...building.attributes }, { name: "House", floors: 2, measuredHeight: 5.5 });
    assert.deepEqual(part.parents, ["b"]);
    assert.equal(part.geometries[0].lod, "1");
    const [roof] = building.geometries[0].faces;
    assert.equal(roof.semantic, "RoofSurface");
    assert.equal(roof.rings[0].length, 3);
  });

  it("reads a linked face once and counts links that lead nowhere", () => {
    const read = parseCityGml(model(BUILDING));
    assert.equal(read.objects[0].geometries[0].faces.length, 1);
    assert.equal(read.skipped.invalidGeometries, 1);
  });

  it("rejects other documents and versions", () => {
    const code = (text: string) => {
      try {
        parseCityGml(text);
      } catch (error) {
        return (error as CityJsonError).code;
      }
      return null;
    };
    assert.equal(code("<FeatureCollection/>"), "notCityGml");
    assert.equal(code(model("", "3.0")), "gmlVersion");
  });

  it("swaps the axes of a geographic system named by URN", async () => {
    const read = await orientCityGml(
      parseCityGml(model(BUILDING, "2.0", "urn:ogc:def:crs:EPSG::4326")),
    );
    assert.deepEqual(read.objects[0].geometries[0].faces[0].rings[0][0], [200, 100, 5]);
  });

  it("is recognised by its root in a .gml or .xml file", async () => {
    const check = (name: string, text: string) => {
      const bytes = new TextEncoder().encode(text);
      return isCityModelFile(
        name,
        () => bytes.length,
        async (offset, length) => bytes.slice(offset, offset + length),
      );
    };
    assert.ok(await check("a.gml", model("")));
    assert.ok(await check("a.xml", model("")));
    assert.equal(await check("a.gml", "<wfs:FeatureCollection/>"), false);
  });
});
