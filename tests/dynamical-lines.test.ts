import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { VectorField } from "../packages/plugins/src/plugins/dynamical-arrows";
import {
  DriftingLines,
  LINE_NUMBERS,
  LINE_SECONDS,
  latitudeAt,
  type LineView,
  MAX_LINES,
  mercatorYAt,
  WindSamples,
} from "../packages/plugins/src/plugins/dynamical-lines";
import { seedRandom } from "./helpers/seeded-random";

type Wind = [east: number, north: number] | null;

/** A field with a wind for every place, that counts how often it is asked. */
function fieldOf(windAt: (lng: number, lat: number) => Wind) {
  const field = {
    asked: 0,
    at(lng: number, lat: number) {
      field.asked += 1;
      const wind = windAt(lng, lat);
      return wind && { east: wind[0], north: wind[1] };
    },
  };
  return field;
}
const samplesOf = (field: object) => new WindSamples(field as unknown as VectorField);

/** The time that the code under test sees, in milliseconds. */
let clock = 0;
let restoreRandom: () => void;

beforeEach(() => {
  clock = 0;
  mock.method(performance, "now", () => clock);
  restoreRandom = seedRandom();
});

afterEach(() => {
  mock.restoreAll();
  restoreRandom();
});

describe("the Mercator square", () => {
  it("has a latitude for each y, and back", () => {
    assert.equal(latitudeAt(0.5), 0);
    assert.ok(Math.abs(latitudeAt(0) - 85.051129) < 1e-6);
    for (const lat of [-88, -60, 0, 12.5, 85, 88]) {
      assert.ok(Math.abs(latitudeAt(mercatorYAt(lat)) - lat) < 1e-9, String(lat));
    }
  });
});

describe("WindSamples", () => {
  const smooth = (lng: number, lat: number): Wind => [
    10 * Math.sin((lng * Math.PI) / 180),
    lat / 10,
  ];
  const windAt = (samples: WindSamples, x: number, y: number) => {
    const out = new Float64Array(2);
    samples.at(x, y, out);
    return [...out];
  };
  const isNear = (wind: number[], expected: Wind, message?: string) => {
    assert.ok(expected);
    for (const part of [0, 1]) {
      assert.ok(Math.abs(wind[part] - expected[part]) < 0.02, `${message}: ${wind}, ${expected}`);
    }
  };

  it("has the wind of the field at every place, also past the ends of a flat map", () => {
    const samples = samplesOf(fieldOf(smooth));
    samples.begin(3);
    for (const y of [-0.05, 0.02, 0.31, 0.5, 0.777, 1.05]) {
      for (const x of [0.001, 0.123, 0.5, 0.999]) {
        const wind = windAt(samples, x, y);
        isNear(wind, smooth(x * 360 - 180, latitudeAt(y)), `${x}, ${y}`);
        // Where a flat map repeats the world, it is the same wind.
        for (const world of [1, -2]) {
          const [east, north] = windAt(samples, x + world, y);
          assert.ok(Math.hypot(east - wind[0], north - wind[1]) < 1e-6, `${x + world}, ${y}`);
        }
      }
    }
  });

  it("asks the field once for each place, until the map is at another scale", () => {
    const field = fieldOf(smooth);
    const samples = samplesOf(field);
    samples.begin(3);
    const places = () => {
      for (let step = 0; step < 50; step += 1) windAt(samples, 0.501 + step / 3000, 0.501);
    };
    places();
    const { asked } = field;
    assert.ok(asked > 0);
    places();
    samples.begin(3.2);
    places();
    assert.equal(field.asked, asked);
    samples.begin(4);
    places();
    assert.ok(field.asked > asked);
  });

  it("has the wind of the same places at another scale", () => {
    const samples = samplesOf(fieldOf(smooth));
    for (const zoom of [-3, 0, 2, 3, 2, 24]) {
      samples.begin(zoom);
      for (let index = 0; index < 200; index += 1) {
        const [x, y] = [((index * 0.37) % 3) - 1, (index * 0.23) % 1];
        const wind = windAt(samples, x, y);
        const expected = smooth(x * 360 - 180, latitudeAt(y));
        assert.ok(expected);
        // Samples are 5.6 degrees apart at zoom 0, between which this wind is not quite even.
        const most = zoom <= 0 ? 0.3 : 0.05;
        const far = Math.hypot(wind[0] - expected[0], wind[1] - expected[1]);
        assert.ok(far < most, `${wind} at ${x}, ${y} and zoom ${zoom}, for ${expected}`);
      }
    }
  });

  it("does not keep the samples of a whole journey", () => {
    const field = fieldOf(smooth);
    const samples = samplesOf(field);
    samples.begin(9);
    const visit = (stop: number) =>
      windAt(samples, ((stop % 100) + 0.5) / 100, (Math.floor(stop / 100) + 0.5) / 100);
    for (let stop = 0; stop < 2500; stop += 1) visit(stop);
    field.asked = 0;
    visit(2499);
    assert.equal(field.asked, 0);
    visit(0);
    assert.ok(field.asked > 0);
  });

  it("takes new samples for a few milliseconds of a frame, and asks the field itself after", () => {
    const field = fieldOf((lng, lat) => {
      clock += 0.01;
      return smooth(lng, lat);
    });
    const samples = samplesOf(field);
    samples.begin(6);
    const place = (index: number) => [(index % 40) / 40 + 0.01, Math.floor(index / 40) / 20 + 0.01];
    for (let index = 0; index < 400; index += 1) {
      const [x, y] = place(index);
      isNear(windAt(samples, x, y), smooth(x * 360 - 180, latitudeAt(y)));
    }
    // Two squares of 17 by 17 samples fit in the time, and the rest was asked for one by one.
    assert.equal(field.asked, 2 * 289 + 398);
    assert.ok(clock < 10, `${clock} ms`);
    // The next frame goes on where this one stopped.
    samples.begin(6);
    field.asked = 0;
    windAt(samples, ...(place(0) as [number, number]));
    assert.equal(field.asked, 0);
    windAt(samples, ...(place(5) as [number, number]));
    assert.equal(field.asked, 289);
  });

  it("looks again for wind only where there was none", () => {
    let hasEast = false;
    const field = fieldOf((lng, lat) => (lng < 0 || hasEast ? smooth(lng, lat) : null));
    const samples = samplesOf(field);
    samples.begin(4);
    const west = windAt(samples, 0.21, 0.4);
    assert.ok(west.every(Number.isFinite));
    assert.deepEqual(windAt(samples, 0.81, 0.4), [NaN, NaN]);
    hasEast = true;
    assert.deepEqual(windAt(samples, 0.81, 0.4), [NaN, NaN]);
    samples.refresh();
    field.asked = 0;
    assert.deepEqual(windAt(samples, 0.21, 0.4), west);
    assert.equal(field.asked, 0);
    isNear(windAt(samples, 0.81, 0.4), smooth(0.81 * 360 - 180, latitudeAt(0.4)));
  });
});

describe("DriftingLines", () => {
  const FULL_SPEED = 20;
  const PACE = 100;
  const FRAME = 1 / 30;

  /** A flat map of 1200 by 800 pixels with a place in its middle. */
  const flatView = (zoom: number, x = 0.5, y = 0.5, more: Partial<LineView> = {}): LineView => {
    const world = 512 * 2 ** zoom;
    const { width, height } = { width: 1200, height: 800, ...more };
    const west = x - width / world / 2;
    const north = y - height / world / 2;
    return {
      zoom,
      width,
      height,
      globe: false,
      middleX: x,
      middle: y,
      placeAt: (pixelX, pixelY) => [west + pixelX / world, north + pixelY / world],
      pixelAt(placeX, placeY, out) {
        out[0] = (placeX - west) * world;
        out[1] = (placeY - north) * world;
      },
      ...more,
    };
  };

  interface Line {
    x: number;
    y: number;
    life: number;
  }
  const at = (places: Float64Array, line: number): Line => {
    const [x, y, life] = places.subarray(line * LINE_NUMBERS, (line + 1) * LINE_NUMBERS);
    return { x, y, life };
  };
  const all = (lines: DriftingLines): Line[] =>
    Array.from({ length: lines.count }, (_, line) => at(lines.now, line));

  const drift = (view: LineView, windAt: (lng: number, lat: number) => Wind) => {
    const lines = new DriftingLines();
    const samples = samplesOf(fieldOf(windAt));
    const move = (seconds = FRAME, now = view) =>
      lines.move(seconds, now, samples, FULL_SPEED, PACE);
    // The first call only finds places for them.
    move(0);
    return { lines, samples, move };
  };

  /** How far each line went in a frame, in pixels to the right and down, if it did not start anew. */
  const steps = (view: LineView, wind: Wind) => {
    const { lines, move } = drift(view, () => wind);
    const before = all(lines);
    move(0.05);
    const world = 512 * 2 ** view.zoom;
    const moved = all(lines).flatMap((line, index) =>
      line.life === before[index].life
        ? [{ ...line, right: line.x - before[index].x, down: line.y - before[index].y }]
        : [],
    );
    assert.ok(moved.length > 0.9 * lines.count);
    return moved.map((line) => ({ ...line, right: line.right * world, down: line.down * world }));
  };

  it("moves lines along the wind, at a pace that goes by its speed", () => {
    const view = flatView(4);
    const expect = (wind: Wind, right: number, down: number) => {
      for (const step of steps(view, wind)) {
        assert.ok(Math.hypot(step.right - right, step.down - down) < 1e-6, JSON.stringify(step));
      }
    };
    expect([20, 0], 5, 0);
    expect([-5, 0], -1.25, 0);
    expect([0, 10], 0, -2.5);
    // Any faster and they would leave gaps, so storms look alike in length as arrows do.
    expect([60, -80], 3, 4);
    expect([0, 0], 0, 0);
  });

  it("goes by the ground on a globe, whose middle has the scale of a flat map", () => {
    const view = flatView(3, 0.5, mercatorYAt(60), { globe: true });
    for (const { y, right } of steps(view, [20, 0])) {
      // A parallel is as long on a globe as the cosine of its latitude, and on a flat map all are.
      const wider = Math.cos(Math.PI / 3) / Math.cos((latitudeAt(y) * Math.PI) / 180);
      assert.ok(Math.abs(right - 5 * wider) < 1e-6, `${right} at ${latitudeAt(y)}`);
    }
  });

  it("goes round a storm without being thrown out of it", () => {
    // Every line turns by a tenth of a radian a frame.
    const turn = (0.1 / FRAME) * (FULL_SPEED / PACE) * 512 * 2 ** 6;
    const { lines, move } = drift(flatView(6), (lng, lat) => [
      -turn * (mercatorYAt(lat) - 0.5),
      -turn * ((lng + 180) / 360 - 0.5),
    ]);
    const distance = ({ x, y }: Line) => Math.hypot(x - 0.5, y - 0.5);
    const before = all(lines);
    for (let frame = 0; frame < 40; frame += 1) move();
    // The fastest ones move at the full speed at most, so only those near the middle count.
    const near = all(lines).filter(
      (line, index) =>
        line.life === before[index].life && distance(before[index]) * 512 * 2 ** 6 < 30,
    );
    assert.ok(near.length > 3, `${near.length} lines`);
    for (const line of near) {
      const start = distance(before[all(lines).findIndex(({ life }) => life === line.life)]);
      assert.ok(Math.abs(distance(line) / start - 1) < 0.01, `${distance(line) / start}`);
    }
  });

  it("keeps the way each line came, and forgets only what has faded out", () => {
    const view = flatView(4);
    const { lines, move } = drift(view, () => [20, 0]);
    const pace = PACE / (512 * 2 ** 4);
    for (let frame = 0; frame < 90; frame += 1) {
      const oldest = (lines.last + 1) % lines.before.length;
      const strength = lines.strength(oldest);
      const kept = lines.last;
      move(FRAME * (0.5 + Math.random()));
      if (lines.last !== kept) assert.equal(strength, 0, `frame ${frame}`);
    }
    const now = all(lines);
    let compared = 0;
    let oldestAge = 0;
    for (const [moment, places] of lines.before.entries()) {
      const age = (1 - lines.strength(moment)) * LINE_SECONDS;
      if (lines.strength(moment) === 0) continue;
      oldestAge = Math.max(oldestAge, age);
      for (const [index, line] of now.entries()) {
        const before = at(places, index);
        // A line that started anew since then is another one, which is not joined to it.
        if (before.life !== line.life) continue;
        compared += 1;
        assert.ok(Math.abs(line.x - before.x - pace * age) < 1e-9, `${age} s before`);
      }
    }
    assert.ok(compared > 5 * lines.count);
    assert.ok(oldestAge > 0.8 * LINE_SECONDS, `they reach ${oldestAge} s back`);
  });

  /** Whether a line has come all the way that is drawn of it. */
  const isWhole = (lines: DriftingLines, index: number): boolean => {
    const shown = lines.before.filter((_, moment) => lines.strength(moment) > 0);
    const { life } = at(lines.now, index);
    return life !== 0 && shown.every((places) => at(places, index).life === life);
  };

  it("has whole lines right after a jump of the map, when a page of an atlas is printed", () => {
    const pixels = (count: number) => count / (512 * 2 ** 4);
    const views: Record<string, LineView> = {
      "a little farther": flatView(4, 0.5 + pixels(400)),
      elsewhere: flatView(4, 0.2, 0.3),
      "over the 180th meridian": flatView(4, 1 - pixels(100)),
      "farther away": flatView(1, 0.5, 0.5),
      closer: flatView(7),
    };
    for (const [name, view] of Object.entries(views)) {
      const start = name.startsWith("over") ? flatView(4, pixels(100)) : flatView(4);
      const { lines, move } = drift(start, () => [20, 0]);
      assert.ok(
        all(lines).every((_, index) => isWhole(lines, index)),
        "in the first picture",
      );
      for (let frame = 0; frame < 30; frame += 1) move();
      const before = all(lines).map((_, index) => isWhole(lines, index));
      move(FRAME, view);
      // Those that were growing go on with it, and all the others are whole.
      const after = all(lines).filter((_, index) => before[index] && !isWhole(lines, index));
      assert.deepEqual(after, [], name);

      // None is left at the length of another scale.
      const oldest = lines.before.findIndex(
        (_, moment) => lines.strength(moment) > 0 && lines.strength(moment) < 1 / 11,
      );
      const age = (1 - lines.strength(oldest)) * LINE_SECONDS;
      for (const [index, { x }] of all(lines).entries()) {
        if (!isWhole(lines, index)) continue;
        const length = (x - at(lines.before[oldest], index).x) * 512 * 2 ** view.zoom;
        assert.ok(Math.abs(length - PACE * age) < 0.01, `${name}: ${length} pixels`);
      }
    }
  });

  it("starts lines right after a jump on the way that leads to where they are", () => {
    // Round the middle, by a tenth of a radian every thirtieth of a second.
    const turn = (0.1 / FRAME) * (FULL_SPEED / PACE) * 512 * 2 ** 6;
    const { lines } = drift(flatView(6), (lng, lat) => [
      -turn * (mercatorYAt(lat) - 0.5),
      -turn * ((lng + 180) / 360 - 0.5),
    ]);
    const distance = ({ x, y }: Line) => Math.hypot(x - 0.5, y - 0.5) * 512 * 2 ** 6;
    const near = all(lines).flatMap((line, index) => (distance(line) < 30 ? [index] : []));
    assert.ok(near.length > 3, `${near.length} lines`);
    for (const index of near) {
      const start = distance(at(lines.now, index));
      for (const [moment, places] of lines.before.entries()) {
        // Less exact than the way they go, which shows least where they fade out.
        const off = Math.abs(distance(at(places, index)) - start);
        const most = 1 + 4 * (1 - lines.strength(moment));
        assert.ok(off < most, `${off} pixels at a strength of ${lines.strength(moment)}`);
      }
      // Round all the way: each part turns by about a quarter of a radian from the one before.
      const way = lines.before.map((places) => at(places, index));
      const headings = way
        .slice(1)
        .map(({ x, y }, part) => Math.atan2(y - way[part].y, x - way[part].x));
      for (const [part, heading] of headings.slice(1).entries()) {
        const turned = Math.abs(
          ((heading - headings[part] + 3 * Math.PI) % (2 * Math.PI)) - Math.PI,
        );
        assert.ok(turned > 0.1 && turned < 0.4, `it turns by ${turned}`);
      }
    }
  });

  it("has whole lines too once more of the wind is read", () => {
    let hasWind = false;
    const { lines, samples, move } = drift(flatView(4), () => (hasWind ? [20, 0] : null));
    for (let frame = 0; frame < 5; frame += 1) move();
    assert.ok(all(lines).every(({ life }) => life === 0));
    hasWind = true;
    samples.refresh();
    lines.wake();
    move();
    assert.ok(all(lines).every((_, index) => isWhole(lines, index)));
  });

  it("lets the other lines grow, which would flicker if they came whole", () => {
    // A map near the 180th meridian, which it is moved over.
    const viewAt = (zoom: number, x: number): LineView => {
      const view = flatView(zoom, x);
      return { ...view, middleX: view.middleX % 1 };
    };
    const { lines, move } = drift(viewAt(4, 0.99), () => [20, 0]);
    const grows = (view: LineView) => {
      const before = all(lines);
      move(FRAME, view);
      const started = all(lines).flatMap(({ life }, index) =>
        life === before[index].life ? [] : [index],
      );
      const isNew = started.every(
        (index) => at(lines.before[lines.last], index).life !== at(lines.now, index).life,
      );
      assert.ok(started.length > 0 && isNew);
    };
    for (let frame = 0; frame < 60; frame += 1) grows(viewAt(4, 0.99));
    // A drag and a zoom go over many frames.
    for (let frame = 0; frame < 30; frame += 1) {
      const zoom = 4 + frame / 10;
      grows(viewAt(zoom, 0.99 + (60 * frame) / (512 * 2 ** zoom)));
    }
  });

  const pixelOf = (view: LineView, { x, y }: Line): number[] => {
    const pixel = new Float64Array(2);
    view.pixelAt(x, y, pixel);
    return [...pixel];
  };

  /** How many lines each part of the screen has, by what it would have if they lay evenly. */
  const shares = (lines: DriftingLines, view: LineView, columns: number, rows: number) => {
    const counts = Array.from({ length: columns * rows }, () => 0);
    for (const line of all(lines)) {
      const [x, y] = pixelOf(view, line);
      const column = Math.floor((x / view.width) * columns);
      const row = Math.floor((y / view.height) * rows);
      const isOnScreen = column >= 0 && column < columns && row >= 0 && row < rows;
      if (line.life && isOnScreen) counts[row * columns + column] += 1;
    }
    // A line for every 330 pixels.
    const even = (view.width * view.height) / 330 / counts.length;
    return counts.map((count) => count / even);
  };
  const expectEven = (list: number[], least: number, most: number, message: string) => {
    const isEven = Math.min(...list) > least && Math.max(...list) < most;
    assert.ok(isEven, `${message}: ${list.map((share) => share.toFixed(2)).join(" ")}`);
  };

  it("spreads lines evenly over the screen, also where the wind gathers them", () => {
    const view = flatView(4);
    const winds: Record<string, (lng: number, lat: number) => Wind> = {
      "to the east": () => [20, 0],
      "to one point": (lng, lat) => [-lng, -lat],
      "from one point": (lng, lat) => [lng, lat],
      "to a front": (lng) => [-12 * Math.max(-1, Math.min(1, lng)), 6],
    };
    for (const [name, windAt] of Object.entries(winds)) {
      const { lines, move } = drift(view, windAt);
      expectEven(shares(lines, view, 6, 4), 0.8, 1.25, `${name}, at first`);
      for (let frame = 0; frame < 300; frame += 1) {
        move();
        // The strip that the wind comes from is the hardest, as lines leave it and none drift in.
        if (frame % 20 === 19) expectEven(shares(lines, view, 12, 1), 0.65, 1.4, name);
      }
    }
  });

  it("has no more lines than there is room for, on however large a screen", () => {
    const { lines } = drift(flatView(4, 0.5, 0.5, { width: 5000, height: 3000 }), () => [1, 1]);
    assert.equal(lines.count, MAX_LINES);
    assert.ok(all(lines).every(({ life }) => life > 0));
  });

  it("fills the ground that comes into view at once", () => {
    const pixels = (count: number) => count / (512 * 2 ** 4);
    const views: Record<string, LineView> = {
      "farther away": flatView(3),
      "to the side": flatView(4, 0.5 + pixels(700), 0.5 + pixels(300)),
      elsewhere: flatView(4, 0.2, 0.3),
      closer: flatView(5),
    };
    for (const [name, view] of Object.entries(views)) {
      const { lines, move } = drift(flatView(4), () => [5, 5]);
      for (let frame = 0; frame < 30; frame += 1) move();
      move(FRAME, view);
      expectEven(shares(lines, view, 6, 4), 0.7, 1.55, name);
    }
  });

  it("keeps the lines that stay in view when the map moves", () => {
    const { lines, move } = drift(flatView(4), () => [5, 5]);
    for (let frame = 0; frame < 30; frame += 1) move();
    const before = all(lines);
    const view = flatView(4, 0.5 + 300 / (512 * 2 ** 4));
    move(FRAME, view);
    const isOnScreen = (line: Line) => {
      const [x, y] = pixelOf(view, line);
      return x > 0 && x < view.width && y > 0 && y < view.height;
    };
    const onScreen = before.flatMap((line, index) => (isOnScreen(line) ? [index] : []));
    assert.ok(onScreen.length > 0.6 * lines.count, `${onScreen.length} lines are in both views`);
    const after = all(lines);
    const kept = onScreen.filter((index) => after[index].life === before[index].life);
    assert.ok(kept.length > 0.95 * onScreen.length, `${kept.length} of ${onScreen.length} stayed`);
  });

  it("starts lines elsewhere once they have left the screen", () => {
    const view = flatView(4);
    const { lines, move } = drift(view, () => [20, 0]);
    for (let frame = 0; frame < 120; frame += 1) {
      move();
      for (const line of all(lines)) {
        // Some are a little beside it, so that no gap opens where the wind comes from.
        const [x, y] = pixelOf(view, line);
        const isNear = x >= -50 && x <= view.width + 50 && y >= -50 && y <= view.height + 50;
        assert.ok(isNear, `frame ${frame}: ${x}, ${y}`);
      }
    }
  });

  it("rests lines where there is no wind, until some is read", () => {
    let hasEast = false;
    const view = flatView(4);
    const { lines, samples, move } = drift(view, (lng) => (lng < 0 || hasEast ? [-5, 0] : null));
    // The first ones came from there, and it is not known where.
    assert.ok(lines.before.every((places) => places.every(Number.isFinite)));
    let before = all(lines);
    for (let frame = 0; frame < 240; frame += 1) {
      move();
      const now = all(lines);
      // One that has just started is not drawn before it has moved.
      const moved = now.filter(({ life }, index) => life && life === before[index].life);
      assert.ok(moved.length > 0 && moved.every(({ x }) => x < 0.5));
      // The others neither come over to where the wind is nor take lines from there.
      expectEven(shares(lines, view, 6, 1).slice(0, 3), 0.75, 1.25, `frame ${frame}`);
      before = now;
    }

    hasEast = true;
    samples.refresh();
    lines.wake();
    move(0);
    expectEven(shares(lines, view, 6, 1), 0.75, 1.25, "with wind everywhere");
  });

  it("looks for wind again soon, as the map may have moved on to where some is", () => {
    const { lines, move } = drift(flatView(4), (lng) => (lng < 0 ? [5, 0] : null));
    for (let frame = 0; frame < 30; frame += 1) move();
    const west = flatView(4, 0.42);
    for (let time = 0; time < 0.5; time += FRAME) move(FRAME, west);
    expectEven(shares(lines, west, 6, 1), 0.75, 1.25, "half a second later");
  });

  it("starts no line where the map shows no ground", () => {
    const view = flatView(4);
    const { placeAt } = view;
    let asked = 0;
    // The left half of the screen is beside the globe.
    view.placeAt = (x, y) => {
      asked += 1;
      return x < 600 ? null : placeAt(x, y);
    };
    const { lines, move } = drift(view, () => [0, 5]);
    for (let frame = 0; frame < 60; frame += 1) {
      asked = 0;
      move();
      // Half of them keep looking, but not all in the same frame, which would take too long.
      assert.ok(asked < 0.15 * lines.count, `${asked} places in frame ${frame}`);
    }
    const parts = shares(lines, view, 6, 1);
    assert.deepEqual(parts.slice(0, 3), [0, 0, 0]);
    expectEven(parts.slice(3), 0.8, 1.3, "on it");
  });

  it("ends lines that the map cannot show any more", () => {
    const { lines, move } = drift(flatView(4), () => [5, 0]);
    // As if the globe had turned, and the left half of its ground were on the far side now.
    const turned = flatView(4);
    const { placeAt, pixelAt } = turned;
    turned.placeAt = (x, y) => (x < 600 ? null : placeAt(x, y));
    turned.pixelAt = (x, y, out) => {
      if (x < 0.5) out.fill(NaN);
      else pixelAt(x, y, out);
    };
    move(FRAME, turned);
    assert.ok(all(lines).every(({ x, life }) => life === 0 || x >= 0.5));
  });
});
