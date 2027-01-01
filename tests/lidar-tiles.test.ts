import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  mapWithLimit,
  onLidarTileFailure,
  reportLidarTileFailure,
  watchLidarTileOpens,
} from "../packages/plugins/src/plugins/lidar-tiles";

type Open = (setId: string, tileId: string, tile: { url: string }) => Promise<string>;

describe("watchLidarTileOpens", () => {
  function watched() {
    const control = {
      prefix: "opened",
      async _openTile(
        this: { prefix: string },
        _setId: string,
        _id: string,
        tile: { url: string },
      ) {
        if (tile.url.includes("bad")) throw new Error("404");
        return `${this.prefix} ${tile.url}`;
      },
    };
    const seen: [string, number][] = [];
    watchLidarTileOpens(control, (setId, failed) => seen.push([setId, failed]));
    return { open: control._openTile as unknown as Open, seen };
  }

  it("passes a tile that opens straight through", async () => {
    const { open, seen } = watched();
    assert.equal(await open("set", "1", { url: "good" }), "opened good");
    assert.deepEqual(seen, []);
  });

  it("counts each failed tile once per set and still rejects", async () => {
    const { open, seen } = watched();
    await assert.rejects(open("a", "1", { url: "bad1" }), /404/);
    await assert.rejects(open("a", "2", { url: "bad1" }), /404/);
    await assert.rejects(open("a", "3", { url: "bad2" }), /404/);
    await assert.rejects(open("b", "4", { url: "bad1" }), /404/);
    assert.deepEqual(seen, [
      ["a", 1],
      ["a", 2],
      ["b", 1],
    ]);
  });

  it("reports the original error when the tile is missing", async () => {
    const control = {
      _openTile: async () => {
        throw new Error("boom");
      },
    };
    const seen: [string, number][] = [];
    watchLidarTileOpens(control, (setId, failed) => seen.push([setId, failed]));
    await assert.rejects(
      (control._openTile as (...args: unknown[]) => Promise<unknown>)("a", "1", undefined),
      /boom/,
    );
    assert.deepEqual(seen, [["a", 1]]);
  });

  it("drops a tile from the count once it opens on a later try", async () => {
    let fail = true;
    const control = {
      async _openTile(_setId: string, _id: string, tile: { url: string }) {
        if (fail) throw new Error("503");
        return tile.url;
      },
    };
    const seen: [string, number][] = [];
    watchLidarTileOpens(control, (setId, failed) => seen.push([setId, failed]));
    const open = control._openTile as unknown as Open;
    await assert.rejects(open("a", "1", { url: "x" }), /503/);
    fail = false;
    assert.equal(await open("a", "2", { url: "x" }), "x");
    fail = true;
    await assert.rejects(open("a", "3", { url: "y" }), /503/);
    assert.deepEqual(seen, [
      ["a", 1],
      ["a", 1],
    ]);
  });

  it("keeps the tile's error when the listener throws", async () => {
    const control = {
      _openTile: async () => {
        throw new Error("404");
      },
    };
    watchLidarTileOpens(control, () => {
      throw new Error("listener");
    });
    await assert.rejects(
      (control._openTile as (...args: unknown[]) => Promise<unknown>)("a", "1", { url: "z" }),
      /404/,
    );
  });

  it("leaves a control without the method alone", () => {
    const control = {};
    watchLidarTileOpens(control, () => assert.fail("nothing to watch"));
    assert.deepEqual(control, {});
  });
});

describe("onLidarTileFailure", () => {
  it("delivers failures until the listener stops", () => {
    const seen: number[] = [];
    const stop = onLidarTileFailure(({ failed }) => seen.push(failed));
    reportLidarTileFailure({ layerId: "a", layerName: "A", failed: 1, total: 3 });
    stop();
    reportLidarTileFailure({ layerId: "a", layerName: "A", failed: 2, total: 3 });
    assert.deepEqual(seen, [1]);
  });

  it("passes a failure whose total is unknown", () => {
    let seen: { total?: number } | undefined;
    const stop = onLidarTileFailure((failure) => (seen = failure));
    reportLidarTileFailure({ layerId: "a", layerName: "A", failed: 1 });
    stop();
    assert.deepEqual(seen, { layerId: "a", layerName: "A", failed: 1 });
  });
});

describe("mapWithLimit", () => {
  it("keeps the order and never runs more than the limit at once", async () => {
    let running = 0;
    let peak = 0;
    const out = await mapWithLimit([5, 1, 4, 2, 3], 2, async (value) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, value));
      running -= 1;
      return value * 10;
    });
    assert.deepEqual(out, [50, 10, 40, 20, 30]);
    assert.equal(peak, 2);
  });

  it("rejects with the first failure", async () => {
    await assert.rejects(
      mapWithLimit([1, 2], 2, async (value) => {
        if (value === 2) throw new Error("two");
        return value;
      }),
      /two/,
    );
  });

  it("starts nothing more after a failure", async () => {
    const started: number[] = [];
    await assert.rejects(
      mapWithLimit([1, 2, 3, 4, 5, 6], 2, async (value) => {
        started.push(value);
        if (value === 1) throw new Error("one");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }),
      /one/,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(started, [1, 2]);
  });
});
