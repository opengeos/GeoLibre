// Randomized check of the op-based undo history (#3800) against a plain model.
//
// The store keeps only boundary snapshots in full and stores the rest of the
// undo stack as per-feature patches (packages/core/src/store/undo-history.ts).
// This test drives random edit/undo/redo sequences through the real store and
// compares every step against a model that keeps full snapshots, so a patch
// that rebuilds the wrong features fails here with the seed and the op log.
//
// The model doesn't decide when a step is recorded: grouping (coalesced
// bursts) and size trimming are the store's policy, so the model mirrors
// whether the store pushed or dropped an entry and checks that each step
// restores the right data.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { afterEach, beforeEach, describe, it } from "node:test";
import * as viteHooks from "./helpers/vite-hooks";

registerHooks(viteHooks);
import type { Feature, FeatureCollection } from "geojson";
import {
  clearHistory,
  clearVectorDatasets,
  materializeLayerGeoJson,
  redo,
  undo,
  useAppStore,
  withoutHistory,
} from "../packages/core/src/index";
import {
  getHistoryCoalesceMs,
  getMaxHistoryFeatureCount,
  setHistoryCoalesceMs,
  setMaxHistoryFeatureCount,
} from "../packages/core/src/history";

interface FuzzOptions {
  /** First PRNG seed; each run continues the same stream. */
  seed: number;
  runs: number;
  steps: number;
  /** Group consecutive edits into one undo step (an effectively endless window). */
  coalesce?: boolean;
  /** History feature budget; small values force size trimming. */
  maxFeatures?: number;
  /** Mix in background edits made through `withoutHistory`. */
  backgroundRefreshes?: boolean;
}

/** mulberry32: small, fast, and the same sequence on every platform. */
function createRandom(seed: number) {
  let state = seed | 0;
  const rand = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { rand, pick: (n: number) => Math.floor(rand() * n) };
}

/** The slice of state undo must restore: layers, their opacity, and their features. */
function snapshot(): string {
  return JSON.stringify(
    useAppStore.getState().layers.map((layer) => ({
      id: layer.id,
      opacity: layer.opacity,
      features: materializeLayerGeoJson(layer)?.features ?? null,
    })),
  );
}

/** Point at the first layer and feature where two snapshots differ. */
function describeDifference(expected: string, actual: string): string {
  type Layer = { id: string; opacity: number; features: Feature[] | null };
  const want = JSON.parse(expected) as Layer[];
  const got = JSON.parse(actual) as Layer[];
  if (want.length !== got.length) {
    return `expected ${want.length} layers, got ${got.length}`;
  }
  for (let i = 0; i < want.length; i++) {
    const [w, g] = [want[i], got[i]];
    if (w.id !== g.id) return `layer ${i}: expected id ${w.id}, got ${g.id}`;
    if (w.opacity !== g.opacity) {
      return `layer ${i}: expected opacity ${w.opacity}, got ${g.opacity}`;
    }
    const wf = w.features ?? [];
    const gf = g.features ?? [];
    for (let j = 0; j < Math.max(wf.length, gf.length); j++) {
      if (JSON.stringify(wf[j]) !== JSON.stringify(gf[j])) {
        return [
          `layer ${i}, feature ${j} (${wf.length} features expected, ${gf.length} found)`,
          `  expected: ${JSON.stringify(wf[j])}`,
          `  actual:   ${JSON.stringify(gf[j])}`,
        ].join("\n");
      }
    }
  }
  return "snapshots differ";
}

/** Replace a layer's features through `updateLayer`, the way edit tools do. */
function editFeatures(id: string, edit: (features: Feature[]) => Feature[] | null): boolean {
  const geojson = useAppStore.getState().layers.find((layer) => layer.id === id)?.geojson;
  if (!geojson) return false;
  const next = edit(geojson.features.slice());
  if (!next) return false;
  useAppStore.getState().updateLayer(id, {
    geojson: { ...geojson, features: next } as FeatureCollection,
  });
  return true;
}

/** Run the fuzz and return a failure report, or null when every step matched. */
function runFuzz(options: FuzzOptions): string | null {
  const { rand, pick } = createRandom(options.seed);
  let nextFeatureId = 0;
  const makeFeature = (): Feature => {
    const i = nextFeatureId++;
    return {
      type: "Feature",
      id: `f${i}`,
      geometry: { type: "Point", coordinates: [i * 0.01, i * 0.02] },
      properties: { name: `F${i}`, v: i },
    };
  };
  const makeCollection = (count: number): FeatureCollection => ({
    type: "FeatureCollection",
    features: Array.from({ length: count }, makeFeature),
  });

  type Op = { name: string; tracked: boolean; run: () => boolean };
  const pickOp = (): Op => {
    const ids = useAppStore.getState().layers.map((layer) => layer.id);
    const id = ids.length ? ids[pick(ids.length)] : "";
    const ops: Op[] = [
      {
        name: "editProp",
        tracked: true,
        run: () =>
          editFeatures(id, (f) => {
            if (!f.length) return null;
            const i = pick(f.length);
            f[i] = { ...f[i], properties: { ...f[i].properties, v: pick(1000) } };
            return f;
          }),
      },
      {
        name: "moveGeom",
        tracked: true,
        run: () =>
          editFeatures(id, (f) => {
            if (!f.length) return null;
            const i = pick(f.length);
            f[i] = { ...f[i], geometry: { type: "Point", coordinates: [rand(), rand()] } };
            return f;
          }),
      },
      {
        name: "replaceFeature",
        tracked: true,
        run: () =>
          editFeatures(id, (f) => {
            if (!f.length) return null;
            f[pick(f.length)] = makeFeature();
            return f;
          }),
      },
      {
        name: "insert",
        tracked: true,
        run: () =>
          editFeatures(id, (f) => {
            f.splice(pick(f.length + 1), 0, makeFeature());
            return f;
          }),
      },
      {
        name: "delete",
        tracked: true,
        run: () =>
          editFeatures(id, (f) => {
            if (!f.length) return null;
            f.splice(pick(f.length), 1);
            return f;
          }),
      },
      {
        name: "editAll",
        tracked: true,
        run: () =>
          editFeatures(id, (f) =>
            f.map((x) => ({ ...x, properties: { ...x.properties, v: pick(1000) } })),
          ),
      },
      {
        name: "opacity",
        tracked: true,
        run: () => {
          if (!id) return false;
          useAppStore.getState().updateLayer(id, { opacity: Math.round(rand() * 100) / 100 });
          return true;
        },
      },
      {
        name: "addLayer",
        tracked: true,
        run: () => {
          if (ids.length >= 3) return false;
          useAppStore.getState().addGeoJsonLayer(`L${nextFeatureId}`, makeCollection(2 + pick(5)));
          return true;
        },
      },
      {
        name: "removeLayer",
        tracked: true,
        run: () => {
          if (!id || ids.length <= 1) return false;
          useAppStore.getState().removeLayer(id);
          return true;
        },
      },
    ];
    // A background edit gets no undo step of its own, but undoing an earlier
    // step restores that step's full snapshot and so reverts it too, which is
    // what the model does.
    if (options.backgroundRefreshes) {
      ops.push({
        name: "backgroundRefresh",
        tracked: false,
        run: () => {
          let changed = false;
          withoutHistory(() => {
            changed = editFeatures(id, (f) => {
              if (!f.length) return null;
              const i = pick(f.length);
              f[i] = { ...f[i], properties: { ...f[i].properties, refreshed: pick(1000) } };
              return f;
            });
          });
          return changed;
        },
      });
    }
    return ops[pick(ops.length)];
  };

  for (let run = 0; run < options.runs; run++) {
    clearVectorDatasets();
    setHistoryCoalesceMs(options.coalesce ? 1e9 : 0);
    setMaxHistoryFeatureCount(options.maxFeatures ?? 1e9);
    useAppStore.getState().newProject({ name: "undo fuzz" });
    useAppStore.getState().addGeoJsonLayer("Base", makeCollection(3 + pick(6)));
    clearHistory();

    const past: string[] = [];
    const future: string[] = [];
    let present = snapshot();
    const log: string[] = [];

    for (let step = 0; step < options.steps; step++) {
      let name = "?";
      try {
        const roll = rand();
        if (roll < 0.2) {
          name = "undo";
          undo();
          if (past.length) {
            future.push(present);
            present = past.pop()!;
          }
        } else if (roll < 0.32) {
          name = "redo";
          redo();
          if (future.length) {
            past.push(present);
            present = future.pop()!;
          }
        } else {
          const op = pickOp();
          name = op.name;
          const before = present;
          const layersBefore = useAppStore.getState().layers;
          const depthBefore = useAppStore.temporal.getState().pastStates.length;
          if (!op.run()) {
            log.push(`${name}(skipped)`);
            continue;
          }
          const layersAfter = useAppStore.getState().layers;
          // zundo records whenever a layer object changes identity, even for an
          // update that sets the same value.
          const storeChanged =
            layersBefore.length !== layersAfter.length ||
            layersBefore.some((layer, i) => layer !== layersAfter[i]);
          // Compare depths, not the top entry: a coalesced edit rewrites the top
          // entry in place. A push that also trims or hits zundo's limit of 100
          // leaves the depth flat, so runs stay well under 100 steps and the
          // trimming case runs without coalescing.
          const storePushed = useAppStore.temporal.getState().pastStates.length > depthBefore;
          // Without coalescing every change is its own step.
          if (op.tracked && storeChanged && (options.coalesce ? storePushed : true)) {
            past.push(before);
          }
          if (op.tracked && storeChanged) future.length = 0;
          // A forward edit takes the store's result as the new present; the
          // model checks it when a later undo or redo has to restore it.
          present = snapshot();
        }
      } catch (error) {
        // Keep the seed and op log when the store throws.
        return [
          `seed ${options.seed}, run ${run}, step ${step} (${name}): threw ${String(error)}`,
          `ops: ${log.join(" ")}`,
        ].join("\n");
      }
      log.push(name);
      // Size trimming and the zundo limit drop the oldest steps.
      const storeDepth = useAppStore.temporal.getState().pastStates.length;
      while (past.length > storeDepth) past.shift();

      const actual = snapshot();
      if (actual !== present) {
        return [
          `seed ${options.seed}, run ${run}, step ${step} (${name}): state differs from the model`,
          `ops: ${log.join(" ")}`,
          describeDifference(present, actual),
        ].join("\n");
      }
    }
  }
  return null;
}

describe("op-based undo history matches a full-snapshot model", () => {
  let savedCoalesceMs: number;
  let savedMaxFeatures: number;

  beforeEach(() => {
    savedCoalesceMs = getHistoryCoalesceMs();
    savedMaxFeatures = getMaxHistoryFeatureCount();
  });

  afterEach(() => {
    setHistoryCoalesceMs(savedCoalesceMs);
    setMaxHistoryFeatureCount(savedMaxFeatures);
    clearVectorDatasets();
    clearHistory();
  });

  it("one step per edit", () => {
    assert.equal(runFuzz({ seed: 1, runs: 60, steps: 50 }), null);
  });

  it("with background edits made outside history", () => {
    assert.equal(runFuzz({ seed: 2, runs: 60, steps: 50, backgroundRefreshes: true }), null);
  });

  it("with consecutive edits coalesced into bursts", () => {
    assert.equal(
      runFuzz({ seed: 3, runs: 60, steps: 50, coalesce: true, backgroundRefreshes: true }),
      null,
    );
  });

  it("with a feature budget small enough to trim history", () => {
    for (const maxFeatures of [3, 20]) {
      const failure = runFuzz({
        seed: 4,
        runs: 40,
        steps: 50,
        maxFeatures,
        backgroundRefreshes: true,
      });
      // A custom message replaces the generated diff, so carry the report in it.
      assert.equal(failure, null, failure ? `maxFeatures ${maxFeatures}\n${failure}` : undefined);
    }
  });
});
