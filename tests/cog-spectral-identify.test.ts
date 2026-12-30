import { act, render, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { afterEach, describe, it } from "node:test";
import { createElement, type RefObject } from "react";
import {
  DEFAULT_LAYER_STYLE,
  registerMapClickClaim,
  type GeoLibreLayer,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import type { CogSpectralProfile } from "@geolibre/plugins/cog-spectral-profile";

interface SpectralStubController {
  bandCount: number | null;
  calls: Array<{ url: string; lng: number; lat: number }>;
  impl: (url: string, lng: number, lat: number) => Promise<CogSpectralProfile | null>;
}

const stubController: SpectralStubController = {
  bandCount: null,
  calls: [],
  impl: async () => null,
};

(globalThis as Record<string, unknown>).__geolibreCogSpectralStub = stubController;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@geolibre/plugins/cog-spectral-profile") {
      return { url: "geolibre-test-stub:cog-spectral-profile", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "geolibre-test-stub:cog-spectral-profile") {
      return {
        format: "module",
        source: `
          export function knownCogBandCount() {
            return globalThis.__geolibreCogSpectralStub.bandCount;
          }
          export function readCogSpectralProfile(url, lng, lat) {
            const ctrl = globalThis.__geolibreCogSpectralStub;
            ctrl.calls.push({ url, lng, lat });
            return ctrl.impl(url, lng, lat);
          }
        `,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { useCogSpectralIdentify } =
  await import("../apps/geolibre-desktop/src/hooks/useCogSpectralIdentify");
const { clearNetcdfProfileSamples, getNetcdfProfileSamples } =
  await import("../apps/geolibre-desktop/src/lib/netcdf-profile-store");

function cogLayer(id = "cog-1", url = "https://example.com/scene.tif"): GeoLibreLayer {
  return {
    id,
    name: "Multiband COG",
    type: "cog",
    source: { type: "cog", url },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
  };
}

function makeFakeEngine() {
  let clickHandler: ((lngLat: [number, number]) => void) | null = null;
  const engine = {
    kind: "maplibre",
    getMap: () => ({}),
    onMapClick: (handler: (lngLat: [number, number]) => void) => {
      clickHandler = handler;
      return () => {
        if (clickHandler === handler) clickHandler = null;
      };
    },
  } as unknown as MapEngine;
  return {
    engine,
    click: (lng: number, lat: number) => {
      assert.ok(clickHandler, "expected useCogSpectralIdentify to register an onMapClick handler");
      clickHandler([lng, lat]);
    },
  };
}

function Harness({
  engineRef,
  generation,
}: {
  engineRef: RefObject<MapEngine | null>;
  generation: number;
}) {
  useCogSpectralIdentify(engineRef, generation);
  return null;
}

afterEach(() => {
  clearNetcdfProfileSamples();
  stubController.bandCount = null;
  stubController.calls = [];
  stubController.impl = async () => null;
});

describe("useCogSpectralIdentify", () => {
  it("ignores map clicks while another tool holds the map click claim", () => {
    useAppStore.setState({ layers: [cogLayer()], identifyLayerId: "cog-1" });
    const fake = makeFakeEngine();
    const engineRef: RefObject<MapEngine | null> = { current: fake.engine };
    render(createElement(Harness, { engineRef, generation: 1 }));

    const release = registerMapClickClaim(() => true);
    try {
      act(() => {
        fake.click(-83.9, 35.9);
      });
      assert.equal(getNetcdfProfileSamples().length, 0);
      assert.equal(stubController.calls.length, 0);
    } finally {
      release();
    }
  });

  it("removes the optimistic sample marker if readCogSpectralProfile rejects", async () => {
    useAppStore.setState({ layers: [cogLayer()], identifyLayerId: "cog-1" });
    stubController.impl = () => Promise.reject(new Error("range request aborted"));

    const fake = makeFakeEngine();
    const engineRef: RefObject<MapEngine | null> = { current: fake.engine };
    render(createElement(Harness, { engineRef, generation: 1 }));

    let unhandled: unknown = null;
    const onUnhandled = (reason: unknown) => {
      unhandled = reason;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      act(() => {
        fake.click(-83.9, 35.9);
      });
      assert.equal(stubController.calls.length, 1);

      await waitFor(() => {
        assert.equal(getNetcdfProfileSamples().length, 0);
      });
      // Give the microtask queue a tick to surface any unhandled rejection.
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(unhandled, null);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("attaches the spectral profile when readCogSpectralProfile resolves", async () => {
    useAppStore.setState({ layers: [cogLayer()], identifyLayerId: "cog-1" });
    const profile: CogSpectralProfile = {
      axis: { name: "band", size: 3, values: [1, 2, 3] },
      values: [10, 20, 30],
    };
    stubController.impl = async () => profile;

    const fake = makeFakeEngine();
    const engineRef: RefObject<MapEngine | null> = { current: fake.engine };
    render(createElement(Harness, { engineRef, generation: 1 }));

    act(() => {
      fake.click(-84.0, 36.0);
    });

    await waitFor(() => {
      const samples = getNetcdfProfileSamples();
      assert.equal(samples.length, 1);
      assert.deepEqual(samples[0].profile, profile);
    });
  });

  it("skips adding a marker for a known single-band COG", () => {
    useAppStore.setState({ layers: [cogLayer()], identifyLayerId: "cog-1" });
    stubController.bandCount = 1;

    const fake = makeFakeEngine();
    const engineRef: RefObject<MapEngine | null> = { current: fake.engine };
    render(createElement(Harness, { engineRef, generation: 1 }));

    act(() => {
      fake.click(-84.0, 36.0);
    });
    assert.equal(getNetcdfProfileSamples().length, 0);
    assert.equal(stubController.calls.length, 0);
  });
});
