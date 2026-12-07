import { cleanup, fireEvent, screen, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { strToU8, zipSync } from "fflate";
import { createElement } from "react";
import { renderAddDataSource } from "./helpers/add-data-shell";

const { CityJsonSource } =
  await import("../apps/geolibre-desktop/src/components/layout/add-data/sources/CityJsonSource");

const DOCUMENT = JSON.stringify({
  type: "CityJSON",
  version: "2.0",
  transform: { scale: [1, 1, 1], translate: [0, 0, 0] },
  vertices: [
    [4, 52, 0],
    [4.001, 52, 0],
    [4, 52.001, 3],
  ],
  CityObjects: {
    a: {
      type: "Building",
      geometry: [{ type: "MultiSurface", lod: "2", boundaries: [[[0, 1, 2]]] }],
    },
  },
});

/** Answer the file picker with `file` once `release` is called. */
function holdPicker(file: File) {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const original = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function (this: HTMLInputElement) {
    void held.then(() => {
      Object.defineProperty(this, "files", { value: [file], configurable: true });
      this.onchange?.(new Event("change"));
    });
  };
  return {
    release,
    restore: () => void (HTMLInputElement.prototype.click = original),
  };
}

/** A wall with a texture, in longitude and latitude. */
const TEXTURED = JSON.stringify({
  type: "CityJSON",
  version: "2.0",
  transform: { scale: [1, 1, 1], translate: [0, 0, 0] },
  vertices: [
    [4, 52, 0],
    [4.001, 52, 0],
    [4.001, 52, 3],
    [4, 52, 3],
  ],
  appearance: {
    textures: [{ type: "PNG", image: "wall.png", wrapMode: "wrap" }],
    "vertices-texture": [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
  },
  CityObjects: {
    a: {
      type: "Building",
      geometry: [
        {
          type: "MultiSurface",
          lod: "2",
          boundaries: [[[0, 1, 2, 3]]],
          semantics: { surfaces: [{ type: "WallSurface" }], values: [0] },
          texture: { visual: { values: [[[0, 0, 1, 2, 3]]] } },
        },
      ],
    },
  },
});

describe("CityJsonSource", () => {
  it("keeps Add layer off while a chosen file is being read", async () => {
    const picker = holdPicker(new File([DOCUMENT], "model.city.json"));
    try {
      const { added } = renderAddDataSource(createElement(CityJsonSource));
      fireEvent.click(screen.getByRole("button", { name: "Choose file" }));
      const add = screen.getByRole("button", { name: "Add layer" });
      assert.equal(add.hasAttribute("disabled"), true);
      assert.ok(document.body.textContent?.includes("Reading the model"));
      picker.release();
      await waitFor(() => assert.ok(document.body.textContent?.includes("1 city object")));
      assert.equal(add.hasAttribute("disabled"), false);
      assert.equal(added.length, 0);
    } finally {
      picker.restore();
    }
  });

  it("reads a city model from a chosen ZIP", async () => {
    const archive = zipSync({ "town.city.json": strToU8(DOCUMENT) });
    const picker = holdPicker(new File([archive], "town.zip"));
    try {
      renderAddDataSource(createElement(CityJsonSource));
      fireEvent.click(screen.getByRole("button", { name: "Choose file" }));
      picker.release();
      await waitFor(() => assert.ok(document.body.textContent?.includes("1 city object")));
      assert.ok(document.body.textContent?.includes("town.zip"));
    } finally {
      picker.restore();
    }
  });

  it("offers to draw textures only when the ZIP brings their images", async () => {
    for (const [files, offered] of [
      [{ "town.city.json": strToU8(TEXTURED), "wall.png": new Uint8Array([1, 2, 3]) }, true],
      [{ "town.city.json": strToU8(TEXTURED) }, false],
    ] as const) {
      const picker = holdPicker(new File([zipSync(files)], "town.zip"));
      try {
        renderAddDataSource(createElement(CityJsonSource));
        fireEvent.click(screen.getByRole("button", { name: "Choose file" }));
        picker.release();
        await waitFor(() => assert.ok(document.body.textContent?.includes("1 city object")));
        assert.equal(screen.queryByLabelText("Draw the file's textures") !== null, offered);
      } finally {
        cleanup();
        picker.restore();
      }
    }
  });

  it("adds the textures to the layers, unless they are turned off", async () => {
    for (const draw of [true, false]) {
      const archive = zipSync({
        "town.city.json": strToU8(TEXTURED),
        "wall.png": new Uint8Array([1, 2, 3]),
      });
      const picker = holdPicker(new File([archive], "town.zip"));
      try {
        const { added } = renderAddDataSource(createElement(CityJsonSource));
        fireEvent.click(screen.getByRole("button", { name: "Choose file" }));
        picker.release();
        await waitFor(() => assert.ok(document.body.textContent?.includes("1 city object")));
        if (!draw) fireEvent.click(screen.getByLabelText("Draw the file's textures"));
        fireEvent.click(screen.getByRole("button", { name: "Add layer" }));
        await waitFor(() => assert.ok(added.length > 0));
        const walls = added.find((layer) => layer.metadata?.cityTextures !== undefined);
        assert.equal(walls !== undefined, draw);
      } finally {
        cleanup();
        picker.restore();
      }
    }
  });
});
