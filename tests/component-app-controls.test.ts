import { render, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { createElement } from "react";
import { cleanup, fireEvent } from "@testing-library/react";
import type { MapEngine } from "@geolibre/map";

const { AppControlsPanel } =
  await import("../apps/geolibre-desktop/src/components/panels/AppControlsPanel");

const fakeMapControllerRef = {
  current: {
    getViewBounds: () => [-74.2, 40.5, -73.7, 40.9] as [number, number, number, number],
  } as unknown as MapEngine,
};

describe("AppControlsPanel component", () => {
  beforeEach(() => {
    cleanup();
    useAppStore.getState().newProject({ name: "App Controls Test" });
  });

  it("renders nothing in viewer mode when no appParameters exist", () => {
    const { container } = render(
      createElement(AppControlsPanel, {
        mapControllerRef: fakeMapControllerRef,
        editable: false,
      }),
    );
    assert.equal(container.innerHTML, "");
  });

  it("renders interactive controls in viewer mode and updates store values + AOI + reset", () => {
    const store = useAppStore.getState();
    store.setAppParameters([
      {
        id: "radius_km",
        label: "Buffer Radius",
        type: "number",
        min: 1,
        max: 100,
        step: 1,
        unit: "km",
        value: 10,
        defaultValue: 10,
      },
      {
        id: "mode",
        label: "Mode",
        type: "select",
        options: [
          { value: "fast", label: "Fast" },
          { value: "exact", label: "Exact" },
        ],
        value: "fast",
        defaultValue: "fast",
      },
      {
        id: "dissolve",
        label: "Dissolve",
        type: "boolean",
        value: false,
        defaultValue: false,
      },
      {
        id: "dates",
        label: "Dates",
        type: "date-range",
        value: ["2025-01-01", "2025-12-31"],
        defaultValue: ["2025-01-01", "2025-12-31"],
      },
      {
        id: "study_area",
        label: "Study Area",
        type: "aoi",
        value: null,
        defaultValue: null,
      },
    ]);

    const { container, getByLabelText } = render(
      createElement(AppControlsPanel, {
        mapControllerRef: fakeMapControllerRef,
        editable: false,
      }),
    );

    const slider = container.querySelector("#app-param-radius_km") as HTMLInputElement;
    assert.ok(slider);
    fireEvent.change(slider, { target: { value: "42" } });
    assert.equal(useAppStore.getState().appParameters[0].value, 42);

    const select = container.querySelector("#app-param-mode") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "exact" } });
    assert.equal(useAppStore.getState().appParameters[1].value, "exact");

    const checkbox = container.querySelector("#app-param-dissolve") as HTMLInputElement;
    fireEvent.click(checkbox);
    assert.equal(useAppStore.getState().appParameters[2].value, true);

    const aoiBtn = container.querySelector("#app-param-study_area") as HTMLButtonElement;
    fireEvent.click(aoiBtn);
    const aoiVal = useAppStore.getState().appParameters[4].value;
    assert.ok(
      aoiVal && typeof aoiVal === "object" && "type" in aoiVal && aoiVal.type === "Polygon",
    );

    const resetBtn = getByLabelText("Reset controls to defaults");
    fireEvent.click(resetBtn);
    assert.equal(useAppStore.getState().appParameters[0].value, 10);
    assert.equal(useAppStore.getState().appParameters[1].value, "fast");
    assert.equal(useAppStore.getState().appParameters[2].value, false);
    assert.equal(useAppStore.getState().appParameters[4].value, null);
  });

  it("allows creating and removing parameters in editable authoring mode", () => {
    const { getByLabelText, getByText } = render(
      createElement(AppControlsPanel, {
        mapControllerRef: fakeMapControllerRef,
        editable: true,
      }),
    );

    fireEvent.click(getByLabelText("Add parameter control"));
    fireEvent.change(getByLabelText("Label"), {
      target: { value: "Search Distance" },
    });
    fireEvent.click(getByText("Create"));

    assert.equal(useAppStore.getState().appParameters.length, 1);
    assert.equal(useAppStore.getState().appParameters[0].id, "search_distance");
    assert.equal(useAppStore.getState().appParameters[0].label, "Search Distance");

    fireEvent.click(getByLabelText("Remove parameter"));
    assert.equal(useAppStore.getState().appParameters.length, 0);
  });

  it("gives every add-parameter field a visible label that names it", () => {
    const { container, getByLabelText } = render(
      createElement(AppControlsPanel, {
        mapControllerRef: fakeMapControllerRef,
        editable: true,
      }),
    );
    fireEvent.click(getByLabelText("Add parameter control"));

    // The number slider's pre-filled boxes stay identifiable once filled.
    const numberDefaults: Record<string, string> = {
      Min: "1",
      Max: "100",
      Step: "1",
      Unit: "km",
      Default: "10",
    };
    for (const [label, value] of Object.entries(numberDefaults)) {
      assert.equal((getByLabelText(label) as HTMLInputElement).value, value, label);
    }
    assert.equal(getByLabelText("Label").tagName, "INPUT");
    assert.equal(getByLabelText("ID (optional)").tagName, "INPUT");

    const typeSelect = getByLabelText("Control type") as HTMLSelectElement;
    for (const type of ["number", "select", "boolean", "date-range", "aoi"]) {
      fireEvent.change(typeSelect, { target: { value: type } });
      const form = container.querySelector("[data-app-controls-form]");
      assert.ok(form, "add-parameter form is open");
      const controls = form.querySelectorAll("input, select");
      assert.ok(controls.length >= 3, `${type}: label, type and ID fields render`);
      for (const control of controls) {
        // The name comes from a visible <label> tied to the control, not from
        // an aria-label or a placeholder that vanishes once the box is filled.
        const labels = (control as HTMLInputElement | HTMLSelectElement).labels;
        assert.equal(labels?.length, 1, `${type}: ${control.outerHTML} has one label`);
        const caption = labels[0].textContent?.trim();
        assert.ok(caption, `${type}: ${control.outerHTML} has a visible label`);
        assert.equal(control.getAttribute("aria-label"), null, `${type}: no hidden-only name`);
        assert.equal(getByLabelText(caption), control, `${type}: "${caption}" names its field`);
      }
    }
  });

  it("truncates long digit-prefixed labels and rejects reversed date ranges", () => {
    const { getByLabelText, getByText } = render(
      createElement(AppControlsPanel, {
        mapControllerRef: fakeMapControllerRef,
        editable: true,
      }),
    );

    // 1. Long digit-prefixed label produces a valid truncated ID (<= 48 chars)
    fireEvent.click(getByLabelText("Add parameter control"));
    fireEvent.change(getByLabelText("Label"), {
      target: {
        value:
          "2026 very long digit prefixed label name that would otherwise exceed sixty four characters",
      },
    });
    fireEvent.click(getByText("Create"));
    assert.equal(useAppStore.getState().appParameters.length, 1);
    assert.ok(useAppStore.getState().appParameters[0].id.startsWith("p_2026_"));
    assert.ok(useAppStore.getState().appParameters[0].id.length <= 48);

    // 2. Reversed date range is rejected while equal dates are accepted
    fireEvent.click(getByLabelText("Add parameter control"));
    fireEvent.change(getByLabelText("Control type"), { target: { value: "date-range" } });
    fireEvent.change(getByLabelText("Label"), {
      target: { value: "Event Dates" },
    });
    fireEvent.change(getByLabelText("Start date"), { target: { value: "2025-12-31" } });
    fireEvent.change(getByLabelText("End date"), { target: { value: "2024-01-01" } });
    fireEvent.click(getByText("Create"));
    assert.equal(useAppStore.getState().appParameters.length, 1);
    assert.ok(getByText("End date must be on or after start date."));

    // Equal dates succeed
    fireEvent.change(getByLabelText("End date"), { target: { value: "2025-12-31" } });
    fireEvent.click(getByText("Create"));
    assert.equal(useAppStore.getState().appParameters.length, 2);
  });
});
