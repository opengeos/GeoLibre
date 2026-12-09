import "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { act, renderHook } from "@testing-library/react";
import type { FormEvent, PointerEvent as ReactPointerEvent } from "react";
import type { MapEngine } from "@geolibre/map";
import { useAppStore } from "@geolibre/core";

const { useProjectFileActions } =
  await import("../apps/geolibre-desktop/src/hooks/useProjectFileActions");
const { usePanelResize } =
  await import("../apps/geolibre-desktop/src/hooks/desktop-shell/usePanelResize");

describe("useProjectFileActions unmount abort cleanup", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    useAppStore.getState().newProject({ name: "Untitled" });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("aborts in-flight project URL, share URL, and recent-project fetches on unmount", async () => {
    const capturedSignals = new Map<string, AbortSignal>();
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const signal = init?.signal;
      if (signal) capturedSignals.set(url, signal);
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
          once: true,
        });
      });
    }) as typeof fetch;

    const mapControllerRef = { current: null as MapEngine | null };
    const { result, unmount } = renderHook(() => useProjectFileActions(mapControllerRef));

    act(() => {
      result.current.setProjectUrl("https://example.com/url-project.geolibre.json");
    });

    const urlPromise = result.current.handleOpenFromUrl({
      preventDefault() {},
    } as FormEvent<HTMLFormElement>);
    const sharePromise = result.current
      .openProjectFromShareUrl("https://example.com/share-project.geolibre.json")
      .catch(() => false);
    const recentPromise = result.current.handleOpenRecent(
      "https://example.com/recent-project.geolibre.json",
    );

    // Let all three async fetches enter globalThis.fetch.
    await new Promise((resolve) => setTimeout(resolve, 10));

    const urlSignal = capturedSignals.get("https://example.com/url-project.geolibre.json");
    const shareSignal = capturedSignals.get("https://example.com/share-project.geolibre.json");
    const recentSignal = capturedSignals.get("https://example.com/recent-project.geolibre.json");

    assert.ok(urlSignal, "project URL fetch must receive an AbortSignal");
    assert.ok(shareSignal, "share URL fetch must receive an AbortSignal");
    assert.ok(recentSignal, "recent project fetch must receive an AbortSignal");
    assert.equal(urlSignal.aborted, false);
    assert.equal(shareSignal.aborted, false);
    assert.equal(recentSignal.aborted, false);

    unmount();

    assert.equal(urlSignal.aborted, true, "projectUrlAbortRef must abort on unmount");
    assert.equal(shareSignal.aborted, true, "shareUrlAbortRef must abort on unmount");
    assert.equal(recentSignal.aborted, true, "recentAbortRef must abort on unmount");

    await Promise.allSettled([urlPromise, sharePromise, recentPromise]);
  });
});

describe("usePanelResize parameterized handlers", () => {
  const originalRaf = window.requestAnimationFrame;
  const originalCancelRaf = window.cancelAnimationFrame;

  beforeEach(() => {
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = () => {};
  });

  afterEach(() => {
    window.requestAnimationFrame = originalRaf;
    window.cancelAnimationFrame = originalCancelRaf;
  });

  function makeResizeHandle(): HTMLDivElement {
    const parent = document.createElement("div");
    const handle = document.createElement("div");
    parent.appendChild(handle);
    document.body.appendChild(parent);
    return handle;
  }

  it("resizes left (layer) and right (style, notebook) panels with clamping and cleans up", () => {
    const shellEl = document.createElement("div");
    const guideEl = document.createElement("div");
    document.body.appendChild(shellEl);
    document.body.appendChild(guideEl);

    const { result, unmount } = renderHook(() =>
      usePanelResize({
        shellRef: { current: shellEl },
        verticalResizeGuideRef: { current: guideEl },
        layoutOptions: {
          layerPanelVisible: true,
          stylePanelVisible: true,
        } as Parameters<typeof usePanelResize>[0]["layoutOptions"],
        notebookOpen: false,
      }),
    );

    const handle = makeResizeHandle();
    const initialLayer = parseInt(result.current.shellStyle["--layer-panel-width"], 10);
    const initialStyle = parseInt(result.current.shellStyle["--style-panel-width"], 10);

    // Dragging layer handle right (+50px) widens left panel.
    act(() => {
      result.current.startLayerPanelResize({
        preventDefault() {},
        stopPropagation() {},
        clientX: 200,
        pointerId: 1,
        currentTarget: handle,
      } as unknown as ReactPointerEvent<HTMLDivElement>);
      window.dispatchEvent(new PointerEvent("pointermove", { clientX: 250 }));
      window.dispatchEvent(new PointerEvent("pointerup"));
    });
    assert.equal(
      result.current.shellStyle["--layer-panel-width"],
      `${Math.min(560, initialLayer + 50)}px`,
    );

    // Dragging style handle left (-60px) widens right-docked style panel.
    act(() => {
      result.current.startStylePanelResize({
        preventDefault() {},
        stopPropagation() {},
        clientX: 800,
        pointerId: 2,
        currentTarget: handle,
      } as unknown as ReactPointerEvent<HTMLDivElement>);
      window.dispatchEvent(new PointerEvent("pointermove", { clientX: 740 }));
      window.dispatchEvent(new PointerEvent("pointerup"));
    });
    assert.equal(
      result.current.shellStyle["--style-panel-width"],
      `${Math.min(560, initialStyle + 60)}px`,
    );

    // Dragging notebook handle far left clamps at MAX_NOTEBOOK_PANEL_WIDTH (1100px).
    act(() => {
      result.current.startNotebookPanelResize({
        preventDefault() {},
        stopPropagation() {},
        clientX: 1200,
        pointerId: 3,
        currentTarget: handle,
      } as unknown as ReactPointerEvent<HTMLDivElement>);
      window.dispatchEvent(new PointerEvent("pointermove", { clientX: 0 }));
      window.dispatchEvent(new PointerEvent("pointerup"));
    });
    assert.equal(result.current.shellStyle["--notebook-panel-width"], "1100px");
    assert.equal(document.body.style.cursor, "");

    // Unmounting mid-drag restores document.body cursor and userSelect.
    act(() => {
      result.current.startLayerPanelResize({
        preventDefault() {},
        stopPropagation() {},
        clientX: 200,
        pointerId: 4,
        currentTarget: handle,
      } as unknown as ReactPointerEvent<HTMLDivElement>);
    });
    assert.equal(document.body.style.cursor, "col-resize");
    unmount();
    assert.equal(document.body.style.cursor, "");
    assert.equal(document.body.style.userSelect, "");
  });
});
