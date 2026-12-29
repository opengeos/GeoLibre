import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildStoryMapHandoutPdf,
  hexToRgb,
  htmlToPlainText,
  layoutHandoutFooter,
  wrapText,
  type HandoutChapter,
  type HandoutOptions,
} from "../apps/geolibre-desktop/src/lib/storymap-pdf";

/** Default handout options with empty running text, overridable per test. */
function opts(overrides: Partial<HandoutOptions> = {}): HandoutOptions {
  return {
    paperSize: "a4",
    orientation: "landscape",
    title: "",
    subtitle: "",
    byline: "",
    footer: "",
    ...overrides,
  };
}

// A valid 2x2 RGB PNG, enough for jsPDF to embed without a DOM canvas.
const PNG_2X2 =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEUlEQVR4nGP4z8DA8B+MgBgAHfAD/dPQfSYAAAAASUVORK5CYII=";

function chapter(overrides: Partial<HandoutChapter> = {}): HandoutChapter {
  return {
    title: "Chapter",
    description: "Some text",
    map: { data: PNG_2X2, width: 800, height: 600 },
    ...overrides,
  };
}

describe("htmlToPlainText", () => {
  it("strips tags and decodes common entities", () => {
    assert.equal(
      htmlToPlainText("<p>Hello <strong>world</strong> &amp; more</p>"),
      "Hello world & more",
    );
  });

  it("turns block tags and <br> into line breaks", () => {
    assert.equal(htmlToPlainText("<p>One</p><p>Two</p>line<br>break"), "One\nTwo\nline\nbreak");
  });

  it("collapses runs of whitespace", () => {
    assert.equal(htmlToPlainText("a   b\t c"), "a b c");
  });

  it("decodes extended named and numeric entities", () => {
    assert.equal(
      htmlToPlainText("a&mdash;b &hellip; &ldquo;q&rdquo; &#163;5 &#x41;"),
      "a—b … “q” £5 A",
    );
  });

  it("leaves unknown entities untouched", () => {
    assert.equal(htmlToPlainText("&unknownentity;"), "&unknownentity;");
  });

  it("leaves out-of-range numeric entities untouched without throwing", () => {
    assert.equal(htmlToPlainText("&#99999999; ok"), "&#99999999; ok");
  });

  it("leaves a null-byte entity (&#0;) untouched", () => {
    const out = htmlToPlainText("a&#0;b");
    assert.equal(out, "a&#0;b");
    assert.ok(!out.includes("\0"));
  });

  it("drops <script>/<style> blocks with their contents", () => {
    assert.equal(
      htmlToPlainText("<style>body{color:red}</style>Hello<script>x=1</script>"),
      "Hello",
    );
    assert.equal(
      htmlToPlainText("<scripting>kept</scripting> visible <script>alert(1)</script> more text"),
      "kept visible more text",
    );
  });

  it("strips tags with a '>' inside a quoted attribute value", () => {
    assert.equal(htmlToPlainText('<span title="a > b">text</span>'), "text");
  });

  it("keeps malformed nested '<' text while stripping later complete tags", () => {
    assert.equal(htmlToPlainText("<<span>ab"), "<ab");
    assert.equal(htmlToPlainText("x <<b>y"), "x <y");
    assert.equal(htmlToPlainText("1 < 2"), "1 < 2");
  });

  it("recovers after an unterminated attribute quote", () => {
    assert.equal(
      htmlToPlainText('<a href="https://example.com>Read more</a> <p>Second paragraph</p>'),
      "Read more Second paragraph",
    );
    assert.equal(
      htmlToPlainText(
        '<a href="/page>Click here</a> and read the "manual" for more info. <span>END</span>',
      ),
      'Click here and read the "manual" for more info. END',
    );
  });

  it("stays linear on unterminated breaks and tags (#2466)", () => {
    // Both inputs took several seconds at 100 KB with the old regexes. A wide
    // bound still catches a quadratic regression without flaking under load.
    const inputs = [
      `<br${" ".repeat(100_000)}`,
      "<".repeat(100_000),
      '<"'.repeat(50_000),
      "<script ".repeat(50_000),
    ];
    for (const input of inputs) {
      const started = performance.now();
      htmlToPlainText(input);
      assert.ok(performance.now() - started < 5000, `took too long on ${input.length} chars`);
    }
  });
});

describe("hexToRgb", () => {
  it("parses six- and three-digit hex, with or without the hash", () => {
    assert.deepEqual(hexToRgb("#3fb1ce"), [0x3f, 0xb1, 0xce]);
    assert.deepEqual(hexToRgb("3FB1CE"), [0x3f, 0xb1, 0xce]);
    assert.deepEqual(hexToRgb("#f80"), [0xff, 0x88, 0x00]);
  });

  it("falls back to the default marker blue for anything it cannot parse", () => {
    assert.deepEqual(hexToRgb("rgb(1,2,3)"), [0x3f, 0xb1, 0xce]);
    assert.deepEqual(hexToRgb(""), [0x3f, 0xb1, 0xce]);
  });
});

describe("buildStoryMapHandoutPdf", () => {
  it("produces a valid PDF byte stream", () => {
    const bytes = buildStoryMapHandoutPdf(
      [chapter()],
      opts({ title: "My Story", footer: "Footer" }),
    );
    assert.ok(bytes instanceof Uint8Array);
    assert.ok(bytes.length > 0);
    // Every PDF starts with the "%PDF" magic header.
    const header = String.fromCharCode(...bytes.slice(0, 4));
    assert.equal(header, "%PDF");
  });

  it("emits one page per chapter", () => {
    const one = buildStoryMapHandoutPdf([chapter()], opts({ orientation: "portrait" }));
    const three = buildStoryMapHandoutPdf(
      [chapter(), chapter(), chapter()],
      opts({ paperSize: "letter", title: "T", footer: "F" }),
    );
    // The "/Count N" entry in the page tree reports the page count.
    const count = (bytes: Uint8Array): number => {
      const text = Buffer.from(bytes).toString("latin1");
      const match = text.match(/\/Count (\d+)/);
      return match ? Number(match[1]) : -1;
    };
    assert.equal(count(one), 1);
    assert.equal(count(three), 3);
  });

  it("throws when given no chapters", () => {
    assert.throws(
      () => buildStoryMapHandoutPdf([], opts({ orientation: "portrait" })),
      /no chapters/,
    );
  });

  it("renders without a title or footer", () => {
    const bytes = buildStoryMapHandoutPdf(
      [chapter({ description: "" })],
      opts({ orientation: "portrait" }),
    );
    assert.ok(bytes.length > 0);
  });

  it("embeds a chapter photo alongside the map when present", () => {
    const withPhoto = buildStoryMapHandoutPdf(
      [chapter({ photo: { data: PNG_2X2, width: 400, height: 300 } })],
      opts({ title: "T", footer: "F" }),
    );
    const withoutPhoto = buildStoryMapHandoutPdf([chapter()], opts({ title: "T", footer: "F" }));
    // The photo page embeds a second image, so its byte stream is larger.
    assert.ok(withPhoto.length > withoutPhoto.length);
  });

  it("renders a subtitle and byline without throwing", () => {
    const bytes = buildStoryMapHandoutPdf(
      [chapter()],
      opts({
        title: "Title",
        subtitle: "A subtitle",
        byline: "By GeoLibre",
        footer: "Footer",
      }),
    );
    assert.ok(bytes.length > 0);
  });

  it("embeds a clickable link annotation for a chapter marker", () => {
    const url = "https://www.google.com/maps/place/40.700000,-74.000000/@40.700000,-74.000000,12z";
    const bytes = buildStoryMapHandoutPdf(
      [chapter({ marker: { url, color: "#3fb1ce" } })],
      opts({ title: "T", footer: "F" }),
    );
    const text = Buffer.from(bytes).toString("latin1");
    // The pin carries a /URI link annotation pointing at the chapter coordinate.
    assert.ok(text.includes("/S /URI"));
    assert.ok(text.includes(url));
  });

  it("omits the link annotation when a chapter has no marker", () => {
    const bytes = buildStoryMapHandoutPdf([chapter()], opts({ title: "T", footer: "F" }));
    const text = Buffer.from(bytes).toString("latin1");
    assert.ok(!text.includes("/S /URI"));
  });

  it("draws a marker beside a chapter photo without throwing", () => {
    const bytes = buildStoryMapHandoutPdf(
      [
        chapter({
          photo: { data: PNG_2X2, width: 400, height: 300 },
          marker: { url: "https://example.com/place", color: "not-a-color" },
        }),
      ],
      opts(),
    );
    const text = Buffer.from(bytes).toString("latin1");
    assert.ok(text.includes("https://example.com/place"));
  });

  it("skips a marker whose map image is too small to hold the pin", () => {
    // An extremely wide image fits into a band only a few millimetres tall, so
    // the pin would overprint the chapter title; it is dropped instead.
    const bytes = buildStoryMapHandoutPdf(
      [
        chapter({
          map: { data: PNG_2X2, width: 8000, height: 40 },
          marker: { url: "https://example.com/place", color: "#3fb1ce" },
        }),
      ],
      opts(),
    );
    const text = Buffer.from(bytes).toString("latin1");
    assert.ok(!text.includes("/S /URI"));
  });

  it("skips a marker whose map image cannot hold the pin's outline", () => {
    // 8000x480 fits to a band about 16.4mm tall on A4 landscape: over twice the
    // bare pin height (16mm) but under twice the outlined height (16.8mm), so
    // half the image is not enough to keep the outline inside the map. Drawing
    // it would bleed white ink above the image, into the chapter title. This
    // fixture fails if the guard ever goes back to measuring the bare pin.
    const bytes = buildStoryMapHandoutPdf(
      [
        chapter({
          map: { data: PNG_2X2, width: 8000, height: 480 },
          marker: { url: "https://example.com/place", color: "#3fb1ce" },
        }),
      ],
      opts(),
    );
    const text = Buffer.from(bytes).toString("latin1");
    assert.ok(!text.includes("/S /URI"));
  });

  it("renders a full-bleed slide page", () => {
    // A full-bleed slide (start/closing screen) has no title or description and
    // still produces a valid one-page document.
    const bytes = buildStoryMapHandoutPdf(
      [
        {
          title: "",
          map: { data: PNG_2X2, width: 1200, height: 900 },
          fullBleed: true,
        },
      ],
      opts(),
    );
    assert.ok(bytes.length > 0);
    const text = Buffer.from(bytes).toString("latin1");
    const match = text.match(/\/Count (\d+)/);
    assert.equal(match ? Number(match[1]) : -1, 1);
  });
});

describe("layoutHandoutFooter (#3477)", () => {
  // 2 mm per character keeps the arithmetic readable.
  const measure = (text: string) => text.length * 2;

  it("keeps a two-word byline whole next to a centered footer", () => {
    // A4 portrait: 210 mm minus two 12 mm margins.
    const layout = layoutHandoutFooter(
      measure,
      186,
      "Jane Researcher",
      "Made with GeoLibre",
      "1 / 3",
    );
    assert.equal(layout.byline, "Jane Researcher");
    assert.equal(layout.footer, "Made with GeoLibre");
  });

  it("gives the byline the whole band when there is no footer", () => {
    const byline = "Department of Geography, University of Tennessee";
    assert.equal(layoutHandoutFooter(measure, 186, byline, "", "1 / 3").byline, byline);
  });

  it("marks a byline too long for its slot with an ellipsis", () => {
    const layout = layoutHandoutFooter(
      measure,
      186,
      "Department of Geography, University of Tennessee",
      "Footer",
      "1 / 3",
    );
    assert.ok(layout.byline.endsWith("…"));
    assert.ok(measure(layout.byline) <= 186 / 3);
  });

  it("keeps the footer clear of a wide byline on both sides", () => {
    const layout = layoutHandoutFooter(measure, 186, "Jane Researcher", "x".repeat(200), "1 / 3");
    // The byline slot is 30 + 4 mm, so the centered footer gets 186 - 2 * 34.
    assert.ok(measure(layout.footer) <= 186 - 2 * 34);
    assert.ok(layout.footer.endsWith("…"));
  });
});

describe("handout text outside Windows-1252", () => {
  const drawn: { text: string; font: string; direction: string; fillStyle: string }[] = [];
  const originalDocument = globalThis.document;

  /** A canvas whose letters are all half as wide as the font size. */
  function stubCanvas(): void {
    const context = {
      font: "",
      direction: "",
      fillStyle: "",
      canvas: { nodeType: 1, nodeName: "CANVAS", width: 0, height: 0, toDataURL: () => PNG_2X2 },
      measureText(text: string) {
        const width = (text.length * Number(/([\d.]+)px/.exec(this.font)?.[1])) / 2;
        return {
          width,
          actualBoundingBoxLeft: 0,
          actualBoundingBoxRight: width,
          actualBoundingBoxAscent: 30,
          actualBoundingBoxDescent: 10,
        };
      },
      fillText(text: string) {
        const { font, direction, fillStyle } = this;
        drawn.push({ text, font, direction, fillStyle });
      },
    };
    const canvas = Object.assign(context.canvas, { getContext: () => context });
    globalThis.document = { createElement: () => canvas } as unknown as Document;
  }

  // Once for the suite: the PDF builder keeps the first canvas it makes.
  before(stubCanvas);
  afterEach(() => {
    drawn.length = 0;
  });
  after(() => {
    globalThis.document = originalDocument;
  });

  /** The text jsPDF wrote itself, one entry per line. */
  function written(bytes: Uint8Array): string[] {
    const pdf = Buffer.from(bytes).toString("latin1");
    return Array.from(pdf.matchAll(/\((.*)\) Tj/g), (match) => match[1]);
  }

  it("draws such lines on a canvas and writes the others as text", () => {
    const bytes = buildStoryMapHandoutPdf(
      [chapter({ title: "Казанский Кремль", description: "Крепость и museum\nOpen daily – 5 €" })],
      opts({ title: "北京漫步", subtitle: "One day", byline: "Paweł", footer: "Größe" }),
    );
    assert.deepEqual(
      drawn.map((line) => line.text),
      ["北京漫步", "Казанский Кремль", "Крепость и museum", "Paweł"],
    );
    assert.match(drawn[1].font, /^bold 62\.5px Helvetica/);
    // The title's gray, 20, which jsPDF rounds down to 19.
    assert.equal(drawn[1].fillStyle, "#131313");
    assert.deepEqual(written(bytes), ["One day", "Open daily \x96 5 \x80", "Größe", "1 / 1"]);
  });

  it("runs Arabic from right to left, also where a line starts with a Latin word", () => {
    const words = "شارع المعز Al-Muizz ".repeat(20);
    buildStoryMapHandoutPdf([chapter({ title: "القاهرة", description: words })], opts());
    assert.ok(drawn.length > 2);
    assert.ok(drawn.every((line) => line.direction === "rtl"));
  });

  it("gives each paragraph its own direction", () => {
    const bytes = buildStoryMapHandoutPdf(
      [chapter({ title: "Cairo", description: "شارع المعز\nOpen daily\nПрогулка\nالقاهرة" })],
      opts(),
    );
    assert.deepEqual(
      drawn.map((line) => line.direction),
      ["rtl", "ltr", "rtl"],
    );
    // The English line starts at the left margin, like the chapter title.
    const pdf = Buffer.from(bytes).toString("latin1");
    const x = (text: string) =>
      new RegExp(`([\\d.]+) [\\d.]+ Td\\n\\(${text}\\) Tj`).exec(pdf)?.[1];
    assert.ok(x("Cairo"));
    assert.equal(x("Open daily"), x("Cairo"));
  });

  it("takes the direction from the first letter, not from an Arabic digit", () => {
    const titles = ["١ Museum quarter", "١ القاهرة"];
    for (const title of titles) {
      buildStoryMapHandoutPdf([chapter({ title, description: "" })], opts());
    }
    assert.deepEqual(
      drawn.map((line) => line.direction),
      ["ltr", "rtl"],
    );
  });

  it("does not leave an opening bracket before the ellipsis", () => {
    const description = `x\nx\nx\n${"Ж".repeat(152)}「北京\n${"x\n".repeat(200)}`;
    for (let extra = 0; extra < 6; extra++) {
      const text = description.replace("Ж", "Ж".repeat(1 + extra));
      buildStoryMapHandoutPdf([chapter({ title: "", description: text })], opts());
    }
    assert.ok(drawn.length > 0);
    assert.ok(drawn.every((line) => !/[「]…$/.test(line.text)));
  });

  it("shortens a last line that is one long word instead of dropping it", () => {
    buildStoryMapHandoutPdf([chapter({ title: "", description: "Ж".repeat(20000) })], opts());
    assert.match(drawn[drawn.length - 1].text, /^Ж+…$/);
  });
});

describe("wrapText", () => {
  // One unit per character, so `maxWidth` is a number of characters.
  const wrap = (text: string, maxWidth: number) => wrapText((part) => part.length, text, maxWidth);

  it("breaks at spaces and keeps punctuation with its word", () => {
    assert.deepEqual(wrap("Прогулка по «Белому городу», 5 км", 13), [
      "Прогулка по",
      "«Белому",
      "городу», 5 км",
    ]);
    assert.deepEqual(wrap("Первая\nВторая", 20), ["Первая", "Вторая"]);
  });

  it("breaks Chinese between letters, not before a comma or after a bracket", () => {
    assert.deepEqual(wrap("故宫每周一，闭馆", 5), ["故宫每周", "一，闭馆"]);
    assert.deepEqual(wrap("参观「太和殿」", 3), ["参观", "「太和", "殿」"]);
    assert.deepEqual(wrap("abc「北京", 4), ["abc", "「北京"]);
    assert.deepEqual(wrap("да (нет) 5", 8), ["да (нет)", "5"]);
  });

  it("cuts a word that is wider than a line", () => {
    assert.deepEqual(wrap("да ЖЖЖЖЖЖЖ", 4), ["да Ж", "ЖЖЖЖ", "ЖЖ"]);
  });

  it("breaks at a full-width space and keeps one that indents a paragraph", () => {
    assert.deepEqual(wrap("abc\u3000defgh", 6), ["abc", "defgh"]);
    assert.deepEqual(wrap("да abc\u3000defgh", 10), ["да abc", "defgh"]);
    assert.deepEqual(wrap("\u3000\u3000故宫每周", 4), ["\u3000\u3000故宫", "每周"]);
  });

  it("breaks Thai, which has no spaces, between words", () => {
    // "country", "Thai", "beautiful"
    assert.deepEqual(wrap("ประเทศไทยสวยงาม", 11), ["ประเทศไทย", "สวยงาม"]);
  });

  it("does not cut inside a letter or emoji made of several characters", () => {
    assert.deepEqual(wrap("น้ำน้ำน้ำ", 5), ["น้ำ", "น้ำ", "น้ำ"]);
    assert.deepEqual(wrap("👨‍👩‍👧👨‍👩‍👧", 12), ["👨‍👩‍👧", "👨‍👩‍👧"]);
  });
});
