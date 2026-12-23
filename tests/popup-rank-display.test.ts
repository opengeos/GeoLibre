import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import type { FeatureCollection } from "geojson";
import type { LayerPopupConfig, PopupFieldConfig } from "@geolibre/core";
import {
  createHoverTooltipElement,
  createIdentifyPopupElement,
  createIdentifyPopupRows,
  DEFAULT_POPUP_RANK_LABELS,
  rankPopupHits,
  type PopupRankLabels,
} from "../packages/map/src/feature-popup";
import {
  createGlobalIdentifyPopupElement,
  DEFAULT_IDENTIFY_ALL_LABELS,
} from "../packages/map/src/identify-all-popup";
import { geojsonLayer } from "./helpers/layer-fixtures";

// What the click popup prints for a ranked field: the place in words under the
// value, and a bar filled to how large the value is among the layer's. The
// counting itself is covered in tests/popup-rank.test.ts.
const original = {
  window: globalThis.window,
  document: globalThis.document,
  HTMLAnchorElement: globalThis.HTMLAnchorElement,
  HTMLElement: globalThis.HTMLElement,
};
afterEach(() => {
  Object.assign(globalThis, original);
});

function withDocument() {
  const { window, document } = parseHTML('<html lang="en-US"><body></body></html>');
  Object.assign(globalThis, {
    window,
    document,
    HTMLAnchorElement: window.HTMLAnchorElement,
    HTMLElement: window.HTMLElement,
  });
  return document;
}

function collection(rows: Array<Record<string, unknown>>): FeatureCollection {
  return {
    type: "FeatureCollection",
    features: rows.map((properties, index) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: [index, 0] },
      properties,
    })),
  };
}

const TOWNS = [
  { name: "Alder", residents: 900 },
  { name: "Birch", residents: 4200 },
  { name: "Cedar", residents: 150 },
  { name: "Dogwood", residents: 2600 },
  { name: "Elm", residents: 75 },
];
const [, BIRCH, , DOGWOOD, ELM] = TOWNS;
const towns = { geojson: collection(TOWNS) };

function popupRanking(order: PopupFieldConfig["rank"]): LayerPopupConfig {
  return {
    titleField: "name",
    fields: [
      { field: "name", label: "Town" },
      {
        field: "residents",
        label: "Residents",
        kind: "number",
        format: { thousands: true },
        rank: order,
      },
    ],
  };
}
const HIGHEST = popupRanking("highest");
const LOWEST = popupRanking("lowest");

/** The words of every rank line in a popup, in row order. */
function rankLines(root: HTMLElement): string[] {
  return [...root.querySelectorAll(".geolibre-popup-rank")].map(
    (rank) => rank.firstElementChild?.textContent ?? "",
  );
}

describe("a ranked field in the click popup", () => {
  it("prints the value's place under the value", () => {
    withDocument();
    const root = createIdentifyPopupElement("Towns", DOGWOOD, undefined, {
      popup: HIGHEST,
      rank: { layer: towns },
    });
    assert.deepEqual(rankLines(root), ["2nd highest of 5"]);

    const rank = root.querySelector(".geolibre-popup-rank")!;
    const valueCell = rank.parentElement!;
    const row = valueCell.parentElement!;
    assert.equal(row.firstElementChild?.textContent, "Residents");
    // The formatted value still leads the cell; the rank is added after it.
    assert.equal(valueCell.firstChild?.textContent, "2,600");
    assert.equal(valueCell.lastElementChild, rank);
  });

  it("draws a bar filled to how large the value is, for the eye only", () => {
    withDocument();
    const widths = (properties: Record<string, unknown>, popup: LayerPopupConfig) => {
      const root = createIdentifyPopupRows(properties, undefined, {
        popup,
        rank: { layer: towns },
      });
      const bar = root.querySelector(".geolibre-popup-rank-bar")!;
      assert.equal(bar.getAttribute("aria-hidden"), "true");
      assert.equal(bar.textContent, "");
      return (bar.firstElementChild as HTMLElement).style.width;
    };
    assert.equal(widths(DOGWOOD, HIGHEST), "80.0%");
    assert.equal(widths(BIRCH, HIGHEST), "100.0%");
    assert.equal(widths(ELM, HIGHEST), "20.0%");
    // The bar is the size of the value, so choosing the other order leaves it be.
    assert.equal(widths(DOGWOOD, LOWEST), "80.0%");
  });

  it("counts from the other end when the lowest is 1st", () => {
    withDocument();
    const root = createIdentifyPopupRows(DOGWOOD, undefined, {
      popup: LOWEST,
      rank: { layer: towns },
    });
    assert.deepEqual(rankLines(root), ["4th lowest of 5"]);
  });

  it("names the first place without a number", () => {
    withDocument();
    const line = (properties: Record<string, unknown>, popup: LayerPopupConfig) =>
      rankLines(
        createIdentifyPopupRows(properties, undefined, { popup, rank: { layer: towns } }),
      )[0];
    assert.equal(line(BIRCH, HIGHEST), "Highest of 5");
    assert.equal(line(ELM, LOWEST), "Lowest of 5");
    assert.equal(line(ELM, HIGHEST), "5th highest of 5");
  });

  it("says how many other features share the value", () => {
    withDocument();
    const line = (value: number, values: number[]) =>
      rankLines(
        createIdentifyPopupRows({ residents: value }, undefined, {
          popup: HIGHEST,
          rank: { layer: { geojson: collection(values.map((residents) => ({ residents }))) } },
        }),
      )[0];
    assert.equal(line(20, [10, 20, 20, 30]), "2nd highest of 4, tied with 1 other");
    assert.equal(line(5, [5, 5, 5]), "Highest of 3, tied with 2 others");
    assert.equal(line(10, [10, 20, 20, 30]), "4th highest of 4");
  });

  it("ranks each ranked field on its own row", () => {
    withDocument();
    const parcels = {
      geojson: collection([
        { lot: "1", area: 120, vacancy: 0.4 },
        { lot: "2", area: 300, vacancy: 0.1 },
        { lot: "3", area: 80, vacancy: 0.25 },
      ]),
    };
    const root = createIdentifyPopupRows({ lot: "1", area: 120, vacancy: 0.4 }, undefined, {
      popup: {
        fields: [
          { field: "lot" },
          { field: "area", kind: "number", rank: "highest" },
          { field: "vacancy", kind: "number", rank: "lowest" },
        ],
      },
      rank: { layer: parcels },
    });
    assert.deepEqual(rankLines(root), ["2nd highest of 3", "3rd lowest of 3"]);
  });

  it("uses the labels it is handed", () => {
    withDocument();
    const labels: PopupRankLabels = {
      position: (rank, total, order) => `${order}:${rank}/${total}`,
      tied: (position, others) => `${position} (=${others})`,
    };
    const line = (value: number) =>
      rankLines(
        createIdentifyPopupRows({ residents: value }, undefined, {
          popup: HIGHEST,
          rank: {
            layer: {
              geojson: collection([10, 20, 20, 30].map((residents) => ({ residents }))),
            },
            labels,
          },
        }),
      )[0];
    assert.equal(line(30), "highest:1/4");
    assert.equal(line(20), "highest:2/4 (=1)");
  });
});

describe("where a popup shows no rank", () => {
  it("shows none when the caller has no layer to rank against", () => {
    withDocument();
    for (const rank of [undefined, null]) {
      const root = createIdentifyPopupElement("Towns", DOGWOOD, undefined, {
        popup: HIGHEST,
        rank,
      });
      assert.deepEqual(rankLines(root), []);
      assert.match(root.textContent ?? "", /2,600$/);
    }
  });

  it("shows none for a layer that holds no features of its own", () => {
    withDocument();
    const root = createIdentifyPopupRows(DOGWOOD, undefined, {
      popup: HIGHEST,
      rank: { layer: {} },
    });
    assert.deepEqual(rankLines(root), []);
  });

  it("shows none for a layer that holds only the features in view", () => {
    withDocument();
    const root = createIdentifyPopupRows(DOGWOOD, undefined, {
      popup: HIGHEST,
      rank: { layer: { ...towns, metadata: { viewportLoading: true } } },
    });
    assert.deepEqual(rankLines(root), []);
    assert.match(root.textContent ?? "", /2,600$/);
  });

  it("shows none on a field the author did not rank", () => {
    withDocument();
    const root = createIdentifyPopupRows(DOGWOOD, undefined, {
      popup: { fields: [{ field: "residents", kind: "number" }] },
      rank: { layer: towns },
    });
    assert.deepEqual(rankLines(root), []);
    // Nor in a popup the author never designed.
    assert.deepEqual(
      rankLines(createIdentifyPopupRows(DOGWOOD, undefined, { rank: { layer: towns } })),
      [],
    );
  });

  it("shows none for a feature with no figure of its own", () => {
    withDocument();
    const root = createIdentifyPopupRows({ name: "Fir", residents: null }, undefined, {
      popup: HIGHEST,
      rank: { layer: towns },
    });
    assert.deepEqual(rankLines(root), []);
  });

  it("shows none when a body expression replaces the rows", () => {
    withDocument();
    const root = createIdentifyPopupRows(DOGWOOD, undefined, {
      popup: {
        ...HIGHEST,
        bodyExpression: '["concat", ["get", "name"], " is a town"]',
      },
      rank: { layer: towns },
    });
    assert.equal(root.textContent, "Dogwood is a town");
    assert.deepEqual(rankLines(root), []);
  });

  it("keeps the hover tooltip to the value alone", () => {
    withDocument();
    const popup: LayerPopupConfig = {
      hover: true,
      fields: [{ field: "residents", kind: "number", rank: "highest", hover: true }],
    };
    const root = createHoverTooltipElement("Towns", DOGWOOD, {
      popup,
      rank: { layer: towns },
    })!;
    assert.match(root.textContent ?? "", /2600/);
    assert.equal(root.querySelector(".geolibre-popup-rank"), null);
    assert.doesNotMatch(root.textContent ?? "", /highest/i);
  });
});

describe("the grouped Identify popup", () => {
  it("ranks a result among the features of its own layer", () => {
    withDocument();
    const layer = geojsonLayer({
      id: "towns",
      name: "Towns",
      geojson: collection(TOWNS),
      popup: HIGHEST,
    });
    const other = geojsonLayer({
      id: "villages",
      name: "Villages",
      geojson: collection([{ residents: 40 }, { residents: 2600 }, { residents: 9000 }]),
      popup: LOWEST,
    });
    const root = createGlobalIdentifyPopupElement(
      [
        { layer, properties: DOGWOOD, featureId: "3" },
        { layer: other, properties: { residents: 2600 }, featureId: "1" },
      ],
      6,
      () => {},
      DEFAULT_IDENTIFY_ALL_LABELS,
    );
    assert.deepEqual(rankLines(root), ["2nd highest of 5", "2nd lowest of 3"]);
  });

  it("ranks every result of a layer in one pass over its features", () => {
    withDocument();
    // A click on a stack of features lists them all. Each gets its own
    // standing, and the layer is walked once for the lot rather than once for
    // each of them.
    const { features } = collection(TOWNS);
    let walks = 0;
    const geojson = {
      type: "FeatureCollection",
      get features() {
        walks++;
        return features;
      },
    } as FeatureCollection;
    const layer = geojsonLayer({ id: "towns", name: "Towns", geojson, popup: HIGHEST });
    walks = 0;
    const root = createGlobalIdentifyPopupElement(
      [BIRCH, DOGWOOD, ELM].map((properties, index) => ({
        layer,
        properties,
        featureId: String(index),
      })),
      6,
      () => {},
      DEFAULT_IDENTIFY_ALL_LABELS,
    );
    assert.deepEqual(rankLines(root), ["Highest of 5", "2nd highest of 5", "5th highest of 5"]);
    assert.equal(walks, 1);
  });
});

describe("a grouped Identify popup that ranks nothing", () => {
  it("resolves each result's rows once, as it did before a field could rank", () => {
    withDocument();
    // Counted on a value the popup prints, so resolving the rows a second
    // time (to rank them) would show up as extra reads.
    const counted = () => {
      const reads = { count: 0 };
      const properties = {
        name: "Dogwood",
        get residents() {
          reads.count++;
          return 2600;
        },
      };
      return { properties, reads };
    };
    const popup: LayerPopupConfig = {
      fields: [{ field: "name" }, { field: "residents", kind: "number" }],
    };
    const layer = geojsonLayer({ id: "towns", name: "Towns", geojson: collection(TOWNS), popup });

    const alone = counted();
    createIdentifyPopupRows(alone.properties, "3", { popup, rank: { layer } });
    assert.ok(alone.reads.count > 0, "expected the popup to read the value it prints");

    const grouped = counted();
    const root = createGlobalIdentifyPopupElement(
      [{ layer, properties: grouped.properties, featureId: "3" }],
      6,
      () => {},
      DEFAULT_IDENTIFY_ALL_LABELS,
    );
    assert.deepEqual(rankLines(root), []);
    assert.equal(grouped.reads.count, alone.reads.count);
  });
});

describe("standings counted by the caller", () => {
  it("are printed as given, without counting the layer again", () => {
    withDocument();
    const root = createIdentifyPopupRows(DOGWOOD, undefined, {
      popup: HIGHEST,
      rank: {
        layer: towns,
        standings: new Map([
          ["residents", { order: "highest", rank: 7, total: 9, tied: 0, share: 3 / 9 }],
        ]),
      },
    });
    assert.deepEqual(rankLines(root), ["7th highest of 9"]);
  });
});

describe("the English rank wording", () => {
  const { position, tied } = DEFAULT_POPUP_RANK_LABELS;

  it("ends each place the way English counts", () => {
    const places: Array<[number, string]> = [
      [2, "2nd"],
      [3, "3rd"],
      [4, "4th"],
      [11, "11th"],
      [12, "12th"],
      [13, "13th"],
      [21, "21st"],
      [22, "22nd"],
      [23, "23rd"],
      [101, "101st"],
      [111, "111th"],
      [112, "112th"],
    ];
    for (const [rank, place] of places) {
      assert.equal(position(rank, 200, "highest"), `${place} highest of 200`);
      assert.equal(position(rank, 200, "lowest"), `${place} lowest of 200`);
    }
  });

  it("groups the digits of a large layer", () => {
    assert.equal(position(1234, 5000, "highest"), "1,234th highest of 5,000");
    assert.equal(position(1, 12500, "lowest"), "Lowest of 12,500");
    assert.equal(
      tied(position(2, 5000, "highest"), 1500),
      "2nd highest of 5,000, tied with 1,500 others",
    );
  });
});

describe("rankPopupHits", () => {
  it("ranks several features of a layer, and none whose body expression resolves", () => {
    const layer = { ...towns, popup: HIGHEST };
    const ranked = rankPopupHits([{ properties: BIRCH }, { properties: ELM }], layer);
    assert.equal(ranked?.[0].get("residents")?.rank, 1);
    assert.equal(ranked?.[1].get("residents")?.rank, 5);

    // A body expression replaces the field rows, so there is nothing to rank.
    const withBody = { ...towns, popup: { ...HIGHEST, bodyExpression: '["get", "name"]' } };
    const skipped = rankPopupHits([{ properties: BIRCH }], withBody);
    assert.equal(skipped?.[0].size, 0);
  });

  it("returns null for a popup that ranks no field", () => {
    assert.equal(rankPopupHits([{ properties: BIRCH }], { ...towns, popup: {} }), null);
  });
});
