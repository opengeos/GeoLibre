import { render, screen, act } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import { notify, useNotificationStore } from "../apps/geolibre-desktop/src/lib/notify";

const { NotificationRegion } =
  await import("../apps/geolibre-desktop/src/components/layout/NotificationRegion");

describe("a long notification description", () => {
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
  // happy-dom does no layout, so the height of the content is given.
  const contentHeight = (height: number) =>
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get: () => height,
    });
  afterEach(() => {
    if (original) Object.defineProperty(HTMLElement.prototype, "scrollHeight", original);
    else delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
    useNotificationStore.setState({ notifications: [] });
  });

  const show = (height: number) => {
    contentHeight(height);
    render(createElement(NotificationRegion));
    act(() => {
      notify.warning("Notes", { description: "Details" });
    });
    return screen.getByText("Details");
  };

  it("takes keyboard focus, named after its title, when it scrolls", () => {
    const details = show(500);
    assert.equal(details.getAttribute("tabindex"), "0");
    assert.equal(screen.getByRole("group", { name: "Notes" }).textContent, "Details");
  });

  it("stays out of the tab order when it fits", () => {
    const details = show(0);
    assert.equal(details.getAttribute("tabindex"), null);
    assert.equal(details.getAttribute("role"), null);
  });
});
