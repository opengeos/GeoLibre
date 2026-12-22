import { fireEvent, render, screen, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement, StrictMode, type ComponentProps } from "react";

const { DeferredProcessingMenu } =
  await import("../apps/geolibre-desktop/src/components/layout/toolbar/DeferredProcessingMenu");
const { DeferredSettingsDialog } =
  await import("../apps/geolibre-desktop/src/components/layout/DeferredSettingsDialog");
const { openSettingsSection } =
  await import("../apps/geolibre-desktop/src/components/layout/settings/settings-sections");

type DeferredProcessingProps = ComponentProps<typeof DeferredProcessingMenu>;
type DeferredSettingsProps = ComponentProps<typeof DeferredSettingsDialog>;

const chrome: DeferredProcessingProps["chrome"] = {
  buttonClass: "processing-button",
  buttonSize: "sm",
  iconClassName: "processing-icon",
  renderLabel: (label) => createElement("span", null, label),
};

function processingProps(
  loadMenu: NonNullable<DeferredProcessingProps["loadMenu"]>,
  enabled = true,
): DeferredProcessingProps {
  return {
    enabled,
    loadMenu,
    chrome,
    commands: [],
    earthEnginePanel: {} as DeferredProcessingProps["earthEnginePanel"],
    open: false,
    onOpenChange: () => {},
    onOpenNetworkTool: () => {},
    onOpenPlanetaryComputer: () => {},
    onOpenGeoreferencer: () => {},
  };
}

function settingsProps(
  loadDialog: NonNullable<DeferredSettingsProps["loadDialog"]>,
  enabled = true,
): DeferredSettingsProps {
  return {
    enabled,
    loadDialog,
    mapControllerRef: { current: null },
    onOpenManagePlugins: () => {},
    profilePlugins: [],
    themeMode: "light",
    onToggleThemeMode: () => {},
  };
}

describe("policy-gated deferred feature loaders", () => {
  it("does not load hidden Processing or Settings implementations", () => {
    let processingLoads = 0;
    let settingsLoads = 0;
    const loadMenu: NonNullable<DeferredProcessingProps["loadMenu"]> = async () => {
      processingLoads += 1;
      return () => null;
    };
    const loadDialog: NonNullable<DeferredSettingsProps["loadDialog"]> = async () => {
      settingsLoads += 1;
      return () => null;
    };

    render(
      createElement(
        "div",
        null,
        createElement(DeferredProcessingMenu, processingProps(loadMenu, false)),
        createElement(DeferredSettingsDialog, settingsProps(loadDialog, false)),
      ),
    );
    openSettingsSection("layout");

    assert.equal(screen.queryByRole("button", { name: "Processing" }), null);
    assert.equal(screen.queryByRole("button", { name: "Settings" }), null);
    assert.equal(processingLoads, 0);
    assert.equal(settingsLoads, 0);
  });

  it("loads and opens Processing on its first activation under StrictMode", async () => {
    let loads = 0;
    let requestedOpen = false;
    const loadMenu: NonNullable<DeferredProcessingProps["loadMenu"]> = async () => {
      loads += 1;
      return () => createElement("div", { "data-testid": "loaded-processing" });
    };
    const props = processingProps(loadMenu);
    props.onOpenChange = (open) => {
      requestedOpen = open;
    };
    render(createElement(StrictMode, null, createElement(DeferredProcessingMenu, props)));

    assert.equal(loads, 0);
    fireEvent.click(screen.getByRole("button", { name: "Processing" }));
    assert.equal(requestedOpen, true);
    await waitFor(() => assert.ok(screen.getByTestId("loaded-processing")));
    assert.equal(loads, 1);
  });

  it("loads Settings on first activation and replays the trigger under StrictMode", async () => {
    let loads = 0;
    let initialTriggerOpen = false;
    const loadDialog: NonNullable<DeferredSettingsProps["loadDialog"]> = async () => {
      loads += 1;
      return (props) => {
        initialTriggerOpen = props.initialTriggerOpen === true;
        return createElement("div", { "data-testid": "loaded-settings" });
      };
    };
    render(
      createElement(
        StrictMode,
        null,
        createElement(DeferredSettingsDialog, settingsProps(loadDialog)),
      ),
    );

    assert.equal(loads, 0);
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    await waitFor(() => assert.ok(screen.getByTestId("loaded-settings")));
    assert.equal(loads, 1);
    assert.equal(initialTriggerOpen, true);
  });

  it("loads Settings for a deep link even when its mobile trigger is elsewhere", async () => {
    let request: DeferredSettingsProps["initialOpenRequest"];
    const loadDialog: NonNullable<DeferredSettingsProps["loadDialog"]> = async () => (props) => {
      request = props.initialOpenRequest;
      return createElement("div", { "data-testid": "deep-linked-settings" });
    };
    render(
      createElement(DeferredSettingsDialog, {
        ...settingsProps(loadDialog),
        renderTrigger: false,
      }),
    );

    openSettingsSection("environment", { focus: "shareToken" });
    await waitFor(() => assert.ok(screen.getByTestId("deep-linked-settings")));
    assert.deepEqual(request, { section: "environment", focus: "shareToken" });
  });
});
