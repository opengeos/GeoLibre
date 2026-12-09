/**
 * CityGML 1.0, 2.0 and 3.0 reader (https://www.ogc.org/standards/citygml/).
 *
 * It reads a document into the same city model as `cityjson.ts`, so everything
 * that draws a city model draws both formats. Coordinates stay in the document's
 * own system and axis order.
 *
 * The objects are the features of the model's members and the features nested in
 * them (parts, installations, rooms, group members). Thematic surfaces and their
 * openings are their object's faces. A geometry's level of detail is the one its
 * property names (`lod2Solid` is 2). A face takes the diffuse color of the
 * `X3DMaterial` that targets it or the nearest geometry holding it, from the
 * file's first material theme, and the texture a `ParameterizedTexture` of the
 * first texture theme gives its rings, or from the theme passed in, if one is.
 * An implicit geometry is its prototype placed by its matrix at its reference
 * point. A geometry given by a link (`xlink:href`)
 * to one in the same file is read where the link stands, unless its object
 * already has it at that level.
 *
 * Reported in the warnings: textures, which aren't drawn yet, and implicit
 * geometries kept in another file.
 *
 * Uses the global DOMParser (a browser API; tests install linkedom's).
 */
import {
  CityJsonError,
  declaresCityGml,
  materialColor,
  type CityColor,
  MAX_INSTANCE_POINTS,
  type CityGeometry,
  type CityFace,
  type CityFaceTexture,
  type CityJsonModel,
  type CityJsonSkipped,
  type CityObject,
  type CityPoint,
  type CityTexture,
  type CityUv,
} from "./cityjson";

/** Properties whose element is an object of its own, a child of the one holding it. */
const CHILD_PROPERTIES = new Set([
  "consistsOfBuildingPart",
  "consistsOfBridgePart",
  "consistsOfTunnelPart",
  "outerBuildingInstallation",
  "interiorBuildingInstallation",
  "outerBridgeInstallation",
  "interiorBridgeInstallation",
  "outerBridgeConstruction",
  "outerTunnelInstallation",
  "interiorTunnelInstallation",
  "interiorRoom",
  "interiorHollowSpace",
  "interiorBridgeRoom",
  "roomInstallation",
  "bridgeRoomInstallation",
  "hollowSpaceInstallation",
  "interiorFurniture",
  "bridgeRoomFurniture",
  "groupMember",
  "trafficArea",
  "auxiliaryTrafficArea",
  "reliefComponent",
  // 3.0's names.
  "buildingPart",
  "bridgePart",
  "tunnelPart",
  "buildingInstallation",
  "bridgeInstallation",
  "tunnelInstallation",
  "buildingConstructiveElement",
  "bridgeConstructiveElement",
  "tunnelConstructiveElement",
  "buildingRoom",
  "buildingSubdivision",
  "bridgeRoom",
  "hollowSpace",
  "buildingFurniture",
  "bridgeFurniture",
  "tunnelFurniture",
  "trafficSpace",
  "auxiliaryTrafficSpace",
  "section",
  "intersection",
]);

/** The surfaces whose faces carry their name as semantic. */
const SEMANTIC_SURFACES = new Set([
  "WallSurface",
  "RoofSurface",
  "GroundSurface",
  "ClosureSurface",
  "FloorSurface",
  "InteriorWallSurface",
  "CeilingSurface",
  "OuterCeilingSurface",
  "OuterFloorSurface",
  "Window",
  "Door",
  "WindowSurface",
  "DoorSurface",
  "TrafficArea",
  "AuxiliaryTrafficArea",
  "WaterSurface",
  "WaterGroundSurface",
  "WaterClosureSurface",
]);

/** Elements that are one face: an exterior ring and its holes. */
const FACE_ELEMENTS = new Set(["Polygon", "PolygonPatch", "Triangle", "Rectangle"]);

/** Properties holding nothing to draw here. */
const IGNORED_PROPERTIES =
  /^(appearance|appearanceMember|address|externalReference|generalizesTo|parent)$|TerrainIntersection/;

/** Simple properties read as numbers. */
const NUMERIC_PROPERTIES =
  /^(measuredHeight|storeysAboveGround|storeysBelowGround|yearOfConstruction|yearOfDemolition)$/;

const GENERIC_ATTRIBUTE =
  /^(string|int|double|date|uri|measure|code)Attribute$|^genericAttribute(Set)?$/i;

/** Most links followed while resolving one geometry, so a crafted chain ends. */
const MAX_LINK_DEPTH = 16;

// Browsers report `localName` without the prefix; strip one anyway so a DOM
// that keeps it (linkedom, in tests) matches the same names.
function nameOf(element: Element): string {
  return (element.localName || element.nodeName).replace(/^.*:/, "");
}

function childrenOf(element: Element): Element[] {
  return Array.from(element.childNodes).filter((node): node is Element => node.nodeType === 1);
}

function attributeOf(element: Element, name: string): string | undefined {
  for (const attribute of Array.from(element.attributes)) {
    if (attribute.name.replace(/^.*:/, "") === name && attribute.value) return attribute.value;
  }
  return undefined;
}

/** The numbers of a text, or null when one of them isn't a number. */
function numbers(text: string | null): number[] | null {
  const parts = (text ?? "").trim().split(/\s+/).filter(Boolean);
  const values = parts.map(Number);
  return values.every((value) => Number.isFinite(value)) ? values : null;
}

/** The positions of a ring or line, from its `posList` or `pos` children. */
function readPositions(element: Element, dimension: number): CityPoint[] | null {
  const points: CityPoint[] = [];
  for (const child of childrenOf(element)) {
    const name = nameOf(child);
    if (name !== "posList" && name !== "pos") continue;
    const values = numbers(child.textContent);
    if (!values) return null;
    const size =
      Number(attributeOf(child, "srsDimension") ?? (name === "pos" ? values.length : dimension)) ||
      3;
    if (size < 2 || values.length % size !== 0) return null;
    for (let index = 0; index < values.length; index += size) {
      points.push([values[index], values[index + 1], size > 2 ? values[index + 2] : 0]);
    }
  }
  return points.length ? points : null;
}

/** The first element named `name` at or under an element. */
function findElement(element: Element, name: string): Element | null {
  if (nameOf(element) === name) return element;
  for (const child of childrenOf(element)) {
    const found = findElement(child, name);
    if (found) return found;
  }
  return null;
}

/** The texture coordinates of one ring, as its `LinearRing` writes its points. */
interface RingTexture {
  index: number;
  uv: CityUv[];
}

/**
 * A face's rings, unclosed, with its texture when every ring has coordinates in
 * the same image, and whether a hole had to be left out; null when its exterior
 * can't be read.
 */
function readFace(
  element: Element,
  dimension: number,
  skins: ReadonlyMap<Element, RingTexture>,
): { rings: CityPoint[][]; holesLeftOut: boolean; texture?: CityFaceTexture } | null {
  const rings: CityPoint[][] = [];
  const textures: (RingTexture | undefined)[] = [];
  let holesLeftOut = false;
  let outer = false;
  for (const boundary of childrenOf(element)) {
    const side = nameOf(boundary);
    const exterior = side === "exterior" || side === "outerBoundaryIs";
    if (!exterior && side !== "interior" && side !== "innerBoundaryIs") continue;
    const ring = findElement(boundary, "LinearRing");
    const points =
      ring && readPositions(ring, Number(attributeOf(ring, "srsDimension")) || dimension);
    const skin = ring ? skins.get(ring) : undefined;
    let uv = skin && points && skin.uv.length === points.length ? skin.uv : undefined;
    if (points && points.length > 1) {
      const [first, last] = [points[0], points[points.length - 1]];
      if (first.every((value, axis) => value === last[axis])) {
        points.pop();
        uv = uv?.slice(0, -1);
      }
    }
    if (!points || points.length < 3) {
      if (exterior) return null;
      holesLeftOut = true;
      continue;
    }
    const texture = uv && { index: skin!.index, uv };
    if (exterior) {
      outer = true;
      rings.unshift(points);
      textures.unshift(texture);
    } else {
      rings.push(points);
      textures.push(texture);
    }
  }
  // Holes without a boundary to cut them from are not a face.
  if (!outer) return null;
  const index = textures[0]?.index;
  if (index === undefined || textures.some((item) => item?.index !== index)) {
    return { rings, holesLeftOut };
  }
  return { rings, holesLeftOut, texture: { index, uv: textures.map((item) => item!.uv) } };
}

/** The geometries of one object being read, by level of detail. */
interface Draft {
  object: CityObject;
  /** The faces already read at each level, so links don't repeat them. */
  seen: Map<string, Set<Element>>;
}

interface Link {
  draft: Draft;
  lod: string | null;
  semantic: string | null;
  dimension: number;
  /** The color of the geometry that holds the link, for a target with none of its own. */
  color?: CityColor;
  target: string;
}

interface Context {
  lod: string | null;
  semantic: string | null;
  dimension: number;
  /** The color of a geometry that links here. */
  color?: CityColor;
}

interface Instance {
  draft: Draft;
  lod: string;
  element: Element;
  /** The surface that holds it, for a prototype face with no semantic of its own. */
  semantic: string | null;
}

interface Reading {
  drafts: Draft[];
  links: Link[];
  instances: Instance[];
  byId: Map<string, Element>;
  /** The geometry elements a material targets. */
  colors: Map<Element, CityColor>;
  /** The textured rings. */
  skins: Map<Element, RingTexture>;
  skipped: CityJsonSkipped;
  /** Numbers the objects that have no `gml:id`. */
  unnamed: number;
  /** The ids given so far, so every object's is its own. */
  ids: Set<string>;
  /** The object read from each element, so one reached twice is one object. */
  read: Map<Element, Draft>;
  /** Members written as a link to the object, to read where it is defined. */
  partLinks: { parent: Draft; target: string; context: Context }[];
}

/**
 * The id of an object. An authored `gml:id` is kept unless an earlier object
 * has it; one without gets `object-N`, never an id the file already uses.
 */
function objectId(reading: Reading, authored: string | undefined): string {
  if (authored) {
    let id = authored;
    for (let copy = 2; reading.ids.has(id); copy += 1) id = `${authored}#${copy}`;
    reading.ids.add(id);
    return id;
  }
  let id: string;
  do {
    reading.unnamed += 1;
    id = `object-${reading.unnamed}`;
  } while (reading.ids.has(id) || reading.byId.has(id));
  reading.ids.add(id);
  return id;
}

function geometryAt(draft: Draft, lod: string | null) {
  let geometry = draft.object.geometries.find((item) => item.lod === lod);
  if (!geometry) {
    geometry = { lod, faces: [], lines: [], points: [] };
    draft.object.geometries.push(geometry);
  }
  return geometry;
}

/** The color a material gives an element, itself or through what holds it. */
function colorOf(reading: Reading, element: Element): CityColor | undefined {
  if (reading.colors.size === 0) return undefined;
  for (let node: Node | null = element; node?.nodeType === 1; node = node.parentNode) {
    const color = reading.colors.get(node as Element);
    if (color) return color;
  }
  return undefined;
}

function addFace(reading: Reading, draft: Draft, element: Element, context: Context): void {
  const key = context.lod ?? "";
  let seen = draft.seen.get(key);
  if (!seen) draft.seen.set(key, (seen = new Set()));
  if (seen.has(element)) return;
  seen.add(element);
  const read = readFace(element, context.dimension, reading.skins);
  if (!read) {
    reading.skipped.invalidGeometries += 1;
    return;
  }
  // The face is kept without the hole, as CityJSON's are.
  if (read.holesLeftOut) reading.skipped.invalidGeometries += 1;
  const color = colorOf(reading, element) ?? context.color ?? null;
  const face: CityFace = {
    rings: read.rings,
    semantic: context.semantic,
    color,
    ...(read.texture ? { texture: read.texture } : {}),
  };
  geometryAt(draft, context.lod).faces.push(face);
}

function addAttribute(attributes: Record<string, unknown>, name: string, value: unknown): void {
  if (!Object.hasOwn(attributes, name)) {
    Object.defineProperty(attributes, name, { value, enumerable: true, writable: true });
    return;
  }
  const held = attributes[name];
  attributes[name] = Array.isArray(held) ? [...held, value] : [held, value];
}

function readGenericAttribute(element: Element, attributes: Record<string, unknown>): void {
  const kind = nameOf(element);
  // 3.0 wraps each in `genericAttribute`, and names it with an element.
  if (kind === "genericAttribute") {
    for (const child of childrenOf(element)) readGenericAttribute(child, attributes);
    return;
  }
  if (/^genericAttributeSet$/i.test(kind)) {
    for (const child of childrenOf(element)) {
      if (GENERIC_ATTRIBUTE.test(nameOf(child))) readGenericAttribute(child, attributes);
    }
    return;
  }
  const parts = childrenOf(element);
  const name =
    attributeOf(element, "name") ??
    parts.find((child) => nameOf(child) === "name")?.textContent?.trim();
  const value = parts.find((child) => nameOf(child) === "value");
  if (!name || !value) return;
  const text = (value.textContent ?? "").trim();
  const numeric = /^(int|double|measure)/i.test(kind) && text !== "" && Number.isFinite(+text);
  addAttribute(attributes, name, numeric ? Number(text) : text);
}

/** Read an object's element, and the objects nested in it. */
function readObject(
  reading: Reading,
  element: Element,
  parent: Draft | null,
  inherited: Context,
): Draft {
  const earlier = reading.read.get(element);
  if (earlier) {
    // Reached again, inline and by a link: the same object, with one more parent.
    if (parent && !earlier.object.parents.includes(parent.object.id)) {
      earlier.object.parents.push(parent.object.id);
    }
    return earlier;
  }
  const draft: Draft = {
    object: {
      id: objectId(reading, attributeOf(element, "id")),
      type: nameOf(element),
      parents: parent ? [parent.object.id] : [],
      attributes: {},
      geometries: [],
    },
    seen: new Map(),
  };
  reading.drafts.push(draft);
  reading.read.set(element, draft);
  // A relief component states its level of detail as an element of its own.
  const stated = childrenOf(element).find((child) => nameOf(child) === "lod");
  const context: Context = {
    ...inherited,
    lod: stated?.textContent?.trim() || null,
    semantic: null,
  };
  for (const property of childrenOf(element)) {
    const name = nameOf(property);
    // An object's own bounds. A thematic surface under `boundedBy` may carry
    // bounds too, deeper down, and must still be read.
    const bounds =
      name === "boundedBy" && childrenOf(property).some((child) => nameOf(child) === "Envelope");
    if (name === "lod" || bounds) continue;
    if (GENERIC_ATTRIBUTE.test(name)) {
      readGenericAttribute(property, draft.object.attributes);
      continue;
    }
    if (childrenOf(property).length === 0 && !attributeOf(property, "href")) {
      const text = (property.textContent ?? "").trim();
      if (!text) continue;
      const numeric = NUMERIC_PROPERTIES.test(name) && Number.isFinite(+text);
      addAttribute(draft.object.attributes, name, numeric ? Number(text) : text);
      continue;
    }
    walk(reading, property, draft, context);
  }
  return draft;
}

/** Elements that are one line or one point. */
const WIRE_ELEMENTS = new Set(["LineString", "LineStringSegment", "Point"]);

/** Add a line or a point, once however many links lead to it. */
function addWire(reading: Reading, draft: Draft, element: Element, context: Context): void {
  const key = `wire:${context.lod ?? ""}`;
  let seen = draft.seen.get(key);
  if (!seen) draft.seen.set(key, (seen = new Set()));
  if (seen.has(element)) return;
  seen.add(element);
  const positions = readPositions(element, context.dimension);
  if (nameOf(element) === "Point") {
    if (positions) geometryAt(draft, context.lod).points.push(positions[0]);
    else reading.skipped.invalidGeometries += 1;
  } else if (positions && positions.length > 1) {
    geometryAt(draft, context.lod).lines.push(positions);
  } else {
    reading.skipped.invalidGeometries += 1;
  }
}

/** Read one element of an object's geometry or structure. */
function walk(reading: Reading, element: Element, draft: Draft, context: Context): void {
  const name = nameOf(element);
  if (IGNORED_PROPERTIES.test(name)) return;
  const implicit = /^lod(\d)ImplicitRepresentation$/.exec(name);
  if (implicit) {
    // Placed once everything is read, as its prototype may be written later.
    reading.instances.push({ draft, lod: implicit[1], element, semantic: context.semantic });
    return;
  }
  const level = /^lod(\d)/.exec(name);
  const next: Context = {
    lod: level ? level[1] : context.lod,
    semantic: SEMANTIC_SURFACES.has(name) ? name : context.semantic,
    dimension: Number(attributeOf(element, "srsDimension")) || context.dimension,
  };

  if (CHILD_PROPERTIES.has(name)) {
    const members = childrenOf(element);
    for (const child of members) {
      if (nameOf(child) !== "Role") {
        readObject(reading, child, draft, next);
        continue;
      }
      // 3.0 puts a group's member inside a `Role`, next to the role's name:
      // in a `groupMember` of its own, inline or as a link.
      for (const part of childrenOf(child)) {
        const partName = nameOf(part);
        if (partName === "role") continue;
        if (CHILD_PROPERTIES.has(partName)) walk(reading, part, draft, next);
        else readObject(reading, part, draft, next);
      }
    }
    // A member written as a link is read where its object is defined.
    const link = attributeOf(element, "href");
    if (members.length === 0 && link !== undefined) {
      if (link.startsWith("#")) {
        reading.partLinks.push({ parent: draft, target: link.slice(1), context: next });
      } else {
        reading.skipped.invalidObjects += 1;
      }
    }
    return;
  }
  const href = attributeOf(element, "href");
  if (href !== undefined) {
    // Only geometry is followed: a link elsewhere is a relation or a code list.
    if (next.lod !== null) {
      reading.links.push({
        draft,
        lod: next.lod,
        semantic: next.semantic,
        dimension: next.dimension,
        color: colorOf(reading, element),
        target: href.startsWith("#") ? href.slice(1) : "",
      });
    }
    return;
  }
  if (FACE_ELEMENTS.has(name)) {
    addFace(reading, draft, element, next);
    return;
  }
  if (WIRE_ELEMENTS.has(name)) {
    addWire(reading, draft, element, next);
    return;
  }
  for (const child of childrenOf(element)) walk(reading, child, draft, next);
}

/** Add the faces a link leads to, following the links found on the way. */
function followLink(reading: Reading, link: Link): void {
  const visited = new Set<Element>();
  let found = false;
  const visit = (
    element: Element,
    semantic: string | null,
    depth: number,
    inherited: number,
    inheritedColor?: CityColor,
  ) => {
    const color = colorOf(reading, element) ?? inheritedColor;
    const name = nameOf(element);
    const dimension = Number(attributeOf(element, "srsDimension")) || inherited;
    const context = { lod: link.lod, semantic, dimension, color };
    if (FACE_ELEMENTS.has(name)) {
      found = true;
      addFace(reading, link.draft, element, context);
      return;
    }
    if (WIRE_ELEMENTS.has(name)) {
      found = true;
      addWire(reading, link.draft, element, context);
      return;
    }
    const href = attributeOf(element, "href");
    if (href?.startsWith("#")) {
      const target = reading.byId.get(href.slice(1));
      if (target && !visited.has(target) && depth < MAX_LINK_DEPTH) {
        visited.add(target);
        visit(target, semantic, depth + 1, dimension, color);
      }
      return;
    }
    for (const child of childrenOf(element)) {
      visit(child, SEMANTIC_SURFACES.has(name) ? name : semantic, depth, dimension, color);
    }
  };
  const target = reading.byId.get(link.target);
  if (target) visit(target, link.semantic, 0, link.dimension, link.color);
  if (!found) reading.skipped.invalidGeometries += 1;
}

/** An element, or the one its `xlink:href` names. */
function resolved(reading: Reading, element: Element): Element | undefined {
  const href = attributeOf(element, "href");
  if (href === undefined) return element;
  return href.startsWith("#") ? reading.byId.get(href.slice(1)) : undefined;
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** The geometries of an implicit geometry's prototype, in its own coordinates. */
function readPrototype(reading: Reading, element: Element, lod: string): CityGeometry | null {
  const draft: Draft = {
    object: { id: "", type: "", parents: [], attributes: {}, geometries: [] },
    seen: new Map(),
  };
  // A prototype only gives geometry: whatever else it holds stays out of the model.
  const own: Reading = {
    ...reading,
    links: [],
    drafts: [],
    instances: [],
    partLinks: [],
    read: new Map(),
    ids: new Set(),
  };
  walk(own, element, draft, { lod, semantic: null, dimension: 3 });
  // An implicit geometry inside a prototype is not drawn: say so.
  reading.skipped.instances += own.instances.length;
  for (const link of own.links) followLink(own, link);
  return draft.object.geometries[0] ?? null;
}

/** Add each implicit geometry to its object: its prototype, transformed and moved. */
function placeInstances(reading: Reading): void {
  const prototypes = new Map<Element, { geometry: CityGeometry | null; points: number }>();
  let budget = MAX_INSTANCE_POINTS;
  for (const { draft, lod, element, semantic } of reading.instances) {
    const written = findElement(element, "ImplicitGeometry");
    const instance = written ?? resolved(reading, element);
    const part = (name: string) =>
      instance && childrenOf(instance).find((child) => nameOf(child) === name);
    // The matrix is optional: without one the prototype is only moved.
    const matrixElement = part("transformationMatrix");
    const matrix = matrixElement ? numbers(matrixElement.textContent ?? null) : IDENTITY;
    const point = part("referencePoint");
    const anchor = point && resolved(reading, point);
    const position = anchor && findElement(anchor, "Point");
    const reference = position ? readPositions(position, 3)?.[0] : undefined;
    const relative = part("relativeGMLGeometry") ?? part("relativeGeometry");
    const shape =
      relative &&
      (attributeOf(relative, "href") === undefined
        ? childrenOf(relative)[0]
        : resolved(reading, relative));
    let template: CityGeometry | null = null;
    let count = 0;
    if (shape) {
      let known = prototypes.get(shape);
      if (!known) {
        const geometry = readPrototype(reading, shape, lod);
        // Counted once per prototype, not for every instance of it.
        const points = geometry
          ? [...geometry.faces.flatMap((face) => face.rings), ...geometry.lines].reduce(
              (sum, line) => sum + line.length,
              geometry.points.length,
            )
          : 0;
        prototypes.set(shape, (known = { geometry, points }));
      }
      template = known.geometry;
      count = known.points;
    }
    const affine =
      matrix?.length === 16 && matrix.slice(12).every((value, index) => value === +(index === 3));
    if (!template || !reference || !affine) {
      reading.skipped.instances += 1;
      continue;
    }
    if (count > budget) {
      reading.skipped.instances += 1;
      continue;
    }
    budget -= count;
    const m = matrix;
    const place = ([x, y, z]: CityPoint): CityPoint => [
      m[0] * x + m[1] * y + m[2] * z + m[3] + reference[0],
      m[4] * x + m[5] * y + m[6] * z + m[7] + reference[1],
      m[8] * x + m[9] * y + m[10] * z + m[11] + reference[2],
    ];
    const target = geometryAt(draft, lod);
    for (const face of template.faces) {
      target.faces.push({
        ...face,
        semantic: face.semantic ?? semantic,
        rings: face.rings.map((ring) => ring.map(place)),
      });
    }
    for (const line of template.lines) target.lines.push(line.map(place));
    for (const dot of template.points) target.points.push(place(dot));
  }
}

/** A surface data element and the theme of the appearance that holds it. */
interface SurfaceData {
  theme: string;
  element: Element;
}

/**
 * Every surface data in the document's appearances by kind (`X3DMaterial`,
 * `ParameterizedTexture`), with its theme, in one walk. A member written as a
 * link to one defined elsewhere counts under the theme that links it.
 */
function surfaceData(
  root: Element,
  byId: ReadonlyMap<string, Element>,
  themes: Set<string>,
): Map<string, SurfaceData[]> {
  const found = new Map<string, SurfaceData[]>();
  const stack = [root];
  while (stack.length) {
    const element = stack.pop()!;
    const children = childrenOf(element);
    if (nameOf(element) !== "Appearance") {
      for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]);
      continue;
    }
    const theme = children.find((child) => nameOf(child) === "theme")?.textContent?.trim() ?? "";
    for (const member of children) {
      const href = attributeOf(member, "href");
      const linked = href?.startsWith("#") ? byId.get(href.slice(1)) : undefined;
      const data = linked ?? childrenOf(member)[0];
      if (!data) continue;
      const kind = nameOf(data);
      if (drawsSomething(kind, data, byId)) themes.add(theme);
      const list = found.get(kind) ?? [];
      list.push({ theme, element: data });
      found.set(kind, list);
    }
  }
  return found;
}

/** The text of an element's child, trimmed. */
function childText(element: Element, name: string): string | undefined {
  return childrenOf(element)
    .find((child) => nameOf(child) === name)
    ?.textContent?.trim();
}

/** What an `X3DMaterial` draws: its color and the targets the file holds; null when it draws nothing. */
function drawableMaterial(
  element: Element,
  byId: ReadonlyMap<string, Element>,
): { color: CityColor; targets: Element[] } | null {
  if (isBackOnly(element)) return null;
  const diffuse = numbers(childText(element, "diffuseColor") ?? "0.8 0.8 0.8");
  if (diffuse?.length !== 3) return null;
  const targets: Element[] = [];
  for (const part of childrenOf(element)) {
    if (nameOf(part) !== "target") continue;
    const target = byId.get((part.textContent ?? "").trim().replace(/^#/, ""));
    if (target) targets.push(target);
  }
  if (targets.length === 0) return null;
  const color = materialColor(
    diffuse as CityPoint,
    Number(childText(element, "transparency") ?? 0),
  );
  return { color, targets };
}

/**
 * The image a `ParameterizedTexture` draws; undefined when it draws nothing: a
 * back-face texture, one without an image, or one whose coordinates are only
 * generated (`TexCoordGen`), which isn't read.
 */
function drawableImage(element: Element): string | undefined {
  const generated = findElement(element, "TexCoordGen") && !findElement(element, "TexCoordList");
  if (isBackOnly(element) || generated) return undefined;
  return childText(element, "imageURI") || undefined;
}

/** Whether a texture draws: it has an image and gives some ring of the file its coordinates. */
function drawableTexture(element: Element, byId: ReadonlyMap<string, Element>): boolean {
  if (drawableImage(element) === undefined) return false;
  const rings = new Map<Element, RingTexture>();
  const stack = [element];
  while (stack.length && rings.size === 0) {
    const part = stack.pop()!;
    if (nameOf(part) === "TexCoordList") readTexCoordList(part, 0, byId, rings);
    else for (const child of childrenOf(part)) stack.push(child);
  }
  return rings.size > 0;
}

/** Whether surface data draws something: a theme without any is no choice. */
function drawsSomething(
  kind: string,
  element: Element,
  byId: ReadonlyMap<string, Element>,
): boolean {
  if (kind === "X3DMaterial") return drawableMaterial(element, byId) !== null;
  return kind === "ParameterizedTexture" && drawableTexture(element, byId);
}

/** Whether surface data is for back faces only, which aren't drawn. */
function isBackOnly(element: Element): boolean {
  return /^(false|0)$/.test(childText(element, "isFront") ?? "");
}

/**
 * The colors the `X3DMaterial`s of a theme give their targets: the chosen theme,
 * else the first one that draws. A material for back faces only is left out.
 */
function readColors(
  data: ReadonlyMap<string, SurfaceData[]>,
  byId: ReadonlyMap<string, Element>,
  chosen?: string,
): Map<Element, CityColor> {
  const colors = new Map<Element, CityColor>();
  const materials = data.get("X3DMaterial") ?? [];
  const wanted = chosen ?? materials.find((item) => drawableMaterial(item.element, byId))?.theme;
  for (const { theme, element } of materials) {
    if (theme !== wanted) continue;
    const drawn = drawableMaterial(element, byId);
    if (drawn) for (const target of drawn.targets) colors.set(target, drawn.color);
  }
  return colors;
}

/**
 * Add the rings a `TexCoordList` textures. 1.0 and 2.0 name the ring on each
 * list of coordinates; 3.0 writes the lists, then their rings in the same order.
 */
function readTexCoordList(
  list: Element,
  index: number,
  byId: ReadonlyMap<string, Element>,
  skins: Map<Element, RingTexture>,
): void {
  const parts = childrenOf(list);
  const listed = parts.filter((part) => nameOf(part) === "ring");
  parts
    .filter((part) => nameOf(part) === "textureCoordinates")
    .forEach((part, position) => {
      const name = attributeOf(part, "ring") ?? listed[position]?.textContent?.trim();
      const ring = name ? byId.get(name.replace(/^#/, "")) : undefined;
      const values = numbers(part.textContent);
      if (!ring || !values || values.length % 2 !== 0) return;
      const uv: CityUv[] = [];
      for (let at = 0; at < values.length; at += 2) uv.push([values[at], values[at + 1]]);
      skins.set(ring, { index, uv });
    });
}

/**
 * The images and textured rings of a theme's `ParameterizedTexture`s: the chosen
 * theme, else the first one that draws. Every image of that theme is kept, whether
 * or not a ring takes it.
 * A texture for back faces only is left out, as are generated coordinates
 * (`TexCoordGen`) and georeferenced textures.
 */
function readTextures(
  data: ReadonlyMap<string, SurfaceData[]>,
  byId: ReadonlyMap<string, Element>,
  chosen?: string,
): { textures: CityTexture[]; skins: Map<Element, RingTexture> } {
  const textures: CityTexture[] = [];
  const indices = new Map<string, number>();
  const skins = new Map<Element, RingTexture>();
  const found = data.get("ParameterizedTexture") ?? [];
  const wanted = chosen ?? found.find((item) => drawableTexture(item.element, byId))?.theme;
  for (const { theme, element } of found) {
    const image = drawableImage(element);
    if (theme !== wanted || !image) continue;
    const wrap = childText(element, "wrapMode") || null;
    const key = JSON.stringify([image, wrap]);
    let index = indices.get(key);
    if (index === undefined) {
      index = textures.push({ image, wrap }) - 1;
      indices.set(key, index);
    }
    const stack = [element];
    while (stack.length) {
      const part = stack.pop()!;
      if (nameOf(part) === "TexCoordList") {
        readTexCoordList(part, index, byId, skins);
        continue;
      }
      // One at a time: a node can have more children than a call takes arguments.
      for (const child of childrenOf(part)) stack.push(child);
    }
  }
  return { textures, skins };
}

/** The elements with a `gml:id`, the first of each id. */
function indexIds(root: Element): Map<string, Element> {
  const byId = new Map<string, Element>();
  const stack = [root];
  while (stack.length) {
    const element = stack.pop()!;
    const id = attributeOf(element, "id");
    if (id && !byId.has(id)) byId.set(id, element);
    const children = childrenOf(element);
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]);
  }
  return byId;
}

/**
 * The namespace of the root element. Its prefix can only be bound on the root
 * itself, so the declaration is read rather than trusting a DOM that reports
 * another (linkedom's, in tests).
 */
function rootNamespace(root: Element): string {
  const prefix = root.nodeName.includes(":") ? root.nodeName.split(":")[0] : "";
  return attributeOf(root, prefix || "xmlns") ?? root.namespaceURI ?? "";
}

/** The `srsName` of the envelope, else of the first element that has one. */
function firstSrsName(root: Element): string | undefined {
  const named = (element: Element | null) => element && attributeOf(element, "srsName")?.trim();
  const envelope = named(findElement(root, "Envelope"));
  if (envelope) return envelope;
  const queue = [root];
  for (let index = 0; index < queue.length; index += 1) {
    const found = named(queue[index]);
    if (found) return found;
    // One at a time: a root can have more children than a call takes arguments.
    for (const child of childrenOf(queue[index])) queue.push(child);
  }
  return undefined;
}

/**
 * Read a CityGML document.
 *
 * @param source - The document.
 * @param theme - The appearance theme to draw, one of the model's `themes` (`""` for
 *   an appearance without one), or the first theme of materials and of textures
 *   that draws when omitted.
 * @returns The city model, in the document's coordinates and axis order.
 * @throws {CityJsonError} When the text is not a CityGML 1.0, 2.0 or 3.0 model.
 */
export function parseCityGml(source: string, theme?: string): CityJsonModel {
  // An XML declaration must come first, so anything before it is dropped.
  const text = source.replace(/^\uFEFF?\s+/, "").replace(/^\uFEFF/, "");
  const head = text.slice(0, 64 * 1024);
  if (!declaresCityGml(head)) {
    throw new CityJsonError("notCityGml", "The file is not a CityGML model.");
  }
  const document = new DOMParser().parseFromString(text, "application/xml");
  const root = document.documentElement;
  if (!root || document.getElementsByTagName("parsererror").length > 0) {
    throw new CityJsonError("xml", "The file is not well-formed XML.");
  }
  // The version is the root's own namespace: others may be declared unused.
  const version = /opengis\.net\/citygml\/(?:[a-z]+\/)?(\d\.\d)/.exec(rootNamespace(root))?.[1];
  if (nameOf(root) !== "CityModel" || version === undefined) {
    throw new CityJsonError("notCityGml", "The file is not a CityGML model.");
  }
  if (version !== "1.0" && version !== "2.0" && version !== "3.0") {
    throw new CityJsonError("gmlVersion", `Unsupported CityGML version "${version}".`);
  }

  const byId = indexIds(root);
  const themes = new Set<string>();
  const appearances = surfaceData(root, byId, themes);
  const { textures, skins } = readTextures(appearances, byId, theme);
  const reading: Reading = {
    drafts: [],
    links: [],
    instances: [],
    byId,
    colors: readColors(appearances, byId, theme),
    skins,
    skipped: { instances: 0, invalidObjects: 0, invalidGeometries: 0, textures: false },
    unnamed: 0,
    ids: new Set(),
    read: new Map(),
    partLinks: [],
  };
  const context: Context = { lod: null, semantic: null, dimension: 3 };
  for (const member of childrenOf(root)) {
    const name = nameOf(member);
    if (name !== "cityObjectMember" && name !== "featureMember") continue;
    for (const element of childrenOf(member)) readObject(reading, element, null, context);
  }
  // Reading a linked object can bring more of them.
  for (let index = 0; index < reading.partLinks.length; index += 1) {
    const { parent, target, context: inherited } = reading.partLinks[index];
    const element = reading.byId.get(target);
    if (!element) reading.skipped.invalidObjects += 1;
    else readObject(reading, element, parent, inherited);
  }
  for (const link of reading.links) followLink(reading, link);
  placeInstances(reading);

  reading.skipped.textures = /<(?:[\w.-]+:)?(?:Parameterized|Georeferenced)Texture[\s>]/.test(text);

  const objects = reading.drafts.map((draft) => draft.object);
  let geographic = true;
  for (const object of objects) {
    for (const geometry of object.geometries) {
      const rings = geometry.faces.flatMap((face) => face.rings);
      for (const line of [...rings, ...geometry.lines, geometry.points]) {
        geographic &&= line.every(([x, y]) => Math.abs(x) <= 180 && Math.abs(y) <= 90);
      }
    }
  }
  const srsName = firstSrsName(root);
  return {
    format: "citygml",
    version,
    referenceSystem: srsName || null,
    objects,
    ...(textures.length ? { textures } : {}),
    ...(themes.size > 1 ? { themes: [...themes] } : {}),
    coordinatesLookGeographic: geographic,
    skipped: reading.skipped,
  };
}
