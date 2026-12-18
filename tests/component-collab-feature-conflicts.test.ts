import { fireEvent, render, screen, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createElement } from "react";
import type {
  FeatureConflict,
  FeatureConflictResolution,
  FeatureConflictResolutionResult,
} from "@geolibre/collab-core";
import type { MapEngine } from "@geolibre/map";
import type { CollaborationApi } from "../apps/geolibre-desktop/src/hooks/useCollaboration";

const { CollabFeatureConflictsDialog } =
  await import("../apps/geolibre-desktop/src/components/layout/CollabFeatureConflictsDialog");
const { CollaborationStatusBadge } =
  await import("../apps/geolibre-desktop/src/components/layout/CollaborationStatusBadge");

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
      ["parcels", "k1", { mode: "choose", versionId: "v-alice" }],
      ["parcels", "k1", { mode: "choose", versionId: "v-bob" }],
      [
        "parcels",
        "k1",
        { mode: "keep-both", primaryVersionId: "v-alice", duplicateVersionId: "v-bob" },
      ],
    ]);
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
