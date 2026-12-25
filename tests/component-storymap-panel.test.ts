import { act, render, screen, useAppStore } from "./helpers/dom";
import type { MapEngine } from "@geolibre/map";
import assert from "node:assert/strict";
import { it } from "node:test";
import { createElement, createRef, Suspense } from "react";

const { MountWhenOpened } =
  await import("../apps/geolibre-desktop/src/components/layout/MountWhenOpened");
const { StoryMapPanel } =
  await import("../apps/geolibre-desktop/src/components/layout/toolbar/LazyDialogs");

/** Opens or closes the Story Map editor the way every entry point does. */
function setPanelOpen(open: boolean) {
  act(() => useAppStore.getState().setStorymapPanelOpen(open));
}

it("loads the deferred Story Map editor on first open and reopens it with its story", async () => {
  // Mounted as DesktopShellDialogs mounts it.
  render(
    createElement(MountWhenOpened, {
      isOpen: (ui) => ui.storymapPanelOpen,
      children: createElement(
        Suspense,
        { fallback: null },
        createElement(StoryMapPanel, { mapControllerRef: createRef<MapEngine>() }),
      ),
    }),
  );
  assert.equal(screen.queryAllByRole("dialog").length, 0);

  setPanelOpen(true);
  await screen.findByRole("heading", { name: "Story map" }, { timeout: 10_000 });
  act(() => screen.getByRole("button", { name: "Add chapter" }).click());
  assert.equal(screen.queryAllByRole("heading", { name: "Chapters (1)" }).length, 1);

  setPanelOpen(false);
  assert.equal(screen.queryAllByRole("dialog").length, 0);

  // Already loaded and still mounted, so it is back without another load.
  setPanelOpen(true);
  assert.equal(screen.queryAllByRole("heading", { name: "Chapters (1)" }).length, 1);
});
