import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RecentProjectEntry } from "@geolibre/core";
import {
  augmentArcGISServices,
  augmentConnections,
  augmentFolders,
  buildBrowserTree,
  isRepeatClick,
  buildDirectoryNodes,
  buildFavoriteNodes,
  buildMssqlTableNodes,
  buildPostgisTableNodes,
  filterBrowserTree,
  isArcGISMapServiceEntry,
  flattenVisibleTree,
  MAX_DIRECTORY_ENTRIES,
  type BrowserNode,
  type ConnectionLoad,
  type DirectoryEntry,
} from "../apps/geolibre-desktop/src/lib/browser-tree";
import type {
  ServiceLibraryEntry,
  ServiceLibraryKind,
} from "../apps/geolibre-desktop/src/components/layout/add-data/service-library";

function service(
  id: string,
  name: string,
  kind: ServiceLibraryKind = "xyz",
  extra: Partial<ServiceLibraryEntry> = {},
): ServiceLibraryEntry {
  return {
    id,
    name,
    category: "",
    kind,
    fields: { url: `https://example.com/${id}` },
    ...extra,
  };
}

const RECENT: RecentProjectEntry[] = [
  { path: "/a/one.geolibre.json", name: "One", openedAt: "2026-01-02" },
  { path: "/a/two.geolibre.json", name: "Two", openedAt: "2026-01-01" },
];

/** Finds a node by id anywhere in the tree (depth-first). */
function find(nodes: BrowserNode[], id: string): BrowserNode | undefined {
  for (const node of nodes) {
    if (node.id === id) return node;
    if (node.children) {
      const hit = find(node.children, id);
      if (hit) return hit;
    }
  }
  return undefined;
}

describe("buildBrowserTree", () => {
  it("returns Services then Recent sections", () => {
    const tree = buildBrowserTree({ services: [], recentProjects: [] });
    assert.deepEqual(
      tree.map((n) => n.id),
      ["section:services", "section:recent"],
    );
    assert.equal(tree[0].kind, "section");
    // Empty sections are still present (the panel renders an empty state).
    assert.equal(tree[0].children?.length, 0);
    assert.equal(tree[1].children?.length, 0);
  });

  it("groups services by kind, ordered like the Add Data sources", () => {
    const tree = buildBrowserTree({
      services: [
        service("s1", "A feature layer", "arcgis"),
        service("s2", "A basemap", "xyz"),
        service("s3", "A map service", "wms"),
      ],
      recentProjects: [],
    });
    const services = tree[0];
    // Kind order mirrors Add Data: XYZ, then WMS, ..., then ArcGIS.
    assert.deepEqual(
      services.children?.map((c) => c.label),
      ["XYZ", "WMS", "ArcGIS"],
    );
    assert.deepEqual(
      services.children?.map((c) => c.id),
      ["kind:xyz", "kind:wms", "kind:arcgis"],
    );
    assert.equal(services.count, 3);
    // Each kind group carries the Add Data source its "New connection" action
    // opens.
    assert.equal(find(tree, "kind:wms")?.newConnectionKind, "wms");
    assert.equal(find(tree, "kind:arcgis")?.newConnectionKind, "arcgis");
  });

  it("sorts services within a kind by name", () => {
    const tree = buildBrowserTree({
      services: [service("s1", "Zebra tiles", "xyz"), service("s2", "Alpha tiles", "xyz")],
      recentProjects: [],
    });
    const xyz = find(tree, "kind:xyz");
    assert.deepEqual(
      xyz?.children?.map((c) => c.label),
      ["Alpha tiles", "Zebra tiles"],
    );
    assert.equal(xyz?.count, 2);
  });

  it("carries the service id, kind, and builtin flag onto leaf nodes", () => {
    const tree = buildBrowserTree({
      services: [service("s1", "WMS one", "wms", { builtin: true })],
      recentProjects: [],
    });
    const leaf = find(tree, "service:s1");
    assert.equal(leaf?.kind, "service");
    assert.equal(leaf?.addable, true);
    assert.equal(leaf?.serviceId, "s1");
    assert.equal(leaf?.serviceKind, "wms");
    assert.equal(leaf?.builtin, true);
  });

  it("defaults the section labels to English when none are given", () => {
    const tree = buildBrowserTree({ services: [], recentProjects: [] });
    assert.equal(find(tree, "section:services")?.label, "Services");
    assert.equal(find(tree, "section:recent")?.label, "Recent");
  });

  it("applies translated section labels when provided", () => {
    const tree = buildBrowserTree({
      services: [],
      recentProjects: [],
      sectionLabels: { services: "Servicios", recent: "Recientes", databases: "Bases de datos" },
    });
    assert.equal(find(tree, "section:services")?.label, "Servicios");
    assert.equal(find(tree, "section:recent")?.label, "Recientes");
  });

  it("omits the Databases section unless connections are provided", () => {
    const tree = buildBrowserTree({ services: [], recentProjects: [] });
    assert.equal(find(tree, "section:databases"), undefined);
    assert.deepEqual(
      tree.map((n) => n.id),
      ["section:services", "section:recent"],
    );
  });

  it("adds the PostgreSQL engine group under Databases", () => {
    const tree = buildBrowserTree({
      services: [],
      recentProjects: [],
      databaseConnections: [{ connectionString: "postgres://u@h/db", label: "db @ h" }],
    });
    const db = find(tree, "section:databases");
    assert.equal(db?.kind, "section");
    assert.equal(db?.newConnectionKind, undefined);
    assert.equal(db?.count, 1);
    const postgres = find(tree, "database-engine:postgres");
    assert.equal(postgres?.kind, "category");
    assert.equal(postgres?.label, "PostgreSQL");
    assert.equal(postgres?.newConnectionKind, "postgres");
    assert.equal(postgres?.count, 1);
    const conn = find(tree, "connection:postgres://u@h/db");
    assert.equal(conn?.kind, "connection");
    assert.equal(conn?.connectionString, "postgres://u@h/db");
    assert.equal(conn?.label, "db @ h");
    // A connection is an expandable group (empty children until introspected),
    // not an addable leaf.
    assert.equal(conn?.addable, false);
    assert.deepEqual(conn?.children, []);
  });

  it("lists recent projects in the given order with their paths", () => {
    const tree = buildBrowserTree({ services: [], recentProjects: RECENT });
    const recent = tree[1];
    assert.deepEqual(
      recent.children?.map((n) => n.label),
      ["One", "Two"],
    );
    const one = find(tree, "recent:/a/one.geolibre.json");
    assert.equal(one?.kind, "recent-project");
    assert.equal(one?.projectPath, "/a/one.geolibre.json");
    assert.equal(one?.addable, true);
  });
});

describe("buildPostgisTableNodes", () => {
  const CONN = "postgresql://u@h/db";

  it("groups tables into schema → table nodes, sorted by name", () => {
    const nodes = buildPostgisTableNodes(CONN, [
      { schema: "public", table: "roads" },
      { schema: "public", table: "buildings" },
      { schema: "census", table: "tracts" },
    ]);
    // Schemas sorted alphabetically.
    assert.deepEqual(
      nodes.map((n) => n.label),
      ["census", "public"],
    );
    assert.equal(nodes[0].kind, "schema");
    assert.equal(nodes[0].id, `schema:${CONN}:census`);
    assert.equal(nodes[0].count, 1);
    // Tables within a schema sorted alphabetically.
    const publicSchema = nodes[1];
    assert.equal(publicSchema.count, 2);
    assert.deepEqual(
      publicSchema.children?.map((c) => c.label),
      ["buildings", "roads"],
    );
  });

  it("carries the connection, schema, and table onto each table node", () => {
    const nodes = buildPostgisTableNodes(CONN, [{ schema: "public", table: "roads" }]);
    const table = nodes[0].children?.[0];
    assert.equal(table?.kind, "table");
    assert.equal(table?.id, `table:${CONN}:public.roads`);
    assert.equal(table?.label, "roads");
    assert.equal(table?.addable, true);
    assert.equal(table?.connectionString, CONN);
    assert.equal(table?.tableSchema, "public");
    assert.equal(table?.tableName, "roads");
  });

  it("returns an empty array for no tables", () => {
    assert.deepEqual(buildPostgisTableNodes(CONN, []), []);
  });
});

describe("buildFavoriteNodes", () => {
  it("rebuilds each favorite kind into its node", () => {
    const nodes = buildFavoriteNodes([
      {
        id: "service:s1",
        kind: "service",
        label: "Basemap",
        serviceId: "s1",
        serviceKind: "xyz",
        builtin: true,
      },
      { id: "folder:/d", kind: "folder", label: "d", path: "/d" },
      { id: "file:/d/a.geojson", kind: "file", label: "a.geojson", path: "/d/a.geojson" },
    ]);
    assert.deepEqual(
      nodes.map((n) => `${n.kind}:${n.addable}`),
      ["service:true", "folder:false", "file:true"],
    );
    // A favorited folder is an expandable group with empty children; the id
    // matches the original so the panel's per-path state is shared.
    assert.deepEqual(nodes[1].children, []);
    assert.equal(nodes[0].serviceId, "s1");
    assert.equal(nodes[0].builtin, true); // built-in badge preserved
    assert.equal(nodes[2].path, "/d/a.geojson");
  });
});

describe("buildBrowserTree — Favorites section", () => {
  it("omits the Favorites section when there are no favorites", () => {
    const tree = buildBrowserTree({ services: [], recentProjects: [] });
    assert.equal(find(tree, "section:favorites"), undefined);
    assert.equal(tree[0].id, "section:services");
  });

  it("leads with a Favorites section when favorites exist", () => {
    const tree = buildBrowserTree({
      services: [],
      recentProjects: [],
      favorites: [{ id: "service:s1", kind: "service", label: "Basemap", serviceId: "s1" }],
    });
    // Favorites is the first section.
    assert.equal(tree[0].id, "section:favorites");
    assert.equal(tree[0].count, 1);
    assert.equal(find(tree, "service:s1")?.label, "Basemap");
  });
});

describe("buildBrowserTree — My Data section", () => {
  it("omits My Data unless the libraryLayers input is provided", () => {
    const tree = buildBrowserTree({ services: [], recentProjects: [] });
    assert.equal(find(tree, "section:my-data"), undefined);
  });

  it("renders an empty My Data section so Import stays reachable", () => {
    const tree = buildBrowserTree({ services: [], recentProjects: [], libraryLayers: [] });
    const myData = find(tree, "section:my-data");
    assert.equal(myData?.kind, "section");
    assert.equal(myData?.libraryImportExport, true);
    assert.equal(myData?.count, 0);
    assert.equal(myData?.children?.length, 0);
  });

  it("lists saved layers in the given order, before Services", () => {
    const tree = buildBrowserTree({
      services: [],
      recentProjects: [],
      libraryLayers: [
        { id: "e2", name: "Newest" },
        { id: "e1", name: "Older" },
      ],
    });
    assert.deepEqual(
      tree.map((n) => n.id),
      ["section:my-data", "section:services", "section:recent"],
    );
    const myData = find(tree, "section:my-data");
    assert.deepEqual(
      myData?.children?.map((c) => c.label),
      ["Newest", "Older"],
    );
    assert.equal(myData?.count, 2);
  });

  it("sits under Favorites when both are present", () => {
    const tree = buildBrowserTree({
      services: [],
      recentProjects: [],
      favorites: [{ id: "service:s1", kind: "service", label: "Basemap", serviceId: "s1" }],
      libraryLayers: [{ id: "e1", name: "Cities" }],
    });
    assert.deepEqual(
      tree.slice(0, 2).map((n) => n.id),
      ["section:favorites", "section:my-data"],
    );
  });

  it("marks each saved layer addable, renamable, and deletable", () => {
    const tree = buildBrowserTree({
      services: [],
      recentProjects: [],
      libraryLayers: [{ id: "e1", name: "Cities" }],
    });
    const leaf = find(tree, "library-layer:e1");
    assert.equal(leaf?.kind, "library-layer");
    assert.equal(leaf?.addable, true);
    assert.equal(leaf?.renamable, true);
    assert.equal(leaf?.deletable, true);
    assert.equal(leaf?.libraryLayerId, "e1");
    // Leaves, not groups: no children array, so the tree offers no chevron.
    assert.equal(leaf?.children, undefined);
    assert.equal(leaf?.needsLocalFile, undefined);
  });

  it("flags an entry that only a filesystem-capable host can re-add", () => {
    const tree = buildBrowserTree({
      services: [],
      recentProjects: [],
      libraryLayers: [{ id: "e1", name: "Huge", needsLocalFile: true }],
    });
    assert.equal(find(tree, "library-layer:e1")?.needsLocalFile, true);
  });

  it("finds a saved layer by search", () => {
    const tree = buildBrowserTree({
      services: [],
      recentProjects: [],
      libraryLayers: [
        { id: "e1", name: "US cities" },
        { id: "e2", name: "Rivers" },
      ],
    });
    const filtered = filterBrowserTree(tree, "cit");
    assert.deepEqual(
      find(filtered, "section:my-data")?.children?.map((c) => c.label),
      ["US cities"],
    );
  });
});

describe("buildBrowserTree — Files section", () => {
  it("omits the Files section unless files input is provided", () => {
    const tree = buildBrowserTree({ services: [], recentProjects: [] });
    assert.equal(find(tree, "section:files"), undefined);
  });

  it("adds a Files section with an Add-folder action and removable pins", () => {
    const tree = buildBrowserTree({
      services: [],
      recentProjects: [],
      files: {
        folders: [
          { path: "/data/gis", label: "gis" },
          { path: "/home/u/maps", label: "maps" },
        ],
      },
    });
    const files = find(tree, "section:files");
    assert.equal(files?.kind, "section");
    assert.equal(files?.addFolderAction, true);
    assert.equal(files?.count, 2);
    // Pinned folders are listed in the given (MRU) order.
    assert.deepEqual(
      files?.children?.map((c) => c.label),
      ["gis", "maps"],
    );
    const pin = find(tree, "folder:/data/gis");
    assert.equal(pin?.kind, "folder");
    assert.equal(pin?.path, "/data/gis");
    assert.equal(pin?.removable, true); // pinned roots can be unpinned
    assert.deepEqual(pin?.children, []); // expandable, lazily filled
  });

  it("renders the Files section with only the Add-folder action when empty", () => {
    const tree = buildBrowserTree({
      services: [],
      recentProjects: [],
      files: { folders: [] },
    });
    const files = find(tree, "section:files");
    assert.equal(files?.addFolderAction, true);
    assert.equal(files?.children?.length, 0);
  });
});

describe("buildDirectoryNodes", () => {
  const entries: DirectoryEntry[] = [
    { name: "roads.geojson", path: "/d/roads.geojson", isDirectory: false },
    { name: "sub", path: "/d/sub", isDirectory: true },
    { name: "notes.txt", path: "/d/notes.txt", isDirectory: false },
    { name: "aaa", path: "/d/aaa", isDirectory: true },
    { name: ".hidden", path: "/d/.hidden", isDirectory: true },
  ];
  const isLoadable = (name: string) => name.endsWith(".geojson");

  it("lists folders first (sorted), then loadable files (sorted)", () => {
    const nodes = buildDirectoryNodes(entries, isLoadable);
    assert.deepEqual(
      nodes.map((n) => `${n.kind}:${n.label}`),
      ["folder:aaa", "folder:sub", "file:roads.geojson"],
    );
  });

  it("drops non-loadable files and hidden dotfiles", () => {
    const nodes = buildDirectoryNodes(entries, isLoadable);
    assert.equal(
      nodes.find((n) => n.label === "notes.txt"),
      undefined,
    );
    assert.equal(
      nodes.find((n) => n.label === ".hidden"),
      undefined,
    );
  });

  it("makes folders expandable groups and files addable leaves", () => {
    const nodes = buildDirectoryNodes(entries, isLoadable);
    const folder = nodes.find((n) => n.kind === "folder");
    assert.deepEqual(folder?.children, []);
    assert.equal(folder?.addable, false);
    const file = nodes.find((n) => n.kind === "file");
    assert.equal(file?.addable, true);
    assert.equal(file?.path, "/d/roads.geojson");
  });
});

describe("augmentFolders", () => {
  const isLoadable = (name: string) => name.endsWith(".geojson");
  const baseTree = () =>
    buildBrowserTree({
      services: [],
      recentProjects: [],
      files: { folders: [{ path: "/d", label: "d" }] },
    });

  it("injects a loading row while a folder is loading", () => {
    const out = augmentFolders(baseTree(), { "/d": { status: "loading" } }, "Loading…", isLoadable);
    const folder = find(out, "folder:/d");
    assert.equal(folder?.children?.length, 1);
    assert.equal(folder?.children?.[0].kind, "info");
    assert.equal(folder?.children?.[0].label, "Loading…");
  });

  it("injects subfolder/file nodes once loaded", () => {
    const out = augmentFolders(
      baseTree(),
      {
        "/d": {
          status: "loaded",
          entries: [
            { name: "sub", path: "/d/sub", isDirectory: true },
            { name: "a.geojson", path: "/d/a.geojson", isDirectory: false },
          ],
        },
      },
      "Loading…",
      isLoadable,
    );
    assert.deepEqual(
      find(out, "folder:/d")?.children?.map((c) => c.label),
      ["sub", "a.geojson"],
    );
  });

  it("injects an error row when a folder fails to load", () => {
    const out = augmentFolders(
      baseTree(),
      { "/d": { status: "error", message: "Permission denied" } },
      "Loading…",
      isLoadable,
    );
    const folder = find(out, "folder:/d");
    assert.equal(folder?.children?.length, 1);
    assert.equal(folder?.children?.[0].kind, "info");
    assert.equal(folder?.children?.[0].label, "Permission denied");
  });

  it("caps a huge folder and appends a truncation row", () => {
    const entries: DirectoryEntry[] = Array.from(
      { length: MAX_DIRECTORY_ENTRIES + 3 },
      (_unused, i) => ({
        name: `f${String(i).padStart(5, "0")}.geojson`,
        path: `/d/f${i}.geojson`,
        isDirectory: false,
      }),
    );
    const out = augmentFolders(
      baseTree(),
      { "/d": { status: "loaded", entries } },
      "Loading…",
      isLoadable,
      (shown, total) => `first ${shown}/${total}`,
    );
    const children = find(out, "folder:/d")?.children ?? [];
    // MAX kept file nodes + one truncation info row.
    assert.equal(children.length, MAX_DIRECTORY_ENTRIES + 1);
    const last = children[children.length - 1];
    assert.equal(last.kind, "info");
    assert.equal(last.label, `first ${MAX_DIRECTORY_ENTRIES}/${entries.length}`);
  });

  it("recurses so an already-expanded subfolder also gets its listing", () => {
    const out = augmentFolders(
      baseTree(),
      {
        "/d": {
          status: "loaded",
          entries: [{ name: "sub", path: "/d/sub", isDirectory: true }],
        },
        "/d/sub": {
          status: "loaded",
          entries: [{ name: "b.geojson", path: "/d/sub/b.geojson", isDirectory: false }],
        },
      },
      "Loading…",
      isLoadable,
    );
    const sub = find(out, "folder:/d/sub");
    assert.equal(sub?.children?.length, 1);
    assert.equal(sub?.children?.[0].label, "b.geojson");
  });
});

describe("augmentConnections", () => {
  const CONN = "postgres://u@h/db";
  const baseTree = () =>
    buildBrowserTree({
      services: [],
      recentProjects: [],
      databaseConnections: [{ connectionString: CONN, label: "db @ h" }],
    });

  function augment(load?: ConnectionLoad): BrowserNode | undefined {
    const loads: Record<string, ConnectionLoad> = load ? { [CONN]: load } : {};
    const out = augmentConnections(baseTree(), loads, "Loading tables…");
    return find(out, `connection:${CONN}`);
  }

  it("leaves an un-introspected connection with empty children", () => {
    assert.deepEqual(augment()?.children, []);
  });

  it("shows a single loading info row while loading", () => {
    const children = augment({ status: "loading" })?.children;
    assert.equal(children?.length, 1);
    assert.equal(children?.[0].kind, "info");
    assert.equal(children?.[0].id, `connection:${CONN}:loading`);
    assert.equal(children?.[0].label, "Loading tables…");
  });

  it("shows the error message in an info row on error", () => {
    const children = augment({ status: "error", message: "boom" })?.children;
    assert.equal(children?.length, 1);
    assert.equal(children?.[0].kind, "info");
    assert.equal(children?.[0].id, `connection:${CONN}:error`);
    assert.equal(children?.[0].label, "boom");
  });

  it("builds schema→table children once loaded", () => {
    const children = augment({
      status: "loaded",
      tables: [
        { schema: "public", table: "roads" },
        { schema: "census", table: "tracts" },
      ],
    })?.children;
    assert.deepEqual(
      children?.map((c) => c.label),
      ["census", "public"],
    );
    assert.equal(find([children![1]], `table:${CONN}:public.roads`)?.kind, "table");
  });

  it("does not mutate the input tree", () => {
    const tree = baseTree();
    augmentConnections(tree, { [CONN]: { status: "loading" } }, "Loading…");
    assert.deepEqual(find(tree, `connection:${CONN}`)?.children, []);
  });
});

describe("SQL Server Browser tree", () => {
  const ID = "profile-123";
  const baseTree = () =>
    buildBrowserTree({
      services: [],
      recentProjects: [],
      mssqlConnections: [{ id: ID, label: "sql.example/db" }],
    });

  it("adds SQL Server under Databases only when its input is supplied", () => {
    const without = buildBrowserTree({ services: [], recentProjects: [] });
    assert.equal(find(without, "section:databases"), undefined);
    assert.equal(find(without, "database-engine:mssql"), undefined);

    const tree = baseTree();
    const section = find(tree, "section:databases");
    assert.equal(section?.kind, "section");
    assert.deepEqual(
      section?.children?.map((node) => node.id),
      ["database-engine:mssql"],
    );
    const group = find(tree, "database-engine:mssql");
    assert.equal(group?.newConnectionKind, "mssql");
    assert.equal(group?.children?.[0].id, `mssql-connection:${ID}`);
    assert.equal(group?.children?.[0].mssqlConnectionId, ID);
  });

  it("keeps an empty PostgreSQL group when both engine inputs are supplied", () => {
    const tree = buildBrowserTree({
      services: [],
      recentProjects: [],
      databaseConnections: [],
      mssqlConnections: [{ id: ID, label: "sql.example/db" }],
    });
    const section = find(tree, "section:databases");
    assert.deepEqual(
      section?.children?.map((node) => node.id),
      ["database-engine:postgres", "database-engine:mssql"],
    );
    const postgres = find(tree, "database-engine:postgres");
    assert.equal(postgres?.count, 0);
    assert.deepEqual(postgres?.children, []);
    assert.equal(section?.count, 1);
  });

  it("filters by engine and keeps table connections at the nested visible depth", () => {
    const tree = buildBrowserTree({
      services: [],
      recentProjects: [],
      databaseConnections: [{ connectionString: "postgres://u@db/postgres", label: "u@db" }],
      mssqlConnections: [{ id: ID, label: "sql.example/db" }],
    });
    const filtered = filterBrowserTree(tree, "sql.example");
    const databases = find(filtered, "section:databases");
    assert.deepEqual(
      databases?.children?.map((node) => node.id),
      ["database-engine:mssql"],
    );
    assert.equal(find(filtered, "database-engine:postgres"), undefined);
    assert.equal(find(filtered, `mssql-connection:${ID}`)?.kind, "connection");

    const rows = flattenVisibleTree(tree, new Set(["section:databases", "database-engine:mssql"]));
    const connection = rows.find((row) => row.id === `mssql-connection:${ID}`);
    assert.equal(connection?.depth, 2);
    assert.equal(connection?.parentId, "database-engine:mssql");
  });

  it("groups sorted tables under schemas, deduplicating tables with multiple geometry columns", () => {
    const schemas = buildMssqlTableNodes(ID, [
      { schema: "dbo", table: "z_roads" },
      { schema: "gis", table: "parcels" },
      { schema: "dbo", table: "a_roads" },
      { schema: "dbo", table: "z_roads" },
    ]);
    assert.deepEqual(
      schemas.map((schema) => [schema.label, schema.count]),
      [
        ["dbo", 2],
        ["gis", 1],
      ],
    );
    assert.deepEqual(
      schemas[0].children?.map((table) => table.label),
      ["a_roads", "z_roads"],
    );
    const table = schemas[0].children?.[1];
    assert.equal(table?.kind, "table");
    assert.equal(table?.mssqlConnectionId, ID);
    assert.equal(table?.connectionString, undefined);
    assert.equal(table?.tableSchema, "dbo");
    assert.equal(table?.tableName, "z_roads");
  });

  it("injects SQL Server loading, error, and loaded states without mutating the source tree", () => {
    const tree = baseTree();
    const loading = augmentConnections(
      tree,
      { [`mssql:${ID}`]: { status: "loading" } },
      "Loading tables…",
    );
    assert.equal(find(loading, `mssql-connection:${ID}:loading`)?.label, "Loading tables…");

    const error = augmentConnections(
      tree,
      { [`mssql:${ID}`]: { status: "error", message: "offline" } },
      "",
    );
    assert.equal(find(error, `mssql-connection:${ID}:error`)?.label, "offline");

    const loaded = augmentConnections(
      tree,
      { [`mssql:${ID}`]: { status: "loaded", tables: [{ schema: "dbo", table: "roads" }] } },
      "",
    );
    assert.equal(find(loaded, `mssql-table:${ID}:dbo.roads`)?.kind, "table");
    assert.deepEqual(find(tree, `mssql-connection:${ID}`)?.children, []);
  });

  it("does not apply a PostGIS load keyed by the bare profile id", () => {
    const loaded = augmentConnections(
      baseTree(),
      { [ID]: { status: "loaded", tables: [{ schema: "dbo", table: "roads" }] } },
      "",
    );
    assert.deepEqual(find(loaded, `mssql-connection:${ID}`)?.children, []);
  });
});

describe("flattenVisibleTree", () => {
  const tree = buildBrowserTree({
    services: [service("s1", "OSM", "xyz"), service("s2", "States", "wms")],
    recentProjects: RECENT,
  });

  it("descends only into expanded groups, in top-to-bottom order", () => {
    // Expand Services and the XYZ kind group, but not Recent or WMS.
    const expanded = new Set(["section:services", "kind:xyz"]);
    const rows = flattenVisibleTree(tree, expanded);
    assert.deepEqual(
      rows.map((r) => r.id),
      [
        "section:services",
        "kind:xyz",
        "service:s1", // XYZ expanded → its service shows
        "kind:wms", // WMS collapsed → its service hidden
        "section:recent", // Recent collapsed → its projects hidden
      ],
    );
  });

  it("reports depth, group/expanded state, kind, and parentId", () => {
    const rows = flattenVisibleTree(tree, new Set(["section:services"]));
    const services = rows.find((r) => r.id === "section:services")!;
    assert.equal(services.depth, 0);
    assert.equal(services.kind, "section");
    assert.equal(services.isGroup, true);
    assert.equal(services.isExpanded, true);
    assert.equal(services.parentId, null);
    const xyz = rows.find((r) => r.id === "kind:xyz")!;
    assert.equal(xyz.depth, 1);
    assert.equal(xyz.isExpanded, false); // group, but not in the expanded set
    assert.equal(xyz.parentId, "section:services");
  });

  it("returns only the top-level sections when nothing is expanded", () => {
    const rows = flattenVisibleTree(tree, new Set());
    assert.deepEqual(
      rows.map((r) => r.id),
      ["section:services", "section:recent"],
    );
  });
});

describe("filterBrowserTree", () => {
  const tree = buildBrowserTree({
    services: [service("s1", "Landsat imagery", "xyz"), service("s2", "US States", "wms")],
    recentProjects: RECENT,
  });

  it("returns the tree unchanged for an empty query", () => {
    const out = filterBrowserTree(tree, "   ");
    assert.deepEqual(
      out.map((n) => n.id),
      tree.map((n) => n.id),
    );
  });

  it("keeps only branches with a matching leaf and prunes the rest", () => {
    const out = filterBrowserTree(tree, "landsat");
    // Recent section has no match → dropped entirely.
    assert.deepEqual(
      out.map((n) => n.id),
      ["section:services"],
    );
    // Only the XYZ kind (with Landsat) survives under Services.
    assert.deepEqual(
      out[0].children?.map((c) => c.id),
      ["kind:xyz"],
    );
    assert.equal(find(out, "service:s1")?.label, "Landsat imagery");
    assert.equal(find(out, "service:s2"), undefined);
  });

  it("matches a recent project by name", () => {
    const out = filterBrowserTree(tree, "two");
    assert.deepEqual(
      out.map((n) => n.id),
      ["section:recent"],
    );
    assert.equal(out[0].children?.length, 1);
    assert.equal(out[0].children?.[0].label, "Two");
  });

  it("matches a kind group by its header label", () => {
    const out = filterBrowserTree(tree, "wms");
    // "WMS" group label matches, so its child is retained.
    const wms = find(out, "kind:wms");
    assert.equal(wms?.children?.length, 1);
    assert.equal(wms?.children?.[0].label, "US States");
  });

  it("counts total matching leaves, not surviving subgroups, on a section", () => {
    // Two services of one kind, so a match on the kind label keeps both leaves
    // but leaves the section with a single surviving child.
    const twoWms = buildBrowserTree({
      services: [service("a", "Aerial", "wms"), service("b", "Satellite", "wms")],
      recentProjects: [],
    });
    const out = filterBrowserTree(twoWms, "wms");
    // The Services badge must report 2 (both visible leaves), not 1 (one
    // surviving kind group).
    assert.equal(find(out, "section:services")?.count, 2);
    assert.equal(find(out, "kind:wms")?.count, 2);
  });

  it("does not mutate the input tree", () => {
    const before = tree[0].children?.length;
    filterBrowserTree(tree, "landsat");
    assert.equal(tree[0].children?.length, before);
  });
});

describe("ArcGIS MapServer sublayers (GeoLibre#2780)", () => {
  const MAP_SERVICE = service("storm", "Stormwater", "arcgis", {
    fields: {
      layerType: "map-service",
      sourceType: "url",
      url: "https://example.com/arcgis/rest/services/Stormwater/MapServer",
    },
  });
  const FEATURE_SERVICE = service("cities", "Cities", "arcgis", {
    fields: { layerType: "feature", sourceType: "url", url: "https://example.com/FeatureServer/0" },
  });
  const PORTAL_MAP_SERVICE = service("portal", "Portal map", "arcgis", {
    fields: { layerType: "map-service", sourceType: "portal-item", itemId: "abc" },
  });
  const LABELS = { loading: "Loading sublayers…", allLayers: "All layers" };

  function arcgisServices(tree: BrowserNode[]): BrowserNode[] {
    const services = tree.find((node) => node.id === "section:services");
    return services?.children?.find((node) => node.id === "kind:arcgis")?.children ?? [];
  }

  it("only treats URL-addressed map services as expandable", () => {
    assert.equal(isArcGISMapServiceEntry(MAP_SERVICE), true);
    assert.equal(isArcGISMapServiceEntry(FEATURE_SERVICE), false);
    assert.equal(isArcGISMapServiceEntry(PORTAL_MAP_SERVICE), false);
    assert.equal(isArcGISMapServiceEntry(service("x", "XYZ")), false);
  });

  it("renders a map service as an expandable group and other services as leaves", () => {
    const tree = buildBrowserTree({
      services: [MAP_SERVICE, FEATURE_SERVICE, PORTAL_MAP_SERVICE],
      recentProjects: [],
    });
    const byId = new Map(arcgisServices(tree).map((node) => [node.serviceId, node]));
    assert.deepEqual(byId.get("storm")?.children, []);
    assert.equal(byId.get("cities")?.children, undefined);
    assert.equal(byId.get("portal")?.children, undefined);
  });

  it("makes a favorited map service expandable too", () => {
    const tree = buildBrowserTree({
      services: [MAP_SERVICE],
      recentProjects: [],
      favorites: [
        {
          id: "service:storm",
          kind: "service",
          label: "Stormwater",
          serviceId: "storm",
          serviceKind: "arcgis",
        },
      ],
    });
    const favorite = tree.find((node) => node.id === "section:favorites")?.children?.[0];
    assert.deepEqual(favorite?.children, []);
  });

  it("fills a loaded service with All layers and the service's layer tree", () => {
    const tree = buildBrowserTree({ services: [MAP_SERVICE], recentProjects: [] });
    const augmented = augmentArcGISServices(
      tree,
      {
        storm: {
          status: "loaded",
          sublayers: [
            // A group wrapping a same-named leaf plus its label layer, the
            // shape real utility services use.
            { id: 0, name: "Storm Inlet", subLayerIds: [1, 2] },
            { id: 1, name: "Storm Inlet", subLayerIds: null },
            // Hidden by default, so the group's All layers row leaves it out.
            { id: 2, name: "Storm Inlet Label", defaultVisibility: false },
            { id: 3, name: "Storm Main" },
          ],
        },
      },
      LABELS,
    );
    const children = arcgisServices(augmented)[0].children ?? [];
    const summary = (node: BrowserNode): unknown => [
      node.label,
      node.arcgisSublayerId,
      node.addable,
      ...(node.arcgisLayerName ? [node.arcgisLayerName, node.arcgisSublayers] : []),
      ...(node.children ? [node.children.map(summary)] : []),
    ];
    assert.deepEqual(children.map(summary), [
      ["All layers", undefined, true],
      [
        // The group row only expands; its "All layers" row is what adds it.
        "Storm Inlet",
        undefined,
        false,
        [
          // Adds the whole group, under the group's name.
          ["All layers", 0, true, "Storm Inlet", "1"],
          ["Storm Inlet", 1, true],
          ["Storm Inlet Label", 2, true],
        ],
      ],
      ["Storm Main", 3, true],
    ]);
    const all = (nodes: BrowserNode[]): BrowserNode[] =>
      nodes.flatMap((node) => [node, ...all(node.children ?? [])]);
    const flat = all(children);
    assert.ok(flat.every((node) => node.kind === "arcgis-sublayer" && node.serviceId === "storm"));
    assert.equal(new Set(flat.map((node) => node.id)).size, flat.length);
  });

  it("draws every leaf of a group when none is visible by default", () => {
    const tree = buildBrowserTree({ services: [MAP_SERVICE], recentProjects: [] });
    const augmented = augmentArcGISServices(
      tree,
      {
        storm: {
          status: "loaded",
          sublayers: [
            { id: 0, name: "Basins", defaultVisibility: false, subLayerIds: [1, 2] },
            { id: 1, name: "Basin", defaultVisibility: false },
            { id: 2, name: "Basin Label", defaultVisibility: false },
          ],
        },
      },
      LABELS,
    );
    const group = arcgisServices(augmented)[0].children?.[1];
    assert.equal(group?.children?.[0].arcgisSublayers, "1,2");
  });

  it("survives a group that lists itself as a descendant", () => {
    const tree = buildBrowserTree({ services: [MAP_SERVICE], recentProjects: [] });
    const augmented = augmentArcGISServices(
      tree,
      {
        storm: {
          status: "loaded",
          sublayers: [
            { id: 0, name: "Root", subLayerIds: [1] },
            { id: 1, name: "Loop", subLayerIds: [0] },
          ],
        },
      },
      LABELS,
    );
    // Both ids are someone's child, so neither is a root: no infinite recursion.
    assert.deepEqual(
      arcgisServices(augmented)[0].children?.map((child) => child.label),
      ["All layers"],
    );
  });

  it("shows loading and error status rows", () => {
    const tree = buildBrowserTree({ services: [MAP_SERVICE], recentProjects: [] });
    const loading = augmentArcGISServices(tree, { storm: { status: "loading" } }, LABELS);
    assert.deepEqual(
      arcgisServices(loading)[0].children?.map((child) => [child.kind, child.label]),
      [["info", "Loading sublayers…"]],
    );
    const failed = augmentArcGISServices(
      tree,
      { storm: { status: "error", message: "Boom" } },
      LABELS,
    );
    assert.deepEqual(
      arcgisServices(failed)[0].children?.map((child) => [child.kind, child.label]),
      [["info", "Boom"]],
    );
    // An unexpanded service keeps its empty child list.
    assert.deepEqual(arcgisServices(augmentArcGISServices(tree, {}, LABELS))[0].children, []);
  });
});

describe("isRepeatClick", () => {
  it("ignores the repeat clicks of a double-click on the row it just activated", () => {
    assert.equal(isRepeatClick(2, 200), true);
    assert.equal(isRepeatClick(3, 400), true);
  });

  it("activates on a single or keyboard click, or a counted click on another row", () => {
    assert.equal(isRepeatClick(0, 100), false);
    assert.equal(isRepeatClick(1, 100), false);
    // This row was never (or long ago) activated: the count came from a neighbour.
    assert.equal(isRepeatClick(2, Number.POSITIVE_INFINITY), false);
    assert.equal(isRepeatClick(2, 5000), false);
  });
});

describe("deployment Layer Library section in Browser tree (#4242)", () => {
  it("omits Shared layers when idle and empty", () => {
    const tree = buildBrowserTree({
      services: [],
      recentProjects: [],
      libraryLayers: [],
      deploymentLibraryLayers: [],
      deploymentLibraryStatus: "idle",
    });
    assert.equal(
      tree.some((node) => node.id === "section:shared-layers"),
      false,
    );
  });

  it("renders read-only deployment entries next to My Data without rename/delete/import-export", () => {
    const tree = buildBrowserTree({
      services: [],
      recentProjects: [],
      deploymentLibraryLayers: [
        {
          id: "deployment:protected-areas",
          name: "Protected areas",
          description: "Nationally designated protected areas.",
        },
      ],
      deploymentLibraryStatus: "loaded",
      libraryLayers: [{ id: "user-1", name: "My points" }],
    });
    const sharedIdx = tree.findIndex((node) => node.id === "section:shared-layers");
    const myDataIdx = tree.findIndex((node) => node.id === "section:my-data");
    assert.ok(sharedIdx >= 0);
    assert.equal(myDataIdx, sharedIdx + 1);

    const shared = tree[sharedIdx];
    assert.equal(shared.libraryImportExport, undefined);
    assert.equal(shared.count, 1);
    const entry = shared.children?.[0];
    assert.equal(entry?.kind, "library-layer");
    assert.equal(entry?.libraryLayerId, "deployment:protected-areas");
    assert.equal(entry?.deployment, true);
    assert.equal(entry?.renamable, undefined);
    assert.equal(entry?.deletable, undefined);
    assert.equal(entry?.description, "Nationally designated protected areas.");
  });

  it("shows loading and error info rows for the deployment Layer Library", () => {
    const loadingTree = buildBrowserTree({
      services: [],
      recentProjects: [],
      deploymentLibraryLayers: [],
      deploymentLibraryStatus: "loading",
    });
    const loadingSection = loadingTree.find((n) => n.id === "section:shared-layers");
    assert.equal(loadingSection?.children?.[0]?.kind, "info");
    assert.match(loadingSection?.children?.[0]?.label ?? "", /Loading/);

    const errorTree = buildBrowserTree({
      services: [],
      recentProjects: [],
      deploymentLibraryLayers: [],
      deploymentLibraryStatus: "error",
    });
    const errorSection = errorTree.find((n) => n.id === "section:shared-layers");
    assert.equal(errorSection?.children?.[0]?.kind, "info");
    assert.match(errorSection?.children?.[0]?.label ?? "", /Could not load/);
  });
});
