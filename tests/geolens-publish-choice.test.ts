import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { DEFAULT_LAYER_STYLE, useAppStore, type GeoLibreLayer } from "@geolibre/core";
import { Window } from "happy-dom";
import {
  getGeoLensProjectState,
  setGeoLensProjectState,
  type GeoLensProjectState,
} from "../packages/plugins/src/plugins/geolens-project-state";
import {
  createGeoLensPlugin,
  DEFAULT_GEOLENS_LABELS as labels,
  GEOLENS_PLUGIN_ID,
} from "../packages/plugins/src/plugins/maplibre-geolens";
import type { GeoLibreAppAPI, GeoLibreRightPanelRegistration } from "../packages/plugins/src/types";

const SERVER = "https://datasets.example.org";
const MAP_KEY = "geolibre-map-0b7d4e1f";
const PRIVATE = { serverUrl: "", mapKey: null, layerKeys: {} };

const make = (id: string, patch: object = {}): GeoLibreLayer =>
  ({
    id,
    name: `${id}-name`,
    type: "geojson",
    source: {},
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE, fillColor: `#${id}-style` },
    metadata: {},
    ...patch,
  }) as unknown as GeoLibreLayer;
const data = (id: string) => ({
  geojson: {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: { v: `${id}-data` },
        geometry: { type: "Point", coordinates: [1, 2] },
      },
    ],
  },
});
const url = (address: string) => ({ source: { url: `https://files.example.org/${address}` } });
/** A layer that shows a dataset of the server as it is. */
const reference = (id: string, patch: object = {}) =>
  make(id, {
    type: "vector-tiles",
    metadata: {
      sourceKind: "geolens-vector-tiles",
      geolensBaseUrl: SERVER,
      geolensDatasetId: `${id}-dataset`,
      geometryType: "point",
    },
    ...patch,
  });
const drawing = (id: string, patch: object = {}) => make(id, { ...data(id), ...patch });

interface Manifest {
  dry_run: boolean;
  datasets: { key: string }[];
  maps: {
    key: string;
    layers: { display_name?: string }[];
    loss_report?: {
      items: { path: string; kind: string; detail: string }[];
      summary: Record<string, number>;
    };
  }[];
}

/** Open the publish section over a server that records every request it gets. */
async function openPanel(
  t: TestContext,
  layers: GeoLibreLayer[],
  options: {
    saved?: GeoLensProjectState;
    hiddenGroup?: string;
    loseReply?: "first" | "map";
    mapMessages?: unknown[];
  } = {},
) {
  const previousStore = useAppStore.getState();
  const previousState = getGeoLensProjectState();
  const requests: string[] = [];
  const manifests: Manifest[] = [];
  let jobs = 0;
  const plugin = createGeoLensPlugin({
    id: GEOLENS_PLUGIN_ID,
    name: "GeoLens",
    fetchImpl: async (target, init) => {
      const { body } = init ?? {};
      let text = typeof body === "string" ? body : "";
      if (body instanceof FormData) {
        for (const value of body.values()) {
          text += typeof value === "string" ? value : `${value.name} ${await value.text()}`;
        }
      }
      requests.push(`${decodeURIComponent(target)} ${text}`);
      const path = new URL(target).pathname;
      let maps: unknown[] = [];
      let results: unknown[] = [];
      if (path.endsWith("/apply")) {
        const manifest = JSON.parse(text) as Manifest;
        if (options.mapMessages) {
          const [{ key }] = manifest.maps;
          maps = [{ map_key: key, action: "update", map_id: "m", messages: options.mapMessages }];
        }
        manifests.push(manifest);
        const lost = manifest.datasets.length ? "first" : "map";
        if (options.loseReply === lost && !manifest.dry_run) throw new TypeError("Failed to fetch");
        if (options.loseReply === "map" && !manifest.dry_run) {
          const messages = [{ code: "A052", severity: "error", message: "still ingesting" }];
          maps = [{ map_key: manifest.maps[0].key, action: "error", messages }];
          results = manifest.datasets.map(({ key }) => ({
            dataset_key: key,
            action: "skip",
            dataset_id: "d",
          }));
        }
      }
      const answer = path.endsWith("/capabilities")
        ? { publish_contract: 2, me: { permissions: ["upload"] } }
        : { features: [], job_id: `job-${++jobs}`, accepted: true, results, maps };
      return { ok: true, status: 200, json: async () => answer };
    },
  });
  const win = new Window();
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document });
  const app = {
    registerRightPanel: (panel: GeoLibreRightPanelRegistration) => {
      const dispose = panel.render(document.body);
      return () => dispose?.();
    },
  } as GeoLibreAppAPI;
  setGeoLensProjectState(options.saved ?? PRIVATE);
  useAppStore.setState({
    projectName: "Project",
    layers,
    layerGroups: [
      { id: "g", name: "folder-name", visible: options.hiddenGroup !== "g", opacity: 1 },
    ] as never,
  });
  await plugin.activate(app);
  t.after(async () => {
    plugin.deactivate(app);
    useAppStore.setState(previousStore, true);
    setGeoLensProjectState(previousState);
    Reflect.deleteProperty(globalThis, "document");
    await win.happyDOM.close();
  });
  const button = (text: string) =>
    [...document.querySelectorAll("button")].find((b) => b.textContent === text)!;
  const inputs = [...document.querySelectorAll("input")];
  const connect = (server: string) => {
    inputs.find((i) => i.placeholder === labels.baseUrlPlaceholder)!.value = server;
    inputs.find((i) => i.type === "password")!.value = crypto.randomUUID();
    button(labels.connect).click();
  };
  connect(SERVER);
  await t.waitFor(() => assert.ok(!button(labels.publishOpen).closest("[style*='display: none']")));
  button(labels.publishOpen).click();
  const row = (id: string) =>
    [...document.querySelectorAll("span")].find((s) => s.textContent === `${id}-name`)!
      .parentElement!.parentElement!;
  const checkbox = (id: string) => row(id).querySelector<HTMLInputElement>("[type=checkbox]")!;
  const nameMap = () => {
    const name = [...document.querySelectorAll("label")].find((l) =>
      l.textContent!.startsWith(labels.publishMapName),
    )!;
    const nameInput = name.querySelector("input")!;
    nameInput.value = "Chosen map";
    nameInput.dispatchEvent(new win.Event("input") as never);
  };
  return {
    row,
    checkbox,
    manifests,
    requests,
    connect,
    nameMap,
    click: (label: string) => button(label).click(),
    toggle: (id: string) => checkbox(id).click(),
    share: (level: string) => {
      const select = [...document.querySelectorAll("select")].find((s) =>
        [...s.options].some((o) => o.value === "public"),
      )!;
      select.value = level;
      select.dispatchEvent(new win.Event("change") as never);
    },
    run: async (action: "publishDryRun" | "publishRun" | "publishAcceptWarnings") => {
      nameMap();
      const start = requests.length;
      button(labels[action]).click();
      await t.waitFor(() => assert.equal(button(labels.publishRun).disabled, false), {
        timeout: 5000,
      });
      assert.ok(manifests.length > 0, "nothing was applied");
      return requests.slice(start).join("\n");
    },
  };
}

/** Every trace a layer could leave in a request. */
const traces = (sent: string, ...ids: string[]) =>
  ids
    .flatMap((id) => ["name", "data", "style", "url", "token"].map((part) => `${id}-${part}`))
    .filter((marker) => sent.includes(marker));

for (const action of ["publishDryRun", "publishRun"] as const) {
  describe(`choosing layers: ${action}`, () => {
    it("sends nothing about an unchecked layer or a folder left empty", async (t) => {
      const panel = await openPanel(t, [
        drawing("shown"),
        drawing("plain", { groupId: "g" }),
        make("remote", { type: "cog", ...url("remote-url.tif"), groupId: "g" }),
      ]);
      panel.share("public");
      panel.toggle("plain");
      panel.toggle("remote");
      const sent = await panel.run(action);
      assert.deepEqual(traces(sent, "plain", "remote"), []);
      assert.ok(!sent.includes("folder-name"));
      assert.ok(sent.includes("shown-name"));
      assert.ok(sent.includes("shown-data"));
    });

    it("leaves hidden layers out until they are checked", async (t) => {
      const panel = await openPanel(
        t,
        [
          drawing("shown"),
          drawing("off", { visible: false }),
          drawing("grouped", { groupId: "g" }),
          make("remote", { type: "cog", ...url("remote-url.tif"), visible: false }),
        ],
        { hiddenGroup: "g" },
      );
      panel.share("public");
      const sent = await panel.run(action);
      assert.deepEqual(traces(sent, "off", "grouped", "remote"), []);
      assert.ok(!sent.includes("folder-name"));
      panel.toggle("off");
      panel.toggle("grouped");
      const chosen = await panel.run(action);
      assert.deepEqual(traces(chosen, "remote"), []);
      for (const marker of ["off-name", "off-data", "grouped-data", "folder-name"]) {
        assert.ok(chosen.includes(marker), marker);
      }
    });

    it("counts skipped layers by reason without naming them", async (t) => {
      const panel = await openPanel(t, [
        drawing("shown"),
        make("local", { type: "cog", source: { url: "file:///local-url.tif" } }),
        make("signed", { type: "cog", ...url("signed-url.tif?token=signed-token") }),
        make("wms", { type: "wms", ...url("wms-url") }),
        make("tiles", { type: "wms", ...url("tiles-url") }),
        make("empty"),
      ]);
      const sent = await panel.run(action);
      assert.deepEqual(traces(sent, "local", "signed", "wms", "tiles", "empty"), []);
      const report = panel.manifests.at(-1)!.maps[0].loss_report!;
      const layerItems = report.items.filter((item) => item.path.startsWith("layers"));
      assert.ok(layerItems.every((item) => item.path === "layers" && /^\d+ /.test(item.detail)));
      assert.equal(report.summary.external_layer, 2);
      assert.equal(report.summary.local_raster, 1);
      assert.equal(report.summary.no_features, 1);
      assert.ok(panel.row("wms").textContent!.includes(labels.publishStatusExternal));
    });

    it("takes an unchecked layer off a published map and says what stays", async (t) => {
      const layerKeys = { shown: "geolibre-aaa", gone: "geolibre-bbb", off: "geolibre-ccc" };
      const panel = await openPanel(
        t,
        [drawing("shown"), drawing("gone"), drawing("off", { visible: false })],
        { saved: { serverUrl: SERVER, mapKey: MAP_KEY, layerKeys } },
      );
      assert.equal(panel.checkbox("off").checked, true, "published before, so it stays checked");
      panel.toggle("gone");
      assert.ok(panel.row("gone").textContent!.includes(labels.publishUncheckedKept));
      const sent = await panel.run(action);
      assert.deepEqual(traces(sent, "gone"), []);
      assert.ok(!sent.includes(layerKeys.gone));
      assert.ok(sent.includes("off-data"));
      const saved = getGeoLensProjectState();
      assert.equal(saved.layerKeys.gone, layerKeys.gone, "checking it again updates its dataset");
      if (action === "publishRun") assert.deepEqual(saved.uncheckedLayers, ["gone"]);
    });
  });
}

/** Changes a user could make right before pressing a button. */
const folder = (name: string) => [{ id: "g", name, visible: true, opacity: 1 }] as never;
const lateChanges: Record<string, { layers: GeoLibreLayer[]; layerGroups?: never }> = {
  "a layer is added": { layers: [drawing("shown"), drawing("other"), drawing("late")] },
  "a layer is hidden": { layers: [drawing("shown"), drawing("other", { visible: false })] },
  "a layer is shown": { layers: [drawing("shown", { visible: true }), drawing("other")] },
  "a layer is renamed": { layers: [drawing("shown"), drawing("other", { name: "late-name" })] },
  "a layer is moved to a group": {
    layers: [drawing("shown"), drawing("other", { groupId: "g" })],
  },
  "a layer is moved to a group of the same name": {
    layers: [drawing("shown"), drawing("other", { groupId: "same" })],
    layerGroups: ["g", "same"].map((id) => ({
      id,
      name: "folder-name",
      visible: true,
      opacity: 1,
    })) as never,
  },
  "a group is renamed": {
    layers: [drawing("shown", { groupId: "g" }), drawing("other")],
    layerGroups: folder("late folder"),
  },
};

for (const action of ["publishDryRun", "publishRun", "publishAcceptWarnings"] as const) {
  describe(`a list that is out of date: ${action}`, () => {
    for (const [change, after] of Object.entries(lateChanges)) {
      it(`sends nothing when ${change} after it was drawn`, async (t) => {
        const before = [
          drawing("shown", {
            visible: change !== "a layer is shown",
            ...(change === "a group is renamed" ? { groupId: "g" } : {}),
          }),
          drawing("other", change.endsWith("of the same name") ? { groupId: "g" } : {}),
        ];
        const layerKeys = { other: "geolibre-aaa" };
        const panel = await openPanel(t, before, {
          saved: { serverUrl: SERVER, mapKey: MAP_KEY, layerKeys },
          mapMessages: [{ code: "A057", severity: "warning", message: "More people." }],
        });
        panel.share("public");
        panel.nameMap();
        if (action === "publishAcceptWarnings") await panel.run("publishRun");
        const sent = panel.requests.length;
        useAppStore.setState(after);
        panel.click(labels[action]);
        // A run that went ahead hashes the layers before its first request.
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(panel.requests.length, sent);
        const announced = [...document.querySelectorAll("[role=status]")].map((s) => s.textContent);
        assert.ok(announced.includes(labels.publishListChanged));
        if (change === "a layer is hidden") {
          assert.ok(announced.includes(labels.publishHiddenPublic(1)));
        }
        if (change === "a layer is added") assert.equal(panel.checkbox("late").checked, true);
        // The list is current now, so the same button works.
        await panel.run(action);
        assert.ok(panel.requests.length > sent);
      });
    }

    if (action === "publishAcceptWarnings") return;
    it("goes ahead when only the data or the style changed", async (t) => {
      const panel = await openPanel(t, [drawing("shown")]);
      const style = { ...DEFAULT_LAYER_STYLE, strokeWidth: 7 };
      useAppStore.setState({ layers: [{ ...drawing("shown"), ...data("newer"), style } as never] });
      assert.ok((await panel.run(action)).includes("newer-data"));
    });
  });
}

describe("accepting warnings for the layers they were given for", () => {
  const mapMessages = [{ code: "A057", severity: "warning", message: "More people." }];
  const acceptButton = () =>
    [...document.querySelectorAll("button")].find(
      (button) => button.textContent === labels.publishAcceptWarnings,
    );

  it("asks to check the list when a layer was added during the run", async (t) => {
    const panel = await openPanel(t, [drawing("shown")], { mapMessages });
    panel.nameMap();
    panel.click(labels.publishRun);
    useAppStore.setState({ layers: [drawing("shown"), drawing("late")] });
    await t.waitFor(() => assert.ok(acceptButton()));
    assert.equal(panel.checkbox("late").checked, true);
    const before = panel.requests.length;
    panel.click(labels.publishAcceptWarnings);
    // A run that went ahead hashes the layers before its first request.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(panel.requests.length, before);
    assert.ok(document.body.textContent!.includes(labels.publishListChanged));
    const sent = await panel.run("publishAcceptWarnings");
    assert.ok(sent.includes("late-data"), "the list was shown, so the next press goes ahead");
  });

  it("asks to check the settings when Visibility changed after the warnings", async (t) => {
    const panel = await openPanel(t, [drawing("shown")], { mapMessages });
    panel.nameMap();
    panel.share("internal");
    await panel.run("publishRun");
    panel.share("public");
    const before = panel.requests.length;
    panel.click(labels.publishAcceptWarnings);
    // A run that went ahead hashes the layers before its first request.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(panel.requests.length, before);
    assert.ok(document.body.textContent!.includes(labels.publishListChanged));
    await panel.run("publishAcceptWarnings");
    assert.ok(panel.requests.length > before);
  });

  it("asks to check the list when a checkbox is clicked before a new layer shows", async (t) => {
    const layers = [drawing("shown"), drawing("other")];
    const panel = await openPanel(t, layers, { mapMessages });
    await panel.run("publishRun");
    useAppStore.setState({ layers: [...layers, drawing("late")] });
    // The list redraws a moment later, so the new layer isn't in it yet.
    assert.ok(!document.body.textContent!.includes("late-name"));
    panel.toggle("other");
    const before = panel.requests.length;
    panel.click(labels.publishAcceptWarnings);
    // A run that went ahead hashes the layers before its first request.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(panel.requests.length, before);
    assert.ok(document.body.textContent!.includes(labels.publishListChanged));
  });

  it("still asks when the user unchecked another layer after one was added", async (t) => {
    const layers = [drawing("shown"), drawing("other")];
    const panel = await openPanel(t, layers, { mapMessages });
    panel.nameMap();
    panel.click(labels.publishRun);
    useAppStore.setState({ layers: [...layers, drawing("late")] });
    await t.waitFor(() => assert.ok(acceptButton()));
    panel.toggle("other");
    const before = panel.requests.length;
    panel.click(labels.publishAcceptWarnings);
    // A run that went ahead hashes the layers before its first request.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(panel.requests.length, before);
    assert.ok(document.body.textContent!.includes(labels.publishListChanged));
    const sent = await panel.run("publishAcceptWarnings");
    assert.ok(sent.includes("late-data"));
    assert.deepEqual(traces(sent, "other"), []);
  });

  it("goes ahead when the user unchecked a layer because of a warning", async (t) => {
    const layers = [drawing("shown"), drawing("other")];
    const panel = await openPanel(t, layers, { mapMessages });
    await panel.run("publishRun");
    panel.toggle("other");
    const sent = await panel.run("publishAcceptWarnings");
    assert.ok(sent.includes("shown-data"));
    assert.deepEqual(traces(sent, "other"), []);
  });
});

describe("choosing layers in the panel", () => {
  it("forgets that a hidden layer was checked when the server changes", async (t) => {
    const panel = await openPanel(t, [drawing("shown"), drawing("off", { visible: false })]);
    panel.toggle("off");
    panel.toggle("shown");
    panel.connect("https://other.example.org");
    await t.waitFor(() => assert.equal(panel.checkbox("off").checked, false));
    assert.equal(panel.checkbox("shown").checked, false, "a layer left out stays out");
  });

  it("doesn't take a layer id such as constructor for a published one", async (t) => {
    const ids = ["constructor", "__proto__"];
    const panel = await openPanel(t, [
      drawing("shown"),
      ...ids.map((id) => drawing(id, { visible: false })),
    ]);
    for (const id of ids) assert.equal(panel.checkbox(id).checked, false, id);
  });

  it("forgets the choices when another project opens", async (t) => {
    const panel = await openPanel(t, [drawing("shown"), drawing("off", { visible: false })]);
    panel.toggle("off");
    useAppStore.setState((store) => ({
      projectLoadCount: store.projectLoadCount + 1,
      layers: [drawing("next"), drawing("off", { visible: false })],
    }));
    await t.waitFor(() => assert.equal(panel.checkbox("next").checked, true));
    assert.equal(panel.checkbox("off").checked, false);
  });

  it("drops the public notice when another project opens during a publish", async (t) => {
    const panel = await openPanel(t, [drawing("shown"), drawing("off", { visible: false })]);
    panel.share("public");
    panel.click(labels.publishRun);
    setGeoLensProjectState({
      serverUrl: SERVER,
      mapKey: MAP_KEY,
      layerKeys: { off: "geolibre-aaa" },
    });
    useAppStore.setState((store) => ({
      projectLoadCount: store.projectLoadCount + 1,
      projectPlugins: { settings: { [GEOLENS_PLUGIN_ID]: getGeoLensProjectState() } } as never,
      layers: [drawing("next"), drawing("off", { visible: false })],
    }));
    await t.waitFor(() => assert.ok(panel.manifests.length > 0));
    await t.waitFor(() => assert.equal(panel.checkbox("next").disabled, false));
    assert.equal(panel.checkbox("off").checked, true);
    assert.ok(!document.body.textContent!.includes(labels.publishHiddenPublic(1)));
  });

  it("remembers what was left out when the reply is lost", async (t) => {
    const panel = await openPanel(t, [drawing("shown"), drawing("gone")], { loseReply: "first" });
    panel.toggle("gone");
    await panel.run("publishRun");
    assert.deepEqual(getGeoLensProjectState().uncheckedLayers, ["gone"]);
  });

  it("doesn't count a layer left out earlier that GeoLens can't hold now", async (t) => {
    const saved = { ...PRIVATE, serverUrl: SERVER, uncheckedLayers: ["wms"] };
    const wms = make("wms", { type: "wms", ...url("wms-url") });
    const panel = await openPanel(t, [drawing("shown"), wms], { saved });
    await panel.run("publishDryRun");
    const { summary } = panel.manifests.at(-1)!.maps[0].loss_report!;
    assert.equal(summary.external_layer, undefined);
  });

  it("checks a hidden layer that references a dataset only once a map was published", async (t) => {
    const reference = make("ref", {
      type: "vector-tiles",
      visible: false,
      metadata: {
        sourceKind: "geolens-vector-tiles",
        geolensBaseUrl: SERVER,
        geolensDatasetId: "ref-dataset",
        geometryType: "point",
      },
    });
    const panel = await openPanel(t, [drawing("shown"), reference]);
    assert.equal(panel.checkbox("ref").checked, false);
    setGeoLensProjectState({ serverUrl: SERVER, mapKey: MAP_KEY, layerKeys: {} });
    panel.share("private");
    assert.equal(panel.checkbox("ref").checked, true);
  });

  for (const loseReply of ["first", "map"] as const) {
    for (const mapKey of [null, MAP_KEY]) {
      const when = `${loseReply} reply, ${mapKey ? "earlier map" : "no earlier map"}`;
      it(`keeps hidden layers sent in a publish whose reply was lost checked (${when})`, async (t) => {
        const off = { visible: false };
        const layers = [drawing("shown"), drawing("off", off), reference("ref", off)];
        const saved = { serverUrl: SERVER, mapKey, layerKeys: {} };
        const panel = await openPanel(t, layers, { loseReply, saved });
        for (const id of ["off", "ref"]) {
          if (!panel.checkbox(id).checked) panel.toggle(id);
        }
        await panel.run("publishRun");
        const sent = panel.manifests.at(-1)!.maps[0];
        assert.equal(sent.layers.length, 3);
        const state = getGeoLensProjectState();
        useAppStore.setState((store) => ({
          projectLoadCount: store.projectLoadCount + 1,
          projectPlugins: { settings: { [GEOLENS_PLUGIN_ID]: state } } as never,
          layers: [...layers],
        }));
        await t.waitFor(() => assert.equal(panel.checkbox("shown").disabled, false));
        await new Promise((resolve) => setTimeout(resolve, 400));
        assert.equal(panel.checkbox("off").checked, true, "uploaded layer");
        assert.equal(panel.checkbox("ref").checked, true, "referenced dataset");
        assert.equal(state.mapKey, sent.key);
      });
    }
  }

  it("labels hidden layers and counts those Public sharing would show", async (t) => {
    const panel = await openPanel(
      t,
      [drawing("shown"), drawing("off", { visible: false }), drawing("grouped", { groupId: "g" })],
      { hiddenGroup: "g" },
    );
    const words = (id: string) =>
      [...panel.row(id).querySelectorAll("span")].map((s) => s.textContent);
    assert.ok(words("off").includes(labels.publishHidden));
    assert.ok(words("grouped").includes(labels.publishHidden));
    assert.ok(!words("shown").includes(labels.publishHidden));
    const page = () => document.body.textContent!;
    panel.toggle("off");
    assert.ok(!page().includes(labels.publishHiddenPublic(1)));
    panel.share("public");
    assert.ok(page().includes(labels.publishHiddenPublic(1)));
    panel.toggle("grouped");
    assert.ok(page().includes(labels.publishHiddenPublic(2)));
    panel.share("private");
    assert.ok(!page().includes(labels.publishHiddenPublic(2)));
  });

  it("names each checkbox after its layer and keeps focus on it", async (t) => {
    const panel = await openPanel(t, [drawing("shown"), drawing("off", { visible: false })]);
    assert.equal(panel.checkbox("off").closest("label")!.textContent!.includes("off-name"), true);
    panel.checkbox("off").focus();
    panel.toggle("off");
    assert.equal(document.activeElement === panel.checkbox("off"), true);
    assert.equal(panel.checkbox("off").checked, true);
  });

  it("keeps a layer unchecked after the project is reopened", async (t) => {
    const panel = await openPanel(t, [drawing("shown"), drawing("gone")], {
      saved: {
        serverUrl: "https://other.example.org",
        mapKey: MAP_KEY,
        layerKeys: {},
        uncheckedLayers: ["gone"],
      },
    });
    assert.equal(panel.checkbox("gone").checked, false);
    assert.equal(panel.checkbox("shown").checked, true);
  });
});
