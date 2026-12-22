import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveMobileShell } from "../apps/geolibre-desktop/src/lib/touch-ui.ts";

describe("mobile viewer layout", () => {
  it("uses the mobile shell for a phone-width touch viewer iframe", () => {
    assert.equal(
      resolveMobileShell({
        mode: "touch",
        touchUi: true,
        mobileViewport: true,
        compact: true,
        panelsHidden: false,
        viewer: true,
      }),
      true,
    );
  });

  it("keeps the viewer sidebar on wide touch viewports", () => {
    assert.equal(
      resolveMobileShell({
        mode: "touch",
        touchUi: true,
        mobileViewport: false,
        compact: true,
        panelsHidden: false,
        viewer: true,
      }),
      false,
    );
  });

  it("keeps generic compact embeds out of the mobile shell", () => {
    assert.equal(
      resolveMobileShell({
        mode: "touch",
        touchUi: true,
        mobileViewport: true,
        compact: true,
        panelsHidden: false,
      }),
      false,
    );
  });

  it("keeps panel-hidden viewer embeds out of the mobile shell", () => {
    assert.equal(
      resolveMobileShell({
        mode: "touch",
        touchUi: true,
        mobileViewport: true,
        compact: true,
        panelsHidden: true,
        viewer: true,
      }),
      false,
    );
  });
});
