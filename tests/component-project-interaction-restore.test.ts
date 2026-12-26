import { act, render, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createElement } from "react";
import type { MapEngine } from "@geolibre/map";
import { useProjectInteractionRestore } from "../apps/geolibre-desktop/src/hooks/useProjectInteractionRestore";
import {
  clearScriptMapControls,
  forgetScriptMapControl,
} from "../apps/geolibre-desktop/src/lib/scripting/ui-controls";

type Loader = NonNullable<Parameters<typeof useProjectInteractionRestore>[3]>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function Harness({
  mapControllerRef,
  mapReadyGeneration,
  projectGeneration,
  loadSetControlVisible,
}: {
  mapControllerRef: React.RefObject<MapEngine | null>;
  mapReadyGeneration: number;
  projectGeneration: number;
  loadSetControlVisible: Loader;
}) {
  useProjectInteractionRestore(
    mapControllerRef,
    mapReadyGeneration,
    projectGeneration,
    loadSetControlVisible,
  );
  return null;
}

describe("useProjectInteractionRestore", () => {
  const fakeMap = {} as MapEngine;

  beforeEach(() => {
    clearScriptMapControls();
    useAppStore.getState().newProject();
  });

  afterEach(() => {
    clearScriptMapControls();
    useAppStore.getState().newProject();
  });

  it("drops stale controls when projectGeneration advances before the import resolves", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const loader = deferred<Awaited<ReturnType<Loader>>>();
    const generation = useAppStore.getState().projectGeneration;
    useAppStore.setState({
      projectInteraction: { controls: { navigation: true, scale: false } },
    });

    render(
      createElement(Harness, {
        mapControllerRef: { current: fakeMap },
        mapReadyGeneration: 1,
        projectGeneration: generation,
        loadSetControlVisible: () => loader.promise,
      }),
    );

    // Advance projectGeneration in the store before the chunk finishes loading.
    useAppStore.setState({ projectGeneration: generation + 1 });
    await act(async () => {
      loader.resolve({
        setControlVisible: (_ref, params) => {
          calls.push(params);
          return Boolean(params.visible);
        },
      });
      await loader.promise;
    });

    assert.deepEqual(calls, []);
  });

  it("preserves a map control toggled by the user while the import is pending", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const loader = deferred<Awaited<ReturnType<Loader>>>();
    const generation = useAppStore.getState().projectGeneration;
    useAppStore.setState({
      projectInteraction: {
        controls: { navigation: true, scale: false, measure: { visible: true, collapsed: true } },
      },
    });

    render(
      createElement(Harness, {
        mapControllerRef: { current: fakeMap },
        mapReadyGeneration: 1,
        projectGeneration: generation,
        loadSetControlVisible: () => loader.promise,
      }),
    );

    // User toggles Navigation from the Controls menu before the import finishes.
    forgetScriptMapControl("navigation");

    await act(async () => {
      loader.resolve({
        setControlVisible: (_ref, params) => {
          calls.push(params);
          return Boolean(params.visible);
        },
      });
      await loader.promise;
    });

    assert.deepEqual(calls, [
      { control: "scale", visible: false },
      { control: "measure", visible: true, options: { collapsed: true } },
    ]);
  });

  it("clears the applied marker on import failure so the next readiness change retries while preserving user toggles", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const first = deferred<Awaited<ReturnType<Loader>>>();
    const second = deferred<Awaited<ReturnType<Loader>>>();
    let attempt = 0;
    const loadSetControlVisible: Loader = () => {
      attempt += 1;
      return attempt === 1 ? first.promise : second.promise;
    };
    const generation = useAppStore.getState().projectGeneration;
    useAppStore.setState({
      projectInteraction: { controls: { navigation: true, scale: true } },
    });

    const ref = { current: fakeMap };
    const view = render(
      createElement(Harness, {
        mapControllerRef: ref,
        mapReadyGeneration: 1,
        projectGeneration: generation,
        loadSetControlVisible,
      }),
    );

    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      await act(async () => {
        first.reject(new Error("chunk failed"));
        await first.promise.catch(() => {});
      });
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(calls.length, 0);

    // User toggles Navigation after the failed load, before the retry runs.
    forgetScriptMapControl("navigation");

    view.rerender(
      createElement(Harness, {
        mapControllerRef: ref,
        mapReadyGeneration: 2,
        projectGeneration: generation,
        loadSetControlVisible,
      }),
    );

    await act(async () => {
      second.resolve({
        setControlVisible: (_ref, params) => {
          calls.push(params);
          return Boolean(params.visible);
        },
      });
      await second.promise;
    });

    assert.equal(attempt, 2);
    assert.deepEqual(calls, [{ control: "scale", visible: true }]);
  });
});
