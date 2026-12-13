import { act, render, screen, fireEvent, i18n } from "./helpers/dom";
import assert from "node:assert/strict";
import { it } from "node:test";
import { createElement } from "react";
import { createDefaultPrintLayout } from "../packages/core/src/print-layout-config";
import type { PrintLayoutAction } from "../apps/geolibre-desktop/src/components/layout/print-layout/state";

const { ArrangeOverlay } =
  await import("../apps/geolibre-desktop/src/components/layout/print-layout/ArrangeOverlay");

it("ignores pointer jitter but applies a drag from its original press point", () => {
  const actions: PrintLayoutAction[] = [];
  render(
    createElement(ArrangeOverlay, {
      frame: {
        boxes: { map: { box: { x: 0, y: 0, w: 50, h: 50 } } },
        pageW: 100,
        pageH: 100,
        cssW: 100,
        cssH: 100,
      },
      layout: createDefaultPrintLayout(),
      dispatch: (action) => actions.push(action),
    }),
  );
  const handle = screen.getByRole("button", { name: i18n.t("printLayout.arrange.element.map") });
  Object.assign(handle, { setPointerCapture: () => {}, hasPointerCapture: () => false });
  fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(handle, { pointerId: 1, clientX: 11, clientY: 11 });
  fireEvent.pointerUp(handle, { pointerId: 1 });
  assert.equal(actions.length, 0);
  fireEvent.pointerDown(handle, { button: 0, pointerId: 2, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(handle, { pointerId: 2, clientX: 20, clientY: 10 });
  fireEvent.pointerUp(handle, { pointerId: 2 });
  assert.equal(actions.length, 1);
  const action = actions[0];
  assert.equal(action.type, "setLayout");
  if (action.type === "setLayout") assert.equal(action.patch.mapFrameBox?.x, 0.1);
});

it("snaps dragged elements to sibling edges, renders active snap guides, and clears on release", async () => {
  const actions: PrintLayoutAction[] = [];
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  let rafCallback: FrameRequestCallback | null = null;
  globalThis.requestAnimationFrame = (cb) => {
    rafCallback = cb;
    return 1;
  };
  globalThis.cancelAnimationFrame = () => {
    rafCallback = null;
  };

  try {
    render(
      createElement(ArrangeOverlay, {
        frame: {
          boxes: {
            map: { box: { x: 100, y: 200, w: 400, h: 300 } },
            inset: { box: { x: 600, y: 210, w: 150, h: 110 } },
          },
          pageW: 1000,
          pageH: 707,
          cssW: 1000,
          cssH: 707,
        },
        layout: createDefaultPrintLayout(),
        dispatch: (action) => actions.push(action),
      }),
    );

    const insetHandle = screen.getByRole("button", {
      name: i18n.t("printLayout.arrange.element.inset"),
    });
    Object.assign(insetHandle, { setPointerCapture: () => {}, hasPointerCapture: () => false });

    fireEvent.pointerDown(insetHandle, { button: 0, pointerId: 3, clientX: 600, clientY: 210 });
    fireEvent.pointerMove(insetHandle, { pointerId: 3, clientX: 600, clientY: 202 });
    await act(async () => {
      rafCallback?.(16);
    });

    const guides = screen.getAllByTestId("print-snap-guide");
    assert.ok(guides.length >= 1);
    assert.ok(
      guides.some(
        (el) =>
          el.getAttribute("data-orientation") === "horizontal" &&
          el.getAttribute("data-source") === "sibling",
      ),
    );
    const lastAction = actions[actions.length - 1];
    assert.equal(lastAction.type, "setLayout");
    if (lastAction.type === "setLayout") {
      // Snapped to map top edge y = 200 / 707
      assert.ok(Math.abs((lastAction.patch.insetBox?.y ?? 0) - 200 / 707) < 1e-6);
    }

    fireEvent.pointerUp(insetHandle, { pointerId: 3 });
    assert.equal(screen.queryByTestId("print-snap-guide"), null);

    // Pressing Escape mid-drag cancels the drag and stops propagation before document handlers
    let docEscapeSeen = false;
    const onDocEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") docEscapeSeen = true;
    };
    document.addEventListener("keydown", onDocEscape, true);
    try {
      fireEvent.pointerDown(insetHandle, { button: 0, pointerId: 4, clientX: 600, clientY: 210 });
      fireEvent.pointerMove(insetHandle, { pointerId: 4, clientX: 600, clientY: 202 });
      await act(async () => {
        rafCallback?.(32);
      });
      assert.ok(screen.getAllByTestId("print-snap-guide").length >= 1);
      const esc = new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true });
      await act(async () => {
        insetHandle.dispatchEvent(esc);
      });
      assert.equal(esc.defaultPrevented, true);
      assert.equal(docEscapeSeen, false);
      assert.equal(screen.queryByTestId("print-snap-guide"), null);
    } finally {
      document.removeEventListener("keydown", onDocEscape, true);
    }
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
  }
});
