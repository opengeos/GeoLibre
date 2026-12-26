import { fireEvent, i18n, render, screen, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import {
  createDefaultPrintLayout,
  type PrintLayoutConfig,
} from "../packages/core/src/print-layout-config";
import type { PrintLayoutAction } from "../apps/geolibre-desktop/src/components/layout/print-layout/state";
import type { AtlasSeries } from "../apps/geolibre-desktop/src/components/layout/print-layout/useAtlasSeries";
import type { DataBlocks } from "../apps/geolibre-desktop/src/components/layout/print-layout/useDataBlocks";
import type { LayoutOptions } from "../apps/geolibre-desktop/src/lib/print-layout";

const { BookletField } =
  await import("../apps/geolibre-desktop/src/components/layout/print-layout/BookletField");
const { ExportActions } =
  await import("../apps/geolibre-desktop/src/components/layout/print-layout/ExportActions");
const { useExportActions } =
  await import("../apps/geolibre-desktop/src/components/layout/print-layout/useExportActions");

const layoutWith = (overrides: Partial<PrintLayoutConfig>): PrintLayoutConfig => ({
  ...createDefaultPrintLayout(),
  ...overrides,
});

describe("BookletField", () => {
  const renderField = (overrides: Partial<PrintLayoutConfig>, atlasPageCount = 5) => {
    const actions: PrintLayoutAction[] = [];
    const { container } = render(
      createElement(BookletField, {
        layout: layoutWith(overrides),
        dispatch: (action) => actions.push(action),
        atlasPageCount,
        disabled: false,
      }),
    );
    const hints = [...container.querySelectorAll("p")].map((hint) => hint.textContent);
    return { actions, hints };
  };

  it("sets the edge the booklet is bound on", () => {
    const { actions, hints } = renderField({});
    assert.deepEqual(hints, []);
    const select = screen.getByLabelText(i18n.t("printLayout.atlas.booklet.label"));
    assert.equal(select.getAttribute("aria-describedby"), null);
    fireEvent.change(select, { target: { value: "right" } });
    assert.deepEqual(actions, [{ type: "setLayout", patch: { atlasBooklet: "right" } }]);
  });

  it("names the sheets, their paper and the edge to flip them on", () => {
    const { hints } = renderField({
      atlasBooklet: "left",
      paperSize: "a5",
      orientation: "portrait",
    });
    assert.deepEqual(hints, [
      "2 sheets of A4 (210 × 297 mm)",
      i18n.t("printLayout.atlas.booklet.flipShort"),
    ]);
  });

  it("links the hints to the menu for screen readers", () => {
    const { hints } = renderField({ atlasBooklet: "left" });
    const select = screen.getByLabelText(i18n.t("printLayout.atlas.booklet.label"));
    const linked = document.getElementById(select.getAttribute("aria-describedby") ?? "");
    assert.notEqual(hints.length, 0);
    assert.equal(linked?.textContent, hints.join(""));
  });

  it("gives the size of a sheet that is no paper size, and says which pages fit one", () => {
    const { hints } = renderField({
      atlasBooklet: "left",
      paperSize: "a4",
      orientation: "landscape",
    });
    assert.deepEqual(hints, [
      "2 sheets of \u2066594 × 210 mm\u2069",
      i18n.t("printLayout.atlas.booklet.paperTip"),
      i18n.t("printLayout.atlas.booklet.flipShort"),
    ]);
  });

  it("names the long edge for sheets that stand upright", () => {
    const { hints } = renderField({
      atlasBooklet: "left",
      paperSize: "custom",
      customWidth: 105,
      customHeight: 297,
      customUnit: "mm",
    });
    assert.deepEqual(hints, [
      "2 sheets of A4 (210 × 297 mm)",
      i18n.t("printLayout.atlas.booklet.flipLong"),
    ]);
  });

  it("has no hint while the atlas has no pages", () => {
    assert.deepEqual(renderField({ atlasBooklet: "left" }, 0).hints, []);
  });
});

/** The dialog's footer on an atlas of five pages, with the real export behind it. */
function Footer({ layout }: { layout: PrintLayoutConfig }) {
  const atlasPages = Array.from({ length: 5 }, (_, i) => ({ name: `Area ${i + 1}` }));
  const atlas = {
    atlasActive: true,
    atlasConfigBlocked: false,
    atlasPageCount: atlasPages.length,
    atlasPages,
  } as unknown as AtlasSeries;
  const options = {
    title: layout.title,
    subtitle: "",
    footerText: "",
    paperSize: layout.paperSize,
    orientation: layout.orientation,
    legend: [],
  } as unknown as LayoutOptions;
  const actions = useExportActions({
    insetReady: true,
    layout,
    projectName: null,
    captured: null,
    exporting: false,
    atlasBusy: false,
    options,
    displayOptions: options,
    atlas,
    blocks: { buildBlocksFromRows: () => ({}), rowsForBlock: () => [] } as unknown as DataBlocks,
    captureAtlasPage: async () => ({
      cap: {
        image: document.createElement("canvas"),
        width: 1,
        height: 1,
        metersPerPixel: 1,
        pixelRatio: 1,
        bearingDeg: 0,
        georef: null,
      },
      viewBounds: [0, 0, 1, 1],
      mapFit: "cover",
    }),
    copiedTimeoutRef: { current: null },
    onOpenChange: () => {},
    dispatch: () => {},
    t: i18n.t,
  });
  return createElement(ExportActions, {
    ui: { atlasProgress: null, atlasBusy: false, exporting: false, copied: false },
    hasCapture: true,
    insetReady: true,
    insetNeedsLocation: false,
    georeferenced: true,
    atlasEnabled: true,
    atlas,
    booklet: layout.atlasBooklet !== "none",
    actions,
  });
}

describe("atlas PDF button", () => {
  for (const { atlasBooklet, label, title, file, pdfPages } of [
    {
      atlasBooklet: "none",
      label: "Export PDF (5 pages)",
      title: "printLayout.geoPdf.atlas",
      file: "Harbor-walks-atlas.pdf",
      pdfPages: 5,
    },
    {
      atlasBooklet: "right",
      label: "Export booklet PDF (2 sheets)",
      title: "printLayout.geoPdf.booklet",
      file: "Harbor-walks-booklet.pdf",
      pdfPages: 4,
    },
  ] as const) {
    it(`saves ${file} for "${atlasBooklet}"`, async (t) => {
      t.mock.method(
        HTMLCanvasElement.prototype,
        "toDataURL",
        () =>
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      );
      const saved: { name: string; blob: Blob }[] = [];
      const showSaveFilePicker = async ({ suggestedName: name }: { suggestedName: string }) => ({
        name,
        createWritable: async () => ({
          write: async (blob: Blob) => void saved.push({ name, blob }),
          close: async () => {},
        }),
      });
      Object.assign(window, { showSaveFilePicker });
      t.after(() => {
        delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
      });

      const layout = layoutWith({ title: "Harbor walks", atlasBooklet });
      render(createElement(Footer, { layout }));
      const button = screen.getByRole("button", { name: label });
      assert.equal(button.title, i18n.t(title));
      fireEvent.click(button);
      await waitFor(() => assert.equal(saved.length, 1));
      assert.equal(saved[0].name, file);
      const text = Buffer.from(await saved[0].blob.arrayBuffer()).toString("latin1");
      assert.equal(text.split("/Type /Page\n").length - 1, pdfPages);
    });
  }
});
