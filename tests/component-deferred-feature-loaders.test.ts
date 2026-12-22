import { fireEvent, render, screen, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Component, createElement, StrictMode, type ComponentProps, type ReactNode } from "react";

const { DeferredProcessingMenu } =
  await import("../apps/geolibre-desktop/src/components/layout/toolbar/DeferredProcessingMenu");
const { DeferredSettingsDialog } =
  await import("../apps/geolibre-desktop/src/components/layout/DeferredSettingsDialog");
const { deferredComponent } =
  await import("../apps/geolibre-desktop/src/components/common/deferred-component");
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
): DeferredProcessingProps {
  return {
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
): DeferredSettingsProps {
  return {
    loadDialog,
    mapControllerRef: { current: null },
    onOpenManagePlugins: () => {},
    profilePlugins: [],
    themeMode: "light",
    onToggleThemeMode: () => {},
  };
}

describe("deferred feature loaders", () => {
  it("downloads on hover and focus without replacing the focused trigger", async () => {
    let loads = 0;
    const loadMenu: NonNullable<DeferredProcessingProps["loadMenu"]> = async () => {
      loads += 1;
      return () => createElement("div", { "data-testid": "loaded-processing" });
    };
    render(createElement(DeferredProcessingMenu, processingProps(loadMenu)));

    const trigger = screen.getByRole("button", { name: "Processing" });
    assert.equal(loads, 0);
    trigger.focus();
    fireEvent.pointerEnter(trigger);
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(loads, 1);
    assert.equal(screen.getByRole("button", { name: "Processing" }), trigger);
    assert.equal(document.activeElement, trigger);
  });

  it("opens on press, so replacing the trigger cannot swallow the click", async () => {
    let requestedOpen = false;
    const props = processingProps(async () => () => {
      return createElement("div", { "data-testid": "loaded-processing" });
    });
    props.onOpenChange = (open) => {
      requestedOpen = open;
    };
    render(createElement(DeferredProcessingMenu, props));

    const trigger = screen.getByRole("button", { name: "Processing" });
    fireEvent.pointerDown(trigger, { button: 2 });
    assert.equal(requestedOpen, false, "a secondary press opens nothing");
    fireEvent.pointerDown(trigger, { button: 0 });
    assert.equal(requestedOpen, true);
    await waitFor(() => assert.ok(screen.getByTestId("loaded-processing")));
  });

  it("opens from the keys a dropdown trigger answers to", async () => {
    for (const key of ["Enter", " ", "ArrowDown"]) {
      const view = render(
        createElement(
          DeferredProcessingMenu,
          processingProps(async () => () => {
            return createElement("div", { "data-testid": "loaded-processing" });
          }),
        ),
      );
      fireEvent.keyDown(screen.getByRole("button", { name: "Processing" }), { key });
      await waitFor(() => assert.ok(screen.getByTestId("loaded-processing")));
      view.unmount();
    }
  });

  it("closes the menu again when its chunk fails, and loads on the next press", async () => {
    let loads = 0;
    const opens: boolean[] = [];
    const props = processingProps(async () => {
      loads += 1;
      if (loads === 1) throw new Error("chunk unavailable");
      return () => createElement("div", { "data-testid": "loaded-processing" });
    });
    props.onOpenChange = (open) => {
      opens.push(open);
    };
    const originalError = console.error;
    console.error = () => {};
    try {
      render(createElement(DeferredProcessingMenu, props));
      fireEvent.click(screen.getByRole("button", { name: "Processing" }));
      await waitFor(() => assert.deepEqual(opens, [true, false]));
    } finally {
      console.error = originalError;
    }

    fireEvent.click(screen.getByRole("button", { name: "Processing" }));
    await waitFor(() => assert.ok(screen.getByTestId("loaded-processing")));
    assert.deepEqual(opens, [true, false, true]);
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

  it("imports a deferred renderer again when its error boundary retries", async () => {
    let loads = 0;
    const Deferred = deferredComponent(async () => {
      loads += 1;
      if (loads === 1) throw new Error("chunk unavailable");
      return () => createElement("div", { "data-testid": "loaded-renderer" });
    });
    class Boundary extends Component<{ children?: ReactNode }, { failed: boolean }> {
      override state = { failed: false };
      static getDerivedStateFromError() {
        return { failed: true };
      }
      override render() {
        return this.state.failed
          ? createElement("button", { onClick: () => this.setState({ failed: false }) }, "Retry")
          : this.props.children;
      }
    }
    const originalError = console.error;
    console.error = () => {};
    try {
      render(createElement(Boundary, null, createElement(Deferred)));
      fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
      await waitFor(() => assert.ok(screen.getByTestId("loaded-renderer")));
    } finally {
      console.error = originalError;
    }
    assert.equal(loads, 2);
  });
});
