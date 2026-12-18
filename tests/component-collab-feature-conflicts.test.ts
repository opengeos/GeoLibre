import { act, fireEvent, render, screen, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createElement } from "react";
import { renderHook } from "@testing-library/react";
import { createEmptyProject } from "@geolibre/core";
import { geojsonLayer } from "./helpers/layer-fixtures";
import type {
  FeatureConflict,
  FeatureConflictResolution,
  FeatureConflictResolutionResult,
} from "@geolibre/collab-core";
import * as crdt from "../packages/collab-core/src/crdt";
import type { MapEngine } from "@geolibre/map";
import type { CollaborationApi } from "../apps/geolibre-desktop/src/hooks/useCollaboration";
import type { ServerMessage } from "../apps/geolibre-desktop/src/lib/collab-protocol";

const { CollabFeatureConflictsDialog } =
  await import("../apps/geolibre-desktop/src/components/layout/CollabFeatureConflictsDialog");
const { CollaborationStatusBadge } =
  await import("../apps/geolibre-desktop/src/components/layout/CollaborationStatusBadge");
const { useCollaboration } = await import("../apps/geolibre-desktop/src/hooks/useCollaboration");

function makeEditConflict(): FeatureConflict {
  return {
    id: "parcels:k1",
    layerId: "parcels",
    layerName: "Parcels",
    featureKey: "k1",
    featureId: "p-1",
    currentFeature: null,
    versions: [
      {
        versionId: "v-alice",
        featureKey: "k1",
        baseVersion: null,
        supersedes: [],
        feature: {
          type: "Feature",
          id: "p-1",
          geometry: { type: "Point", coordinates: [-83.92, 35.96] },
          properties: { name: "Oak Lot", zoning: "Residential" },
        },
        author: { clientId: "alice", displayName: "Alice", color: "#2563eb" },
        timestamp: 1_700_000_001_000,
      },
      {
        versionId: "v-bob",
        featureKey: "k1",
        baseVersion: null,
        supersedes: [],
        feature: {
          type: "Feature",
          id: "p-1",
          geometry: { type: "Point", coordinates: [-83.91, 35.97] },
          properties: { name: "Oak Lot", zoning: "Commercial" },
        },
        author: { clientId: "bob", displayName: "Bob", color: "#dc2626" },
        timestamp: 1_700_000_002_000,
      },
    ],
  };
}

function makeDeleteConflict(): FeatureConflict {
  const base = makeEditConflict();
  return {
    ...base,
    id: "parcels:k2",
    featureKey: "k2",
    versions: [
      base.versions[0],
      {
        ...base.versions[1],
        versionId: "v-bob-del",
        featureKey: "k2",
        feature: null,
      },
    ],
  };
}

function makeApi(overrides: Partial<CollaborationApi> = {}): CollaborationApi {
  return {
    enabled: true,
    canEdit: () => true,
    canEditLayer: () => true,
    start: async () => "CODE",
    join: async () => {},
    leave: () => {},
    setMode: () => {},
    setParticipantMode: () => {},
    mintInvite: () => {},
    revokeInvite: () => {},
    setSessionConfig: () => {},
    setLayerLocks: () => {},
    kickParticipant: () => {},
    blockParticipant: () => {},
    setFollowHost: () => {},
    sendChat: () => true,
    sendCommentMutation: () => true,
    featureConflicts: [],
    conflictsDialogOpen: false,
    setConflictsDialogOpen: () => {},
    resolveFeatureConflict: () => ({ resolved: true }),
    ...overrides,
  };
}

beforeEach(() => {
  useAppStore.getState().resetCollaboration();
  useAppStore.getState().setCollaboration({
    isActive: true,
    clientId: "alice",
    selfName: "Alice",
    selfColor: "#2563eb",
    role: "host",
    mode: "co-edit",
    participants: [
      {
        clientId: "alice",
        displayName: "Alice",
        color: "#2563eb",
        role: "host",
        editOverride: null,
      },
      {
        clientId: "bob",
        displayName: "Bob",
        color: "#dc2626",
        role: "guest",
        editOverride: null,
      },
    ],
  });
});

afterEach(() => {
  useAppStore.getState().resetCollaboration();
});

describe("CollabFeatureConflictsDialog (#4184)", () => {
  it("renders empty state when all conflicts are resolved", () => {
    render(
      createElement(CollabFeatureConflictsDialog, {
        open: true,
        onOpenChange: () => {},
        api: makeApi({ featureConflicts: [] }),
        mapControllerRef: { current: null },
      }),
    );
    assert.ok(screen.getByText("All feature conflicts have been resolved."));
  });

  it("displays competing versions with author, timestamp, diffs, and triggers explicit resolution choices", () => {
    const resolvedCalls: Array<[string, string, FeatureConflictResolution]> = [];
    const fittedBounds: Array<[number, number, number, number]> = [];
    const engine = {
      fitBounds: (bounds: [number, number, number, number]) => fittedBounds.push(bounds),
    } as unknown as MapEngine;

    render(
      createElement(CollabFeatureConflictsDialog, {
        open: true,
        onOpenChange: () => {},
        api: makeApi({
          featureConflicts: [makeEditConflict()],
          resolveFeatureConflict: (
            layerId,
            featureKey,
            resolution,
          ): FeatureConflictResolutionResult => {
            resolvedCalls.push([layerId, featureKey, resolution]);
            return { resolved: true };
          },
        }),
        mapControllerRef: { current: engine },
      }),
    );

    assert.ok(screen.getByText("Oak Lot"));
    assert.ok(screen.getByText("Parcels"));
    assert.ok(screen.getByText("Alice"));
    assert.ok(screen.getByText("Bob"));
    assert.ok(screen.getByText("Residential"));
    assert.ok(screen.getByText("Commercial"));

    // Zoom to feature frames both competing geometries.
    fireEvent.click(screen.getByRole("button", { name: /Zoom to feature/ }));
    assert.deepEqual(fittedBounds, [[-83.92, 35.96, -83.91, 35.97]]);

    // Explicit choice buttons trigger resolveFeatureConflict with exact payloads.
    fireEvent.click(screen.getByRole("button", { name: /Keep mine/ }));
    fireEvent.click(screen.getByRole("button", { name: /Keep Bob's version/ }));
    fireEvent.click(screen.getByRole("button", { name: /Keep both as separate features/ }));

    assert.deepEqual(resolvedCalls, [
      [
        "parcels",
        "k1",
        {
          mode: "choose",
          versionId: "v-alice",
          observedVersionIds: ["v-alice", "v-bob"],
          observedCurrentFeature: null,
        },
      ],
      [
        "parcels",
        "k1",
        {
          mode: "choose",
          versionId: "v-bob",
          observedVersionIds: ["v-alice", "v-bob"],
          observedCurrentFeature: null,
        },
      ],
      [
        "parcels",
        "k1",
        {
          mode: "keep-both",
          primaryVersionId: "v-alice",
          duplicateVersionId: "v-bob",
          observedVersionIds: ["v-alice", "v-bob"],
          observedCurrentFeature: null,
        },
      ],
    ]);
  });

  it("hides Keep both for 3-way conflicts and safely renders out-of-range timestamps and blank author names", () => {
    const base = makeEditConflict();
    const threeWay: FeatureConflict = {
      ...base,
      versions: [
        {
          ...base.versions[0],
          timestamp: 1e20,
        },
        {
          ...base.versions[1],
          author: { clientId: "peer", displayName: "", color: "#888888" },
        },
        {
          ...base.versions[1],
          versionId: "v-charlie",
          author: { clientId: "charlie", displayName: "Charlie", color: "#16a34a" },
          feature: {
            type: "Feature",
            id: "p-1",
            geometry: { type: "Point", coordinates: [-83.9, 35.98] },
            properties: { name: "Oak Lot", zoning: "Industrial" },
          },
        },
      ],
    };

    assert.doesNotThrow(() => {
      render(
        createElement(CollabFeatureConflictsDialog, {
          open: true,
          onOpenChange: () => {},
          api: makeApi({ featureConflicts: [threeWay] }),
          mapControllerRef: { current: null },
        }),
      );
    });

    assert.equal(screen.queryByRole("button", { name: /Keep both as separate features/ }), null);
    assert.ok(screen.getByText("Collaborator"));
    assert.ok(screen.getByText("Charlie"));
  });

  it("renders edit-vs-delete conflicts and respects view-only / locked layer permissions", () => {
    const { rerender } = render(
      createElement(CollabFeatureConflictsDialog, {
        open: true,
        onOpenChange: () => {},
        api: makeApi({
          featureConflicts: [makeDeleteConflict()],
          canEditLayer: () => true,
        }),
        mapControllerRef: { current: null },
      }),
    );

    assert.ok(screen.getByText("Deleted"));
    assert.ok(screen.getByText("This version removes the feature from the layer."));
    assert.ok(screen.getByRole("button", { name: /Delete feature/ }));
    assert.equal(screen.queryByRole("button", { name: /Keep both as separate features/ }), null);

    // Locked or view-only layer disables all resolution buttons and shows hint.
    rerender(
      createElement(CollabFeatureConflictsDialog, {
        open: true,
        onOpenChange: () => {},
        api: makeApi({
          featureConflicts: [makeEditConflict()],
          canEditLayer: () => false,
        }),
        mapControllerRef: { current: null },
      }),
    );

    assert.ok(
      screen.getByText(
        "Only participants with edit permission on this layer can resolve this conflict.",
      ),
    );
    const keepMine = screen.getByRole("button", { name: /Keep mine/ }) as HTMLButtonElement;
    assert.equal(keepMine.disabled, true);
  });
});

describe("CollaborationStatusBadge conflict banner (#4184)", () => {
  it("surfaces a non-blocking conflict banner that opens the resolution dialog", () => {
    let opened = false;
    const { rerender } = render(
      createElement(CollaborationStatusBadge, {
        api: makeApi({
          featureConflicts: [makeEditConflict()],
          setConflictsDialogOpen: (next) => {
            opened = next;
          },
        }),
        mapControllerRef: { current: null },
      }),
    );

    const banner = screen.getByTestId("collab-conflicts-banner");
    assert.ok(banner.textContent?.includes("1 feature conflict"));
    fireEvent.click(banner);
    assert.equal(opened, true);

    rerender(
      createElement(CollaborationStatusBadge, {
        api: makeApi({ featureConflicts: [] }),
        mapControllerRef: { current: null },
      }),
    );
    assert.equal(screen.queryByTestId("collab-conflicts-banner"), null);
  });
});

describe("useCollaboration snapshot downgrade conflict teardown (#4184)", () => {
  const originalWebSocket = globalThis.WebSocket;
  let socket: FakeSocket;

  class FakeSocket {
    static readonly OPEN = 1;
    readyState = 0;
    closed = false;
    sent: string[] = [];
    listeners: Record<string, ((event: unknown) => void)[]> = {};
    constructor() {
      socket = this;
    }
    addEventListener(type: string, callback: (event: unknown) => void) {
      (this.listeners[type] ??= []).push(callback);
    }
    send(data: string) {
      this.sent.push(data);
    }
    close() {
      this.closed = true;
    }
    open() {
      this.readyState = FakeSocket.OPEN;
      for (const callback of this.listeners.open ?? []) callback({});
    }
    message(message: ServerMessage) {
      for (const callback of this.listeners.message ?? []) {
        callback({ data: JSON.stringify(message) });
      }
    }
  }

  afterEach(() => {
    Object.defineProperty(globalThis, "WebSocket", {
      configurable: true,
      writable: true,
      value: originalWebSocket,
    });
    Reflect.deleteProperty(window, "__GEOLIBRE_DEPLOYMENT_ENV__");
    useAppStore.getState().resetCollaboration();
  });

  it("clears CRDT conflicts and blocks resolution when a reconnect downgrades to snapshots", async () => {
    Object.defineProperty(globalThis, "WebSocket", {
      configurable: true,
      writable: true,
      value: FakeSocket,
    });
    Object.assign(window, {
      __GEOLIBRE_DEPLOYMENT_ENV__: { VITE_GEOLIBRE_COLLAB_URL: "wss://relay.example" },
    });

    // Build a Yjs document update containing a real feature conflict.
    const docA = new crdt.ProjectDoc(new crdt.Y.Doc());
    const docB = new crdt.ProjectDoc(new crdt.Y.Doc());
    const baseProj = {
      ...createEmptyProject("Shared"),
      layers: [
        geojsonLayer({
          id: "parcels",
          name: "Parcels",
          geojson: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                id: "p1",
                geometry: { type: "Point", coordinates: [0, 0] },
                properties: { status: "open" },
              },
            ],
          },
        }),
      ],
    };
    docA.write(baseProj, "seed");
    crdt.Y.applyUpdate(docB.doc, crdt.Y.encodeStateAsUpdate(docA.doc), "remote");
    const aBase = docA.read();
    const aObs = docA.captureObservedFeatureVersions();
    const bBase = docB.read();
    const bObs = docB.captureObservedFeatureVersions();
    docA.writeChanges(
      {
        ...aBase,
        layers: [
          {
            ...(aBase.layers as Record<string, unknown>[])[0],
            geojson: {
              type: "FeatureCollection",
              features: [
                {
                  type: "Feature",
                  id: "p1",
                  geometry: { type: "Point", coordinates: [0, 0] },
                  properties: { status: "alice" },
                },
              ],
            },
          },
        ],
      },
      aBase,
      "local",
      {
        author: { clientId: "alice", displayName: "Alice", color: "#2563eb" },
        observedVersions: aObs,
        now: 1000,
      },
    );
    docB.writeChanges(
      {
        ...bBase,
        layers: [
          {
            ...(bBase.layers as Record<string, unknown>[])[0],
            geojson: {
              type: "FeatureCollection",
              features: [
                {
                  type: "Feature",
                  id: "p1",
                  geometry: { type: "Point", coordinates: [0, 0] },
                  properties: { status: "bob" },
                },
              ],
            },
          },
        ],
      },
      bBase,
      "local",
      {
        author: { clientId: "bob", displayName: "Bob", color: "#dc2626" },
        observedVersions: bObs,
        now: 2000,
      },
    );
    crdt.Y.applyUpdate(docA.doc, crdt.Y.encodeStateAsUpdate(docB.doc), "remote");
    const conflictUpdate = crdt.encodeBase64(crdt.Y.encodeStateAsUpdate(docA.doc));
    const stateVector = crdt.encodeBase64(crdt.Y.encodeStateVector(docA.doc));
    const snapshot = createEmptyProject("Downgraded");

    const hook = renderHook(() => useCollaboration({ current: null }, 0));
    // Ensure the lazy @geolibre/collab-core/crdt import inside useCollaboration has resolved.
    await import("@geolibre/collab-core/crdt");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    try {
      const joinPromise = hook.result.current.join("ABC", "Alice", "#2563eb");
      await act(async () => {
        socket.open();
        socket.message({
          type: "welcome",
          clientId: "alice",
          role: "guest",
          mode: "co-edit",
          participants: [],
          presence: {},
          chat: [],
          snapshot: null,
          features: ["crdt-v1"],
          rev: 1,
        });
        socket.message({
          type: "doc-update",
          update: conflictUpdate,
          origin: "relay",
          rev: 1,
        });
        socket.message({
          type: "doc-synced",
          stateVector,
          rev: 1,
        });
        await joinPromise;
        await new Promise((resolve) => setTimeout(resolve, 50));
      });

      assert.equal(hook.result.current.featureConflicts?.length, 1);
      const conflict = hook.result.current.featureConflicts![0];
      act(() => {
        hook.result.current.setConflictsDialogOpen?.(true);
      });
      assert.equal(hook.result.current.conflictsDialogOpen, true);

      // Reconnect welcome omits crdt-v1 (snapshot fallback).
      act(() => {
        socket.message({
          type: "welcome",
          clientId: "alice",
          role: "guest",
          mode: "co-edit",
          participants: [],
          presence: {},
          chat: [],
          snapshot,
          rev: 2,
        });
      });

      assert.deepEqual(hook.result.current.featureConflicts, []);
      assert.equal(hook.result.current.conflictsDialogOpen, false);
      const result = hook.result.current.resolveFeatureConflict?.(
        conflict.layerId,
        conflict.featureKey,
        { mode: "choose", versionId: conflict.versions[0].versionId },
      );
      assert.deepEqual(result, { resolved: false, reason: "not-found" });

      // Subsequent reconnect re-advertises crdt-v1 and re-engages CRDT when the relay supports it.
      socket.sent.length = 0;
      await act(async () => {
        socket.open();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      const rejoin = socket.sent
        .map((raw) => JSON.parse(raw) as { type: string; features?: string[] })
        .find((frame) => frame.type === "join");
      assert.ok(rejoin?.features?.includes("crdt-v1"), "reconnect re-advertises crdt-v1");

      await act(async () => {
        socket.message({
          type: "welcome",
          clientId: "alice",
          role: "guest",
          mode: "co-edit",
          participants: [],
          presence: {},
          chat: [],
          snapshot: null,
          features: ["crdt-v1"],
          rev: 3,
        });
        socket.message({
          type: "doc-update",
          update: conflictUpdate,
          origin: "relay",
          rev: 3,
        });
        socket.message({
          type: "doc-synced",
          stateVector,
          rev: 3,
        });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      assert.equal(
        hook.result.current.featureConflicts?.length,
        1,
        "CRDT re-engages and surfaces conflicts after reconnecting to a CRDT-capable relay",
      );
    } finally {
      hook.unmount();
    }
  });
});
