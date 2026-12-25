import type { VectorField } from "./dynamical-arrows";

/**
 * Wind from dynamical.org as lines that drift along it: where each line is, and the wind it
 * follows. A line is the way one particle came in the last second, kept as places on the ground, so
 * it stays where it is when the map moves. Nothing here needs a map; `dynamical-line-layers.ts`
 * draws the lines on one.
 *
 * Places are in the Mercator square: x from 0 at 180 degrees west to 1 at 180 degrees east, and y
 * from 0 in the north to 1 in the south. A globe also shows some ground north and south of it.
 */

/** The latitude at a y of the Mercator square. */
export function latitudeAt(y: number): number {
  return (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
}

/** The y of a latitude, past the ends of the Mercator square too. */
export function mercatorYAt(lat: number): number {
  return 0.5 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / (2 * Math.PI);
}

/** How many times longer a parallel is on a Mercator map than on the ground. */
export function stretchAt(y: number): number {
  return Math.cosh(Math.PI * (1 - 2 * y));
}

/** Samples around the world at zoom 0: one every 8 pixels. */
const SAMPLES_AROUND = 64;

/** Cells along the edge of a square of samples. */
const SQUARE = 16;

/** Most squares kept, enough for the largest screens. Each takes 2.3 kB. */
const MAX_SQUARES = 2000;

/** Milliseconds of a frame to take new samples in. */
const SAMPLING_TIME = 4;

/**
 * A wind sampled about every 8 pixels, where lines ask for it.
 *
 * Every line needs the wind twice a frame, and a sample costs many times less to read than a place
 * in the field, above all on a projected grid.
 */
export class WindSamples {
  private readonly squares = new Map<number, Float32Array>();
  /** Samples around the world. */
  private size = SAMPLES_AROUND;
  private samplingEnds = 0;

  constructor(private readonly field: VectorField) {}

  /** Get ready for a frame at a zoom, which is below 0 near the poles of a small globe. */
  begin(zoom: number): void {
    const size = SAMPLES_AROUND * 2 ** Math.max(0, Math.round(zoom));
    if (size !== this.size) this.squares.clear();
    this.size = size;
    this.samplingEnds = performance.now() + SAMPLING_TIME;
  }

  /** Sample the places without wind again, after more of the field was read. */
  refresh(): void {
    for (const [key, square] of this.squares) if (square.includes(NaN)) this.squares.delete(key);
  }

  /** Put the wind at a place into `out`, as its parts to the east and north; NaN if it has none. */
  at(x: number, y: number, out: Float64Array): void {
    const column = (x - Math.floor(x)) * this.size;
    const row = y * this.size;
    const squareColumn = Math.floor(column / SQUARE);
    const squareRow = Math.floor(row / SQUARE);
    const around = this.size / SQUARE;
    const key = squareRow * around + (squareColumn % around);
    let square = this.squares.get(key);
    if (!square) {
      if (performance.now() > this.samplingEnds) {
        const wind = this.field.at((x - Math.floor(x)) * 360 - 180, latitudeAt(y));
        out[0] = wind ? wind.east : NaN;
        out[1] = wind ? wind.north : NaN;
        return;
      }
      square = this.sample(squareColumn, squareRow);
      if (this.squares.size >= MAX_SQUARES) this.squares.clear();
      this.squares.set(key, square);
    }
    const left = Math.floor(column);
    const top = Math.floor(row);
    const right = column - left;
    const down = row - top;
    const first = 2 * ((top - squareRow * SQUARE) * (SQUARE + 1) + left - squareColumn * SQUARE);
    const below = first + 2 * (SQUARE + 1);
    for (let part = 0; part < 2; part += 1) {
      out[part] =
        (1 - down) * ((1 - right) * square[first + part] + right * square[first + 2 + part]) +
        down * ((1 - right) * square[below + part] + right * square[below + 2 + part]);
    }
  }

  private sample(squareColumn: number, squareRow: number): Float32Array {
    const square = new Float32Array(2 * (SQUARE + 1) ** 2);
    let index = 0;
    for (let row = 0; row <= SQUARE; row += 1) {
      const lat = latitudeAt((squareRow * SQUARE + row) / this.size);
      for (let column = 0; column <= SQUARE; column += 1) {
        const lng = ((squareColumn * SQUARE + column) / this.size) * 360 - 180;
        const wind = this.field.at(lng, lat);
        square[index] = wind ? wind.east : NaN;
        square[index + 1] = wind ? wind.north : NaN;
        index += 2;
      }
    }
    return square;
  }
}

/** What a map shows, for the lines on it. */
export interface LineView {
  zoom: number;
  /** The size of the map in pixels. */
  width: number;
  height: number;
  /** Whether the map is drawn as a globe. */
  globe: boolean;
  /** The place in the map's middle. */
  middleX: number;
  middle: number;
  /** The place at a pixel, or null where the map shows no ground or repeats some. */
  placeAt(x: number, y: number): [number, number] | null;
  /** Put the pixel at a place into `out`, as x and y; NaN where the map cannot show it. */
  pixelAt(x: number, y: number, out: Float64Array): void;
}

/** Most lines on a map, and how many pixels of a smaller one go to each. */
export const MAX_LINES = 6000;
const PIXELS_PER_LINE = 330;

/** Seconds that a line reaches back. */
export const LINE_SECONDS = 0.9;

/** Places kept of each line besides where it is now, and the seconds from one to the next. */
export const LINE_STEPS = 12;
const STEP_SECONDS = LINE_SECONDS / (LINE_STEPS - 1);

/** How many of these places lie on one curve in a line that starts whole. */
const CURVE_STEPS = 3;

/** Seconds a line lasts, at least and at most. */
const LIFE = [1.5, 4.5] as const;

/** Seconds until a line that found no ground or no wind looks for some again. */
const REST = [0.3, 0.6] as const;

/** Any number of a range, so that the lines do not all come to do something in the same frame. */
function anyOf([least, most]: readonly [number, number]): number {
  return least + Math.random() * (most - least);
}

/** Pixels around the screen that have lines too, which are there when they come into view. */
const MARGIN = 50;

/** Pixels along the edge of a cell, a part of the screen that gets its share of the lines. */
const CELL = 70;

/** How many times its share a cell may have, where the wind or a change of zoom gathers lines. */
const CROWD = 1.3;

/** Most places a line looks at to start in a cell that is short of lines. */
const TRIES = 50;

/** A map that moves by more in one frame has jumped: as a part of its width, and in zoom levels. */
const JUMP = 1 / 8;
const ZOOM_JUMP = 0.5;

/** The numbers of a line in {@link DriftingLines.now}: x, y and its life. */
export const LINE_NUMBERS = 3;

/**
 * Lines that drift along a wind.
 *
 * Each lasts a few seconds and then starts anew elsewhere, or they would gather where the wind does.
 * It starts where the screen is short of lines, so that they lie evenly on it, also on ground that
 * has just come into view.
 */
export class DriftingLines {
  /**
   * Where every line is: x, y and a number for the life it is in. A line that starts anew gets
   * another, so what it was before is not joined to it, and one that is nowhere has 0.
   */
  readonly now = new Float64Array(MAX_LINES * LINE_NUMBERS);
  /** The same at {@link LINE_STEPS} earlier moments, of which the next replaces the oldest. */
  readonly before = Array.from(
    { length: LINE_STEPS },
    () => new Float64Array(MAX_LINES * LINE_NUMBERS),
  );
  /** Which moment of {@link before} is the last one. */
  last = LINE_STEPS - 1;
  /** Whether the last move changed all of {@link before}, for lines that started whole. */
  hasNewPast = false;
  /** How many of the lines are in use. */
  count = 0;

  /** Seconds left of each line's life. */
  private readonly left = new Float64Array(MAX_LINES);
  /** The cell of the screen that each line is in. One that is nowhere still takes its place there. */
  private readonly cells = new Int32Array(MAX_LINES);
  /** Seconds the lines have moved for, and when each moment of {@link before} was. */
  private clock = 0;
  private readonly times = Array.from(
    { length: LINE_STEPS },
    (_, moment) => (moment - this.last) * STEP_SECONDS,
  );
  private started = 0;
  /** Where the map was when the lines moved last. */
  private zoom = NaN;
  private middleX = NaN;
  private middle = NaN;

  /** How far a moment is from the end of the lines, where they fade out, as 0 to 1. */
  strength(moment: number): number {
    return Math.max(0, 1 - (this.clock - this.times[moment]) / LINE_SECONDS);
  }

  /** Start the lines that are nowhere again, after more of the wind was read. */
  wake(): void {
    this.zoom = NaN;
    for (let line = 0; line < MAX_LINES; line += 1) {
      if (this.now[line * LINE_NUMBERS + 2] === 0) this.left[line] = 0;
    }
  }

  /** Whether a map has jumped since the lines moved last, or they have not moved on it yet. */
  private hasJumped(view: LineView): boolean {
    const east = view.middleX - this.middleX;
    const pixels =
      Math.hypot(east - Math.round(east), view.middle - this.middle) * 512 * 2 ** view.zoom;
    const levels = Math.abs(view.zoom - this.zoom);
    // At another scale, the lines of before would be far too long or too short.
    if (levels > ZOOM_JUMP) this.left.fill(0);
    this.zoom = view.zoom;
    this.middleX = view.middleX;
    this.middle = view.middle;
    return !(levels <= ZOOM_JUMP && pixels <= JUMP * view.width);
  }

  /**
   * Move the lines on.
   *
   * Args:
   *   seconds: The time since they moved last.
   *   view: What the map shows.
   *   wind: The wind.
   *   fullSpeed: The speed in m/s that moves a line by `pace`. No wind moves it faster.
   *   pace: In pixels per second.
   */
  move(seconds: number, view: LineView, wind: WindSamples, fullSpeed: number, pace: number): void {
    // Before they move, so that the last part of a line is never empty.
    if (this.clock - this.times[this.last] >= STEP_SECONDS) {
      this.last = (this.last + 1) % LINE_STEPS;
      this.before[this.last].set(this.now);
      this.times[this.last] = this.clock;
    }
    this.clock += seconds;
    const width = view.width + 2 * MARGIN;
    const height = view.height + 2 * MARGIN;
    this.count = Math.min(MAX_LINES, Math.ceil((width * height) / PIXELS_PER_LINE));

    wind.begin(view.zoom);
    const scale = pace / fullSpeed / (512 * 2 ** view.zoom);
    // On a globe, the ground at the map's middle has the scale of a flat map there.
    const globeScale = scale / stretchAt(view.middle);
    /** Put the way that a line at a place would go in a second into `out`. */
    const wayAt = (x: number, y: number, out: Float64Array) => {
      wind.at(x, y, out);
      const slowed = Math.min(1, fullSpeed / Math.hypot(out[0], out[1]));
      const length = slowed * (view.globe ? globeScale * stretchAt(y) : scale);
      out[0] *= length;
      out[1] *= -length;
    };
    const way = new Float64Array(2);
    const halfway = new Float64Array(2);
    /**
     * Find the ways of a line at a place and halfway to where it is some seconds later, or was if
     * they are below 0. It gets there by the second one: storms would throw it outward by the first.
     */
    const findWays = (x: number, y: number, time: number) => {
      wayAt(x, y, way);
      wayAt(x + (way[0] * time) / 2, y + (way[1] * time) / 2, halfway);
    };

    const columns = Math.round(width / CELL);
    const rows = Math.round(height / CELL);
    const cellAt = (x: number, y: number): number => {
      const column = Math.floor(((x + MARGIN) / width) * columns);
      const row = Math.floor(((y + MARGIN) / height) * rows);
      const isInCells = column >= 0 && column < columns && row >= 0 && row < rows;
      return isInCells ? row * columns + column : -1;
    };
    /** How many lines each cell has. */
    const crowds = new Uint16Array(columns * rows);
    const share = this.count / crowds.length;

    // A picture may be taken right after a jump, as of each page of a print atlas. The lines that
    // start then have come a way already. Otherwise they grow, as whole ones would flicker.
    this.hasNewPast = this.hasJumped(view);
    const { now, before, times, left, cells } = this;
    /** Give a line the places that it came from, as far as there is wind. */
    const addPast = (index: number) => {
      let x = now[index];
      let y = now[index + 1];
      let time = this.clock;
      for (let curve = 0; curve < LINE_STEPS; curve += CURVE_STEPS) {
        const momentAt = (step: number) => (this.last - curve - step + LINE_STEPS) % LINE_STEPS;
        const end = times[momentAt(CURVE_STEPS - 1)] - time;
        findWays(x, y, end);
        if (Number.isNaN(halfway[0])) return;
        for (let step = 0; step < CURVE_STEPS; step += 1) {
          const moment = momentAt(step);
          const since = times[moment] - time;
          // From the first way to the second, on to the place that this one leads to.
          const bend = since / end;
          before[moment][index] = x + since * (way[0] + bend * (halfway[0] - way[0]));
          before[moment][index + 1] = y + since * (way[1] + bend * (halfway[1] - way[1]));
          before[moment][index + 2] = now[index + 2];
        }
        x += end * halfway[0];
        y += end * halfway[1];
        time += end;
      }
    };

    const pixel = new Float64Array(2);
    const over: number[] = [];
    for (let line = 0; line < this.count; line += 1) {
      const index = line * LINE_NUMBERS;
      left[line] -= seconds;
      if (left[line] > 0 && now[index + 2] !== 0) {
        findWays(now[index], now[index + 1], seconds);
        if (Number.isNaN(halfway[0])) {
          now[index + 2] = 0;
          left[line] = anyOf(REST);
        } else {
          now[index] += seconds * halfway[0];
          now[index + 1] += seconds * halfway[1];
          view.pixelAt(now[index], now[index + 1], pixel);
          cells[line] = cellAt(pixel[0], pixel[1]);
        }
      }
      // A line that has left the cells is in none, which has no crowd to compare.
      if (left[line] > 0 && crowds[cells[line]] < CROWD * share) crowds[cells[line]] += 1;
      else over.push(line);
    }

    for (const line of over) {
      let cell = 0;
      let place: [number, number] = [0, 0];
      for (let tries = 0; tries < TRIES; tries += 1) {
        this.started += 1;
        // Multiples of these two numbers cover a square evenly (the R2 sequence).
        place = [
          ((this.started * 0.7548776662466927) % 1) * width - MARGIN,
          ((this.started * 0.5698402909980532) % 1) * height - MARGIN,
        ];
        cell = cellAt(...place);
        // The shorter a cell is of lines, the likelier it gets this one.
        if (Math.random() < 1 - crowds[cell] / share) break;
      }
      crowds[cell] += 1;
      cells[line] = cell;
      const ground = view.placeAt(...place);
      const index = line * LINE_NUMBERS;
      if (ground) now.set(ground, index);
      // Up to a million, which the graphics card's numbers hold exactly.
      now[index + 2] = ground ? 1 + (this.started % 1e6) : 0;
      left[line] = anyOf(ground ? LIFE : REST);
      if (ground && this.hasNewPast) addPast(index);
    }
  }
}
