import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LayerGroup } from "../packages/core/src";
import { sameRenderGroups } from "../packages/plugins/src/plugins/deckgl-viz/overlay";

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

  it("notices visibility, opacity, parent and membership changes", () => {
    assert.ok(!sameRenderGroups([group()], [group({ visible: false })]));
    assert.ok(!sameRenderGroups([group()], [group({ opacity: 0.5 })]));
    assert.ok(!sameRenderGroups([group()], [group({ parentId: "p" })]));
    assert.ok(!sameRenderGroups([group()], []));
  });
});
