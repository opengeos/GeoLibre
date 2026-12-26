import { act, fireEvent, mockFetch, render, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { createElement, useEffect, useState } from "react";
import { describe, it } from "node:test";
import { BLANK_BASEMAP, DEFAULT_LAYER_STYLE, type GeoLibreLayer } from "@geolibre/core";
import type { CollaborationApi } from "../apps/geolibre-desktop/src/hooks/useCollaboration";

const { LazyDialogMount } =
  await import("../apps/geolibre-desktop/src/components/layout/toolbar/LazyDialogs");
const { CollaborateDialog } =
  await import("../apps/geolibre-desktop/src/components/layout/CollaborateDialog");
const { RasterSubsetPanel } =
  await import("../apps/geolibre-desktop/src/components/layout/RasterSubsetPanel");
const { BasemapPickerDialog } =
  await import("../apps/geolibre-desktop/src/components/panels/BasemapPickerDialog");
const { RasterAttributeTable } =
  await import("../apps/geolibre-desktop/src/components/panels/RasterAttributeTable");

function makeCollabApi(): CollaborationApi {
  return {
    enabled: true,
    canEdit: () => true,
    canEditLayer: () => true,
    start: async () => "session-1",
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
  };
}

function makeRasterLayer(): GeoLibreLayer {
  return {
    id: "raster-1",
    name: "Elevation",
    type: "cog",
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    source: {
      url: "https://example.com/dem.tif",
    },
    metadata: {
      bounds: [-123, 37, -122, 38],
      bandCount: 1,
    },
  };
}

describe("LazyDialogMount and on-demand dialogs", () => {
  it("mounts children on first open and preserves the mounted instance after closing", () => {
    let mounts = 0;
    let instanceCounter = 0;
    function Child({ open }: { open: boolean }) {
      const [instanceId] = useState(() => {
        instanceCounter += 1;
        return instanceCounter;
      });
      useEffect(() => {
        mounts += 1;
      }, []);
      return createElement(
        "div",
        { "data-testid": "lazy-child" },
        `${open ? "open" : "closed"}#${instanceId}`,
      );
    }

    const { rerender } = render(
      createElement(LazyDialogMount, {
        open: false,
        children: createElement(Child, { open: false }),
      }),
    );
    assert.equal(screen.queryByTestId("lazy-child"), null);
    assert.equal(mounts, 0);

    rerender(
      createElement(LazyDialogMount, {
        open: true,
        children: createElement(Child, { open: true }),
      }),
    );
    assert.equal(screen.getByTestId("lazy-child").textContent, "open#1");
    assert.equal(mounts, 1);

    rerender(
      createElement(LazyDialogMount, {
        open: false,
        children: createElement(Child, { open: false }),
      }),
    );
    assert.equal(screen.getByTestId("lazy-child").textContent, "closed#1");
    assert.equal(mounts, 1);
  });

  it("mounts CollaborateDialog on open and consumes a ?collab= invite parameter", async () => {
    mockFetch(async () => new Response(JSON.stringify({ identitySupported: false })));
    window.history.replaceState({}, "", "/?collab=INVITE42");

    render(
      createElement(LazyDialogMount, {
        open: true,
        children: createElement(CollaborateDialog, {
          open: true,
          onOpenChange: () => {},
          api: makeCollabApi(),
        }),
      }),
    );

    await waitFor(() => {
      assert.equal(new URL(window.location.href).searchParams.get("collab"), null);
    });
    assert.ok(screen.getByRole("dialog"));
  });

  it("renders RasterSubsetPanel when opened for a raster layer", () => {
    const layer = makeRasterLayer();
    const { container, rerender } = render(
      createElement(RasterSubsetPanel, {
        layer: null,
        onClose: () => {},
        mapControllerRef: { current: null },
        mapReadyGeneration: 0,
      }),
    );
    assert.equal(container.innerHTML, "");

    rerender(
      createElement(LazyDialogMount, {
        open: true,
        children: createElement(RasterSubsetPanel, {
          layer,
          onClose: () => {},
          mapControllerRef: { current: null },
          mapReadyGeneration: 0,
        }),
      }),
    );
    assert.ok(container.textContent?.includes("Elevation"));
  });

  it("applies a blank basemap choice from BasemapPickerDialog", () => {
    let closed = false;
    render(
      createElement(LazyDialogMount, {
        open: true,
        children: createElement(BasemapPickerDialog, {
          open: true,
          onOpenChange: (open) => {
            if (!open) closed = true;
          },
        }),
      }),
    );

    const blankButton = screen.getByRole("button", { name: /blank/i });
    fireEvent.click(blankButton);
    assert.equal(useAppStore.getState().basemapStyleUrl, BLANK_BASEMAP);
    assert.equal(closed, true);
  });

  it("renders RasterAttributeTable only when rasterAttributeTableOpen is set", () => {
    const { container } = render(createElement(RasterAttributeTable));
    assert.equal(container.innerHTML, "");

    act(() => {
      useAppStore.getState().setRasterAttributeTableOpen(true);
    });
    assert.notEqual(container.innerHTML, "");
  });
});
