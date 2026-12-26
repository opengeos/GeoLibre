import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { crc32, deflateSync } from "node:zlib";
// Loaded here, before the stand-in window below that lacks what jsPDF looks up.
import "jspdf";
import { WEB_MERCATOR } from "../apps/geolibre-desktop/src/lib/geopdf";
import {
  bookletSheet,
  bookletSheetCount,
  bookletSides,
  type BookletBinding,
  type BookletSide,
} from "../apps/geolibre-desktop/src/lib/print-booklet";
import {
  getPaperSize,
  pageMm,
  resolvePageSize,
  type LayoutOptions,
  type PaperSizeId,
} from "../apps/geolibre-desktop/src/lib/print-layout";
import { exportAtlasPdf } from "../apps/geolibre-desktop/src/lib/print-layout-export";

/** The sides as printed page numbers, "–" for a blank half. */
function pageNumbers(sides: readonly BookletSide[]): string[] {
  return sides.map((side) => side.map((page) => (page === null ? "–" : page + 1)).join(" | "));
}

/**
 * The pages in the order a reader meets them once the sheets are stacked with
 * the first one outside, folded and bound. On the way in, the front of a leaf is
 * on the front of its sheet and its reverse on the back, on the opposite half
 * because the paper was turned over; on the way out it is the other way round.
 */
function foldAndRead(sides: readonly BookletSide[], binding: BookletBinding) {
  const [facing, turned] = binding === "left" ? [1, 0] : [0, 1];
  const sheets: [BookletSide, BookletSide][] = [];
  for (let i = 0; i < sides.length; i += 2) sheets.push([sides[i], sides[i + 1]]);
  return [
    ...sheets.flatMap(([front, back]) => [front[facing], back[turned]]),
    ...sheets.reverse().flatMap(([front, back]) => [back[facing], front[turned]]),
  ];
}

describe("bookletSides", () => {
  it("puts the first and last pages on the outermost sheet", () => {
    assert.deepEqual(pageNumbers(bookletSides(8, "left")), ["8 | 1", "2 | 7", "6 | 3", "4 | 5"]);
  });

  it("swaps the halves of every side to bind on the right", () => {
    assert.deepEqual(pageNumbers(bookletSides(8, "right")), ["1 | 8", "7 | 2", "3 | 6", "5 | 4"]);
  });

  it("leaves the pages missing from the last sheet blank", () => {
    assert.deepEqual(pageNumbers(bookletSides(5, "left")), ["– | 1", "2 | –", "– | 3", "4 | 5"]);
    assert.deepEqual(pageNumbers(bookletSides(1, "left")), ["– | 1", "– | –"]);
    assert.equal(bookletSheetCount(0), 0);
    assert.deepEqual(bookletSides(0, "left"), []);
  });

  for (const binding of ["left", "right"] as const) {
    it(`reads in atlas order when bound on the ${binding}, for 1 to 12 pages`, () => {
      for (let count = 1; count <= 12; count++) {
        const read = foldAndRead(bookletSides(count, binding), binding);
        assert.equal(read.length, bookletSheetCount(count) * 4, `${count} pages`);
        assert.ok(read.length - count < 4, `${count} pages take no sheet too many`);
        assert.deepEqual(
          read,
          Array.from(read, (_, page) => (page < count ? page : null)),
          `${count} pages`,
        );
      }
    });
  }
});

describe("bookletSheet", () => {
  const page = (paperSize: PaperSizeId, orientation: "portrait" | "landscape") =>
    pageMm(resolvePageSize({ paperSize, orientation }));

  it("is the paper of twice the size for a portrait page", () => {
    for (const [paper, sheet] of [
      ["a5", "a4"],
      ["a4", "a3"],
      ["halfletter", "letter"],
      ["letter", "tabloid"],
    ] as const) {
      const { widthMm, heightMm } = page(paper, "portrait");
      assert.deepEqual(bookletSheet(widthMm, heightMm), {
        ...page(sheet, "landscape"),
        orientation: "landscape",
        paper: getPaperSize(sheet),
      });
    }
  });

  it("is twice as wide as a page that makes no paper size", () => {
    const { widthMm, heightMm } = page("a4", "landscape");
    assert.deepEqual(bookletSheet(widthMm, heightMm), {
      widthMm: 594,
      heightMm: 210,
      orientation: "landscape",
      paper: null,
    });
  });

  it("stands upright for a page narrower than half its height", () => {
    assert.deepEqual(bookletSheet(105, 297), {
      widthMm: 210,
      heightMm: 297,
      orientation: "portrait",
      paper: getPaperSize("a4"),
    });
  });

  it("does not snap pages larger than a paper size down onto smaller paper", () => {
    assert.deepEqual(bookletSheet(149, 210), {
      widthMm: 298,
      heightMm: 210,
      orientation: "landscape",
      paper: null,
    });
    assert.deepEqual(bookletSheet(148, 211), {
      widthMm: 296,
      heightMm: 211,
      orientation: "landscape",
      paper: null,
    });
  });
});

/** A valid one-pixel PNG. jsPDF stores equal images once, so each gets its own gray. */
function onePixelPng(gray: number): string {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.from([0, gray]))),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

/** One page of an atlas whose map is georeferenced. */
function atlasPage(overrides: Partial<LayoutOptions>): LayoutOptions {
  const [x, y] = WEB_MERCATOR.forward(10, 50);
  return {
    title: "Harbor walks",
    subtitle: "",
    paperSize: "a5",
    orientation: "portrait",
    showTitle: true,
    showLegend: false,
    showScaleBar: false,
    showNorthArrow: false,
    showFooter: false,
    footerText: "",
    legend: [],
    legendTitle: "",
    legendGroupByLayer: true,
    metersPerPixel: 20,
    bearingDeg: 0,
    mapImage: {} as HTMLCanvasElement,
    mapImageWidth: 800,
    mapImageHeight: 600,
    mapGeoref: { transform: [x, 20, 0, y, 0, -20], projection: WEB_MERCATOR },
    ...overrides,
  };
}

describe("exportAtlasPdf", () => {
  const originals = ["window", "document"].map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  let saved: Blob[] = [];
  let canvases = 0;

  before(() => {
    const context = new Proxy<Record<string | symbol, unknown>>(
      { measureText: () => ({ width: 10 }) },
      { get: (target, name) => target[name] ?? (() => {}) },
    );
    const createElement = () => {
      const png = onePixelPng(canvases++);
      return {
        nodeType: 1,
        nodeName: "CANVAS",
        getContext: () => context,
        toDataURL: () => `data:image/png;base64,${png}`,
      };
    };
    const showSaveFilePicker = async ({ suggestedName }: { suggestedName: string }) => ({
      name: suggestedName,
      createWritable: async () => ({
        write: async (blob: Blob) => void saved.push(blob),
        close: async () => {},
      }),
    });
    for (const [name, value] of [
      ["window", { showSaveFilePicker }],
      ["document", { createElement }],
    ] as const) {
      Object.defineProperty(globalThis, name, { configurable: true, value });
    }
  });

  after(() => {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  /**
   * Export an atlas and read back from the PDF the size of each page, the images
   * on it (in millimeters), its viewer preferences and its map viewports.
   */
  async function exportPages(
    total: number,
    binding: BookletBinding | null,
    overrides: Partial<LayoutOptions> = {},
  ) {
    saved = [];
    const requested: number[] = [];
    await exportAtlasPdf(
      {
        total,
        optionsForPage: async (index) => {
          requested.push(index);
          return atlasPage(overrides);
        },
      },
      "atlas.pdf",
      72,
      binding,
    );
    const text = Buffer.from(await saved[0].arrayBuffer()).toString("latin1");
    const mm = (points: string) => Math.round((Number(points) * 25.4 * 10) / 72) / 10;
    const pages = text
      .split("/Type /Page\n")
      .slice(1)
      .map((page) => {
        const [, width, height] = /\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/.exec(page)!;
        const images = [...page.matchAll(/q\n(\S+) 0 0 (\S+) (\S+) (\S+) cm\n\/I(\d+) Do/g)].map(
          ([, w, h, x, y, image]) => ({
            page: Number(image),
            x: mm(x),
            y: mm(y),
            w: mm(w),
            h: mm(h),
          }),
        );
        return { width: mm(width), height: mm(height), images };
      });
    const dictionary = /\/ViewerPreferences\n<<\n([^>]*)>>/.exec(text)?.[1] ?? "";
    const preferences = Object.fromEntries(
      [...dictionary.matchAll(/\/(\w+) \/(\w+)/g)].map(([, key, value]) => [key, value]),
    );
    const viewports = text.split("/VP [").length - 1;
    return { pages, preferences, viewports, requested };
  }

  it("prints five A5 pages at full size on both sides of two A4 sheets", async () => {
    const { pages, requested } = await exportPages(5, "left");
    const left = { x: 0.5, y: 0, w: 148, h: 210 };
    const right = { ...left, x: 148.5 };
    assert.deepEqual(
      pages.map((side) => side.images),
      [
        [{ page: 0, ...right }],
        [{ page: 1, ...left }],
        [{ page: 2, ...right }],
        [
          { page: 3, ...left },
          { page: 4, ...right },
        ],
      ],
    );
    for (const side of pages) assert.deepEqual([side.width, side.height], [297, 210]);
    // The atlas still runs in its own order, which keeps the map moving to the
    // next area rather than from one end of the series to the other.
    assert.deepEqual(requested, [0, 1, 2, 3, 4]);
  });

  it("starts a booklet bound on the right on the left half", async () => {
    const { pages } = await exportPages(4, "right");
    assert.deepEqual(
      pages.map((side) => side.images.map(({ page, x }) => [page, x])),
      [
        [
          [0, 0.5],
          [3, 148.5],
        ],
        [
          [1, 148.5],
          [2, 0.5],
        ],
      ],
    );
  });

  it("asks the print dialog for the edge that keeps the back sides upright", async () => {
    const wide = await exportPages(4, "left");
    assert.deepEqual(wide.preferences, { Duplex: "DuplexFlipShortEdge", PrintScaling: "None" });
    // A sheet that is no paper size is left for the print dialog to fit.
    const customSize = { width: 100, height: 290, unit: "mm" as const };
    const narrow = await exportPages(4, "left", { paperSize: "custom", customSize });
    assert.deepEqual(narrow.preferences, {
      Duplex: "DuplexFlipLongEdge",
      PrintScaling: "AppDefault",
    });
  });

  it("georeferences single pages but not the sheets of a booklet", async () => {
    const single = await exportPages(4, null);
    assert.equal(single.viewports, 4);
    assert.deepEqual(
      single.pages.map(({ width, height, images }) => [width, height, images.length]),
      Array(4).fill([148, 210, 1]),
    );
    assert.deepEqual(single.preferences, {});
    const booklet = await exportPages(4, "left");
    assert.equal(booklet.viewports, 0);
  });

  it("saves nothing when a booklet is cancelled", async () => {
    saved = [];
    const controller = new AbortController();
    const requested: number[] = [];
    await assert.rejects(
      exportAtlasPdf(
        {
          total: 8,
          signal: controller.signal,
          optionsForPage: async (index) => {
            requested.push(index);
            if (index === 2) controller.abort();
            return atlasPage({});
          },
        },
        "atlas.pdf",
        72,
        "left",
      ),
      { name: "AbortError" },
    );
    assert.deepEqual(requested, [0, 1, 2]);
    assert.equal(saved.length, 0);
  });
});
