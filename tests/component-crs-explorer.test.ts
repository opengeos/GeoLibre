import { fireEvent, render, screen, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { createElement } from "react";
import {
  buildCrsRegistry,
  type CrsRecord,
  type CrsRegistryDocument,
} from "../apps/geolibre-desktop/src/lib/crs-registry";

const { CrsExplorerDialog } =
  await import("../apps/geolibre-desktop/src/components/crs/CrsExplorerDialog");
const { CrsField, crsLookupText, crsLookupValue, crsValueFor } =
  await import("../apps/geolibre-desktop/src/components/crs/CrsField");
const { useCrsRegistry } = await import("../apps/geolibre-desktop/src/hooks/useCrsRegistry");

const doc: CrsRegistryDocument = {
  version: 1,
  source: { project: "t", file: "f" },
  authorities: ["EPSG", "ESRI"],
  kinds: ["geographic", "projected"],
  areas: [
    ["World."],
    ["Colombia - onshore between 1°30'W and 1°30'E of Bogota.", -75.59, -2.51, -72.58, 11.82],
    ["New Zealand - Chatham Islands", 172.5, -45, -175, -42],
  ],
  methods: ["Transverse Mercator", "Popular Visualisation Pseudo-Mercator"],
  crs: [
    [0, 3116, 1, 1, 0, "MAGNA-SIRGAS / Colombia Bogota zone"],
    [0, 3857, 1, 0, 1, "WGS 84 / Pseudo-Mercator"],
    [0, 4326, 0, 0, -1, "WGS 84"],
    [0, 3793, 1, 2, 0, "NZGD2000 / Chatham Islands TM 2000"],
    [1, 102100, 1, 0, 1, "WGS_1984_Web_Mercator_Auxiliary_Sphere"],
  ],
};
const registry = buildCrsRegistry(doc);

beforeEach(() => {
  globalThis.localStorage?.clear();
});

function renderDialog(overrides: Record<string, unknown> = {}) {
  const chosen: CrsRecord[] = [];
  const openChanges: boolean[] = [];
  const view = render(
    createElement(CrsExplorerDialog, {
      open: true,
      onOpenChange: (open: boolean) => openChanges.push(open),
      title: "Coordinate system of the measured grid",
      onSelect: (record: CrsRecord) => chosen.push(record),
      registry,
      ...overrides,
    }),
  );
  return { chosen, openChanges, view };
}

const search = () => screen.getByRole("combobox", { name: "Search coordinate systems" });
const type = (value: string) => fireEvent.change(search(), { target: { value } });
const optionNames = () => screen.queryAllByRole("option").map((o) => o.textContent ?? "");
const nodeNames = () => screen.queryAllByRole("treeitem").map((o) => o.textContent ?? "");
const activeRow = () =>
  document.getElementById(search().getAttribute("aria-activedescendant") ?? "")?.textContent ?? "";

describe("CrsExplorerDialog", () => {
  it("names exactly what the choice assigns", () => {
    renderDialog();
    assert.ok(screen.getByText("Coordinate system of the measured grid"));
  });

  it("shows the tree when nothing is typed, and the list once something is", () => {
    renderDialog();
    assert.ok(screen.getByRole("tree"));
    assert.deepEqual(nodeNames(), ["By type5", "By place5"]);
    assert.ok(screen.getByText("5 systems"));
    type("w");
    assert.equal(screen.queryByRole("tree"), null);
    assert.ok(screen.getByRole("listbox"));
  });

  it("opens a branch by click and by the arrow keys, and closes it again", () => {
    renderDialog();
    const key = (name: string) => fireEvent.keyDown(search(), { key: name });
    fireEvent.click(screen.getByRole("treeitem", { name: /By type/ }));
    assert.deepEqual(nodeNames(), ["By type5", "Geographic1", "Projected4", "By place5"]);
    // Down to Geographic, right opens it, right again steps into it.
    key("ArrowDown");
    key("ArrowRight");
    key("ArrowRight");
    assert.match(activeRow(), /EPSG:4326/);
    // Left goes up to the group, then closes it.
    key("ArrowLeft");
    assert.match(activeRow(), /^Geographic/);
    key("ArrowLeft");
    assert.equal(nodeNames().length, 4);
    assert.equal(screen.queryByRole("treeitem", { name: /EPSG:4326/ }), null);
  });

  it("opens a group with Enter and applies a system with a second Enter", () => {
    const { chosen } = renderDialog();
    const key = (name: string) => fireEvent.keyDown(search(), { key: name });
    key("Enter");
    key("ArrowDown");
    key("Enter");
    key("ArrowDown");
    key("Enter");
    assert.equal(chosen.length, 0);
    key("Enter");
    assert.deepEqual(
      chosen.map((record) => record.id),
      ["EPSG:4326"],
    );
  });

  it("opens the tree down to the system the field already holds", () => {
    renderDialog({ initialValue: "EPSG:3116" });
    const held = screen.getByRole("treeitem", { name: /EPSG:3116/ });
    assert.equal(held.getAttribute("aria-selected"), "true");
    assert.equal(search().getAttribute("aria-activedescendant"), held.id);
  });

  it("offers no geographic branch to a field that takes only projected systems", () => {
    renderDialog({ constraint: { kinds: ["projected"] } });
    fireEvent.click(screen.getByRole("treeitem", { name: /By type/ }));
    assert.deepEqual(nodeNames(), ["By type4", "Projected4", "By place4"]);
  });

  it("searches by a word from the area of use and ranks a name hit first", () => {
    renderDialog();
    type("bogota");
    const names = optionNames();
    assert.equal(names.length, 1);
    assert.match(names[0], /MAGNA-SIRGAS \/ Colombia Bogota zone/);
  });

  it("shows the details when one is selected", async () => {
    renderDialog();
    type("bogota");
    fireEvent.click(screen.getAllByRole("option")[0]);
    assert.ok(screen.getByText("Transverse Mercator"));
    assert.match(screen.getByText(/W -75.59°/).textContent ?? "", /N 11.82°/);
  });

  it("shows the globe for the selected system, and says so when the map cannot draw", async () => {
    renderDialog();
    type("bogota");
    fireEvent.click(screen.getAllByRole("option")[0]);
    assert.ok(
      screen.getByRole("group", {
        name: "Globe showing where the selected coordinate system applies",
      }),
    );
    // jsdom has no WebGL, so the map cannot start: the text box above stays the answer.
    assert.ok(
      await screen.findByText("The map is unavailable here. The bounding box is listed above."),
    );
  });

  it("shows no globe for a system without an area box", () => {
    const withoutArea: CrsRegistryDocument = {
      ...doc,
      crs: [...doc.crs, [0, 99999, 1, -1, 0, "Synthetic without area"] as const],
    };
    renderDialog({ registry: buildCrsRegistry(withoutArea) });
    type("synthetic without");
    fireEvent.click(screen.getAllByRole("option")[0]);
    assert.ok(screen.getByRole("heading", { name: "Synthetic without area" }));
    assert.equal(screen.queryByRole("group", { name: /Globe showing/ }), null);
  });

  it("shows no globe for a box wholly beyond the latitude the map can draw", () => {
    const polar: CrsRegistryDocument = {
      ...doc,
      areas: [...doc.areas, ["Antarctica", -180, -90, 180, -88] as const],
      crs: [...doc.crs, [0, 99998, 1, doc.areas.length, 0, "Synthetic polar"] as const],
    };
    renderDialog({ registry: buildCrsRegistry(polar) });
    type("synthetic polar");
    fireEvent.click(screen.getAllByRole("option")[0]);
    assert.ok(screen.getByText(/S -90/));
    assert.equal(screen.queryByRole("group", { name: /Globe showing/ }), null);
  });

  it("flags a box that crosses the antimeridian", () => {
    renderDialog();
    type("chatham");
    fireEvent.click(screen.getAllByRole("option")[0]);
    assert.ok(screen.getByText(/crosses the antimeridian/));
  });

  it("applies the choice itself and closes", () => {
    const { chosen, openChanges } = renderDialog();
    type("3116");
    fireEvent.click(screen.getAllByRole("option")[0]);
    fireEvent.click(screen.getByRole("button", { name: "Use EPSG:3116" }));
    assert.deepEqual(
      chosen.map((record) => record.id),
      ["EPSG:3116"],
    );
    assert.deepEqual(openChanges, [false]);
  });

  it("applies a complete typed code on Enter", () => {
    const { chosen } = renderDialog();
    type("esri:102100");
    fireEvent.keyDown(search(), { key: "Enter" });
    assert.deepEqual(
      chosen.map((record) => record.id),
      ["ESRI:102100"],
    );
  });

  it("records what it applied as recent", () => {
    renderDialog();
    type("4326");
    fireEvent.click(screen.getAllByRole("option")[0]);
    fireEvent.click(screen.getByRole("button", { name: "Use EPSG:4326" }));
    assert.deepEqual(JSON.parse(localStorage.getItem("geolibre.crs.recent") ?? "[]"), [
      "EPSG:4326",
    ]);
  });

  it("stars a system, keeps it in storage and filters to favorites", async () => {
    renderDialog();
    type("wgs 84");
    // The row's star is a pointer shortcut, hidden from assistive technology.
    fireEvent.click(screen.getByLabelText("Add WGS 84 to favorites"));
    assert.deepEqual(JSON.parse(localStorage.getItem("geolibre.crs.favorites") ?? "[]"), [
      "EPSG:4326",
    ]);
    type("");
    fireEvent.click(screen.getByRole("button", { name: "Favorites", pressed: false }));
    await waitFor(() => assert.deepEqual(optionNames().length, 1));
    assert.match(optionNames()[0], /WGS 84/);
  });

  it("filters to what was used, most recent first, and clears it", async () => {
    localStorage.setItem("geolibre.crs.recent", JSON.stringify(["EPSG:3857", "EPSG:4326"]));
    localStorage.setItem("geolibre.crs.favorites", JSON.stringify(["EPSG:3116"]));
    renderDialog();
    fireEvent.click(screen.getByRole("button", { name: "Recent", pressed: false }));
    await waitFor(() => assert.equal(optionNames().length, 2));
    assert.match(optionNames()[0], /EPSG:3857/);
    assert.match(optionNames()[1], /EPSG:4326/);
    fireEvent.click(screen.getByRole("button", { name: "Clear recent" }));
    await waitFor(() => assert.equal(optionNames().length, 0));
    assert.deepEqual(JSON.parse(localStorage.getItem("geolibre.crs.recent") ?? "[]"), []);
    assert.deepEqual(JSON.parse(localStorage.getItem("geolibre.crs.favorites") ?? "[]"), [
      "EPSG:3116",
    ]);
  });

  it("does not offer a filter a field could never satisfy", () => {
    renderDialog({ constraint: { kinds: ["projected"] } });
    assert.equal(screen.queryByRole("button", { name: "Geographic" }), null);
    type("wgs 84");
    assert.ok(optionNames().every((name) => !name.includes("EPSG:4326")));
    assert.ok(optionNames().length > 0);
  });

  it("will not apply a typed id from a registry the field cannot read", () => {
    const { chosen, openChanges } = renderDialog({ constraint: { authorities: ["EPSG"] } });
    type("esri:102100");
    fireEvent.keyDown(search(), { key: "Enter" });
    // A second Enter must not pick a fuzzy row either.
    fireEvent.keyDown(search(), { key: "Enter" });
    assert.equal(chosen.length, 0);
    assert.deepEqual(openChanges, []);
  });

  it("still activates a result when the typed digits are only a prefix", () => {
    renderDialog();
    type("385");
    fireEvent.keyDown(search(), { key: "Enter" });
    fireEvent.keyDown(search(), { key: "Enter" });
    assert.ok(screen.getByRole("button", { name: "Use EPSG:3857" }));
  });

  it("lets Enter act on the row the user moved to, not on the typed code", () => {
    // 31160 shares the prefix, so it is the second row under "3116".
    const withPrefixHit: CrsRegistryDocument = {
      ...doc,
      crs: [...doc.crs, [0, 31160, 1, 0, 0, "Synthetic prefix hit"] as const],
    };
    const { chosen } = renderDialog({ registry: buildCrsRegistry(withPrefixHit) });
    type("3116");
    fireEvent.keyDown(search(), { key: "ArrowDown" });
    fireEvent.keyDown(search(), { key: "Enter" });
    assert.equal(chosen.length, 0);
    fireEvent.keyDown(search(), { key: "Enter" });
    assert.deepEqual(
      chosen.map((record) => record.id),
      ["EPSG:31160"],
    );
  });

  it("does nothing on Enter for a typed code that a filter hides", () => {
    localStorage.setItem("geolibre.crs.favorites", JSON.stringify(["EPSG:31160"]));
    const withPrefixHit: CrsRegistryDocument = {
      ...doc,
      crs: [...doc.crs, [0, 31160, 1, 0, 0, "Synthetic prefix hit"] as const],
    };
    const { chosen } = renderDialog({ registry: buildCrsRegistry(withPrefixHit) });
    fireEvent.click(screen.getByRole("button", { name: "Favorites", pressed: false }));
    type("3116");
    fireEvent.keyDown(search(), { key: "Enter" });
    fireEvent.keyDown(search(), { key: "Enter" });
    assert.equal(chosen.length, 0);
  });

  it("ignores Enter that confirms an input-method candidate", () => {
    const { chosen } = renderDialog();
    type("esri:102100");
    fireEvent.keyDown(search(), { key: "Enter", isComposing: true });
    assert.equal(chosen.length, 0);
    fireEvent.keyDown(search(), { key: "Enter" });
    assert.deepEqual(
      chosen.map((record) => record.id),
      ["ESRI:102100"],
    );
  });

  it("ignores the WebKit Enter that commits an input-method candidate", () => {
    const { chosen } = renderDialog();
    type("esri:102100");
    fireEvent.keyDown(search(), { key: "Enter", keyCode: 229 });
    assert.equal(chosen.length, 0);
  });

  it("starts the keyboard highlight on the field's own system", async () => {
    const { chosen } = renderDialog({ initialValue: "EPSG:3857" });
    await waitFor(() => assert.ok(screen.getByRole("button", { name: "Use EPSG:3857" })));
    fireEvent.keyDown(search(), { key: "Enter" });
    assert.deepEqual(
      chosen.map((record) => record.id),
      ["EPSG:3857"],
    );
  });

  it("tells a screen reader the size of the whole list", () => {
    renderDialog();
    type("w");
    const options = screen.getAllByRole("option");
    assert.equal(options[1].getAttribute("aria-posinset"), "2");
    assert.equal(options[1].getAttribute("aria-setsize"), String(options.length));
  });

  it("keeps the empty-result message out of the listbox", () => {
    renderDialog();
    type("zzzzzz");
    assert.equal(screen.queryByRole("listbox"), null);
    assert.ok(screen.getByText("No coordinate system matches."));
  });

  it("offers the registry filters when the field takes both", () => {
    renderDialog();
    assert.ok(screen.getByRole("button", { name: "Geographic" }));
    assert.ok(screen.getByRole("button", { name: "Projected" }));
    assert.ok(screen.getByRole("button", { name: "ESRI" }));
  });

  it("restricts to EPSG when the field stores a bare code", () => {
    renderDialog({ constraint: { authorities: ["EPSG"] } });
    assert.equal(screen.queryByRole("button", { name: "ESRI" }), null);
    type("mercator");
    assert.ok(optionNames().every((name) => !name.includes("ESRI:")));
  });

  it("offers 'covers the map centre' only when the map has one", () => {
    const { view } = renderDialog();
    assert.equal(screen.queryByRole("button", { name: "Covers the map centre" }), null);
    view.unmount();
    renderDialog({ mapCenter: [-74.1, 4.6] });
    fireEvent.click(screen.getByRole("button", { name: "Covers the map centre" }));
    assert.deepEqual(
      optionNames().map((n) => n.match(/EPSG:\d+/)?.[0]),
      ["EPSG:3116"],
    );
  });

  it("says so when nothing matches", () => {
    renderDialog();
    type("zzzz");
    assert.ok(screen.getByText("No coordinate system matches."));
  });

  it("preselects the system the field already holds", async () => {
    renderDialog({ initialValue: "EPSG:3857" });
    await waitFor(() => assert.ok(screen.getByRole("button", { name: "Use EPSG:3857" })));
  });

  it("draws a short result list whole", () => {
    renderDialog();
    type("wgs");
    // Three systems begin or contain "wgs"; none is windowed out of the DOM.
    assert.equal(optionNames().length, 3);
  });

  it("counts a long registry without drawing it all", () => {
    const many: CrsRegistryDocument = {
      ...doc,
      areas: [["World."]],
      methods: ["Mercator"],
      crs: Array.from(
        { length: 400 },
        (_, i) => [0, 20000 + i, 1, 0, 0, `Synthetic ${i}`] as const,
      ),
    };
    renderDialog({ registry: buildCrsRegistry(many) });
    type("synthetic");
    assert.ok(screen.getByText("400 matches"));
    // jsdom has no layout, so the windowed list draws no rows here; the e2e covers the drawn rows.
    assert.ok(screen.queryAllByRole("option").length < 400);
  });
});

describe("CrsField", () => {
  it("keeps the text box and adds a globe button that names what it assigns", () => {
    const changes: string[] = [];
    render(
      createElement(CrsField, {
        id: "f",
        value: "",
        onChange: (value: string) => changes.push(value),
        title: "Coordinate system of the source data",
      }),
    );
    fireEvent.change(document.getElementById("f") as HTMLInputElement, {
      target: { value: "4326" },
    });
    assert.deepEqual(changes, ["4326"]);
    assert.ok(
      screen.getByRole("button", {
        name: "Browse coordinate systems: Coordinate system of the source data",
      }),
    );
  });

  it("names a typed code from the built-in list without loading the registry", () => {
    render(
      createElement(CrsField, {
        value: "4326",
        onChange: () => {},
        title: "x",
        valueFormat: "code",
      }),
    );
    assert.ok(screen.getByText("WGS 84 (EPSG:4326)"));
  });

  it("drops a typed EPSG prefix in a field that stores a bare number", () => {
    const changes: string[] = [];
    render(
      createElement(CrsField, {
        id: "f",
        value: "",
        onChange: (value: string) => changes.push(value),
        title: "x",
        valueFormat: "code",
      }),
    );
    const input = document.getElementById("f") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "EPSG:3116" } });
    fireEvent.change(input, { target: { value: "epsg 32618" } });
    fireEvent.change(input, { target: { value: "ESRI:102100" } });
    assert.deepEqual(changes, ["3116", "32618", "ESRI:102100"]);
  });

  it("drops a typed ESRI prefix only in a field that takes either registry", () => {
    const changes: string[] = [];
    render(
      createElement(CrsField, {
        id: "f",
        value: "",
        onChange: (value: string) => changes.push(value),
        title: "x",
        valueFormat: "wkid",
      }),
    );
    const input = document.getElementById("f") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "ESRI:102003" } });
    fireEvent.change(input, { target: { value: "EPSG:3116" } });
    assert.deepEqual(changes, ["102003", "3116"]);
  });

  it("does not name prefixed text in a field that stores a bare number", () => {
    render(
      createElement(CrsField, {
        value: "EPSG:4326",
        onChange: () => {},
        title: "x",
        valueFormat: "code",
      }),
    );
    assert.equal(screen.queryByText("WGS 84 (EPSG:4326)"), null);
  });

  it("does not name a built-in system the field would refuse", () => {
    render(
      createElement(CrsField, {
        value: "4326",
        onChange: () => {},
        title: "x",
        valueFormat: "wkid",
        constraint: { kinds: ["projected"] },
      }),
    );
    assert.equal(screen.queryByText("WGS 84 (EPSG:4326)"), null);
  });
});

describe("crsValueFor", () => {
  const bogota = registry.byId.get("EPSG:3116")!;
  const esri = registry.byId.get("ESRI:102100")!;

  it("writes the shape each kind of field stores", () => {
    assert.equal(crsValueFor(bogota, "code"), "3116");
    assert.equal(crsValueFor(esri, "wkid"), "102100");
    assert.equal(crsValueFor(esri, "id"), "ESRI:102100");
    assert.equal(crsValueFor(bogota, "label"), "MAGNA-SIRGAS / Colombia Bogota zone (EPSG:3116)");
  });
});

describe("crsLookupValue", () => {
  it("reads a bare number as EPSG in a field that stores AUTHORITY:CODE, as normalizeCrs does", () => {
    assert.equal(crsLookupValue("102100", "id"), "EPSG:102100");
    assert.equal(crsLookupValue(" 3116 ", "id"), "EPSG:3116");
    assert.equal(crsLookupValue("ESRI:102100", "id"), "ESRI:102100");
    // wkid fields are read by ArcGIS, which takes either registry
    assert.equal(crsLookupValue("102100", "wkid"), "102100");
  });
});

describe("crsLookupText", () => {
  it("finds the id inside a printed label and leaves other text alone", () => {
    assert.equal(crsLookupText("MAGNA-SIRGAS / Colombia Bogota zone (EPSG:3116)"), "EPSG:3116");
    assert.equal(crsLookupText("Foo (esri:102100) "), "esri:102100");
    assert.equal(crsLookupText("3116"), "3116");
    assert.equal(crsLookupText("EPSG:3116"), "EPSG:3116");
  });
});

describe("useCrsRegistry", () => {
  function Probe({ enabled }: { enabled: boolean }) {
    const loaded = useCrsRegistry(enabled);
    return createElement("p", null, loaded ? `loaded ${loaded.records.length > 6000}` : "waiting");
  }

  it("does not load the registry until it is wanted", async () => {
    render(createElement(Probe, { enabled: false }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(screen.getByText("waiting"));
  });

  it("loads the real registry once it is wanted", async () => {
    render(createElement(Probe, { enabled: true }));
    await waitFor(() => assert.ok(screen.getByText("loaded true")), { timeout: 10_000 });
  });
});
