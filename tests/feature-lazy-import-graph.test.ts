import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { CODE_SPLITTING_GROUPS, holdsEarthEngineSdk } from "../apps/geolibre-desktop/vite-chunking";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

/** The source file behind a workspace import such as `@geolibre/plugins/zarr`. */
function workspaceModule(specifier: string): string | undefined {
  const match = /^@geolibre\/([^/]+)(\/.+)?$/.exec(specifier);
  const manifest = match && path.join(root, "packages", match[1], "package.json");
  if (!manifest || !existsSync(manifest)) return undefined;
  const { exports } = JSON.parse(readFileSync(manifest, "utf8")) as {
    exports?: Record<string, unknown>;
  };
  const target = exports?.[`.${match[2] ?? ""}`];
  return typeof target === "string" ? path.join(path.dirname(manifest), target) : undefined;
}

const moduleCandidates = (importer: string, specifier: string) => {
  const base = path.resolve(path.dirname(importer), specifier);
  return [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.jsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
    path.join(base, "index.js"),
    path.join(base, "index.jsx"),
  ];
};

function isTypeOnlyClause(clause: string): boolean {
  const trimmed = clause.trim();
  if (trimmed.startsWith("type ")) return true;
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
  return trimmed
    .slice(1, -1)
    .split(",")
    .filter((binding) => binding.trim())
    .every((binding) => binding.trim().startsWith("type "));
}

function staticRelativeImports(file: string): string[] {
  const source = readFileSync(file, "utf8");
  const specifiers: string[] = [];
  const fromPattern = /(?:^|\n)\s*(?:import|export)\s+([^;]*?)\s+from\s+["']([^"']+)["']/g;
  const sideEffectPattern = /^\s*import\s+["']([^"']+)["']/gm;

  for (const match of source.matchAll(fromPattern)) {
    if (!isTypeOnlyClause(match[1]) && match[2].startsWith(".")) specifiers.push(match[2]);
  }
  for (const match of source.matchAll(sideEffectPattern)) {
    if (match[1].startsWith(".")) specifiers.push(match[1]);
  }

  return specifiers.flatMap((specifier) => {
    const resolved = moduleCandidates(file, specifier).find(
      (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
    );
    return resolved ? [resolved] : [];
  });
}

/** Every app file reachable from `entry` through runtime imports. */
function staticImportGraph(entry: string): string[] {
  const files = new Set([path.join(root, entry)]);
  for (const file of files) {
    for (const dependency of staticRelativeImports(file)) files.add(dependency);
  }
  return [...files];
}

/** The runtime imports of `file` that name a package. */
function packageImports(file: string): string[] {
  const source = readFileSync(file, "utf8");
  return [
    ...[
      ...source.matchAll(
        /(?:^|\n)\s*(?:import|export)\s+([^;]*?)\s+from\s+["']([^"'.][^"']*)["']/g,
      ),
    ]
      .filter((match) => !isTypeOnlyClause(match[1]))
      .map((match) => match[2]),
    ...[...source.matchAll(/^\s*import\s+["']([^"'.][^"']*)["']/gm)].map((match) => match[1]),
  ];
}

/**
 * Like {@link staticImportGraph}, through the workspace packages too, roots
 * included: a value import of `@geolibre/plugins` reaches every plugin.
 */
function firstViewGraph(): string[] {
  const files = new Set([path.join(root, "apps/geolibre-desktop/src/App.tsx")]);
  for (const file of files) {
    for (const dependency of staticRelativeImports(file)) files.add(dependency);
    for (const specifier of packageImports(file)) {
      const source = workspaceModule(specifier);
      if (source) files.add(source);
    }
  }
  return [...files];
}

function findStaticImportPath(entry: string, target: string): string[] | null {
  const absoluteEntry = path.join(root, entry);
  const absoluteTarget = path.join(root, target);
  const queue: string[][] = [[absoluteEntry]];
  const visited = new Set([absoluteEntry]);

  while (queue.length) {
    const importPath = queue.shift()!;
    const current = importPath.at(-1)!;
    if (current === absoluteTarget) return importPath.map((file) => path.relative(root, file));
    for (const dependency of staticRelativeImports(current)) {
      if (!visited.has(dependency)) {
        visited.add(dependency);
        queue.push([...importPath, dependency]);
      }
    }
  }
  return null;
}

describe("first-view feature import graph", () => {
  it("keeps Settings and Processing implementations behind deferred imports", () => {
    const toolbar = read("apps/geolibre-desktop/src/components/layout/TopToolbar.tsx");
    const deferredSettings = read(
      "apps/geolibre-desktop/src/components/layout/DeferredSettingsDialog.tsx",
    );
    const deferredProcessing = read(
      "apps/geolibre-desktop/src/components/layout/toolbar/DeferredProcessingMenu.tsx",
    );

    assert.doesNotMatch(toolbar, /from ["']\.\/SettingsDialog["']/);
    assert.doesNotMatch(toolbar, /from ["']\.\/toolbar\/ProcessingMenu["']/);
    assert.match(deferredSettings, /import\(["']\.\/SettingsDialog["']\)/);
    assert.match(deferredProcessing, /import\(["']\.\/ProcessingMenu["']\)/);

    const entries = [
      "apps/geolibre-desktop/src/components/layout/TopToolbar.tsx",
      "apps/geolibre-desktop/src/hooks/toolbar/useToolbarCommands.ts",
    ];
    const deferredImplementations = [
      "apps/geolibre-desktop/src/components/layout/SettingsDialog.tsx",
      "apps/geolibre-desktop/src/components/layout/toolbar/ProcessingMenu.tsx",
    ];
    for (const entry of entries) {
      for (const implementation of deferredImplementations) {
        assert.equal(
          findStaticImportPath(entry, implementation),
          null,
          `${implementation} is reachable through runtime imports from ${entry}`,
        );
      }
    }
  });

  it("keeps the Browser and Comments dock panels out of the first view", () => {
    // They mount through a portal in RightDockPortals, not a LazyDialogMount.
    const graph = firstViewGraph().map((file) => path.relative(root, file));
    const components = "apps/geolibre-desktop/src/components";
    assert.ok(graph.includes(`${components}/layout/RightDockPortals.tsx`));
    for (const panel of ["panels/BrowserPanel.tsx", "comments/CommentsPanel.tsx"]) {
      assert.ok(existsSync(path.join(root, components, panel)), `${panel} moved`);
      assert.ok(!graph.includes(`${components}/${panel}`), `${panel} is in the first view`);
    }
  });

  it("keeps the raster layer controls of the Style panel out of the first view", () => {
    const graph = firstViewGraph().map((file) => path.relative(root, file));
    const panels = "apps/geolibre-desktop/src/components/panels";
    assert.ok(graph.includes(`${panels}/StylePanel.tsx`));
    for (const file of [
      "style-panel/RasterStylePanel.tsx",
      "style-panel/RasterShaderSection.tsx",
      "RasterSymbologySection.tsx",
    ]) {
      assert.ok(existsSync(path.join(root, panels, file)), `${file} moved`);
      assert.ok(!graph.includes(`${panels}/${file}`), `${file} is in the first view`);
    }
  });

  it("keeps the Story Map editor out of the boot import graph", () => {
    const dialogs = read(
      "apps/geolibre-desktop/src/components/layout/desktop-shell/DesktopShellDialogs.tsx",
    );
    const lazyDialogs = read("apps/geolibre-desktop/src/components/layout/toolbar/LazyDialogs.tsx");
    const implementation = "apps/geolibre-desktop/src/components/storymap/StoryMapPanel.tsx";

    assert.doesNotMatch(dialogs, /from ["']\.\.\/\.\.\/storymap\/StoryMapPanel["']/);
    assert.match(lazyDialogs, /import\(["']\.\.\/\.\.\/storymap\/StoryMapPanel["']\)/);
    for (const entry of [
      "apps/geolibre-desktop/src/App.tsx",
      "apps/geolibre-desktop/src/components/layout/DesktopShell.tsx",
    ]) {
      assert.equal(
        findStaticImportPath(entry, implementation),
        null,
        `${implementation} is reachable through runtime imports from ${entry}`,
      );
    }
  });

  for (const { implementation, host, component, wrapper } of [
    {
      implementation: "layout/AlongTrackProfileWindow.tsx",
      host: "layout/DesktopShell.tsx",
      component: "AlongTrackProfileWindow",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "layout/BasemapExtractPanel.tsx",
      host: "layout/DesktopShell.tsx",
      component: "BasemapExtractPanel",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "layout/CogoTracePanel.tsx",
      host: "layout/DesktopShell.tsx",
      component: "CogoTracePanel",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "navigation/NavigationPanel.tsx",
      host: "layout/DesktopShell.tsx",
      component: "NavigationPanel",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "layout/CollaborateDialog.tsx",
      host: "layout/DesktopShell.tsx",
      component: "CollaborateDialog",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "layout/DiagnosticsDialog.tsx",
      host: "layout/desktop-shell/DesktopShellDialogs.tsx",
      component: "DiagnosticsDialog",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "layout/EditOutboxDialog.tsx",
      host: "layout/EditOutboxStatus.tsx",
      component: "EditOutboxDialog",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "layout/LineOfSightPanel.tsx",
      host: "layout/DesktopShell.tsx",
      component: "LineOfSightPanel",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "legend/MapLegendPanel.tsx",
      host: "layout/DesktopShell.tsx",
      component: "MapLegendPanel",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "layout/NetcdfCubeWindow.tsx",
      host: "layout/DesktopShell.tsx",
      component: "NetcdfCubeWindow",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "layout/OfflineDataPackagePanel.tsx",
      host: "layout/DesktopShell.tsx",
      component: "OfflineDataPackagePanel",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "layout/ProjectHistoryDialog.tsx",
      host: "layout/desktop-shell/DesktopShellDialogs.tsx",
      component: "ProjectHistoryDialog",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "layout/PixelTimeSeriesControl.tsx",
      host: "layout/DesktopShell.tsx",
      component: "PixelTimeSeriesControl",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "layout/RasterSubsetPanel.tsx",
      host: "layout/DesktopShell.tsx",
      component: "RasterSubsetPanel",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "layout/StatusReadoutEditor.tsx",
      host: "layout/StatusBar.tsx",
      component: "StatusReadoutEditor",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "layout/StreamingLayers.tsx",
      host: "layout/DesktopShell.tsx",
      component: "StreamingLayers",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "panels/AttributeTable.tsx",
      host: "layout/BottomPanels.tsx",
      component: "AttributeTable",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "panels/BasemapPickerDialog.tsx",
      host: "panels/LayerPanel.tsx",
      component: "BasemapPickerDialog",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "panels/PasteStyleDialog.tsx",
      host: "panels/LayerPanel.tsx",
      component: "PasteStyleDialog",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "panels/PasteStyleDialog.tsx",
      host: "panels/style-panel/VectorStylePanel.tsx",
      component: "PasteStyleDialog",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "panels/RasterAttributeTable.tsx",
      host: "layout/BottomPanels.tsx",
      component: "RasterAttributeTable",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "panels/layer-panel/WarehousePushdownDialog.tsx",
      host: "panels/LayerPanel.tsx",
      component: "WarehousePushdownDialog",
      wrapper: "LazyDialogMount",
    },
    {
      implementation: "storymap/StoryMapPresenter.tsx",
      host: "layout/desktop-shell/DesktopShellDialogs.tsx",
      component: "StoryMapPresenter",
      wrapper: "MountWhenOpened",
    },
  ]) {
    it(`loads ${implementation} only when ${host} opens it`, () => {
      const file = path.join(root, "apps/geolibre-desktop/src/components", implementation);
      assert.ok(existsSync(file));
      assert.equal(firstViewGraph().includes(file), false);
      const hostSource = read(`apps/geolibre-desktop/src/components/${host}`);
      assert.match(
        hostSource,
        new RegExp(
          `<${wrapper}\\b(?:(?!<\\/?${wrapper}\\b)[\\s\\S])*?<${component}\\b(?:(?!<\\/?${wrapper}\\b)[\\s\\S])*?<\\/${wrapper}>`,
        ),
        `${host} must wrap <${component}> in <${wrapper}> so its chunk stays off first view`,
      );
    });
  }

  it("loads raster conversion only from a raster conversion callback", () => {
    const handlers = read("apps/geolibre-desktop/src/hooks/desktop-shell/useRasterFileHandlers.ts");
    assert.doesNotMatch(handlers, /from ["']@geolibre\/processing["']/);
    assert.match(handlers, /await import\(["']@geolibre\/processing["']\)/);
  });

  it("keeps the Mapbox, ArcGIS and Cesium engines out of the first-view static import graph", () => {
    const graph = new Set(firstViewGraph());
    const engines = [
      "mapbox-engine",
      "arcgis-engine",
      "arcgis-engine-base",
      "cesium-engine",
      "cesium-layer-sync",
      "cesium-control-host",
      "cesium-deck-viz",
    ].map((engine) => `packages/map/src/${engine}.ts`);
    for (const engine of engines) assert.ok(existsSync(path.join(root, engine)), engine);
    assert.deepEqual(
      engines.filter((engine) => graph.has(path.join(root, engine))),
      [],
    );
    assert.ok(graph.has(path.join(root, "packages/map/src/map-controller.ts")));
  });

  for (const library of [
    "h3-js",
    "geotiff",
    "maplibre-gl-time-slider",
    "@cesium/engine",
    "@strands-agents/sdk",
    "fast-xml-parser",
    "zod",
  ]) {
    it(`keeps ${library} out of the first-view static import graph`, () => {
      const importers = firstViewGraph().filter((file) => packageImports(file).includes(library));
      assert.deepEqual(
        importers.map((file) => path.relative(root, file)),
        [],
      );
    });
  }

  it("keeps the processing tool catalog out of the first-view static import graph", () => {
    const catalog = path.join(root, "apps/geolibre-desktop/src/lib/whitebox-menu-catalog.ts");
    assert.ok(existsSync(catalog));
    assert.equal(firstViewGraph().includes(catalog), false);
  });

  for (const file of [
    "apps/geolibre-desktop/src/lib/edit-sync/register-backends.ts",
    "apps/geolibre-desktop/src/lib/scripting/set-control-visible.ts",
    "apps/geolibre-desktop/src/lib/lightweight-html-project.ts",
    "apps/geolibre-desktop/src/lib/streaming-runtime.ts",
  ]) {
    it(`keeps ${file} out of the first-view static import graph`, () => {
      const module = path.join(root, file);
      assert.ok(existsSync(module));
      assert.equal(firstViewGraph().includes(module), false);
    });
  }

  it("keeps the QGIS and ArcGIS project importers out of the first-view static import graph", () => {
    const graph = firstViewGraph();
    for (const name of [
      "qgis-project-import",
      "arcgis-project-import",
      "arcgis-workspace-repair",
    ]) {
      const importer = path.join(root, `apps/geolibre-desktop/src/lib/${name}.ts`);
      assert.ok(existsSync(importer));
      assert.equal(graph.includes(importer), false, name);
    }
  });

  it("loads the viewshed code only when the map context menu runs it", () => {
    const menu = "apps/geolibre-desktop/src/components/layout/MapContextMenu.tsx";
    const graph = firstViewGraph().map((file) => path.relative(root, file));
    assert.ok(graph.includes(menu));
    assert.match(read(menu), /import\(["']\.\.\/\.\.\/lib\/run-viewshed["']\)/);
    for (const file of [
      "apps/geolibre-desktop/src/lib/run-viewshed.ts",
      "apps/geolibre-desktop/src/lib/quick-analysis-dem.ts",
      "packages/processing/src/terrain-viewshed.ts",
    ]) {
      assert.ok(existsSync(path.join(root, file)), `${file} moved`);
      assert.ok(!graph.includes(file), `${file} is in the first view`);
    }
  });

  it("keeps the vector control out of the chunk with its error helpers", () => {
    const chunkName = (file: string) => {
      const name = CODE_SPLITTING_GROUPS.map((group) => group.name).find(
        (value) => typeof value === "function",
      );
      assert.ok(name);
      return name(`/repo/node_modules/maplibre-gl-vector/dist/${file}`);
    };
    // The first view imports the helpers, so they can't share a named chunk.
    assert.equal(chunkName("errors.mjs"), null);
    assert.equal(chunkName("errors-CcNBuU6B.js"), null);
    assert.equal(chunkName("index.mjs"), "maplibre-gl-vector");
  });

  it("keeps the processing tool library out of the default shell graph", () => {
    const entry = "apps/geolibre-desktop/src/App.tsx";
    const barrel =
      /(?:^|\n)\s*(?:import|export)\s+([^;]*?)\s+from\s+["']@geolibre\/processing["']/g;
    const sideEffect = /^\s*import\s+["']@geolibre\/processing["']/m;
    const importers = staticImportGraph(entry).filter((file) => {
      const source = readFileSync(file, "utf8");
      return (
        sideEffect.test(source) ||
        [...source.matchAll(barrel)].some((match) => !isTypeOnlyClause(match[1]))
      );
    });
    // One value import of the package root loads every tool. Import what the
    // first view needs from a subpath, such as `@geolibre/processing/parameters`.
    assert.deepEqual(
      importers.map((file) => path.relative(root, file)),
      [],
    );
    for (const implementation of [
      "apps/geolibre-desktop/src/lib/reactive-executor.ts",
      "apps/geolibre-desktop/src/lib/scripting/scriptingApi.ts",
    ]) {
      assert.equal(findStaticImportPath(entry, implementation), null);
    }
  });

  it("keeps Print Layout behind its toolbar-opened deferred import", () => {
    const host = read("apps/geolibre-desktop/src/components/layout/toolbar/ToolbarDialogsHost.tsx");
    const lazyDialogs = read("apps/geolibre-desktop/src/components/layout/toolbar/LazyDialogs.tsx");
    const implementation = "apps/geolibre-desktop/src/components/layout/PrintLayoutDialog.tsx";

    assert.doesNotMatch(host, /from ["']\.\.\/PrintLayoutDialog["']/);
    assert.match(lazyDialogs, /import\(["']\.\.\/PrintLayoutDialog["']\)/);
    // App is the root of the first-view graph the boot budget measures, so a
    // static path from anywhere in the shell would fail here too.
    for (const entry of [
      "apps/geolibre-desktop/src/App.tsx",
      "apps/geolibre-desktop/src/components/layout/toolbar/ToolbarDialogsHost.tsx",
    ]) {
      assert.equal(
        findStaticImportPath(entry, implementation),
        null,
        `${implementation} is reachable through runtime imports from ${entry}`,
      );
    }
    assert.match(
      host,
      /<LazyDialogMount open=\{dialogs\.printLayoutOpen\}>[\s\S]*?key=\{`print-layout-\$\{projectGeneration\}`\}[\s\S]*?<\/LazyDialogMount>/,
    );
  });

  it("keeps alternate renderer hosts out of the default shell graph", () => {
    const shell = read("apps/geolibre-desktop/src/components/layout/DesktopShell.tsx");
    const lazyPanels = read(
      "apps/geolibre-desktop/src/components/layout/desktopShellLazyPanels.ts",
    );
    const entries = [
      "apps/geolibre-desktop/src/components/layout/DesktopShell.tsx",
      "apps/geolibre-desktop/src/components/layout/MapGrid.tsx",
    ];
    for (const renderer of ["Mapbox", "Arcgis", "Cesium"]) {
      assert.doesNotMatch(shell, new RegExp(`from ["']\\./Primary${renderer}Canvas["']`));
      assert.match(lazyPanels, new RegExp(`import\\(["']\\./Primary${renderer}Canvas["']\\)`));
      const implementation = `apps/geolibre-desktop/src/components/layout/Primary${renderer}Canvas.tsx`;
      for (const entry of entries) {
        assert.equal(
          findStaticImportPath(entry, implementation),
          null,
          `${implementation} is reachable through runtime imports from ${entry}`,
        );
      }
    }
  });

  it("loads the plugin WFS layer code only when a plugin adds one", () => {
    const api = "apps/geolibre-desktop/src/lib/app-api.ts";
    const graph = firstViewGraph().map((file) => path.relative(root, file));
    assert.ok(graph.includes(api));
    assert.match(read(api), /import\(["']\.\/plugin-wfs-layer["']\)/);
    // The loader runs in addWfsLayer and nowhere else.
    assert.equal(read(api).match(/loadPluginWfsLayer\(\)/g)?.length, 1);
    assert.match(read(api), /addWfsLayer: async [\s\S]{0,900}?await loadPluginWfsLayer\(\)/);
    for (const file of [
      "apps/geolibre-desktop/src/lib/plugin-wfs-layer.ts",
      "apps/geolibre-desktop/src/components/layout/add-data/apply-service.ts",
    ]) {
      assert.ok(existsSync(path.join(root, file)), `${file} moved`);
      assert.ok(!graph.includes(file), `${file} is in the first view`);
    }
  });

  it("keeps the Sentinel-2 Parquet reader out of the composite protocol", () => {
    // usePlugins registers the protocol at startup, so whatever the composite
    // module imports is in the first view. The reader belongs to the explorer.
    assert.equal(
      findStaticImportPath(
        "packages/plugins/src/plugins/sentinel2-composite.ts",
        "packages/plugins/src/plugins/sentinel2-explorer-data.ts",
      ),
      null,
    );
  });

  it("keeps the buffer code out of the derived geometry module", () => {
    // Every engine's layer sync imports derived-geometry, and the buffer code
    // brings JSTS with it.
    assert.equal(
      findStaticImportPath(
        "packages/map/src/derived-geometry.ts",
        "packages/map/src/ellipsoidal-buffer.ts",
      ),
      null,
    );
  });

  it("loads deck.gl for the LiDAR measure mirror only when both panels are open", () => {
    // The Measure and LiDAR modules import the mirror, and both are in the
    // first view, so a value import here puts deck.gl in every first view.
    const mirror = read("packages/plugins/src/plugins/lidar-measure-mirror.ts");
    const deckImports = [
      ...mirror.matchAll(/(?:^|\n)import\s+([^;]*?)\s+from\s+["']@deck\.gl\/[^"']+["']/g),
    ];
    assert.ok(deckImports.length > 0);
    assert.ok(deckImports.every((match) => isTypeOnlyClause(match[1])));
    assert.doesNotMatch(mirror, /^\s*import\s+["']@deck\.gl\//m);
    assert.match(mirror, /import\(["']@deck\.gl\/layers["']\)/);
  });

  it("leaves only the chunks with the Earth Engine SDK unminified", () => {
    // Our panel module shares the package's name and is in the first view.
    const panel = "/repo/packages/plugins/src/plugins/maplibre-earth-engine.ts";
    assert.equal(holdsEarthEngineSdk([panel], ""), false);
    // main.tsx imports the package's style sheet.
    const modules = "/repo/node_modules/";
    assert.equal(
      holdsEarthEngineSdk([`${modules}maplibre-gl-earth-engine/dist/style.css`], ""),
      false,
    );
    for (const id of [
      "@google/earthengine/build/browser.js",
      "maplibre-gl-earth-engine/dist/index.mjs",
      "maplibre-gl-geoagent/dist/browser-abc.js",
    ]) {
      assert.equal(holdsEarthEngineSdk([panel, modules + id], ""), true, id);
    }
    const winId = "C:\\repo\\node_modules\\@google\\earthengine\\build\\browser.js";
    assert.equal(holdsEarthEngineSdk([panel, winId], ""), true);
    assert.equal(holdsEarthEngineSdk([panel], "Failed to locate function parameters"), true);
  });
});
