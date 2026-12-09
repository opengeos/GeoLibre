import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { useAppStore, type LayerGroup } from "../packages/core/src";
import {
  sameRenderGroups,
  storeChangeRedraws,
} from "../packages/plugins/src/plugins/deckgl-viz/overlay";

const group = (patch: Partial<LayerGroup> = {}): LayerGroup => ({
  id: "g",
  name: "Group",
  collapsed: false,
  visible: true,
  opacity: 1,
  ...patch,
});

describe("sameRenderGroups", () => {
  it("ignores what a group does not draw differently", () => {
    assert.ok(sameRenderGroups([group()], [group({ collapsed: true, name: "Renamed" })]));
  });

  it("notices visibility, opacity and parent changes", () => {
    assert.ok(!sameRenderGroups([group()], [group({ visible: false })]));
    assert.ok(!sameRenderGroups([group()], [group({ opacity: 0.5 })]));
    assert.ok(!sameRenderGroups([group()], [group({ parentId: "p" })]));
    assert.ok(!sameRenderGroups([group()], []));
  });
});

describe("storeChangeRedraws", () => {
  const redraws = (change: () => void) => {
    const before = useAppStore.getState();
    change();
    return storeChangeRedraws(useAppStore.getState(), before, false);
  };

  it("redraws when a group is hidden or faded, so its 3D surfaces follow", () => {
    const id = useAppStore.getState().addLayerGroup("g");
    assert.ok(redraws(() => useAppStore.getState().setLayerGroupVisibility(id, false)));
    assert.ok(redraws(() => useAppStore.getState().setLayerGroupOpacity(id, 0.5)));
  });

  it("does not redraw when a folder is only collapsed", () => {
    const id = useAppStore.getState().addLayerGroup("g");
    assert.ok(!redraws(() => useAppStore.getState().toggleLayerGroupCollapsed(id)));
  });
});
