import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { DOMParser } from "linkedom";
import { type CityJsonError, isCityModelFile } from "../apps/geolibre-desktop/src/lib/cityjson";
import { parseCityGml } from "../apps/geolibre-desktop/src/lib/citygml";
import { cityJsonSurfaces } from "../apps/geolibre-desktop/src/lib/cityjson-surfaces";
import { cityJsonEpsgCode } from "../apps/geolibre-desktop/src/lib/cityjson-crs";
import { orientCityGml } from "../apps/geolibre-desktop/src/lib/citygml-crs";
import { buildCityJsonLayers } from "../apps/geolibre-desktop/src/components/layout/add-data/cityjson-add";
import type { TFunction } from "i18next";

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
  <gml:boundedBy><gml:Envelope><gml:lowerCorner>0 0 0</gml:lowerCorner></gml:Envelope></gml:boundedBy>
  <bldg:boundedBy><bldg:RoofSurface>
    <gml:boundedBy><gml:Envelope><gml:lowerCorner>0 0 0</gml:lowerCorner></gml:Envelope></gml:boundedBy>
    <bldg:lod2MultiSurface><gml:MultiSurface><gml:surfaceMember>
    ${polygon("roof", "100 200 5 110 200 5 110 210 6 100 200 5")}
  </gml:surfaceMember></gml:MultiSurface></bldg:lod2MultiSurface></bldg:RoofSurface></bldg:boundedBy>
  <bldg:consistsOfBuildingPart><bldg:BuildingPart gml:id="part">
    <bldg:lod1MultiSurface><gml:MultiSurface><gml:surfaceMember>
      ${polygon("wall", "100 200 0 110 200 0 110 200 5 100 200 0")}
    </gml:surfaceMember></gml:MultiSurface></bldg:lod1MultiSurface>
  </bldg:BuildingPart></bldg:consistsOfBuildingPart>
</bldg:Building></core:cityObjectMember>`;

describe("parseCityGml with CityGML 3.0", () => {
  const read = () =>
    parseCityGml(
      model(
        `<core:cityObjectMember><bldg:Building gml:id="b">` +
          `<core:genericAttribute><gen:IntAttribute><gen:name>floors</gen:name>` +
          `<gen:value>2</gen:value></gen:IntAttribute></core:genericAttribute>` +
          `<core:boundary><bldg:WallSurface><con:fillingSurface xmlns:con="c"><con:WindowSurface>` +
          `<core:lod3MultiSurface><gml:MultiSurface><gml:surfaceMember>` +
          `${polygon("window", "0 0 0 1 0 0 1 0 1 0 0 0")}` +
          `</gml:surfaceMember></gml:MultiSurface></core:lod3MultiSurface>` +
          `</con:WindowSurface></con:fillingSurface></bldg:WallSurface></core:boundary>` +
          `<bldg:buildingRoom><bldg:BuildingRoom gml:id="room"/></bldg:buildingRoom>` +
          `</bldg:Building></core:cityObjectMember>`,
        "3.0",
      ),
    );

  it("reads wrapped generic attributes, openings and rooms", () => {
    const [building, room] = read().objects;
    assert.equal(building.attributes.floors, 2);
    assert.equal(building.geometries[0].faces[0].semantic, "WindowSurface");
    assert.deepEqual(room.parents, ["b"]);
  });

  it("knows the German names of ETRS89 / UTM", () => {
    assert.equal(cityJsonEpsgCode("urn:adv:crs:ETRS89_UTM32*DE_DHHN92_NH"), 25832);
  });
});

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

  it("gives every object an id of its own", () => {
    const named = (id: string) =>
      `<core:cityObjectMember><bldg:Building gml:id="${id}"><bldg:lod1MultiSurface><gml:MultiSurface>` +
      `<gml:surfaceMember>${polygon(`p-${id}`, "0 0 0 1 0 0 1 1 0 0 0 0")}</gml:surfaceMember>` +
      `</gml:MultiSurface></bldg:lod1MultiSurface></bldg:Building></core:cityObjectMember>`;
    const unnamed = named("x").replace(' gml:id="x"', "");
    const ids = parseCityGml(
      model(unnamed + named("object-1") + named("object-1") + unnamed),
    ).objects.map((object) => object.id);
    assert.equal(new Set(ids).size, 4);
    // An authored id is kept; a generated one never takes an id the file uses.
    assert.deepEqual(ids, ["object-2", "object-1", "object-1#2", "object-3"]);
  });

  it("reads a part written as a link where it is defined, and counts one that is missing", () => {
    const part = (id: string) =>
      `<bldg:BuildingPart gml:id="${id}"><bldg:lod1MultiSurface><gml:MultiSurface><gml:surfaceMember>` +
      `${polygon(`p-${id}`, "0 0 0 1 0 0 1 1 0 0 0 0")}</gml:surfaceMember></gml:MultiSurface>` +
      `</bldg:lod1MultiSurface></bldg:BuildingPart>`;
    const building = (id: string, inside: string) =>
      `<core:cityObjectMember><bldg:Building gml:id="${id}">${inside}</bldg:Building></core:cityObjectMember>`;
    const link = (id: string) => `<bldg:consistsOfBuildingPart xlink:href="#${id}"/>`;
    const read = parseCityGml(
      model(
        // "listed" is a member of its own, so the link adds nothing to it.
        `<core:cityObjectMember>${part("listed")}</core:cityObjectMember>` +
          building("a", link("listed")) +
          building("b", link("nowhere")) +
          // "hidden" sits where objects aren't read, so the link reads it.
          building("c", link("hidden")) +
          building("d", `<core:generalizesTo>${part("hidden")}</core:generalizesTo>`),
      ),
    );
    const byId = new Map(read.objects.map((object) => [object.id, object]));
    assert.equal(read.objects.filter((object) => object.id === "listed").length, 1);
    assert.deepEqual(byId.get("hidden")?.parents, ["c"]);
    assert.equal(byId.get("hidden")?.geometries[0].faces.length, 1);
    assert.equal(read.skipped.invalidObjects, 1);
  });

  it("reads a part reached inline and by a link as one object", () => {
    const part = (id: string, inside = "") =>
      `<bldg:BuildingPart gml:id="${id}"><bldg:lod1MultiSurface><gml:MultiSurface><gml:surfaceMember>` +
      `${polygon(`p-${id}`, "0 0 0 1 0 0 1 1 0 0 0 0")}</gml:surfaceMember></gml:MultiSurface></bldg:lod1MultiSurface>` +
      `${inside}</bldg:BuildingPart>`;
    const building = (id: string, inside: string) =>
      `<core:cityObjectMember><bldg:Building gml:id="${id}">${inside}</bldg:Building></core:cityObjectMember>`;
    const link = (id: string) => `<bldg:consistsOfBuildingPart xlink:href="#${id}"/>`;
    const read = parseCityGml(
      model(
        // "c" is linked first, then read again inside "b", which is linked next.
        building("x", link("c")) +
          building("y", link("b")) +
          building(
            "z",
            `<core:generalizesTo>${part("b", `<bldg:consistsOfBuildingPart>${part("c")}</bldg:consistsOfBuildingPart>`)}</core:generalizesTo>`,
          ),
      ),
    );
    const ids = read.objects.map((object) => object.id);
    assert.equal(ids.filter((id) => id.startsWith("c")).length, 1);
    assert.deepEqual(read.objects.find((object) => object.id === "c")!.parents.sort(), ["b", "x"]);

    // Written inside a property that is read, then linked from another object.
    const inline = parseCityGml(
      model(
        building("w", `<bldg:consistsOfBuildingPart>${part("d")}</bldg:consistsOfBuildingPart>`) +
          building("v", link("d")),
      ),
    );
    assert.equal(inline.objects.filter((object) => object.id.startsWith("d")).length, 1);
    assert.deepEqual(inline.objects.find((object) => object.id === "d")!.parents.sort(), [
      "v",
      "w",
    ]);
  });

  it("finds a coordinate system among very many members", () => {
    const members = "<core:cityObjectMember/>".repeat(150_000);
    const text = model(members)
      .replace(/<gml:boundedBy>.*?<\/gml:boundedBy>/, "")
      .replace(
        "<core:cityObjectMember/>",
        `<core:cityObjectMember><bldg:Building gml:id="a" srsName="urn:ogc:def:crs:EPSG::28992"/></core:cityObjectMember>`,
      );
    assert.equal(parseCityGml(text).referenceSystem, "urn:ogc:def:crs:EPSG::28992");
  });

  it("keeps the file's axis order for its own coordinate system, and reads another as written", async () => {
    const t = ((key: string) => key) as unknown as TFunction;
    const building = (name: string) =>
      model(
        `<core:cityObjectMember><bldg:Building gml:id="a"><bldg:lod1MultiSurface><gml:MultiSurface>` +
          `<gml:surfaceMember>${polygon("p", "52 4.9 3 52 4.901 3 52.001 4.901 3 52 4.9 3")}</gml:surfaceMember>` +
          `</gml:MultiSurface></bldg:lod1MultiSurface></bldg:Building></core:cityObjectMember>`,
        "2.0",
        name,
      );
    const first = async (srsName: string, crs: string) => {
      const { layers } = await buildCityJsonLayers(
        parseCityGml(building(srsName)),
        { path: "a.gml", name: "a", t },
        { display: "footprints", crs },
      );
      let position: unknown = (layers[0].geojson!.features[0].geometry as { coordinates: unknown })
        .coordinates;
      while (Array.isArray(position) && Array.isArray(position[0])) position = position[0];
      return (position as number[]).slice(0, 2).map((value) => Math.round(value * 10) / 10);
    };
    const own = "urn:ogc:def:crs:EPSG::4326";
    // Latitude first by the file's name, whether or not its own code is typed.
    assert.deepEqual(await first(own, ""), [4.9, 52]);
    assert.deepEqual(await first(own, "EPSG:4326"), [4.9, 52]);
    // A file that names none takes the system entered, as written.
    assert.deepEqual(await first("", "EPSG:4326"), [52, 4.9]);
    // CRS84 is longitude first: its own order and the one as written agree.
    assert.deepEqual(await first("urn:ogc:def:crs:OGC:1.3:CRS84", "EPSG:4326"), [52, 4.9]);
    // CRS84 entered for a file in EPSG:4326 is not that system: read as written.
    assert.deepEqual(await first(own, "urn:ogc:def:crs:OGC:1.3:CRS84"), [52, 4.9]);
  });

  it("reads a group's members written inside a Role, inline or as a link", () => {
    const member = (id: string) =>
      `<bldg:Building gml:id="${id}"><bldg:lod1MultiSurface><gml:MultiSurface><gml:surfaceMember>` +
      `${polygon(`p-${id}`, "0 0 0 1 0 0 1 1 0 0 0 0")}</gml:surfaceMember></gml:MultiSurface>` +
      `</bldg:lod1MultiSurface></bldg:Building>`;
    const read = parseCityGml(
      model(
        `<core:cityObjectMember><bldg:Building gml:id="g">` +
          // The wrapper holds the member inline, after the role's name.
          `<bldg:groupMember><bldg:Role><bldg:role>block</bldg:role>` +
          `<bldg:groupMember>${member("inline")}</bldg:groupMember></bldg:Role></bldg:groupMember>` +
          // Or links to it.
          `<bldg:groupMember><bldg:Role><bldg:groupMember xlink:href="#linked"/></bldg:Role></bldg:groupMember>` +
          // A member directly in the Role is read too.
          `<bldg:groupMember><bldg:Role>${member("direct")}</bldg:Role></bldg:groupMember>` +
          `</bldg:Building></core:cityObjectMember>` +
          `<core:cityObjectMember>${member("linked")}</core:cityObjectMember>`,
        "3.0",
      ),
    );
    const byId = new Map(read.objects.map((object) => [object.id, object]));
    for (const id of ["inline", "linked", "direct"]) {
      assert.ok(byId.get(id)?.parents.includes("g"), id);
      assert.equal(byId.get(id)?.geometries[0].faces.length, 1, id);
    }
    // No wrapper becomes an object of its own.
    assert.deepEqual(
      read.objects.map((object) => object.type).filter((type) => type !== "Building"),
      [],
    );
    assert.equal(byId.get("g")?.geometries.length ?? 0, 0);
  });

  it("counts an implicit geometry nested in a prototype as not drawn", () => {
    const inner =
      `<core:ImplicitGeometry><core:referencePoint><gml:Point><gml:pos>0 0 0</gml:pos></gml:Point>` +
      `</core:referencePoint></core:ImplicitGeometry>`;
    const read = parseCityGml(
      model(
        `<core:cityObjectMember><bldg:Building gml:id="b"><bldg:lod3ImplicitRepresentation>` +
          `<core:ImplicitGeometry><core:relativeGMLGeometry><gml:MultiSurface><gml:surfaceMember>` +
          `${polygon("leaf", "0 0 0 1 0 0 0 0 1 0 0 0")}</gml:surfaceMember>` +
          `<bldg:lod3ImplicitRepresentation>${inner}</bldg:lod3ImplicitRepresentation>` +
          `</gml:MultiSurface></core:relativeGMLGeometry><core:referencePoint><gml:Point>` +
          `<gml:pos>1 1 1</gml:pos></gml:Point></core:referencePoint></core:ImplicitGeometry>` +
          `</bldg:lod3ImplicitRepresentation></bldg:Building></core:cityObjectMember>`,
      ),
    );
    assert.equal(read.objects[0].geometries[0].faces.length, 1);
    assert.equal(read.skipped.instances, 1);
  });

  it("leaves out a polygon that only has holes", () => {
    const hole =
      `<core:cityObjectMember><bldg:Building gml:id="h"><bldg:lod1MultiSurface><gml:MultiSurface>` +
      `<gml:surfaceMember><gml:Polygon><gml:interior><gml:LinearRing>` +
      `<gml:posList srsDimension="3">0 0 0 1 0 0 1 1 0 0 0 0</gml:posList>` +
      `</gml:LinearRing></gml:interior></gml:Polygon></gml:surfaceMember>` +
      `</gml:MultiSurface></bldg:lod1MultiSurface></bldg:Building></core:cityObjectMember>`;
    const read = parseCityGml(model(hole));
    assert.equal(read.objects[0].geometries.length, 0);
    assert.equal(read.skipped.invalidGeometries, 1);
  });

  it("reads a document that starts with whitespace", () => {
    // Browsers refuse anything before the XML declaration; linkedom doesn't.
    const lenient = (globalThis as { DOMParser?: unknown }).DOMParser;
    (globalThis as { DOMParser?: unknown }).DOMParser = class {
      parseFromString(text: string, type: string) {
        if (!text.startsWith("<")) throw new Error("text before the XML declaration");
        return new (lenient as typeof DOMParser)().parseFromString(text, type as "text/xml");
      }
    };
    try {
      assert.equal(parseCityGml(`\n  ${model(BUILDING)}`).objects.length, 2);
      assert.equal(parseCityGml(`\uFEFF\n${model(BUILDING)}`).objects.length, 2);
    } finally {
      (globalThis as { DOMParser?: unknown }).DOMParser = lenient;
    }
  });

  it("places implicit geometries, from a prototype written once", () => {
    const tree = (id: string, shape: string, x: number) =>
      `<core:cityObjectMember><veg:SolitaryVegetationObject xmlns:veg="v" gml:id="${id}">` +
      `<veg:lod3ImplicitRepresentation><core:ImplicitGeometry>` +
      `<core:transformationMatrix>2 0 0 0 0 2 0 0 0 0 2 0 0 0 0 1</core:transformationMatrix>` +
      `${shape}<core:referencePoint><gml:Point><gml:pos>${x} 20 3</gml:pos></gml:Point>` +
      `</core:referencePoint></core:ImplicitGeometry></veg:lod3ImplicitRepresentation>` +
      `</veg:SolitaryVegetationObject></core:cityObjectMember>`;
    const written =
      `<core:relativeGMLGeometry><gml:MultiSurface gml:id="shape"><gml:surfaceMember>` +
      `${polygon("leaf", "0 0 0 1 0 0 0 0 1 0 0 0")}` +
      `</gml:surfaceMember></gml:MultiSurface></core:relativeGMLGeometry>`;
    const read = parseCityGml(
      model(
        tree("a", '<core:relativeGMLGeometry xlink:href="#shape"/>', 10) +
          tree("b", written, 50) +
          tree("c", '<core:relativeGMLGeometry xlink:href="#gone"/>', 90),
      ),
    );
    assert.deepEqual(read.objects[0].geometries[0].faces[0].rings[0], [
      [10, 20, 3],
      [12, 20, 3],
      [10, 20, 5],
    ]);
    assert.equal(read.objects[1].geometries[0].lod, "3");
    assert.equal(read.skipped.instances, 1);
  });

  it("colors faces from the materials of the first theme", () => {
    const material = (theme: string, color: string, target: string) =>
      `<app:appearanceMember xmlns:app="a"><app:Appearance><app:theme>${theme}</app:theme>` +
      `<app:surfaceDataMember><app:X3DMaterial><app:diffuseColor>${color}</app:diffuseColor>` +
      `<app:transparency>0.5</app:transparency><app:target>#${target}</app:target>` +
      `</app:X3DMaterial></app:surfaceDataMember></app:Appearance></app:appearanceMember>`;
    const read = parseCityGml(
      model(BUILDING + material("summer", "1 0 0", "roof") + material("winter", "0 0 1", "wall")),
    );
    assert.deepEqual(read.objects[0].geometries[0].faces[0].color, [255, 0, 0, 128]);
    assert.equal(read.objects[1].geometries[0].faces[0].color, null);
  });

  it("draws the theme asked for and lists the themes that draw", () => {
    const appearance = (theme: string, data: string) =>
      `<app:appearanceMember xmlns:app="a"><app:Appearance><app:theme>${theme}</app:theme>` +
      `<app:surfaceDataMember>${data}</app:surfaceDataMember></app:Appearance></app:appearanceMember>`;
    const material = (theme: string, color: string, target: string) =>
      appearance(
        theme,
        `<app:X3DMaterial><app:diffuseColor>${color}</app:diffuseColor>` +
          `<app:target>#${target}</app:target></app:X3DMaterial>`,
      );
    const looks = (text: string, object = 0) =>
      parseCityGml(text).objects[object].geometries[0].faces[0].looks?.map((look) => look.color);
    const text = model(
      BUILDING + material("summer", "1 0 0", "roof") + material("winter", "0 0 1", "wall"),
    );
    const read = parseCityGml(text);
    assert.deepEqual(read.themes, ["summer", "winter"]);
    // The default look is the file's first theme; each face keeps its look under every theme.
    assert.deepEqual(read.objects[0].geometries[0].faces[0].color, [255, 0, 0, 255]);
    assert.deepEqual(looks(text), [[255, 0, 0, 255], null]);
    assert.deepEqual(looks(text, 1), [null, [0, 0, 255, 255]]);
    // A theme written without a name is a choice of its own.
    const unnamed = model(
      BUILDING + material("", "1 0 0", "roof") + material("winter", "0 0 1", "wall"),
    );
    assert.deepEqual(parseCityGml(unnamed).themes, ["", "winter"]);
    assert.deepEqual(looks(unnamed), [[255, 0, 0, 255], null]);
    // A theme that draws nothing is no choice, and the default skips it.
    const lost = material("lost", "0 0 1", "nowhere");
    assert.equal(
      parseCityGml(model(BUILDING + material("summer", "1 0 0", "roof") + lost)).themes,
      undefined,
    );
    const skipped = parseCityGml(model(BUILDING + lost + material("summer", "1 0 0", "roof")));
    assert.deepEqual(skipped.objects[0].geometries[0].faces[0].color, [255, 0, 0, 255]);
  });

  it("draws the surfaces under the theme asked for, without reading the file again", () => {
    const material = (theme: string, color: string, target: string) =>
      `<app:appearanceMember xmlns:app="a"><app:Appearance><app:theme>${theme}</app:theme>` +
      `<app:surfaceDataMember><app:X3DMaterial><app:diffuseColor>${color}</app:diffuseColor>` +
      `<app:target>#${target}</app:target></app:X3DMaterial></app:surfaceDataMember>` +
      `</app:Appearance></app:appearanceMember>`;
    const read = parseCityGml(
      model(BUILDING + material("summer", "1 0 0", "roof") + material("winter", "0 0 1", "wall")),
    );
    const drawn = (theme?: string) =>
      Object.values(cityJsonSurfaces(read, undefined, true, undefined, theme))
        .flatMap((collection) => collection.features)
        .flatMap((feature) => (feature.geometry as { faceColors?: unknown[] }).faceColors ?? [])
        .filter(Boolean);
    assert.deepEqual(drawn(), [[255, 0, 0, 255]]);
    assert.deepEqual(drawn("summer"), [[255, 0, 0, 255]]);
    assert.deepEqual(drawn("winter"), [[0, 0, 255, 255]]);
    // A theme the model doesn't list draws the default look.
    assert.deepEqual(drawn("none"), [[255, 0, 0, 255]]);
  });

  it("gives a linked face the color of the geometry that links it under each theme", () => {
    const appearance = (theme: string, color: string) =>
      `<app:appearanceMember xmlns:app="a"><app:Appearance><app:theme>${theme}</app:theme>` +
      `<app:surfaceDataMember><app:X3DMaterial><app:diffuseColor>${color}</app:diffuseColor>` +
      `<app:target>#red</app:target></app:X3DMaterial></app:surfaceDataMember></app:Appearance>` +
      `</app:appearanceMember>`;
    const read = parseCityGml(
      model(
        `<core:cityObjectMember><bldg:Building gml:id="b"><bldg:lod2MultiSurface>` +
          `<gml:MultiSurface gml:id="red"><gml:surfaceMember xlink:href="#poly"/></gml:MultiSurface>` +
          `</bldg:lod2MultiSurface></bldg:Building></core:cityObjectMember>` +
          `<core:cityObjectMember><bldg:Building gml:id="c"><bldg:lod1MultiSurface><gml:MultiSurface>` +
          `<gml:surfaceMember>${polygon("poly", "0 0 0 1 0 0 1 1 0 0 0 0")}</gml:surfaceMember>` +
          `</gml:MultiSurface></bldg:lod1MultiSurface></bldg:Building></core:cityObjectMember>` +
          appearance("summer", "1 0 0") +
          appearance("winter", "0 0 1"),
      ),
    );
    const linked = read.objects.find((object) => object.id === "b")!.geometries[0].faces[0];
    assert.deepEqual(
      linked.looks?.map((look) => look.color),
      [
        [255, 0, 0, 255],
        [0, 0, 255, 255],
      ],
    );
  });

  it("keeps the surface of an implicit geometry, a linked reference point and a missing matrix", () => {
    const shape =
      `<core:relativeGMLGeometry><gml:MultiSurface><gml:surfaceMember>` +
      `${polygon("leaf", "0 0 0 1 0 0 0 0 1 0 0 0")}</gml:surfaceMember></gml:MultiSurface>` +
      `</core:relativeGMLGeometry>`;
    const read = parseCityGml(
      model(
        `<core:cityObjectMember><bldg:Building gml:id="b"><bldg:boundedBy><bldg:WallSurface>` +
          `<bldg:lod3ImplicitRepresentation><core:ImplicitGeometry>${shape}` +
          `<core:referencePoint xlink:href="#anchor"/></core:ImplicitGeometry>` +
          `</bldg:lod3ImplicitRepresentation></bldg:WallSurface></bldg:boundedBy></bldg:Building>` +
          `</core:cityObjectMember>` +
          `<gml:Point gml:id="anchor"><gml:pos>10 20 3</gml:pos></gml:Point>`,
      ),
    );
    const face = read.objects[0].geometries[0].faces[0];
    assert.equal(face.semantic, "WallSurface");
    assert.deepEqual(face.rings[0][0], [10, 20, 3]);
    assert.equal(read.skipped.instances, 0);
  });

  it("gives a linked face the color of the geometry that links it", () => {
    const read = parseCityGml(
      model(
        `<core:cityObjectMember><bldg:Building gml:id="b"><bldg:lod2MultiSurface>` +
          `<gml:MultiSurface gml:id="red"><gml:surfaceMember xlink:href="#poly"/></gml:MultiSurface>` +
          `</bldg:lod2MultiSurface></bldg:Building></core:cityObjectMember>` +
          `<core:cityObjectMember><bldg:Building gml:id="c"><bldg:lod1MultiSurface><gml:MultiSurface>` +
          `<gml:surfaceMember>${polygon("poly", "0 0 0 1 0 0 1 1 0 0 0 0")}</gml:surfaceMember>` +
          `</gml:MultiSurface></bldg:lod1MultiSurface></bldg:Building></core:cityObjectMember>` +
          `<app:appearanceMember xmlns:app="http://www.opengis.net/citygml/appearance/2.0"><app:Appearance>` +
          `<app:surfaceDataMember><app:X3DMaterial><app:diffuseColor>1 0 0</app:diffuseColor>` +
          `<app:target>#red</app:target></app:X3DMaterial></app:surfaceDataMember></app:Appearance>` +
          `</app:appearanceMember>`,
      ),
    );
    const linked = read.objects.find((object) => object.id === "b")!.geometries[0].faces[0];
    assert.deepEqual(linked.color, [255, 0, 0, 255]);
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
    assert.equal(code(model("", "4.0")), "gmlVersion");
  });

  it("swaps the axes of a geographic system named by URN", async () => {
    const read = await orientCityGml(
      parseCityGml(model(BUILDING, "2.0", "urn:ogc:def:crs:EPSG::4326")),
    );
    assert.deepEqual(read.objects[0].geometries[0].faces[0].rings[0][0], [200, 100, 5]);
  });

  it("keeps the order of longitude/latitude systems that carry a height", async () => {
    for (const name of [
      "urn:ogc:def:crs:OGC:1.3:CRS84h",
      "http://www.opengis.net/def/crs/OGC/0/CRS84h",
    ]) {
      const read = await orientCityGml(parseCityGml(model(BUILDING, "2.0", name)));
      assert.deepEqual(read.objects[0].geometries[0].faces[0].rings[0][0], [100, 200, 5], name);
    }
  });

  it("reads a ring in the dimension it declares", () => {
    const square = (id: string) =>
      `<gml:Polygon gml:id="${id}"><gml:exterior><gml:LinearRing srsDimension="2">` +
      `<gml:posList>0 0 1 0 1 1 0 0</gml:posList></gml:LinearRing></gml:exterior></gml:Polygon>`;
    const member =
      `<core:cityObjectMember><bldg:Building gml:id="a"><bldg:lod1MultiSurface><gml:MultiSurface>` +
      `<gml:surfaceMember>${square("s")}</gml:surfaceMember></gml:MultiSurface></bldg:lod1MultiSurface>` +
      `</bldg:Building></core:cityObjectMember>`;
    const faces = parseCityGml(model(member)).objects[0].geometries[0].faces;
    assert.deepEqual(faces[0].rings[0], [
      [0, 0, 0],
      [1, 0, 0],
      [1, 1, 0],
    ]);
  });

  it("counts a face that lost a hole, and keeps the face", () => {
    const ring = (kind: string, positions: string) =>
      `<gml:${kind}><gml:LinearRing><gml:posList srsDimension="3">${positions}</gml:posList>` +
      `</gml:LinearRing></gml:${kind}>`;
    const member =
      `<core:cityObjectMember><bldg:Building gml:id="a"><bldg:lod1MultiSurface><gml:MultiSurface>` +
      `<gml:surfaceMember><gml:Polygon>${ring("exterior", "0 0 0 4 0 0 4 4 0 0 0 0")}` +
      `${ring("interior", "1 1 0 1 1 0")}</gml:Polygon></gml:surfaceMember>` +
      `</gml:MultiSurface></bldg:lod1MultiSurface></bldg:Building></core:cityObjectMember>`;
    const read = parseCityGml(model(member));
    assert.equal(read.objects[0].geometries[0].faces[0].rings.length, 1);
    assert.equal(read.skipped.invalidGeometries, 1);
  });

  it("follows links to lines and points, and to geometry in 2D", () => {
    const members =
      `<core:cityObjectMember><bldg:Building gml:id="a"><bldg:lod1MultiSurface>` +
      `<gml:MultiSurface srsDimension="2" gml:id="flat"><gml:surfaceMember><gml:Polygon>` +
      `<gml:exterior><gml:LinearRing><gml:posList>0 0 1 0 1 1 0 1 0 0</gml:posList></gml:LinearRing>` +
      `</gml:exterior></gml:Polygon></gml:surfaceMember></gml:MultiSurface></bldg:lod1MultiSurface>` +
      `<gen:lod1Geometry><gml:LineString gml:id="line"><gml:posList srsDimension="3">0 0 0 1 1 1</gml:posList></gml:LineString></gen:lod1Geometry>` +
      `<gen:lod1Geometry><gml:Point gml:id="dot"><gml:pos>2 2 2</gml:pos></gml:Point></gen:lod1Geometry>` +
      `</bldg:Building></core:cityObjectMember>` +
      `<core:cityObjectMember><bldg:Building gml:id="b">` +
      `<bldg:lod1MultiSurface xlink:href="#flat"/>` +
      `<gen:lod1Geometry xlink:href="#line"/><gen:lod1Geometry xlink:href="#dot"/>` +
      `<gen:lod1Geometry xlink:href="#line"/>` +
      `</bldg:Building></core:cityObjectMember>`;
    const read = parseCityGml(model(members));
    const copy = read.objects.find((object) => object.id === "b")!.geometries[0];
    assert.equal(copy.faces.length, 1);
    assert.equal(copy.faces[0].rings[0].length, 4);
    assert.equal(copy.lines.length, 1);
    assert.equal(copy.points.length, 1);
    assert.equal(read.skipped.invalidGeometries, 0);
  });

  it("takes the version from the root's namespace", () => {
    const unused = `xmlns:other="http://www.opengis.net/citygml/3.0"`;
    const two = model("").replace("<core:CityModel ", `<core:CityModel ${unused} `);
    assert.equal(parseCityGml(two).version, "2.0");
    const old = `xmlns:old="http://www.opengis.net/citygml/2.0"`;
    const three = model("", "3.0").replace("<core:CityModel ", `<core:CityModel ${old} `);
    assert.equal(parseCityGml(three).version, "3.0");
    const four = model("", "4.0").replace("<core:CityModel ", `<core:CityModel ${old} `);
    assert.throws(() => parseCityGml(four), { code: "gmlVersion" });
  });

  it("takes the coordinate system from the elements, not from a comment", async () => {
    const text = `<!-- srsName="urn:ogc:def:crs:EPSG::4326" -->${model(BUILDING, "2.0", "urn:ogc:def:crs:OGC:1.3:CRS84")}`;
    const read = await orientCityGml(parseCityGml(text));
    assert.equal(read.referenceSystem, "urn:ogc:def:crs:OGC:1.3:CRS84");
    assert.deepEqual(read.objects[0].geometries[0].faces[0].rings[0][0], [100, 200, 5]);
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
    // A DOCTYPE with an internal subset is skipped whole.
    assert.ok(
      await check(
        "a.gml",
        `<?xml version="1.0"?><!DOCTYPE core:CityModel [<!ENTITY a "b">]>${model("")}`.replace(
          '<?xml version="1.0"?>',
          "",
        ),
      ),
    );
    // A name in a comment or further down is not the root.
    assert.equal(
      await check(
        "a.xml",
        `<?xml version="1.0"?><!-- <CityModel xmlns="http://www.opengis.net/citygml/2.0"> -->` +
          `<LandXML xmlns="http://www.landxml.org/schema/LandXML-1.2"><CityModel/></LandXML>`,
      ),
      false,
    );
  });
});

describe("CityGML textures", () => {
  const SQUARE =
    `<core:cityObjectMember><bldg:Building gml:id="b"><bldg:lod2MultiSurface><gml:MultiSurface>` +
    `<gml:surfaceMember><gml:Polygon gml:id="face"><gml:exterior><gml:LinearRing gml:id="ring">` +
    `<gml:posList srsDimension="3">0 0 0 1 0 0 1 1 0 0 0 0</gml:posList>` +
    `</gml:LinearRing></gml:exterior></gml:Polygon></gml:surfaceMember>` +
    `</gml:MultiSurface></bldg:lod2MultiSurface></bldg:Building></core:cityObjectMember>`;
  const texture = (parameterization: string, theme = "visual") =>
    `<app:appearanceMember xmlns:app="a"><app:Appearance><app:theme>${theme}</app:theme>` +
    `<app:surfaceDataMember><app:ParameterizedTexture>` +
    `<app:imageURI>appearance/roof.jpg</app:imageURI><app:wrapMode>wrap</app:wrapMode>` +
    `${parameterization}</app:ParameterizedTexture></app:surfaceDataMember>` +
    `</app:Appearance></app:appearanceMember>`;
  const check = (source: string) => {
    const read = parseCityGml(source);
    assert.deepEqual(read.textures, [{ image: "appearance/roof.jpg", wrap: "wrap" }]);
    assert.deepEqual(read.objects[0].geometries[0].faces[0].texture, {
      index: 0,
      uv: [
        [
          [0, 0],
          [3, 0],
          [3, 3],
        ],
      ],
    });
  };

  it("lists a texture theme only when the file holds a ring it textures", () => {
    const themed = (ring: string, theme: string) =>
      texture(
        `<app:target uri="#face"><app:TexCoordList>` +
          `<app:textureCoordinates ring="#${ring}">0 0 3 0 3 3 0 0</app:textureCoordinates>` +
          `</app:TexCoordList></app:target>`,
        theme,
      );
    const read = (...themes: string[]) => parseCityGml(model(SQUARE + themes.join("")));
    assert.deepEqual(read(themed("ring", "a"), themed("ring", "b")).themes, ["a", "b"]);
    assert.equal(read(themed("ring", "a"), themed("nowhere", "b")).themes, undefined);
    assert.equal(read(themed("nowhere", "a"), themed("ring", "b")).textures?.length, 1);
  });

  it("keeps a face's texture under each theme, and none where a theme has none", () => {
    const coordinates =
      `<app:target uri="#face"><app:TexCoordList>` +
      `<app:textureCoordinates ring="#ring">0 0 3 0 3 3 0 0</app:textureCoordinates>` +
      `</app:TexCoordList></app:target>`;
    const material =
      `<app:appearanceMember xmlns:app="a"><app:Appearance><app:theme>surface</app:theme>` +
      `<app:surfaceDataMember><app:X3DMaterial><app:diffuseColor>0 1 0</app:diffuseColor>` +
      `<app:target>#face</app:target></app:X3DMaterial></app:surfaceDataMember>` +
      `</app:Appearance></app:appearanceMember>`;
    const read = parseCityGml(model(SQUARE + texture(coordinates, "gradient") + material));
    const face = read.objects[0].geometries[0].faces[0];
    assert.deepEqual(read.themes, ["gradient", "surface"]);
    assert.equal(face.texture?.index, 0);
    assert.equal(face.looks?.[0].texture?.index, 0);
    assert.equal(face.looks?.[1].texture, undefined);
    assert.deepEqual(face.looks?.[1].color, [0, 255, 0, 255]);
    // Drawn under the material theme, the default's texture does not stay.
    const surfaces = cityJsonSurfaces(read, undefined, true, new Set([0]), "surface");
    const geometry = Object.values(surfaces).flatMap((collection) => collection.features)[0]
      .geometry as { faceTextures?: unknown };
    assert.equal(geometry.faceTextures, undefined);
  });

  it("reads an empty wrap mode as none, so the image keeps its default", () => {
    const empty = texture("").replace("<app:wrapMode>wrap</app:wrapMode>", "<app:wrapMode/>");
    const used = parseCityGml(
      model(
        SQUARE +
          empty.replace(
            "</app:ParameterizedTexture>",
            `<app:target uri="#face"><app:TexCoordList>` +
              `<app:textureCoordinates ring="#ring">0 0 3 0 3 3 0 0</app:textureCoordinates>` +
              `</app:TexCoordList></app:target></app:ParameterizedTexture>`,
          ),
      ),
    );
    assert.deepEqual(used.textures, [{ image: "appearance/roof.jpg", wrap: null }]);
  });

  it("reads 2.0 coordinates that name their ring", () => {
    check(
      model(
        SQUARE +
          texture(
            `<app:target uri="#face"><app:TexCoordList>` +
              `<app:textureCoordinates ring="#ring">0 0 3 0 3 3 0 0</app:textureCoordinates>` +
              `</app:TexCoordList></app:target>`,
          ),
      ),
    );
  });

  it("reads 3.0 coordinates followed by their ring", () => {
    check(
      model(
        SQUARE +
          texture(
            `<app:textureParameterization><app:TextureAssociation><app:target>#face</app:target>` +
              `<app:textureParameterization><app:TexCoordList>` +
              `<app:textureCoordinates>0 0 3 0 3 3 0 0</app:textureCoordinates>` +
              `<app:ring>#ring</app:ring></app:TexCoordList></app:textureParameterization>` +
              `</app:TextureAssociation></app:textureParameterization>`,
          ),
        "3.0",
      ),
    );
  });

  it("reads a texture the first theme links to one defined in a later theme", () => {
    const coordinates =
      `<app:target uri="#face"><app:TexCoordList>` +
      `<app:textureCoordinates ring="#ring">0 0 3 0 3 3 0 0</app:textureCoordinates>` +
      `</app:TexCoordList></app:target>`;
    const appearances =
      `<app:appearanceMember xmlns:app="a"><app:Appearance><app:theme>first</app:theme>` +
      `<app:surfaceDataMember><app:ParameterizedTexture>` +
      `<app:imageURI>appearance/other.jpg</app:imageURI></app:ParameterizedTexture>` +
      `</app:surfaceDataMember>` +
      `<app:surfaceDataMember xlink:href="#shared" xmlns:xlink="http://www.w3.org/1999/xlink"/>` +
      `</app:Appearance></app:appearanceMember>` +
      `<app:appearanceMember xmlns:app="a"><app:Appearance><app:theme>second</app:theme>` +
      `<app:surfaceDataMember><app:ParameterizedTexture gml:id="shared">` +
      `<app:imageURI>appearance/roof.jpg</app:imageURI><app:wrapMode>wrap</app:wrapMode>` +
      `${coordinates}</app:ParameterizedTexture></app:surfaceDataMember>` +
      `</app:Appearance></app:appearanceMember>`;
    const read = parseCityGml(model(SQUARE + appearances));
    assert.deepEqual(
      read.textures?.map((item) => item?.image),
      ["appearance/other.jpg", "appearance/roof.jpg"],
    );
    assert.equal(read.objects[0].geometries[0].faces[0].texture?.index, 1);
  });
});
