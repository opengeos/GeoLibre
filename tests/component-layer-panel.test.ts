import {
  act,
  fireEvent,
  render,
  screen,
  useAppStore,
  useDesktopSettingsStore,
  within,
} from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { createElement } from "react";
import { geojsonLayer } from "./helpers/layer-fixtures";

// Loaded after the harness so its CSS imports and Vite globals are handled.
const { LayerPanel } = await import("../apps/geolibre-desktop/src/components/panels/LayerPanel");
const { useLayerRefresh } =
  await import("../apps/geolibre-desktop/src/components/panels/layer-panel/useLayerRefresh");

const noop = () => {};

/** Render the Layers panel with the same shell-owned refresh hook. */
function LayerPanelHarness() {
  const refresh = useLayerRefresh({ isCollapsed: false });
  return createElement(LayerPanel, {
    themeMode: "light",
    mapControllerRef: { current: null },
    refresh,
    onResizeStart: noop,
    geometryEditLayerId: null,
    onToggleGeometryEdit: noop,
    onCancelGeometryEdit: noop,
    onMaterializeDuckDBLayer: noop,
    onOpenRasterStylePanel: noop,
    onOpenRasterSubset: noop,
  });
}

function renderLayerPanel() {
  return render(createElement(LayerPanelHarness));
}

/** The rendered layer rows, top to bottom, as their displayed names. */
function rowNames(): string[] {
  return screen
    .queryAllByTestId("layer-row")
    .map((row) => row.getAttribute("data-layer-name") ?? "");
}

/** The row element for the layer shown as `name`. */
function row(name: string): HTMLElement {
  const match = screen.getAllByTestId("layer-row").find((el) => el.dataset.layerName === name);
  assert.ok(match, `no layer row named ${name}`);
  return match;
}

function layer(id: string) {
  return useAppStore.getState().layers.find((entry) => entry.id === id);
}

/** Supply hit testing and capture, which the non-layout DOM cannot perform. */
function pointerDrag(t: TestContext, name: string) {
  const handle = within(row(name)).getByRole("button", { name: `Drag ${name} to reorder` });
  let hit: Element | null = null;
  let captured = false;
  Object.assign(handle, {
    setPointerCapture: () => {
      captured = true;
    },
    hasPointerCapture: () => captured,
    releasePointerCapture: () => {
      captured = false;
    },
  });
  t.mock.method(document, "elementFromPoint", () => hit);
  const send = (type: string, x: number, target: Element | null = hit) => {
    hit = target;
    fireEvent(
      handle,
      new PointerEvent(type, {
        bubbles: true,
        pointerId: 1,
        isPrimary: true,
        button: 0,
        clientX: x,
        clientY: 20,
      }),
    );
  };
  return { send };
}

describe("LayerPanel", () => {
  it("turns all hover tips off and restores their saved choices from the header", () => {
    useAppStore.getState().newProject({ name: "Hover panel" });
    const id = useAppStore.getState().addGeoJsonLayer("Rivers", {
      type: "FeatureCollection",
      features: [],
    });
    useAppStore.getState().setLayerPopup(id, { hover: true });
    renderLayerPanel();

    const toggle = screen.getByRole("checkbox", { name: "Hover tooltips" });
    fireEvent.click(toggle);
    assert.equal(useAppStore.getState().hoverTooltipsEnabled, false);
    assert.equal(layer(id)?.popup?.hover, true);
    fireEvent.click(toggle);
    assert.equal(useAppStore.getState().hoverTooltipsEnabled, true);
    assert.equal(layer(id)?.popup?.hover, true);
  });

  it("hides the hover row when no layer shows hover tips", () => {
    useAppStore.getState().newProject({ name: "No hovers" });
    useAppStore.getState().addGeoJsonLayer("Rivers", { type: "FeatureCollection", features: [] });
    renderLayerPanel();
    assert.equal(screen.queryByText("Hover tooltips"), null);
  });

  // Issue #3474: the empty-panel hint must not point at a menu the deployment
  // policy withheld.
  it("shows the full empty-panel hint under the default grant", () => {
    useAppStore.getState().newProject({ name: "Empty" });
    renderLayerPanel();
    assert.ok(screen.getByText("No data layers. Add data from the toolbar."));
  });

  it("drops the Add data pointer when data:add is withheld", () => {
    useAppStore.getState().newProject({ name: "Empty" });
    useAppStore.getState().setDeploymentCapabilities([]);
    renderLayerPanel();
    assert.ok(screen.getByText("No data layers."));
  });

  it("drops the Basemaps pointer when the profile hides the Basemaps plugin", () => {
    useAppStore.getState().newProject({ name: "Empty" });
    const settings = useDesktopSettingsStore.getState().desktopSettings;
    useDesktopSettingsStore.setState({
      desktopSettings: {
        ...settings,
        uiProfile: {
          ...settings.uiProfile,
          enabled: true,
          level: "beginner",
          hiddenMenus: [],
          hiddenPlugins: ["maplibre-gl-basemap-control"],
        },
      },
    });
    renderLayerPanel();
    assert.ok(screen.getByText("No layers yet. Add your own data via the Add data menu."));
  });

  it("drops the Add data pointer in the read-only viewer layout", () => {
    const original = window.location.href;
    window.history.replaceState(null, "", "/?layout=viewer");
    try {
      useAppStore.getState().newProject({ name: "Empty" });
      renderLayerPanel();
      assert.ok(screen.getByText("No data layers."));
    } finally {
      window.history.replaceState(null, "", original);
    }
  });

  it("drops the Plugins pointer from the beginner hint when plugins:install is withheld", () => {
    useAppStore.getState().newProject({ name: "Empty" });
    useAppStore.getState().setDeploymentCapabilities(["data:add"]);
    const settings = useDesktopSettingsStore.getState().desktopSettings;
    useDesktopSettingsStore.setState({
      desktopSettings: {
        ...settings,
        uiProfile: {
          ...settings.uiProfile,
          enabled: true,
          level: "beginner",
          hiddenMenus: [],
        },
      },
    });
    renderLayerPanel();
    assert.ok(screen.getByText("No layers yet. Add your own data via the Add data menu."));
    assert.equal(screen.queryByText(/Plugins → Basemaps/), null);
  });

  it("lists the store's layers with the topmost map layer first", () => {
    useAppStore.setState({
      layers: [
        geojsonLayer({ id: "rivers", name: "Rivers" }),
        geojsonLayer({ id: "parks", name: "Parks" }),
      ],
    });
    renderLayerPanel();

    // The store keeps draw order (last = top), the panel shows top first.
    assert.deepEqual(rowNames(), ["Parks", "Rivers"]);
  });

  it("reorders using captured pointer movement in both directions", (t) => {
    useAppStore.setState({
      layers: [
        geojsonLayer({ id: "rivers", name: "Rivers" }),
        geojsonLayer({ id: "parks", name: "Parks" }),
      ],
    });
    renderLayerPanel();
    const drag = pointerDrag(t, "Rivers");
    drag.send("pointerdown", 10);
    drag.send("pointermove", 30, row("Parks"));
    drag.send("pointerup", 30);
    assert.deepEqual(rowNames(), ["Rivers", "Parks"]);
    assert.deepEqual(
      useAppStore.getState().layers.map((layer) => layer.id),
      ["parks", "rivers"],
    );
    drag.send("pointerdown", 10);
    drag.send("pointermove", 30, row("Parks"));
    drag.send("pointerup", 30);
    assert.deepEqual(rowNames(), ["Parks", "Rivers"]);
  });

  it("does not reorder on a click, cancelled drag, or release outside the list", (t) => {
    useAppStore.setState({
      layers: [
        geojsonLayer({ id: "rivers", name: "Rivers" }),
        geojsonLayer({ id: "parks", name: "Parks" }),
      ],
    });
    renderLayerPanel();
    const drag = pointerDrag(t, "Rivers");
    drag.send("pointerdown", 10);
    drag.send("pointerup", 11, row("Parks"));
    assert.deepEqual(rowNames(), ["Parks", "Rivers"]);
    drag.send("pointerdown", 10);
    drag.send("pointermove", 30, row("Parks"));
    drag.send("pointercancel", 30);
    drag.send("pointerup", 30);
    assert.deepEqual(rowNames(), ["Parks", "Rivers"]);
    drag.send("pointerdown", 10);
    drag.send("pointermove", 30, row("Parks"));
    drag.send("pointerup", 30, document.body);
    assert.deepEqual(rowNames(), ["Parks", "Rivers"]);
  });

  it("moves selected layers together when dragging one of their handles", (t) => {
    useAppStore.setState({
      layers: [
        geojsonLayer({ id: "rivers", name: "Rivers" }),
        geojsonLayer({ id: "parks", name: "Parks" }),
        geojsonLayer({ id: "roads", name: "Roads" }),
      ],
    });
    renderLayerPanel();
    fireEvent.click(row("Rivers"));
    fireEvent.click(row("Parks"), { ctrlKey: true });
    const drag = pointerDrag(t, "Rivers");
    drag.send("pointerdown", 10);
    drag.send("pointermove", 30, row("Roads"));
    drag.send("pointerup", 30);
    assert.deepEqual(rowNames(), ["Parks", "Rivers", "Roads"]);
  });

  it("drops into a collapsed group and back out onto an ungrouped row", (t) => {
    useAppStore.setState({
      layers: [
        geojsonLayer({ id: "rivers", name: "Rivers" }),
        geojsonLayer({ id: "parks", name: "Parks" }),
      ],
      layerGroups: [{ id: "group", name: "Folder", collapsed: true, visible: true, opacity: 1 }],
    });
    renderLayerPanel();
    const drag = pointerDrag(t, "Rivers");
    drag.send("pointerdown", 10);
    drag.send("pointermove", 30, screen.getByTestId("layer-group-header"));
    drag.send("pointerup", 30);
    assert.equal(layer("rivers")?.groupId, "group");
    assert.deepEqual(rowNames(), ["Parks"]);
    act(() => useAppStore.getState().toggleLayerGroupCollapsed("group"));
    const outward = pointerDrag(t, "Rivers");
    outward.send("pointerdown", 10);
    outward.send("pointermove", 30, row("Parks"));
    outward.send("pointerup", 30);
    assert.equal(layer("rivers")?.groupId ?? null, null);
    assert.deepEqual(rowNames(), ["Parks", "Rivers"]);
  });

  it("follows the store when a layer is added after the first render", () => {
    renderLayerPanel();
    assert.deepEqual(rowNames(), []);

    // A store write from outside React (a map event, a plugin) goes through
    // `act` so React flushes the re-render before the assertion.
    act(() => {
      useAppStore.setState({ layers: [geojsonLayer({ id: "roads", name: "Roads" })] });
    });

    assert.deepEqual(rowNames(), ["Roads"]);
  });

  it("toggles a layer's visibility in the store from its eye button", () => {
    useAppStore.setState({ layers: [geojsonLayer({ id: "parks", name: "Parks" })] });
    renderLayerPanel();

    fireEvent.click(within(row("Parks")).getByRole("button", { name: "Hide layer" }));
    assert.equal(layer("parks")?.visible, false);

    // The button flips to the opposite action once the layer is hidden.
    fireEvent.click(within(row("Parks")).getByRole("button", { name: "Show layer" }));
    assert.equal(layer("parks")?.visible, true);
  });

  it("disables the eye and opacity of a host-locked layer for a guest (#3477)", () => {
    useAppStore.setState({
      layers: [
        geojsonLayer({ id: "historic", name: "Historic sites" }),
        geojsonLayer({ id: "worship", name: "Places of worship" }),
      ],
    });
    useAppStore.getState().setCollaboration({
      isActive: true,
      role: "guest",
      mode: "co-edit",
      clientId: "guest-1",
      participants: [
        {
          clientId: "guest-1",
          displayName: "Guest",
          color: "#ff0000",
          role: "guest",
          editOverride: null,
        },
      ],
      lockedLayerIds: ["historic"],
    });
    renderLayerPanel();

    const lockedEye = within(row("Historic sites")).getByRole("button", { name: "Hide layer" });
    assert.equal((lockedEye as HTMLButtonElement).disabled, true);
    fireEvent.click(lockedEye);
    assert.equal(layer("historic")?.visible, true);
    assert.equal(
      within(row("Historic sites")).getByRole("slider").getAttribute("data-disabled"),
      "",
    );

    const openEye = within(row("Places of worship")).getByRole("button", { name: "Hide layer" });
    assert.equal((openEye as HTMLButtonElement).disabled, false);
    assert.equal(
      within(row("Places of worship")).getByRole("slider").hasAttribute("data-disabled"),
      false,
    );
  });

  it("renames a layer on double-click and Enter", () => {
    useAppStore.setState({ layers: [geojsonLayer({ id: "parks", name: "Parks" })] });
    renderLayerPanel();

    fireEvent.doubleClick(within(row("Parks")).getByText("Parks"));
    const input = screen.getByRole("textbox", { name: "Rename Parks" });
    fireEvent.change(input, { target: { value: "  City parks  " } });
    fireEvent.keyDown(input, { key: "Enter" });

    assert.equal(layer("parks")?.name, "City parks");
    assert.deepEqual(rowNames(), ["City parks"]);
    assert.equal(screen.queryAllByRole("textbox", { name: /^Rename / }).length, 0);
  });

  it("starts a rename with F2 on the layer's name button", () => {
    useAppStore.setState({ layers: [geojsonLayer({ id: "parks", name: "Parks" })] });
    renderLayerPanel();

    fireEvent.keyDown(within(row("Parks")).getByRole("button", { name: "Parks" }), { key: "F2" });

    assert.ok(screen.getByRole("textbox", { name: "Rename Parks" }));
  });

  it("keeps the old name when a rename is cancelled with Escape", () => {
    useAppStore.setState({ layers: [geojsonLayer({ id: "parks", name: "Parks" })] });
    renderLayerPanel();

    fireEvent.doubleClick(within(row("Parks")).getByText("Parks"));
    const input = screen.getByRole("textbox", { name: "Rename Parks" });
    fireEvent.change(input, { target: { value: "Something else" } });
    fireEvent.keyDown(input, { key: "Escape" });

    assert.equal(layer("parks")?.name, "Parks");
    assert.deepEqual(rowNames(), ["Parks"]);
  });

  it("ignores a rename to a blank name", () => {
    useAppStore.setState({ layers: [geojsonLayer({ id: "parks", name: "Parks" })] });
    renderLayerPanel();

    fireEvent.doubleClick(within(row("Parks")).getByText("Parks"));
    const input = screen.getByRole("textbox", { name: "Rename Parks" });
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });

    assert.equal(layer("parks")?.name, "Parks");
  });

  it("selects a layer in the store when its row is clicked", () => {
    useAppStore.setState({
      layers: [
        geojsonLayer({ id: "rivers", name: "Rivers" }),
        geojsonLayer({ id: "parks", name: "Parks" }),
      ],
    });
    renderLayerPanel();

    fireEvent.click(row("Rivers"));

    assert.equal(useAppStore.getState().selectedLayerId, "rivers");
    // The selection state lives on the row's name button, not the card: the
    // card holds the row's other controls, so it must not be a button too.
    const selectButton = (name: string) => within(row(name)).getByRole("button", { name });
    assert.equal(selectButton("Rivers").getAttribute("aria-pressed"), "true");
    assert.equal(selectButton("Parks").getAttribute("aria-pressed"), "false");
    assert.equal(row("Rivers").getAttribute("role"), "listitem");
    assert.equal(row("Rivers").hasAttribute("tabindex"), false);
  });

  it("selects a layer from its name button, the row's keyboard target", () => {
    useAppStore.setState({
      layers: [
        geojsonLayer({ id: "rivers", name: "Rivers" }),
        geojsonLayer({ id: "parks", name: "Parks" }),
      ],
    });
    renderLayerPanel();

    // Enter or Space on a native button dispatches this click.
    fireEvent.click(within(row("Parks")).getByRole("button", { name: "Parks" }));

    assert.equal(useAppStore.getState().selectedLayerId, "parks");
    assert.equal(
      within(row("Parks")).getByRole("button", { name: "Parks" }).getAttribute("aria-pressed"),
      "true",
    );
  });

  it("labels each row with its depth in the layer list", () => {
    useAppStore.setState({
      layers: [
        geojsonLayer({ id: "rivers", name: "Rivers", groupId: "water" }),
        geojsonLayer({ id: "parks", name: "Parks" }),
      ],
      layerGroups: [
        {
          id: "water",
          name: "Water",
          visible: true,
          opacity: 1,
          collapsed: false,
        },
      ],
    });
    renderLayerPanel();

    assert.ok(screen.getByRole("list", { name: "Layers" }));
    assert.equal(row("Parks").getAttribute("aria-level"), "1");
    assert.equal(row("Rivers").getAttribute("aria-level"), "2");
    const header = screen.getByTestId("layer-group-header");
    assert.equal(header.getAttribute("role"), "listitem");
    assert.equal(header.getAttribute("aria-level"), "1");
  });

  it("moves a layer up the draw order", () => {
    useAppStore.setState({
      layers: [
        geojsonLayer({ id: "rivers", name: "Rivers" }),
        geojsonLayer({ id: "parks", name: "Parks" }),
      ],
    });
    renderLayerPanel();

    fireEvent.click(within(row("Rivers")).getByRole("button", { name: "Move up" }));

    assert.deepEqual(
      useAppStore.getState().layers.map((entry) => entry.id),
      ["parks", "rivers"],
    );
    assert.deepEqual(rowNames(), ["Rivers", "Parks"]);
  });

  it("deletes the active layer with Delete and confirms the removal prompt with Delete", () => {
    useAppStore.setState({
      layers: [geojsonLayer({ id: "parks", name: "Parks" })],
      selectedLayerId: "parks",
    });
    renderLayerPanel();

    fireEvent.keyDown(within(row("Parks")).getByRole("button", { name: "Parks" }), {
      key: "Delete",
    });
    const dialog = screen.getByRole("dialog", { name: "Remove layer?" });
    assert.equal(layer("parks")?.name, "Parks");
    assert.equal(document.activeElement, within(dialog).getByRole("button", { name: "Remove" }));

    fireEvent.keyDown(within(dialog).getByRole("button", { name: "Remove" }), { key: "Delete" });
    assert.equal(layer("parks"), undefined);
    assert.equal(screen.queryByRole("dialog", { name: "Remove layer?" }), null);
  });

  it("requires an unmodified, non-repeating Delete to confirm layer removal", () => {
    useAppStore.setState({
      layers: [geojsonLayer({ id: "parks", name: "Parks" })],
      selectedLayerId: "parks",
    });
    renderLayerPanel();

    fireEvent.keyDown(within(row("Parks")).getByRole("button", { name: "Parks" }), {
      key: "Delete",
    });
    const dialog = screen.getByRole("dialog", { name: "Remove layer?" });
    const remove = within(dialog).getByRole("button", { name: "Remove" });

    fireEvent.keyDown(remove, { key: "Delete", repeat: true });
    fireEvent.keyDown(remove, { key: "Delete", shiftKey: true });
    fireEvent.keyDown(within(dialog).getByRole("button", { name: "Cancel" }), { key: "Delete" });
    fireEvent.keyDown(dialog, { key: "Delete" });
    assert.equal(layer("parks")?.name, "Parks");

    fireEvent.keyDown(remove, { key: "Delete" });
    assert.equal(layer("parks"), undefined);
  });

  it("ignores Delete pressed outside the layer panel", () => {
    useAppStore.setState({
      layers: [geojsonLayer({ id: "parks", name: "Parks" })],
      selectedLayerId: "parks",
    });
    renderLayerPanel();

    fireEvent.keyDown(document.body, { key: "Delete" });

    assert.equal(screen.queryByRole("dialog", { name: "Remove layer?" }), null);
    assert.equal(layer("parks")?.name, "Parks");
  });

  it("does not open the removal prompt while typing in a text field", () => {
    useAppStore.setState({
      layers: [geojsonLayer({ id: "parks", name: "Parks" })],
      selectedLayerId: "parks",
    });
    renderLayerPanel();
    const input = document.createElement("input");
    document.body.append(input);

    fireEvent.keyDown(input, { key: "Delete" });

    assert.equal(screen.queryByRole("dialog", { name: "Remove layer?" }), null);
    input.remove();
  });

  it("keeps the metadata dialog in step with the live layer", () => {
    useAppStore.setState({
      layers: [geojsonLayer({ id: "parks", name: "Parks", metadata: { featureCount: 3 } })],
    });
    renderLayerPanel();

    fireEvent.click(within(row("Parks")).getByRole("button", { name: "Metadata" }));
    let dialog = screen.getByRole("dialog");
    within(dialog).getByText("Parks metadata");

    // A rename and a metadata change made while the dialog is open (the row's
    // rename, a refresh) show up in it rather than the snapshot taken on open.
    act(() => {
      useAppStore.getState().updateLayer("parks", {
        name: "City parks",
        metadata: { featureCount: 5 },
      });
    });
    dialog = screen.getByRole("dialog");
    within(dialog).getByText("City parks metadata");
    const json = JSON.parse(dialog.querySelector("pre")?.textContent ?? "{}");
    assert.equal(json.layerName, "City parks");
    assert.equal(json.featureCount, 5);

    // Removing the layer closes the dialog instead of leaving it on a ghost.
    act(() => {
      useAppStore.getState().removeLayer("parks");
    });
    assert.equal(screen.queryAllByRole("dialog").length, 0);

    // The id was dropped too: a new layer that reuses it does not reopen it.
    act(() => {
      useAppStore.setState({ layers: [geojsonLayer({ id: "parks", name: "Parks again" })] });
    });
    assert.equal(screen.queryAllByRole("dialog").length, 0);
  });

  it("selects multiple layer groups with Ctrl/Shift click and moves them to a parent in one operation (#3981)", () => {
    useAppStore.setState({
      layers: [
        geojsonLayer({ id: "l-b", name: "B Layer", groupId: "g-b" }),
        geojsonLayer({ id: "l-a", name: "A Layer", groupId: "g-a" }),
        geojsonLayer({ id: "l-t", name: "Target Layer", groupId: "g-target" }),
      ],
      layerGroups: [
        { id: "g-target", name: "Target Group", collapsed: false, visible: true, opacity: 1 },
        { id: "g-a", name: "Group A", collapsed: false, visible: true, opacity: 1 },
        { id: "g-b", name: "Group B", collapsed: false, visible: true, opacity: 1 },
      ],
    });
    renderLayerPanel();

    const header = (name: string) => {
      const el = document.querySelector<HTMLElement>(
        `[data-testid="layer-group-header"][data-group-name="${name}"]`,
      );
      assert.ok(el, `expected group header "${name}"`);
      return el;
    };

    fireEvent.click(header("Group A"));
    fireEvent.click(header("Group B"), { ctrlKey: true });

    assert.equal(header("Group A").getAttribute("data-selected"), "true");
    assert.equal(header("Group B").getAttribute("data-selected"), "true");
    assert.equal(header("Target Group").getAttribute("data-selected"), null);

    const bar = screen.getByTestId("multi-group-selection-bar");
    assert.ok(within(bar).getByText("2 groups selected"));

    // Clear selection dismisses the multi-group bar.
    fireEvent.click(within(bar).getByRole("button", { name: "Clear selection" }));
    assert.equal(screen.queryByTestId("multi-group-selection-bar"), null);

    // Shift-click selects a contiguous range of group headers.
    fireEvent.click(header("Group A"));
    fireEvent.click(header("Group B"), { shiftKey: true });
    assert.ok(screen.getByTestId("multi-group-selection-bar"));

    // Listitem must not carry invalid `aria-selected`; selection state lives on
    // the focusable group title button via `aria-pressed` (keyboard accessible).
    assert.equal(header("Group A").getAttribute("aria-selected"), null);
    const groupAButton = within(header("Group A")).getByRole("button", { name: "Group A" });
    assert.equal(groupAButton.getAttribute("aria-pressed"), "true");
    assert.equal(
      within(header("Target Group"))
        .getByRole("button", { name: "Target Group" })
        .getAttribute("aria-pressed"),
      "false",
    );

    // Activate the destination action in the multi-group bar and verify both
    // groups move under Target Group in order and selection clears.
    const multiBar = screen.getByTestId("multi-group-selection-bar");
    const moveTrigger = within(multiBar).getByRole("button", { name: "Move to group" });
    fireEvent.pointerDown(moveTrigger, { button: 0, ctrlKey: false });
    fireEvent.click(moveTrigger);
    const targetItem = screen.getByRole("menuitem", { name: "Target Group" });
    fireEvent.click(targetItem);

    const movedGroups = useAppStore.getState().layerGroups;
    const byId = new Map(movedGroups.map((g) => [g.id, g]));
    assert.equal(byId.get("g-a")?.parentId, "g-target");
    assert.equal(byId.get("g-b")?.parentId, "g-target");
    assert.deepEqual(
      movedGroups.map((g) => g.id),
      ["g-target", "g-a", "g-b"],
    );
    assert.equal(screen.queryByTestId("multi-group-selection-bar"), null);
  });

  it("prunes hidden child groups from selection when their parent collapses (#3981)", () => {
    useAppStore.setState({
      layers: [
        geojsonLayer({ id: "l-c", name: "Child Layer", groupId: "g-child" }),
        geojsonLayer({ id: "l-b", name: "B Layer", groupId: "g-b" }),
      ],
      layerGroups: [
        { id: "g-parent", name: "Parent", collapsed: false, visible: true, opacity: 1 },
        {
          id: "g-child",
          name: "Child",
          parentId: "g-parent",
          collapsed: false,
          visible: true,
          opacity: 1,
        },
        { id: "g-b", name: "Group B", collapsed: false, visible: true, opacity: 1 },
      ],
    });
    renderLayerPanel();

    const header = (name: string) =>
      document.querySelector<HTMLElement>(
        `[data-testid="layer-group-header"][data-group-name="${name}"]`,
      )!;

    fireEvent.click(within(header("Child")).getByRole("button", { name: "Child" }));
    fireEvent.click(within(header("Group B")).getByRole("button", { name: "Group B" }), {
      ctrlKey: true,
    });
    assert.ok(screen.getByTestId("multi-group-selection-bar"));

    // Collapsing Parent hides Child and drops it from the selection set.
    fireEvent.click(within(header("Parent")).getByRole("button", { name: "Collapse group" }));
    assert.equal(screen.queryByTestId("multi-group-selection-bar"), null);

    // Expanding Parent again does not revive the stale Child selection.
    fireEvent.click(within(header("Parent")).getByRole("button", { name: "Expand group" }));
    assert.equal(screen.queryByTestId("multi-group-selection-bar"), null);
    assert.equal(header("Child").getAttribute("data-selected"), null);
  });

  it("clears group selection when an external surface explicitly reselects the already-active layer (#3981)", () => {
    useAppStore.setState({
      layers: [geojsonLayer({ id: "l-a", name: "Alpha", groupId: "g-a" })],
      layerGroups: [{ id: "g-a", name: "Group A", collapsed: false, visible: true, opacity: 1 }],
      selectedLayerId: "l-a",
    });
    renderLayerPanel();

    const header = screen.getByTestId("layer-group-header");
    fireEvent.click(header);
    assert.equal(header.getAttribute("data-selected"), "true");
    assert.equal(
      within(row("Alpha")).getByRole("button", { name: "Alpha" }).getAttribute("aria-pressed"),
      "false",
    );

    // Command palette or search calls selectLayer("l-a") while "l-a" is already active.
    act(() => {
      useAppStore.getState().selectLayer("l-a");
    });

    assert.equal(header.getAttribute("data-selected"), null);
    assert.equal(
      within(row("Alpha")).getByRole("button", { name: "Alpha" }).getAttribute("aria-pressed"),
      "true",
    );

    fireEvent.keyDown(within(row("Alpha")).getByRole("button", { name: "Alpha" }), {
      key: "Delete",
    });
    assert.ok(screen.getByRole("dialog", { name: "Remove layer?" }));
  });

  it("restores the active layer highlight and Delete target after clearing group selection (#3981)", () => {
    useAppStore.setState({
      layers: [
        geojsonLayer({ id: "l-a", name: "Alpha", groupId: "g-a" }),
        geojsonLayer({ id: "l-b", name: "Beta", groupId: "g-b" }),
      ],
      layerGroups: [
        { id: "g-a", name: "Group A", collapsed: false, visible: true, opacity: 1 },
        { id: "g-b", name: "Group B", collapsed: false, visible: true, opacity: 1 },
      ],
      selectedLayerId: "l-a",
    });
    renderLayerPanel();

    const headers = screen.getAllByTestId("layer-group-header");
    fireEvent.click(headers[0]);
    fireEvent.click(headers[1], { ctrlKey: true });
    assert.equal(
      within(row("Alpha")).getByRole("button", { name: "Alpha" }).getAttribute("aria-pressed"),
      "false",
    );

    const bar = screen.getByTestId("multi-group-selection-bar");
    fireEvent.click(within(bar).getByRole("button", { name: "Clear selection" }));

    assert.equal(screen.queryByTestId("multi-group-selection-bar"), null);
    assert.equal(
      within(row("Alpha")).getByRole("button", { name: "Alpha" }).getAttribute("aria-pressed"),
      "true",
    );

    fireEvent.keyDown(within(row("Alpha")).getByRole("button", { name: "Alpha" }), {
      key: "Delete",
    });
    assert.ok(screen.getByRole("dialog", { name: "Remove layer?" }));
  });

  it("offers a refresh for delimited text read from a URL, but not for geocoded addresses", () => {
    const url = "https://docs.google.com/spreadsheets/d/1ExampleSheet_id/edit?usp=sharing";
    const source = { type: "geojson", url } as const;
    const metadata = { sourceKind: "delimited-text", delimiter: "," };
    useAppStore.setState({
      layers: [
        geojsonLayer({ id: "sheet", name: "Stations", source, sourcePath: url, metadata }),
        geojsonLayer({
          id: "geocoded",
          name: "Shops",
          source,
          sourcePath: url,
          metadata: { ...metadata, addressColumns: ["street", "city"] },
        }),
      ],
    });
    renderLayerPanel();
    const note = "Not available for geocoded addresses";
    /** Whether each refresh entry of a layer's menu is enabled, and whether the note shows. */
    const refreshEntries = (name: string) => {
      const button = within(row(name)).getByRole("button", { name: "Layer actions" });
      fireEvent.pointerDown(button, { button: 0, ctrlKey: false });
      const menu = screen.getByRole("menu");
      const enabled = (label: string) =>
        !within(menu).getByRole("menuitem", { name: label }).hasAttribute("data-disabled");
      const entries = {
        refresh: enabled("Refresh"),
        autoRefresh: enabled("Auto refresh"),
        note: within(menu).queryAllByText(note).length === 1,
      };
      fireEvent.keyDown(menu, { key: "Escape" });
      return entries;
    };
    assert.deepEqual(refreshEntries("Stations"), {
      refresh: true,
      autoRefresh: true,
      note: false,
    });
    assert.deepEqual(refreshEntries("Shops"), {
      refresh: false,
      autoRefresh: false,
      note: true,
    });
  });

  // Issue #3985: right-clicking in the Layers panel must suppress the browser
  // context menu (which carries a page-level "Refresh" that wipes the project)
  // and open the layer/group actions menu instead.
  it("suppresses the native context menu in the Layers panel and opens row/group actions on right-click", () => {
    useAppStore.getState().newProject({ name: "Unsaved work" });
    const groupId = useAppStore.getState().addLayerGroup("Hydrology");
    const layerId = useAppStore.getState().addGeoJsonLayer("Rivers", {
      type: "FeatureCollection",
      features: [],
    });
    useAppStore.getState().moveLayerToGroup(layerId, groupId);
    assert.equal(useAppStore.getState().isDirty, true);

    renderLayerPanel();

    const list = screen.getByRole("list", { name: "Layers" });
    const panelEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    act(() => {
      list.dispatchEvent(panelEvent);
    });
    assert.equal(panelEvent.defaultPrevented, true);
    assert.equal(useAppStore.getState().layers.length, 1);
    assert.equal(useAppStore.getState().isDirty, true);

    // Right-clicking a layer row suppresses the native menu and opens its actions menu.
    const riversRow = row("Rivers");
    const rowEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    act(() => {
      riversRow.dispatchEvent(rowEvent);
    });
    assert.equal(rowEvent.defaultPrevented, true);
    assert.ok(screen.getByRole("menu"));

    // Right-clicking an unselected layer row with ctrlKey (macOS Ctrl+click)
    // selects only that layer rather than toggling multi-selection.
    let lakesId = "";
    act(() => {
      lakesId = useAppStore.getState().addGeoJsonLayer("Lakes", {
        type: "FeatureCollection",
        features: [],
      });
    });
    assert.equal(useAppStore.getState().selectedLayerId, lakesId);
    const ctrlRightClick = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
    });
    act(() => {
      row("Rivers").dispatchEvent(ctrlRightClick);
    });
    assert.equal(ctrlRightClick.defaultPrevented, true);
    assert.equal(useAppStore.getState().selectedLayerId, layerId);
    assert.equal(
      row("Rivers").querySelector("[data-layer-select]")?.getAttribute("aria-pressed"),
      "true",
    );
    assert.equal(
      row("Lakes").querySelector("[data-layer-select]")?.getAttribute("aria-pressed"),
      "false",
    );

    // Right-clicking a group header suppresses the native menu and opens its actions menu.
    const groupHeader = screen.getByTestId("layer-group-header");
    const groupEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    act(() => {
      groupHeader.dispatchEvent(groupEvent);
    });
    assert.equal(groupEvent.defaultPrevented, true);
    assert.ok(screen.getByRole("menuitem", { name: "Rename group" }));

    // Right-clicking an editable text input inside the panel keeps the native menu.
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename group" }));
    const renameInput = screen.getByRole("textbox", { name: "Rename Hydrology" });
    const inputEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    act(() => {
      renameInput.dispatchEvent(inputEvent);
    });
    assert.equal(inputEvent.defaultPrevented, false);
  });

  it("leaves an excluded field out of the Shapefile export warning", async (t) => {
    const id = useAppStore.getState().addGeoJsonLayer("Trees", {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [0, 0] },
          properties: { порода: "Oak", field: "north", private_remarks: "x" },
        },
      ],
    });
    useAppStore.getState().updateLayer(id, {
      fieldVisibility: { field: "excluded", private_remarks: "excluded" },
    });
    const picker = async () => ({
      name: "Trees.zip",
      createWritable: async () => ({ write: async () => {}, close: async () => {} }),
    });
    Object.assign(window, { showSaveFilePicker: picker });
    t.after(() => Reflect.deleteProperty(window, "showSaveFilePicker"));
    renderLayerPanel();

    act(() => {
      row("Trees").dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
      );
    });
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Export" }), { key: "ArrowRight" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Shapefile (zipped)" }));
    const status = await screen.findByText(/^Layer exported\./);
    assert.equal(
      status.textContent,
      "Layer exported. Shapefile field names are ASCII only, so these are renamed: порода → field.",
    );
  });
});
