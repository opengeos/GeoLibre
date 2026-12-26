import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_LAYER_STYLE } from "@geolibre/core";
import proj4 from "proj4";
import type {
  DynamicalDataset,
  DynamicalVariable,
} from "../packages/plugins/src/plugins/dynamical-api";
import {
  type ArrowPlace,
  type ArrowView,
  arrowFeatures,
  arrowGrid,
  arrowLayerStyle,
  arrowPlaces,
  arrowScale,
  coversArrowGrid,
  namedByOrigin,
  readArrows,
  type VectorBlock,
  VectorField,
  vectorName,
  vectorPairs,
  vectorSpeed,
  widerArrowGrid,
  windLookChange,
} from "../packages/plugins/src/plugins/dynamical-arrows";

const DIMENSIONS = ["time", "latitude", "longitude"];

function variable(name: string, more: Partial<DynamicalVariable> = {}): DynamicalVariable {
  return {
    name,
    longName: name,
    unit: "m s-1",
    dimensions: DIMENSIONS,
    chunks: [1, 721, 1440],
    ...more,
  };
}

function dataset(...variables: DynamicalVariable[]): DynamicalDataset {
  const dimension = (name: string, type: string, axis?: string) => ({
    [name]: { name, type, axis },
  });
  return {
    dimensions: {
      ...dimension("time", "temporal"),
      ...dimension("latitude", "spatial", "y"),
      ...dimension("longitude", "spatial", "x"),
      ...dimension("cell", "spatial"),
    },
    variables,
  } as unknown as DynamicalDataset;
}

/** Both components of a wind, with the long names dynamical.org gives them. */
function wind(name: string, longName: string): DynamicalVariable[] {
  return ["u", "v"].map((letter) =>
    variable(name.replace("*", letter), { longName: longName.replace("*", letter.toUpperCase()) }),
  );
}

describe("vectorPairs", () => {
  it("pairs the components of every wind, the one at 10 metres first", () => {
    const pairs = vectorPairs(
      dataset(
        variable("temperature_2m"),
        ...wind("pressure_level/wind_*", "*-component of wind"),
        ...wind("*_component_storm_motion_0_6000m", "*-component storm motion"),
        ...wind("wind_*_10m", "10 metre * wind component"),
      ),
    );
    assert.deepEqual(
      pairs.map(({ u, v }) => [u.name, v.name]),
      [
        ["wind_u_10m", "wind_v_10m"],
        ["pressure_level/wind_u", "pressure_level/wind_v"],
        ["u_component_storm_motion_0_6000m", "v_component_storm_motion_0_6000m"],
      ],
    );
  });

  it("leaves out what cannot be drawn as a wind on a grid", () => {
    const pair = (more: Partial<DynamicalVariable>) => [
      variable("wind_u_10m", more),
      variable("wind_v_10m", more),
    ];
    assert.equal(vectorPairs(dataset(...pair({}))).length, 1);
    // One component alone, a stress, a mesh of triangles, columns before rows, and chunks of 206 MB.
    assert.deepEqual(vectorPairs(dataset(variable("wind_u_10m"))), []);
    assert.deepEqual(vectorPairs(dataset(...pair({ unit: "Pa" }))), []);
    assert.deepEqual(vectorPairs(dataset(...pair({ dimensions: ["time", "cell"] }))), []);
    const columnsFirst = ["time", "longitude", "latitude"];
    assert.deepEqual(vectorPairs(dataset(...pair({ dimensions: columnsFirst }))), []);
    assert.deepEqual(vectorPairs(dataset(...pair({ chunks: [52, 721, 1440] }))), []);
  });
});

describe("vectorName", () => {
  const names = (...variables: DynamicalVariable[]) => {
    const pairs = vectorPairs(dataset(...variables));
    return pairs.map((pair) => vectorName(pair, pairs));
  };

  it("says what the two components measure together", () => {
    assert.deepEqual(names(...wind("wind_*_10m", "10 metre * wind component")), ["10 metre wind"]);
  });

  it("tells winds with the same long name apart by their level", () => {
    assert.deepEqual(
      names(
        ...wind("wind_*_tropopause", "*-component of wind"),
        ...wind("wind_*_0p5pvu", "*-component of wind"),
        ...wind("wind_*_minus1p5pvu", "*-component of wind"),
        ...wind("wind_*_120_90mb", "*-component of wind"),
        ...wind("wind_*_320k", "*-component of wind"),
      ),
      [
        "Wind (tropopause)",
        "Wind (0.5 PVU)",
        "Wind (-1.5 PVU)",
        "Wind (120-90 mb)",
        "Wind (320 K)",
      ],
    );
  });

  it("says which group a wind is from, which the list does not show otherwise", () => {
    assert.deepEqual(names(...wind("pressure_level/wind_*", "* component of wind")), [
      "Wind (pressure level)",
    ]);
  });
});

describe("vectorSpeed", () => {
  it("names the speed of a wind like a variable of the dataset", () => {
    const pairs = vectorPairs(
      dataset(
        ...wind("wind_*_10m", "10 metre * wind component"),
        ...wind("pressure_level/wind_*", "*-component of wind"),
        ...wind("maximum_wind_*_component_10m", "Maximum 10 metre wind speed *-component"),
        ...wind("sea_water_velocity_*_surface", "*-component of surface sea water velocity"),
      ),
    );
    assert.deepEqual(
      pairs.map((pair) => {
        const { name, longName, unit } = vectorSpeed(pair, pairs);
        return [name, longName, unit];
      }),
      [
        ["wind_speed_10m", "10 metre wind speed", "m s-1"],
        ["pressure_level/wind_speed", "Wind speed (pressure level)", "m s-1"],
        ["maximum_wind_speed_10m", "Maximum 10 metre wind speed", "m s-1"],
        ["sea_water_velocity_speed_surface", "Surface sea water speed", "m s-1"],
      ],
    );
  });
});

/** A view of a flat map, `width` by `height` pixels. */
function view(
  center: [number, number],
  zoom: number,
  { width = 1200, height = 800, globe = false } = {},
): ArrowView {
  const world = 512 * 2 ** zoom;
  const y = (lat: number) => 0.5 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / (2 * Math.PI);
  const lat = (at: number) => (Math.atan(Math.sinh(Math.PI * (1 - 2 * at))) * 180) / Math.PI;
  const [dx, dy] = [(width / world) * 180, height / world / 2];
  const bbox = [
    center[0] - dx,
    lat(y(center[1]) + dy),
    center[0] + dx,
    lat(y(center[1]) - dy),
  ] as const;
  return { center, zoom, bbox, globe };
}

const ids = (places: ArrowPlace[]) => places.map((place) => place.id);

/** Pixels from each arrow of a view to its nearest neighbor, at the scale of the ground there. */
function gaps(at: ArrowView): number[] {
  const radius = (512 * 2 ** at.zoom) / (2 * Math.PI);
  const places = arrowPlaces(arrowGrid(at)).map(({ lng, lat }) => {
    const [x, y] = [(lng * Math.PI) / 180, (lat * Math.PI) / 180];
    return at.globe
      ? [Math.cos(y) * Math.cos(x), Math.cos(y) * Math.sin(x), Math.sin(y)]
      : [x, Math.asinh(Math.tan(y))];
  });
  // A globe is drawn so that its middle has the scale of a flat map there.
  const scale = at.globe ? radius / Math.cos((at.center[1] * Math.PI) / 180) : radius;
  return places.map((place) => {
    const others = places.filter((other) => other !== place);
    return (
      scale * Math.min(...others.map((other) => Math.hypot(...place.map((v, i) => v - other[i]))))
    );
  });
}

/** How many arrows each parallel of a view has. */
function perRow(at: ArrowView): number[] {
  const rows = new Map<number, number>();
  for (const { lat } of arrowPlaces(arrowGrid(at))) rows.set(lat, (rows.get(lat) ?? 0) + 1);
  return [...rows.values()];
}

describe("arrow grid", () => {
  it("spaces arrows by 43 to 61 pixels at any zoom", () => {
    for (const zoom of [0, 1.2, 1.4, 3, 3.3, 3.5, 3.7, 6, 11.7]) {
      const [first, ...rest] = gaps(view([10, 45], zoom));
      assert.ok(first >= 43 && first <= 61, `${first} pixels at zoom ${zoom}`);
      assert.ok(
        rest.every((gap) => Math.abs(gap - first) < 0.01),
        `evenly at zoom ${zoom}`,
      );
    }
  });

  it("keeps that spacing all over a globe, whose parallels shrink toward the poles", () => {
    for (const zoom of [1.4, 2, 2.3]) {
      const whole: ArrowView = { center: [0, 20], zoom, bbox: [-180, -75, 180, 80], globe: true };
      const all = gaps(whole);
      assert.ok(all.length > 100);
      assert.ok(Math.min(...all) >= 35, `${Math.min(...all)} pixels at zoom ${zoom}`);
      assert.ok(Math.max(...all) <= 73, `${Math.max(...all)} pixels at zoom ${zoom}`);
      const rows = perRow(whole);
      assert.ok(Math.max(...rows) >= 4 * Math.min(...rows), "fewer arrows near the poles");
    }
  });

  it("gives a region on a globe one spacing, without a seam where rows would thin out", () => {
    const states: ArrowView = {
      center: [-98, 39],
      zoom: 4,
      bbox: [-125, 24, -71, 54],
      globe: true,
    };
    const rows = perRow(states);
    assert.ok(rows.length > 10 && Math.max(...rows) - Math.min(...rows) <= 1, rows.join());
    const all = gaps(states);
    assert.ok(Math.min(...all) >= 35 && Math.max(...all) <= 73);
  });

  it("leaves the arrows where they are when the map pans or zooms in", () => {
    const before = new Map(arrowPlaces(arrowGrid(view([10, 45], 5))).map((at) => [at.id, at]));
    const panned = arrowPlaces(arrowGrid(view([11.3, 44.2], 5)));
    const shared = panned.filter((at) => before.has(at.id));
    assert.ok(shared.length > panned.length / 2, `${shared.length} of ${panned.length}`);
    for (const at of shared) assert.deepEqual(at, before.get(at.id));

    // Zoomed in, what is left of the view has every arrow it had and new ones between.
    let far = [...before.values()];
    for (const zoom of [5.5, 6, 6.5]) {
      const closer = new Map(arrowPlaces(arrowGrid(view([10, 45], zoom))).map((at) => [at.id, at]));
      const [west, south, east, north] = view([10, 45], zoom).bbox;
      const kept = far.filter(
        ({ lng, lat }) => lng > west && lng < east && lat > south && lat < north,
      );
      assert.ok(kept.length > 100 && closer.size > 1.5 * kept.length, `${kept.length} kept`);
      for (const at of kept) {
        const same = closer.get(at.id);
        assert.ok(same && Math.abs(same.lng - at.lng) < 1e-9 && Math.abs(same.lat - at.lat) < 1e-9);
      }
      far = [...closer.values()];
    }
  });

  it("gives every place an exact id of its own, down to the deepest zoom", () => {
    for (const places of [
      arrowPlaces(arrowGrid(view([179.9999, -84.9], 24))),
      // More than once around the world.
      arrowPlaces(arrowGrid(view([170, 0], 1))),
    ]) {
      assert.ok(places.length > 100);
      assert.equal(new Set(ids(places)).size, places.length);
      assert.ok(
        places.every(({ id, lng }) => Number.isSafeInteger(id) && lng >= -180 && lng < 180),
      );
    }
  });

  it("follows a view across 180 degrees, however its box is written", () => {
    const across = view([179, 0], 4);
    const [west, south, east, north] = across.bbox;
    assert.ok(east > 180);
    const wrapped = { ...across, bbox: [west, south, east - 360, north] as const };
    assert.deepEqual(arrowPlaces(arrowGrid(wrapped)), arrowPlaces(arrowGrid(across)));
    const lngs = arrowPlaces(arrowGrid(across)).map((at) => at.lng);
    assert.ok(lngs.some((lng) => lng > 170) && lngs.some((lng) => lng < -170));
  });

  it("holds at most 4,000 arrows for a tilted map that sees far", () => {
    const { center, zoom } = view([10, 0], 9);
    for (const globe of [false, true]) {
      const tilted: ArrowView = { center, zoom, bbox: [-10, -15, 30, 25], globe };
      const count = arrowPlaces(arrowGrid(tilted)).length;
      assert.ok(count > 1000 && count <= 4000, `${count} arrows`);
    }
  });

  it("knows which views its arrows still serve", () => {
    const grid = arrowGrid(view([10, 45], 5));
    const wider = widerArrowGrid(grid);
    assert.ok(coversArrowGrid(grid, grid));
    assert.ok(coversArrowGrid(wider, arrowGrid(view([12, 44], 5))), "a short pan");
    assert.ok(!coversArrowGrid(grid, wider));
    assert.ok(!coversArrowGrid(wider, arrowGrid(view([25, 45], 5))), "a long pan");
    assert.ok(!coversArrowGrid(wider, arrowGrid(view([10, 45], 5.5))), "twice as many arrows");
    assert.ok(!coversArrowGrid(wider, arrowGrid(view([10, 45], 6))), "four times as many");
    assert.ok(!coversArrowGrid(wider, { ...grid, chessboard: true }));
    assert.ok(!coversArrowGrid(wider, { ...grid, thinsOut: true }));
    // The same place, a turn around the world later.
    assert.ok(coversArrowGrid(wider, arrowGrid(view([370, 45], 5))));
    const world = widerArrowGrid(arrowGrid(view([0, 0], 1)));
    assert.ok(coversArrowGrid(world, arrowGrid(view([200, 0], 1))));
  });
});

/** Evenly spaced coordinates. */
const axis = (first: number, step: number, count: number) =>
  Float64Array.from({ length: count }, (_, index) => first + index * step);

/** A field whose components are given as functions of the grid's x and y; counts its reads. */
function fieldOf(
  x: Float64Array,
  y: Float64Array,
  chunk: { rows: number; columns: number },
  wind: (x: number, y: number) => [number, number],
  more: { project?: (lngLat: [number, number]) => [number, number]; alongGrid?: boolean } = {},
) {
  const reads: string[] = [];
  const field = new VectorField(
    { x, y, project: more.project ?? null, alongGrid: more.alongGrid ?? false },
    chunk,
    async (row, column): Promise<VectorBlock> => {
      reads.push(`${row},${column}`);
      const values: [number, number][] = [];
      for (const gridY of y.slice(row * chunk.rows, (row + 1) * chunk.rows)) {
        for (const gridX of x.slice(column * chunk.columns, (column + 1) * chunk.columns)) {
          values.push(wind(gridX, gridY));
        }
      }
      return {
        u: Float32Array.from(values, ([u]) => u),
        v: Float32Array.from(values, ([, v]) => v),
      };
    },
  );
  /** The vector at a place, once what it needs is read. */
  const at = async (lng: number, lat: number) => {
    await field.load(field.missing([{ id: 0, lng, lat }]), () => true);
    return field.at(lng, lat);
  };
  return { field, reads, at };
}

/** A world grid of 10 degrees, whose chunks do not divide it evenly. */
const world = (wind: (x: number, y: number) => [number, number], firstLng = -180) =>
  fieldOf(axis(firstLng, 10, 36), axis(90, -10, 19), { rows: 7, columns: 15 }, wind);

describe("VectorField", () => {
  it("interpolates between the four cells around a place, across chunks too", async () => {
    const { at, reads } = world((x, y) => [x, y]);
    // Inside a chunk, between four of them (columns 14 and 15, rows 6 and 7), and in the last one,
    // which is smaller than the others.
    for (const [lng, lat] of [
      [12.5, 42.5],
      [-35, 25],
      [165, -85],
    ]) {
      assert.deepEqual(await at(lng, lat), { east: lng, north: lat });
    }
    assert.equal(new Set(reads).size, reads.length, "no chunk is read twice");
  });

  it("joins the first and last columns of a grid around the world", async () => {
    for (const firstLng of [-180, 0]) {
      const last = firstLng + 350;
      const { at } = world((x) => [x === last ? 10 : x === firstLng ? 20 : 0, 0], firstLng);
      assert.deepEqual(await at(last + 5, 0), { east: 15, north: 0 });
      assert.deepEqual(await at(last + 5 - 360, 0), { east: 15, north: 0 });
    }
  });

  it("has nothing outside a regional grid or where data is missing", async () => {
    const { at } = fieldOf(axis(0, 1, 10), axis(50, -1, 10), { rows: 10, columns: 10 }, (x) => [
      x > 5 ? Number.NaN : 1,
      0,
    ]);
    assert.deepEqual(await at(3.3, 45), { east: 1, north: 0 });
    // Next to missing cells, it is the nearest cell's.
    assert.deepEqual(await at(5.4, 45), { east: 1, north: 0 });
    assert.equal(await at(5.6, 45), null);
    assert.equal(await at(20, 45), null);
    assert.equal(await at(3, 60), null);
  });

  it("turns winds along a projected grid to true north", async () => {
    // The Lambert conformal grid of NOAA's HRRR, whose documentation gives the angle between its
    // y axis and true north as sin(38.5°) times the degrees of longitude from 97.5° west.
    const lambert = "+proj=lcc +lat_1=38.5 +lat_2=38.5 +lat_0=38.5 +lon_0=-97.5 +R=6371229";
    const project = (lngLat: [number, number]) =>
      proj4("EPSG:4326", lambert, lngLat) as [number, number];
    const turn = (lng: number) => (Math.sin((38.5 * Math.PI) / 180) * (lng + 97.5) * Math.PI) / 180;
    // A wind of 10 m/s toward true east, as the grid holds it.
    const eastward = (x: number, y: number): [number, number] => {
      const [lng] = proj4(lambert, "EPSG:4326", [x, y]) as [number, number];
      return [10 * Math.cos(turn(lng)), 10 * Math.sin(turn(lng))];
    };
    const x = axis(-2_700_000, 60_000, 91);
    const y = axis(-1_600_000, 60_000, 54);
    const chunk = { rows: 54, columns: 91 };
    const { at } = fieldOf(x, y, chunk, eastward, { project, alongGrid: true });
    for (const [lng, lat] of [
      [-120, 45],
      [-97.5, 38.5],
      [-72, 42],
    ]) {
      const vector = await at(lng, lat);
      assert.ok(vector, `${lng}, ${lat}`);
      assert.ok(Math.abs(vector.east - 10) < 0.05 && Math.abs(vector.north) < 0.05, `at ${lng}`);
    }
    // Without the turn, the wind in the west would point 14 degrees off.
    const unturned = await fieldOf(x, y, chunk, eastward, { project }).at(-120, 45);
    assert.ok(unturned && Math.abs(unturned.north) > 2);
  });

  it("reads each chunk once, also for two views at the same time", async () => {
    const { field, reads } = world(() => [1, 1]);
    const chunks = field.missing(arrowPlaces(arrowGrid(view([0, 0], 1))));
    assert.equal(chunks.length, 9);
    await Promise.all([field.load(chunks, () => true), field.load(chunks, () => true)]);
    assert.equal(reads.length, 9);
    assert.deepEqual(field.missing(arrowPlaces(arrowGrid(view([0, 0], 1)))), []);
  });

  it("leaves chunks unread once the arrows are not wanted, and tries a failed one again", async () => {
    let failing = true;
    let reads = 0;
    const field = new VectorField(
      { x: axis(-180, 10, 36), y: axis(90, -10, 19), project: null, alongGrid: false },
      { rows: 1, columns: 1 },
      async () => {
        reads += 1;
        if (failing) throw new Error("offline");
        return { u: Float32Array.of(1), v: Float32Array.of(1) };
      },
    );
    const chunks = field.missing(arrowPlaces(arrowGrid(view([0, 0], 1))));
    assert.ok(chunks.length > 100);
    await field.load(chunks, () => reads < 3).catch(() => {});
    assert.ok(reads <= 8, `${reads} chunks read`);

    await assert.rejects(
      field.load(chunks.slice(0, 1), () => true),
      /offline/,
    );
    failing = false;
    await field.load(chunks.slice(0, 1), () => true);
    assert.ok(!field.missing(arrowPlaces(arrowGrid(view([0, 0], 1)))).includes(chunks[0]));
  });

  it("evicts the least recently used decoded blocks once maxBytes is exceeded", async () => {
    const reads: string[] = [];
    // Each 2x2 block holds two 16-byte Float32Arrays (32 bytes); cap at 64 bytes (2 blocks).
    const field = new VectorField(
      { x: axis(0, 10, 6), y: axis(30, -10, 2), project: null, alongGrid: false },
      { rows: 2, columns: 2 },
      async (row, column) => {
        reads.push(`${row},${column}`);
        return { u: new Float32Array(4).fill(column + 1), v: new Float32Array(4) };
      },
      64,
    );
    await field.load(["0,0", "0,1"], () => true);
    // Touch block 0,0 via missing so 0,1 becomes the oldest.
    assert.deepEqual(field.missing([{ id: 0, lng: 5, lat: 25 }]), []);
    await field.load(["0,2"], () => true);
    // Block 0,1 was evicted while 0,0 and 0,2 remain cached.
    assert.deepEqual(field.missing([{ id: 0, lng: 5, lat: 25 }]), []);
    assert.deepEqual(field.missing([{ id: 1, lng: 45, lat: 25 }]), []);
    assert.deepEqual(field.missing([{ id: 2, lng: 25, lat: 25 }]), ["0,1"]);
    assert.deepEqual(reads, ["0,0", "0,1", "0,2"]);
  });

  it("stops queuing more chunks once one chunk read fails", async () => {
    let reads = 0;
    const field = new VectorField(
      { x: axis(-180, 10, 36), y: axis(90, -10, 19), project: null, alongGrid: false },
      { rows: 1, columns: 1 },
      async () => {
        reads += 1;
        await new Promise((resolve) => setTimeout(resolve, 1));
        throw new Error("boom");
      },
    );
    const chunks = Array.from({ length: 30 }, (_, i) => `0,${i}`);
    await assert.rejects(
      field.load(chunks, () => true),
      /boom/,
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    // Only the initial parallel batch should have started, not all 30 chunks.
    assert.ok(reads <= 6, `expected at most 6 reads, got ${reads}`);
  });
});

describe("arrowFeatures", () => {
  const places = [{ id: 7, lng: 12.3456789, lat: 45 }];

  it("gives a wind the direction it comes from, and a current the one it goes to", async () => {
    const { field, at } = world(() => [3, 4]);
    await at(12, 45);
    assert.deepEqual(arrowFeatures(field, places, true).features, [
      {
        type: "Feature",
        id: 7,
        properties: { "speed (m/s)": 5, direction: 217 },
        geometry: { type: "Point", coordinates: [12.345679, 45] },
      },
    ]);
    assert.equal(arrowFeatures(field, places, false).features[0].properties?.direction, 37);
    const [wind, current] = ["wind_u_10m", "sea_water_velocity_u_surface"].map((name) =>
      namedByOrigin({ u: variable(name), v: variable(name) }),
    );
    assert.deepEqual([wind, current], [true, false]);
  });

  it("draws none for a chunk that is not read", () => {
    assert.deepEqual(arrowFeatures(world(() => [3, 4]).field, places, true).features, []);
  });

  it("styles the layer by the fields it writes", async () => {
    const { field, at } = world(() => [3, 4]);
    await at(12, 45);
    const [arrow] = arrowFeatures(field, places, true).features;
    const style = arrowLayerStyle(20, true);
    assert.equal(arrow.properties?.[style.geometryGeneratorArrowProperty ?? ""], 5);
    assert.equal(arrow.properties?.[style.geometryGeneratorArrowBearingProperty ?? ""], 217);
    assert.equal(style.geometryGeneratorArrowMaxValue, 20);
    assert.equal(style.geometryGeneratorArrowBearingFrom, true);
    // The layer's symbol in the lists is that of its points, which the map does not show.
    assert.equal(style.fillColor, style.geometryGeneratorArrowPositiveColor);
  });

  it("styles a wind that moves from the start like one that is changed to it later", () => {
    const arrows = { ...DEFAULT_LAYER_STYLE, ...arrowLayerStyle(20, true) };
    const moving = { ...DEFAULT_LAYER_STYLE, ...arrowLayerStyle(20, true, true) };
    assert.notDeepEqual(moving, arrows);
    assert.deepEqual({ ...arrows, ...windLookChange(arrows, true) }, moving);
    assert.deepEqual({ ...moving, ...windLookChange(moving, false) }, arrows);
  });
});

describe("arrowScale", () => {
  const scale = (...speeds: number[]) =>
    arrowScale({
      type: "FeatureCollection",
      features: speeds.map((speed) => ({
        type: "Feature",
        properties: { "speed (m/s)": speed },
        geometry: { type: "Point", coordinates: [0, 0] },
      })),
    });

  it("is a round number that a few storms do not raise", () => {
    assert.equal(scale(...Array.from({ length: 99 }, () => 9), 70), 10);
    assert.equal(scale(0.17), 0.2);
    assert.equal(scale(10.4), 15);
    assert.equal(scale(0.29, 0.29), 0.3);
    assert.equal(scale(50, 50, 50), 50);
    assert.equal(scale(0, 0), 1);
    assert.equal(scale(), 1);
  });
});

describe("readArrows", () => {
  const source = (wind: ReturnType<typeof world>, maxChunks = 100) => ({
    byOrigin: true,
    maxChunks,
    field: () => wind.field,
  });

  it("reads only the chunks in view, and draws past its edges where they reach", async () => {
    const wind = world(() => [1, 0]);
    const at = view([-105, 55], 5);
    const read = await readArrows(source(wind), {}, at, () => true);
    assert.ok(read);
    assert.deepEqual(wind.reads, ["0,0"]);
    // The chunk reaches past the view on every side, so the arrows serve a short pan as well.
    assert.deepEqual(read.grid, widerArrowGrid(arrowGrid(at)));
    assert.equal(read.arrows.features.length, arrowPlaces(read.grid).length);
    assert.equal(read.field, wind.field);
  });

  it("claims no more than the view where a wider one would need another chunk", async () => {
    const wind = world(() => [1, 0]);
    // The chunk ends at 40° west, two degrees past the right edge of this view.
    const at = view([-56, 55], 5);
    const read = await readArrows(source(wind), {}, at, () => true);
    assert.deepEqual(wind.reads, ["0,0"]);
    assert.deepEqual(read?.grid, arrowGrid(at));
  });

  it("starts at the middle of the view, and stops at the most chunks it may read", async () => {
    const wind = world(() => [1, 0]);
    // The nearest arrows to 175° east are at 180° and 162° east, on two sides of the grid's edge.
    await readArrows(source(wind, 2), {}, view([175, 5], 1), () => true);
    assert.deepEqual(wind.reads, ["1,0", "1,2"]);
  });

  it("returns nothing once another view has taken over", async () => {
    const wind = world(() => [1, 0]);
    let current = true;
    const reading = readArrows(source(wind), {}, view([0, 0], 1), () => current);
    current = false;
    assert.equal(await reading, null);
  });

  it("keeps all chunks of an active read until arrows are sampled, then trims to maxBytes", async () => {
    // Each 7x15 chunk is 840 bytes; cap at 900 bytes so only 1 chunk fits at rest.
    const reads: string[] = [];
    const x = axis(-180, 10, 36);
    const y = axis(90, -10, 19);
    const field = new VectorField(
      { x, y, project: null, alongGrid: false },
      { rows: 7, columns: 15 },
      async (row, column) => {
        reads.push(`${row},${column}`);
        const count = Math.min(7, y.length - row * 7) * Math.min(15, x.length - column * 15);
        return { u: new Float32Array(count).fill(3), v: new Float32Array(count).fill(4) };
      },
      900,
    );
    // Straddles 4 chunks around (-35, 25).
    const at = view([-35, 25], 4);
    const read = await readArrows(
      { byOrigin: true, maxChunks: 10, field: () => field },
      {},
      at,
      () => true,
    );
    assert.ok(read);
    assert.ok(reads.length >= 4, `expected multi-chunk read, got ${reads.length}`);
    // Every place in the view grid was sampled despite exceeding maxBytes during the read.
    assert.ok(
      read.arrows.features.length >= arrowPlaces(arrowGrid(at)).length,
      "no in-view arrows were dropped by mid-read eviction",
    );
    // After readArrows finishes, excess blocks were trimmed down to maxBytes.
    assert.ok(field.missing(arrowPlaces(arrowGrid(at))).length >= reads.length - 1);
  });

  it("keeps the middle of the view when it trims", async () => {
    // Four chunks meet at 35° west and 25° north, and only one of 840 bytes fits at rest.
    for (const center of [
      [-45, 35],
      [-25, 35],
      [-45, 15],
      [-25, 15],
    ] as const) {
      const x = axis(-180, 10, 36);
      const y = axis(90, -10, 19);
      let reads = 0;
      const field = new VectorField(
        { x, y, project: null, alongGrid: false },
        { rows: 7, columns: 15 },
        async (row, column) => {
          reads += 1;
          const count = Math.min(7, y.length - row * 7) * Math.min(15, x.length - column * 15);
          return { u: new Float32Array(count).fill(3), v: new Float32Array(count).fill(4) };
        },
        900,
      );
      const source = { byOrigin: true, maxChunks: 10, field: () => field };
      const at = view([...center], 4);
      assert.ok(await readArrows(source, {}, at, () => true));
      assert.equal(reads, 4);
      const away = ({ lng, lat }: { lng: number; lat: number }) =>
        Math.hypot(lng - center[0], lat - center[1]);
      const [middle] = arrowPlaces(arrowGrid(at)).sort((a, b) => away(a) - away(b));
      assert.deepEqual(field.missing([middle]), []);
    }
  });

  it("retains a bounded set of loaded blocks for moving lines until released", async () => {
    // Each 7x15 chunk is 840 bytes; cap at 900 bytes (1 chunk at rest), bounded line retention at
    // 1800 bytes (2 chunks).
    const x = axis(-180, 10, 36);
    const y = axis(90, -10, 19);
    const field = new VectorField(
      { x, y, project: null, alongGrid: false },
      { rows: 7, columns: 15 },
      async (row, column) => {
        const count = Math.min(7, y.length - row * 7) * Math.min(15, x.length - column * 15);
        return { u: new Float32Array(count).fill(3), v: new Float32Array(count).fill(4) };
      },
      900,
    );
    const at = view([-35, 25], 4);
    const releases: Array<() => void> = [];
    const read = await readArrows(
      { byOrigin: true, maxChunks: 10, field: () => field },
      {},
      at,
      () => true,
      (loadedField, chunks) => {
        releases.push(loadedField.retainWithin(chunks, 1800));
      },
    );
    assert.ok(read);
    assert.equal(releases.length, 1);
    const places = arrowPlaces(arrowGrid(at));
    const totalChunks = field.chunksFor(places).length;
    // Two chunks fit in the 1800-byte line budget while retained.
    assert.equal(totalChunks - field.missing(places).length, 2);
    releases[0]();
    // Releasing trims back down to the resting 900-byte cap (1 chunk).
    assert.equal(totalChunks - field.missing(places).length, 1);
  });
});
