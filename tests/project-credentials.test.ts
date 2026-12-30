import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_LAYER_STYLE,
  DEFAULT_OVERVIEW_MAP_CONFIG,
  PROJECT_CREDENTIAL_FIELDS,
  createEmptyProject,
  redactConfigurationCredentials,
  redactCredentials,
  redactProjectCredentials,
  redactUrlCredentials,
  serializeProject,
  setRegistryPublishableSettings,
  urlTokenParam,
  withoutUrlTokenParams,
  type GeoLibreProject,
} from "@geolibre/core";

/** One plugin's saved settings blob, read as a record (the store types it `unknown`). */
function pluginSetting(project: GeoLibreProject, id: string): Record<string, unknown> | undefined {
  return project.plugins?.settings[id] as Record<string, unknown> | undefined;
}

function credentialProject() {
  const project = createEmptyProject("Credential fixture");
  project.preferences.environmentVariables = [
    { key: "SERVICE_TOKEN", value: "environment-secret", enabled: true },
  ];
  project.preferences.geocoding.apiKeys = { mapbox: "geocoder-secret" };
  project.preferences.geocoding.forwardEndpoint =
    "https://geocode.example.com/search?key=endpoint-secret";
  project.basemapStyleUrl = "https://styles.example.com/map.json?access_token=basemap-secret";
  project.preferences = {
    ...project.preferences,
    map: {
      ...project.preferences.map,
      mapboxStyleUrl: "https://api.mapbox.com/styles/v1/acme/day?access_token=mapbox-style-secret",
    },
  };
  project.layers = [
    {
      id: "auth",
      name: "Authenticated layer",
      type: "3d-tiles",
      source: {
        url: "https://user:password@example.com/tiles?token=url-secret&subscription%2Dkey=encoded-secret&style=day",
        nested: { headers: { Authorization: "Bearer header-secret" } },
      },
      visible: true,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE },
      metadata: {
        endpoint: "https://example.com/data?%58-Amz-Signature=signed-secret&format=json",
        brokerRef: "credential-broker://tiles/auth",
      },
    },
  ];
  project.plugins = {
    manifestUrls: ["https://example.com/plugin.json?api-key=manifest-secret"],
    activePluginIds: ["external"],
    mapControlPositions: {},
    settings: { external: { arbitraryName: "plugin-secret" } },
  };
  return project;
}

describe("project credential redaction", () => {
  it("removes every marked credential while preserving broker references", () => {
    const original = credentialProject();
    const { project, redactedPaths } = redactProjectCredentials(original);
    const serialized = serializeProject(project);

    for (const secret of [
      "environment-secret",
      "geocoder-secret",
      "endpoint-secret",
      "basemap-secret",
      "mapbox-style-secret",
      "password",
      "url-secret",
      "encoded-secret",
      "header-secret",
      "signed-secret",
      "plugin-secret",
      "manifest-secret",
    ]) {
      assert.ok(!serialized.includes(secret), `redacted ${secret}`);
    }
    assert.match(serialized, /credential-broker:\/\/tiles\/auth/);
    assert.match(serialized, /style=day/);
    assert.deepEqual(project.plugins?.settings, {});
    assert.ok(redactedPaths.includes("plugins.settings"));
    assert.equal(redactedPaths.includes("basemapStyleUrl"), true);
    assert.equal(redactedPaths.includes("preferences.map.mapboxStyleUrl"), true);
    assert.equal(
      project.preferences.map.mapboxStyleUrl,
      "https://api.mapbox.com/styles/v1/acme/day",
    );
    assert.equal(redactProjectCredentials(original).redactedCount, 10);
    assert.equal(pluginSetting(original, "external")?.arbitraryName, "plugin-secret");
  });

  it("leaves plain text that only looks URL-shaped alone", () => {
    // A form label ending in "?" has an empty query; rebuilding it used to
    // drop the "?" and report the label as a stripped credential.
    for (const text of ["Position locked?", "Damaged? (yes/no)", "Section #", "a#b", "why?#"]) {
      assert.equal(redactUrlCredentials(text), text);
    }
    assert.equal(
      redactUrlCredentials("https://example.com/tiles?token=secret&layer=a"),
      "https://example.com/tiles?layer=a",
    );
    assert.equal(
      redactUrlCredentials("https://example.com/tiles?token=secret"),
      "https://example.com/tiles",
    );
    assert.equal(
      redactUrlCredentials(
        "https://t0.tianditu.gov.cn/DataServer?T=vec_w&x={x}&y={y}&l={z}&tk=tdt-secret",
      ),
      "https://t0.tianditu.gov.cn/DataServer?T=vec_w&x={x}&y={y}&l={z}",
    );
    const result = redactProjectCredentials({
      ...createEmptyProject("Survey"),
      layers: [
        {
          id: "points",
          name: "Points",
          type: "geojson",
          source: { type: "geojson" },
          visible: true,
          opacity: 1,
          style: DEFAULT_LAYER_STYLE,
          metadata: {
            fieldCollection: true,
            collectionSchema: {
              fields: [{ key: "locked", label: "Position locked?", type: "text" }],
            },
          },
        },
      ],
    });
    // Scoped to the layer: an earlier fixture in this file leaves credentials
    // on the shared default preferences.
    assert.deepEqual(
      result.redactedPaths.filter((path) => path.startsWith("layers")),
      [],
    );
  });

  it("keeps the first-party map controls so an export still renders them", () => {
    const original = credentialProject();
    original.plugins!.settings = {
      external: { arbitraryName: "plugin-secret" },
      "maplibre-gl-components": { legend: { A: "#112233" } },
      "maplibre-gl-swipe": { position: 50 },
      "maplibre-gl-time-slider": {
        startDate: "2024-01-01T00:00:00.000Z",
        interval: 1,
        granularity: "day",
        currentDate: "2024-01-01T00:00:00.000Z",
        speed: 800,
        loop: false,
        sources: [
          {
            type: "mosaic",
            id: "acdom",
            url: "https://example.com/{date:YYYYMMDD}_acdom.json",
          },
        ],
      },
    };
    const { project, redactedPaths } = redactProjectCredentials(original);
    const settings = project.plugins!.settings;

    assert.deepEqual(settings["maplibre-gl-components"], { legend: { A: "#112233" } });
    assert.deepEqual(settings["maplibre-gl-swipe"], { position: 50 });
    assert.deepEqual(settings["maplibre-gl-time-slider"], {
      startDate: "2024-01-01T00:00:00.000Z",
      interval: 1,
      granularity: "day",
      currentDate: "2024-01-01T00:00:00.000Z",
      speed: 800,
      loop: false,
      sources: [
        {
          type: "mosaic",
          id: "acdom",
          url: "https://example.com/{date:YYYYMMDD}_acdom.json",
        },
      ],
    });
    // An unknown plugin's blob is free-form and can hold a key, so it still goes.
    assert.ok(!("external" in settings));
    assert.ok(redactedPaths.includes("plugins.settings"));
  });

  it("drops the components plugin's hand-authored HTML panel", () => {
    const original = credentialProject();
    original.plugins!.settings = {
      "maplibre-gl-components": {
        legend: { A: "#112233" },
        html: { htmls: [{ html: '<img src="https://x/y?api_key=html-secret">' }] },
      },
    };
    const { project } = redactProjectCredentials(original);
    const components = project.plugins!.settings["maplibre-gl-components"];

    assert.deepEqual(components, { legend: { A: "#112233" } });
    assert.ok(!serializeProject(project).includes("html-secret"));
  });

  it("still sweeps a kept plugin blob for credentials", () => {
    const original = credentialProject();
    original.plugins!.settings = { "maplibre-gl-swipe": { position: 50, apiKey: "swipe-secret" } };
    const { project } = redactProjectCredentials(original);

    assert.ok(!serializeProject(project).includes("swipe-secret"));
    assert.equal(pluginSetting(project, "maplibre-gl-swipe")?.position, 50);
  });

  it("reports nothing redacted when only publishable plugin settings are present", () => {
    const original = credentialProject();
    original.plugins!.settings = { "maplibre-gl-swipe": { position: 50 } };
    const { redactedPaths } = redactProjectCredentials(original);
    assert.ok(!redactedPaths.includes("plugins.settings"));
  });

  it("does not count God's Eye View feed toggles as credentials", () => {
    // Regression: the plugin's blob is booleans plus a numeric speed, but it was
    // absent from the allowlist, so every toggle was counted as a credential and
    // the "Strip credentials?" prompt fired on saving any project, blank ones
    // included. The count is what drives that prompt, so assert on it directly.
    const plugins = {
      manifestUrls: [],
      activePluginIds: ["gods-eye-view"],
      mapControlPositions: {},
      settings: {
        "gods-eye-view": { earthquakes: true, satellites: true, cctv: false, speed: 1 },
      },
    };
    // Measured as a delta against the same project without the blob: the count
    // is what the prompt shows, and adding feed toggles must not move it.
    const before = redactProjectCredentials(createEmptyProject("Feed toggles")).redactedCount;
    const original = createEmptyProject("Feed toggles");
    original.plugins = plugins;
    const { project, redactedCount, redactedPaths } = redactProjectCredentials(original);

    assert.equal(redactedCount, before);
    assert.ok(!redactedPaths.includes("plugins.settings"));
    // The toggles survive, so a shared project reopens with the same feeds on.
    assert.deepEqual(project.plugins!.settings["gods-eye-view"], {
      earthquakes: true,
      satellites: true,
      cctv: false,
      speed: 1,
    });
  });

  it("keeps point cloud annotation labels but scrubs a signed source URL", () => {
    // The labels are compressed class edits; dropping them on save would lose
    // the user's annotation. Their source URL is a value, so the sweep still
    // redacts a presigned one.
    const original = createEmptyProject("Labels");
    original.plugins = {
      manifestUrls: [],
      activePluginIds: [],
      mapControlPositions: {},
      settings: {
        "geolibre-point-cloud-annotation": {
          version: 1,
          sources: [
            { url: "https://example.com/a.copc.laz", nodes: { "0-0-0-0": "eJwDAAAAAAE=" } },
            {
              url: "https://bucket.example.com/b.copc.laz?X-Amz-Signature=abc123&sig=zzz",
              nodes: { "1-0-0-0": "eJwDAAAAAAE=" },
            },
          ],
        },
      },
    };
    const { project, redactedPaths } = redactProjectCredentials(original);
    const kept = project.plugins!.settings["geolibre-point-cloud-annotation"] as {
      sources: { url: string; nodes: Record<string, string> }[];
    };
    assert.equal(kept.sources[0].url, "https://example.com/a.copc.laz");
    assert.deepEqual(kept.sources[0].nodes, { "0-0-0-0": "eJwDAAAAAAE=" });
    assert.ok(!kept.sources[1].url.includes("zzz"));
    assert.ok(redactedPaths.length > 0);
  });

  it("provides a stable schema-level credential decision registry", () => {
    assert.deepEqual(PROJECT_CREDENTIAL_FIELDS.preferences, [
      "environmentVariables",
      "geocoding.apiKeys",
    ]);
    assert.ok(PROJECT_CREDENTIAL_FIELDS.layerConfiguration.includes("requestHeaders"));
    assert.deepEqual(PROJECT_CREDENTIAL_FIELDS.pluginState, ["plugins.settings"]);
  });

  it("keeps header values that only reference a variable and drops literal secrets", () => {
    const project = createEmptyProject("Header references");
    project.layers = [
      {
        id: "tiles",
        name: "Tiles",
        type: "3d-tiles",
        source: {
          url: "https://example.com/tileset.json",
          requestHeaders: { Authorization: "Bearer ${T}", "X-Key": "literal-secret" },
        },
        visible: true,
        opacity: 1,
        style: { ...DEFAULT_LAYER_STYLE },
        metadata: {},
      },
    ];
    const result = redactProjectCredentials(project);
    assert.deepEqual(result.project.layers[0].source.requestHeaders, {
      Authorization: "Bearer ${T}",
    });
    assert.equal(serializeProject(result.project).includes("literal-secret"), false);
    assert.deepEqual(
      result.redactedPaths.filter((path) => path.startsWith("layers")),
      ["layers[0].source.requestHeaders"],
    );
  });

  it("is idempotent", () => {
    const once = redactCredentials(credentialProject());
    assert.deepEqual(redactCredentials(once), once);
  });

  it("returns detached inline GeoJSON", () => {
    const original = credentialProject();
    original.layers[0].source = {
      type: "FeatureCollection",
      features: [{ type: "Feature", geometry: null, properties: { name: "original" } }],
    };
    const safe = redactCredentials(original);
    const safeSource = safe.layers[0].source as {
      features: Array<{ properties: { name: string } }>;
    };
    safeSource.features[0].properties.name = "changed";
    assert.equal(
      (
        original.layers[0].source as {
          features: Array<{ properties: { name: string } }>;
        }
      ).features[0].properties.name,
      "original",
    );
  });

  it("removes credential-named configuration fields in every spelling", () => {
    const project = credentialProject();
    project.layers[0].source = {
      sasToken: "sas-secret",
      bearer: "bearer-secret",
      auth: { user: "u", pass: "auth-secret" },
      "subscription-key": "subscription-secret",
      api_key: "underscore-secret",
      pwd: "pwd-secret",
      // Azure SAS positional parameters are credentials only inside a query
      // string; as configuration field names they are ordinary state.
      sr: 4326,
      key: "layer-identifier",
    };

    const { project: safe } = redactProjectCredentials(project);
    const serialized = serializeProject(safe);
    for (const secret of [
      "sas-secret",
      "bearer-secret",
      "auth-secret",
      "subscription-secret",
      "underscore-secret",
      "pwd-secret",
    ]) {
      assert.ok(!serialized.includes(secret), `redacted ${secret}`);
    }
    assert.deepEqual(safe.layers[0].source, { sr: 4326, key: "layer-identifier" });
  });

  it("strips tokens from the resolved ArcGIS vector-tile sources", () => {
    // The ArcGIS plugin persists the SDK's resolved sources on the layer so
    // the Cesium drape can rebuild them; a token-bearing tile URL rides along.
    const project = credentialProject();
    project.layers[0] = {
      ...project.layers[0],
      type: "arcgis",
      source: {
        arcgisSources: {
          parcels: {
            type: "vector",
            tiles: ["https://tiles.example.com/{z}/{x}/{y}.pbf?token=arcgis-secret&f=pbf"],
          },
        },
        arcgisLayers: [
          { id: "parcels-fill", type: "fill", source: "parcels", "source-layer": "parcels" },
        ],
      },
      metadata: { nativeLayerIds: ["parcels-fill"] },
    };

    const { project: safe, redactedPaths } = redactProjectCredentials(project);
    const serialized = serializeProject(safe);
    assert.ok(!serialized.includes("arcgis-secret"));
    const sources = safe.layers[0].source.arcgisSources as {
      parcels: { tiles: string[] };
    };
    assert.deepEqual(sources.parcels.tiles, ["https://tiles.example.com/{z}/{x}/{y}.pbf?f=pbf"]);
    assert.deepEqual(safe.layers[0].source.arcgisLayers, project.layers[0].source.arcgisLayers);
    assert.ok(redactedPaths.includes("layers[0].source.arcgisSources.parcels.tiles[0]"));
  });

  it("sweeps a layer's connection record, not only its source", () => {
    // `lastError` is free-form text from a caught error, so a refresh path that
    // words it with the request URL must not carry the credential out.
    const project = credentialProject();
    project.layers[0].connection = {
      layerId: "auth",
      interval: 300,
      lastSyncedAt: "2026-01-01T00:00:00.000Z",
      lastError: "Failed to fetch https://example.com/tiles?token=connection-secret",
      onFailure: "keep-last",
    };

    const { project: safe, redactedPaths } = redactProjectCredentials(project);
    assert.ok(!serializeProject(safe).includes("connection-secret"));
    assert.equal(safe.layers[0].connection?.lastError, "Failed to fetch https://example.com/tiles");
    assert.equal(safe.layers[0].connection?.interval, 300);
    assert.ok(redactedPaths.includes("layers[0].connection.lastError"));
  });

  it("fingerprints the credential values, not just their paths", () => {
    // The save prompt reuses a remembered Keep only while the fingerprints
    // match, so a different secret at an unchanged path has to change one.
    const original = credentialProject();
    const baseline = redactProjectCredentials(original);
    assert.equal(baseline.redactedFingerprints.length, baseline.redactedPaths.length);
    assert.deepEqual(
      redactProjectCredentials(credentialProject()).redactedFingerprints,
      baseline.redactedFingerprints,
    );
    assert.ok(
      !baseline.redactedFingerprints.some((fingerprint) => fingerprint.includes("header-secret")),
    );

    const rotated = credentialProject();
    (
      rotated.layers[0].source.nested as { headers: { Authorization: string } }
    ).headers.Authorization = "Bearer rotated-secret";
    const after = redactProjectCredentials(rotated);
    assert.deepEqual(after.redactedPaths, baseline.redactedPaths);
    assert.notDeepEqual(after.redactedFingerprints, baseline.redactedFingerprints);
  });

  it("fails closed for a credential it cannot fingerprint", () => {
    // A fingerprint match skips the Keep confirmation, so a value that cannot
    // be serialized is reported rather than hashed into something that could
    // collide with an unrelated one.
    const project = credentialProject();
    assert.equal(redactProjectCredentials(project).hasUnfingerprintableCredential, false);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    project.layers[0].source = { token: circular };
    const result = redactProjectCredentials(project);

    assert.equal(result.hasUnfingerprintableCredential, true);
    assert.ok(result.redactedPaths.includes("layers[0].source.token"));
    assert.ok(!result.redactedFingerprints.some((entry) => entry.startsWith("layers[0].source.")));
    assert.ok(!serializeProject(result.project).includes("self"));
  });

  it("fails closed when configuration exceeds the traversal depth", () => {
    let nested: Record<string, unknown> = { arbitrary: "too-deep-secret" };
    for (let index = 0; index < 12; index += 1) nested = { child: nested };
    const project = credentialProject();
    project.layers[0].source = nested;

    const result = redactProjectCredentials(project);
    assert.ok(!serializeProject(result.project).includes("too-deep-secret"));
    assert.ok(result.redactedPaths.includes(`layers[0].source${".child".repeat(12)}`));
  });
});

describe("registry-declared publishable plugin settings", () => {
  function withState(state: Record<string, unknown>) {
    const project = createEmptyProject("External plugin state");
    project.plugins = {
      manifestUrls: [],
      activePluginIds: ["ext-plugin"],
      mapControlPositions: {},
      settings: { "ext-plugin": state },
    };
    return project;
  }

  it("drops an undeclared external plugin's state", () => {
    setRegistryPublishableSettings([]);
    const { project, redactedPaths } = redactProjectCredentials(withState({ search: "rivers" }));
    assert.ok(redactedPaths.includes("plugins.settings"));
    assert.equal(project.plugins!.settings["ext-plugin"], undefined);
  });

  it("keeps the declared keys and drops the rest", () => {
    setRegistryPublishableSettings([["ext-plugin", ["search"]]]);
    try {
      const { project } = redactProjectCredentials(withState({ search: "rivers", token: "x" }));
      assert.deepEqual(project.plugins!.settings["ext-plugin"], { search: "rivers" });
    } finally {
      setRegistryPublishableSettings([]);
    }
  });

  it("keeps the whole blob when declared null, still sweeping credentials", () => {
    setRegistryPublishableSettings([["ext-plugin", null]]);
    try {
      const { project, redactedPaths } = redactProjectCredentials(
        withState({ search: "rivers", apiKey: "secret" }),
      );
      assert.equal(pluginSetting(project, "ext-plugin")?.search, "rivers");
      assert.ok(!serializeProject(project).includes("secret"));
      assert.ok(redactedPaths.some((path) => path.startsWith("plugins.settings")));
    } finally {
      setRegistryPublishableSettings([]);
    }
  });

  it("cannot widen a built-in plugin's allowlist", () => {
    setRegistryPublishableSettings([["maplibre-gl-components", null]]);
    try {
      const project = createEmptyProject("Built-in");
      project.plugins = {
        manifestUrls: [],
        activePluginIds: [],
        mapControlPositions: {},
        settings: { "maplibre-gl-components": { html: "<b>x</b>", legend: {} } },
      };
      const { project: out } = redactProjectCredentials(project);
      assert.equal(pluginSetting(out, "maplibre-gl-components")?.html, undefined);
    } finally {
      setRegistryPublishableSettings([]);
    }
  });

  it("redacts multiple embedded URLs in SQL strings and sweeps storymap, derivation, and models", () => {
    const sql =
      "SELECT * FROM read_parquet('https://a.example/1.parquet?foo=1') " +
      "JOIN read_parquet('https://b.example/2.parquet?token=SECRET_KEY')";
    const redactedSql = redactUrlCredentials(sql);
    assert.ok(!redactedSql.includes("SECRET_KEY"), redactedSql);
    assert.ok(redactedSql.includes("foo=1"), redactedSql);
    assert.ok(
      redactedSql.includes("JOIN read_parquet('https://b.example/2.parquet')"),
      redactedSql,
    );

    const project = createEmptyProject("Deep Redaction");
    project.layers = [
      {
        id: "l1",
        name: "SQL Layer",
        type: "geojson",
        visible: true,
        opacity: 1,
        source: {},
        style: DEFAULT_LAYER_STYLE,
        metadata: {},
        derivation: {
          kind: "sql-query",
          engine: "duckdb",
          sql,
          autoUpdate: false,
        },
      },
    ];
    project.storymap = {
      title: "Story",
      chapters: [
        {
          id: "c1",
          title: "Ch 1",
          description: "Desc",
          image: "https://cdn.example/img.png?access_token=STORY_SECRET",
          center: [0, 0],
          zoom: 4,
          bearing: 0,
          pitch: 0,
        },
      ],
    } as unknown as GeoLibreProject["storymap"];
    project.models = [
      {
        id: "m1",
        name: "Model",
        steps: [{ id: "s1", toolId: "x", parameters: { apiKey: "MODEL_SECRET" } }],
      },
    ] as unknown as GeoLibreProject["models"];

    const { project: safe } = redactProjectCredentials(project);
    const dumped = JSON.stringify(safe);
    assert.ok(!dumped.includes("SECRET_KEY"));
    assert.ok(!dumped.includes("STORY_SECRET"));
    assert.ok(!dumped.includes("MODEL_SECRET"));
  });

  it("redacts credentials after parentheses in embedded URLs while preserving outer prose parens", () => {
    assert.equal(
      redactUrlCredentials("see https://h.example/a(1).png?token=SECRET"),
      "see https://h.example/a(1).png",
    );
    assert.equal(
      redactUrlCredentials("(see https://h.example/tile.png?token=SECRET)"),
      "(see https://h.example/tile.png)",
    );
    assert.equal(
      redactUrlCredentials("(https://h.example/a(1).png?token=SECRET)"),
      "(https://h.example/a(1).png)",
    );
    assert.equal(redactUrlCredentials("https://h.example/x?token='SECRET'"), "https://h.example/x");
  });

  it("redacts expanded Azure SAS and cloud auth URL parameters", () => {
    const azureUrl =
      "https://acct.blob.core.windows.net/data/file.tif?keep=1&skoid=oid&sktid=tid&skt=2026-01-01&ske=2026-01-02&sks=b&skv=2020-08-04&scid=cid";
    assert.equal(
      redactUrlCredentials(azureUrl),
      "https://acct.blob.core.windows.net/data/file.tif?keep=1",
    );

    const cloudUrl =
      "https://storage.example/obj?awsaccesskeyid=AKIA&googleaccessid=svc&access_key=ak&secret_key=sk&private_key=pk&layer=roads";
    assert.equal(redactUrlCredentials(cloudUrl), "https://storage.example/obj?layer=roads");
  });

  it("redacts credentials and embedded credentialed URLs inside appParameters", () => {
    const project = createEmptyProject("Parameterized App");
    project.appParameters = [
      {
        id: "endpoint",
        label: "Endpoint",
        type: "select",
        value: "https://user:secret-pass@api.example.com/tiles?api_key=param-key&style=day",
        defaultValue: "https://api.example.com/tiles?token=default-tok",
        options: [
          {
            value: "https://api.example.com/tiles?access_token=opt-tok&layer=a",
            label: "Option A",
          },
        ],
      },
    ];
    const { project: safe, redactedPaths, redactedCount } = redactProjectCredentials(project);
    const serialized = serializeProject(safe);
    for (const secret of ["secret-pass", "param-key", "default-tok", "opt-tok"]) {
      assert.ok(!serialized.includes(secret), `redacted ${secret}`);
    }
    assert.match(serialized, /style=day/);
    assert.match(serialized, /layer=a/);
    assert.ok(redactedPaths.some((p) => p.startsWith("appParameters")));
    assert.ok(redactedCount >= 3);
  });

  it("redacts credentials in overviewMap.basemapStyleUrl, layer SVG styles, project.styles, and styleLibrary SVG entries", () => {
    const project = createEmptyProject("Overview and SVG styles");
    project.overviewMap = {
      ...DEFAULT_OVERVIEW_MAP_CONFIG,
      visible: true,
      basemapStyleUrl: "https://user:ov-pass@styles.example.com/minimap.json?api_key=ov-secret&v=1",
    };
    project.layers = [
      {
        id: "svg-layer",
        name: "Styled Points",
        type: "geojson",
        visible: true,
        opacity: 1,
        source: { type: "geojson" },
        style: {
          ...DEFAULT_LAYER_STYLE,
          markerSvg:
            '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://u:mk-pass@cdn.example.com/pin.png?v=1&#38;token=mk-secret&#x26;w=2"/></svg>',
          fillPatternSvg:
            '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url(https://cdn.example.com/pat.png?access_token=fp-secret);stroke:red;"/></svg>',
        },
        metadata: {},
      },
    ];
    project.styles = {
      "svg-layer": {
        ...DEFAULT_LAYER_STYLE,
        markerSvg:
          '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://cdn.example.com/pin.png?token=styles-copy-secret"/></svg>',
      },
      "orphan-style": {
        ...DEFAULT_LAYER_STYLE,
        fillPatternSvg:
          '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://cdn.example.com/orphan.png?v=1&#x26;api_key=orphan-secret"/></svg>',
      },
    };
    project.styleLibrary = [
      {
        id: "sl-1",
        name: "Custom SVG",
        kind: "symbol",
        tags: [],
        updatedAt: "2026-01-01T00:00:00.000Z",
        style: {
          markerSvg:
            '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://cdn.example.com/lib.png?api_key=lib-mk-secret"/></svg>',
          fillPatternSvg:
            '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://u:lib-fp-pass@cdn.example.com/p.png?sig=lib-fp-secret&amp;keep=yes"/></svg>',
        },
      },
    ];

    const { project: safe, redactedPaths } = redactProjectCredentials(project);
    const serialized = serializeProject(safe);
    for (const secret of [
      "ov-pass",
      "ov-secret",
      "mk-pass",
      "mk-secret",
      "fp-secret",
      "styles-copy-secret",
      "orphan-secret",
      "lib-mk-secret",
      "lib-fp-pass",
      "lib-fp-secret",
    ]) {
      assert.ok(!serialized.includes(secret), `redacted ${secret}`);
    }
    assert.equal(safe.overviewMap?.basemapStyleUrl, "https://styles.example.com/minimap.json?v=1");
    assert.ok(
      safe.layers[0].style.markerSvg.includes("https://cdn.example.com/pin.png?v=1&amp;w=2"),
      safe.layers[0].style.markerSvg,
    );
    assert.ok(
      safe.layers[0].style.fillPatternSvg.includes(
        "fill:url(https://cdn.example.com/pat.png);stroke:red;",
      ),
      safe.layers[0].style.fillPatternSvg,
    );
    assert.ok(
      safe.styles?.["orphan-style"]?.fillPatternSvg.includes(
        "https://cdn.example.com/orphan.png?v=1",
      ),
    );
    assert.ok(
      safe.styleLibrary?.[0].style.fillPatternSvg?.includes(
        "https://cdn.example.com/p.png?keep=yes",
      ),
    );
    for (const expectedPath of [
      "overviewMap.basemapStyleUrl",
      "layers[0].style.markerSvg",
      "layers[0].style.fillPatternSvg",
      "styles.svg-layer.markerSvg",
      "styles.orphan-style.fillPatternSvg",
      "styleLibrary[0].style.markerSvg",
      "styleLibrary[0].style.fillPatternSvg",
    ]) {
      assert.ok(
        redactedPaths.includes(expectedPath),
        `expected redactedPaths to include ${expectedPath}, got ${JSON.stringify(redactedPaths)}`,
      );
    }

    // Re-escape XML-special characters (quotes, angle brackets) after decoding
    // numeric entities so redaction cannot break out of an SVG attribute.
    const entityProject = createEmptyProject("SVG entity breakout");
    entityProject.layers = [
      {
        id: "entity-layer",
        name: "Entity",
        type: "geojson",
        visible: true,
        opacity: 1,
        source: { type: "geojson" },
        style: {
          ...DEFAULT_LAYER_STYLE,
          markerSvg:
            '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://u:p@cdn.example.com/a.png&#34;&#60;x&#62;?token=sec"/></svg>',
        },
        metadata: {},
      },
    ];
    const { project: safeEntity } = redactProjectCredentials(entityProject);
    const outSvg = safeEntity.layers[0].style.markerSvg;
    assert.ok(!outSvg.includes("u:p"), outSvg);
    assert.ok(!outSvg.includes("sec"), outSvg);
    assert.ok(
      outSvg.includes('href="https://cdn.example.com/a.png&quot;&lt;x&gt;"'),
      `expected XML-special chars to stay escaped, got: ${outSvg}`,
    );

    // Standalone image URLs in markerSvg must not XML-escape surviving `&`,
    // and XML attribute URLs containing an unencoded `)` must still be redacted.
    const edgeProject = createEmptyProject("SVG URL edges");
    edgeProject.layers = [
      {
        id: "standalone-url",
        name: "Standalone",
        type: "geojson",
        visible: true,
        opacity: 1,
        source: { type: "geojson" },
        style: {
          ...DEFAULT_LAYER_STYLE,
          markerSvg: "https://cdn.example/pin.png?token=TEST&width=32&height=32",
          fillPatternSvg:
            '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://cdn.example/pin).png?token=TEST"/></svg>',
        },
        metadata: {},
      },
    ];
    const { project: safeEdge, redactedPaths: edgePaths } = redactProjectCredentials(edgeProject);
    assert.equal(
      safeEdge.layers[0].style.markerSvg,
      "https://cdn.example/pin.png?width=32&height=32",
    );
    assert.equal(
      safeEdge.layers[0].style.fillPatternSvg,
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://cdn.example/pin).png"/></svg>',
    );
    assert.ok(edgePaths.includes("layers[0].style.markerSvg"));
    assert.ok(edgePaths.includes("layers[0].style.fillPatternSvg"));

    // Entity-encoded CSS quotes, entity-encoded URL schemes, and data:image/svg+xml
    // (both percent-encoded and base64) in markerSvg/fillPatternSvg must be redacted.
    const rawInnerSvg =
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://cdn.example/a?token=DATA_SECRET"/></svg>';
    const encodedProject = createEmptyProject("SVG data URLs and XML entities");
    encodedProject.layers = [
      {
        id: "enc-1",
        name: "Entities",
        type: "geojson",
        visible: true,
        opacity: 1,
        source: { type: "geojson" },
        style: {
          ...DEFAULT_LAYER_STYLE,
          markerSvg:
            '<svg xmlns="http://www.w3.org/2000/svg">' +
            '<rect style="fill:url(&quot;https://cdn.example/a?v=1&quot;);stroke:url(&quot;https://cdn.example/b?token=QUOTE_SECRET&quot;);"/>' +
            '<image href="https:&#47;&#47;cdn.example/c?api_key=SCHEME_SECRET"/>' +
            "</svg>",
          fillPatternSvg: `data:image/svg+xml,${encodeURIComponent(rawInnerSvg)}`,
        },
        metadata: {},
      },
      {
        id: "enc-2",
        name: "Base64 SVG",
        type: "geojson",
        visible: true,
        opacity: 1,
        source: { type: "geojson" },
        style: {
          ...DEFAULT_LAYER_STYLE,
          markerSvg: `data:image/svg+xml;base64,${Buffer.from(rawInnerSvg, "utf8").toString("base64")}`,
        },
        metadata: {},
      },
    ];
    const { project: safeEnc, redactedPaths: encPaths } = redactProjectCredentials(encodedProject);
    const encSerialized = serializeProject(safeEnc);
    assert.ok(!encSerialized.includes("QUOTE_SECRET"));
    assert.ok(!encSerialized.includes("SCHEME_SECRET"));
    assert.ok(!encSerialized.includes("DATA_SECRET"));
    assert.ok(
      safeEnc.layers[0].style.markerSvg.includes(
        "fill:url(&quot;https://cdn.example/a?v=1&quot;);stroke:url(&quot;https://cdn.example/b&quot;);",
      ),
      safeEnc.layers[0].style.markerSvg,
    );
    const pctPayload = decodeURIComponent(
      safeEnc.layers[0].style.fillPatternSvg.slice("data:image/svg+xml,".length),
    );
    assert.ok(!pctPayload.includes("DATA_SECRET"), pctPayload);
    const b64Payload = Buffer.from(
      safeEnc.layers[1].style.markerSvg.slice("data:image/svg+xml;base64,".length),
      "base64",
    ).toString("utf8");
    assert.ok(!b64Payload.includes("DATA_SECRET"), b64Payload);
    assert.ok(encPaths.includes("layers[0].style.markerSvg"));
    assert.ok(encPaths.includes("layers[0].style.fillPatternSvg"));
    assert.ok(encPaths.includes("layers[1].style.markerSvg"));

    // Text nodes, stray quotes in comments/text, nested SVG data URLs, mixed
    // CDATA + entity text, percent-encoded base64, and stray `%` in data URLs.
    const nestedRawSvg =
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://u:p@cdn.example/nested.png?token=NESTED_SECRET"/></svg>';
    const nestedB64 = Buffer.from(nestedRawSvg, "utf8").toString("base64");
    const percentEncodedB64 = encodeURIComponent(nestedB64);
    const complexProject = createEmptyProject("Complex SVG");
    complexProject.layers = [
      {
        id: "text-and-comments",
        name: "TextAndComments",
        type: "geojson",
        visible: true,
        opacity: 1,
        source: { type: "geojson" },
        style: {
          ...DEFAULT_LAYER_STYLE,
          markerSvg:
            '<svg xmlns="http://www.w3.org/2000/svg">' +
            "<metadata>https://cdn.example/a?token=META_SECRET</metadata>" +
            '<!-- href=" -->' +
            '<text>href="</text>' +
            '<image href="https://cdn.example/b?token=ATTR_SECRET"/>' +
            "<style><![CDATA[.a{fill:none}]]>.b{fill:url(https:&#47;&#47;cdn.example/c?token=MIXED_SECRET)}</style>" +
            "</svg>",
          fillPatternSvg: `<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/svg+xml;base64,${nestedB64}"/><image href="data:image/svg+xml,${encodeURIComponent(nestedRawSvg)}"/></svg>`,
        },
        metadata: {},
      },
      {
        id: "encoded-data-urls",
        name: "EncodedDataUrls",
        type: "geojson",
        visible: true,
        opacity: 1,
        source: { type: "geojson" },
        style: {
          ...DEFAULT_LAYER_STYLE,
          markerSvg: `data:image/svg+xml;base64,${percentEncodedB64}`,
          fillPatternSvg:
            'data:image/svg+xml,<svg width="100%" fill="%23fff"><image href="https%3A%2F%2Fcdn.example%2Fa%3Ftoken%3DPCT_SECRET"/></svg>',
        },
        metadata: {},
      },
      {
        id: "large-clean-svg",
        name: "LargeCleanSvg",
        type: "geojson",
        visible: true,
        opacity: 1,
        source: { type: "geojson" },
        style: {
          ...DEFAULT_LAYER_STYLE,
          markerSvg: `<svg><text>${"A".repeat(32_000)}</text><desc>${"a.".repeat(10_000)}</desc></svg>`,
        },
        metadata: {},
      },
    ];
    const t0 = performance.now();
    const { project: safeComplex, redactedPaths: complexPaths } =
      redactProjectCredentials(complexProject);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 500, `expected linear-time SVG scan, took ${elapsedMs.toFixed(1)}ms`);

    const textOut = safeComplex.layers[0].style.markerSvg;
    assert.ok(!textOut.includes("META_SECRET"), textOut);
    assert.ok(!textOut.includes("ATTR_SECRET"), textOut);
    assert.ok(!textOut.includes("MIXED_SECRET"), textOut);
    assert.ok(textOut.includes("<metadata>https://cdn.example/a</metadata>"), textOut);
    assert.ok(textOut.includes('href="https://cdn.example/b"'), textOut);
    assert.ok(textOut.includes("fill:url(https://cdn.example/c)"), textOut);

    const nestedOut = safeComplex.layers[0].style.fillPatternSvg;
    assert.ok(!nestedOut.includes(nestedB64), nestedOut);
    assert.ok(!nestedOut.includes("NESTED_SECRET"), nestedOut);
    const nestedB64Match = /data:image\/svg\+xml;base64,([^"]+)/.exec(nestedOut);
    assert.ok(nestedB64Match, nestedOut);
    const decodedNestedB64 = Buffer.from(nestedB64Match[1], "base64").toString("utf8");
    assert.ok(!decodedNestedB64.includes("NESTED_SECRET"), decodedNestedB64);
    assert.ok(decodedNestedB64.includes("https://cdn.example/nested.png"), decodedNestedB64);

    const pctB64Out = safeComplex.layers[1].style.markerSvg;
    assert.ok(pctB64Out.startsWith("data:image/svg+xml;base64,"), pctB64Out);
    const decodedPctB64 = Buffer.from(
      pctB64Out.slice("data:image/svg+xml;base64,".length),
      "base64",
    ).toString("utf8");
    assert.ok(!decodedPctB64.includes("NESTED_SECRET"), decodedPctB64);

    const strayPctOut = safeComplex.layers[1].style.fillPatternSvg;
    assert.ok(!strayPctOut.includes("PCT_SECRET"), strayPctOut);
    const decodedStrayPct = decodeURIComponent(strayPctOut.slice("data:image/svg+xml,".length));
    assert.ok(decodedStrayPct.includes('fill="#fff"'), decodedStrayPct);
    assert.ok(decodedStrayPct.includes('width="100%"'), decodedStrayPct);
    assert.ok(decodedStrayPct.includes('href="https://cdn.example/a"'), decodedStrayPct);
    assert.ok(complexPaths.includes("layers[0].style.markerSvg"));
    assert.ok(complexPaths.includes("layers[0].style.fillPatternSvg"));
    assert.ok(complexPaths.includes("layers[1].style.markerSvg"));
    assert.ok(complexPaths.includes("layers[1].style.fillPatternSvg"));
    assert.ok(!complexPaths.includes("layers[2].style.markerSvg"));

    // Processing instructions, DOCTYPE declarations, depth-exceeding nested
    // SVG data URLs, invalid base64 SVG data URLs, and single-pass entity decoding.
    let deepNested =
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://cdn.example/deep.png?token=DEEP_SECRET"/></svg>';
    for (let depth = 0; depth < 9; depth += 1) {
      deepNested = `<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/svg+xml;base64,${Buffer.from(deepNested, "utf8").toString("base64")}"/></svg>`;
    }
    const prologProject = createEmptyProject("SVG Prolog & Fail-Closed");
    prologProject.layers = [
      {
        id: "prolog",
        name: "Prolog",
        type: "geojson",
        visible: true,
        opacity: 1,
        source: { type: "geojson" },
        style: {
          ...DEFAULT_LAYER_STYLE,
          markerSvg:
            '<?xml-stylesheet type="text/css" href="https://cdn.example/a.css?token=PI_SECRET"?>' +
            '<!DOCTYPE svg SYSTEM "https://cdn.example/svg.dtd?token=DTD_SECRET">' +
            '<svg xmlns="http://www.w3.org/2000/svg"><text>&amp;quot; https://cdn.example/x?token=TXT_SECRET</text></svg>',
          fillPatternSvg: deepNested,
        },
        metadata: {},
      },
      {
        id: "corrupt-b64",
        name: "CorruptBase64",
        type: "geojson",
        visible: true,
        opacity: 1,
        source: { type: "geojson" },
        style: {
          ...DEFAULT_LAYER_STYLE,
          markerSvg: "data:image/svg+xml;base64,!!!not-valid-base64!!!",
        },
        metadata: {},
      },
    ];
    const { project: safeProlog, redactedPaths: prologPaths } =
      redactProjectCredentials(prologProject);
    const prologOut = safeProlog.layers[0].style.markerSvg;
    assert.ok(!prologOut.includes("PI_SECRET"), prologOut);
    assert.ok(!prologOut.includes("DTD_SECRET"), prologOut);
    assert.ok(!prologOut.includes("TXT_SECRET"), prologOut);
    assert.ok(
      prologOut.includes('<?xml-stylesheet type="text/css" href="https://cdn.example/a.css"?>'),
      prologOut,
    );
    assert.ok(
      prologOut.includes('<!DOCTYPE svg SYSTEM "https://cdn.example/svg.dtd">'),
      prologOut,
    );
    assert.ok(
      prologOut.includes("<text>&amp;quot; https://cdn.example/x</text>"),
      `single-pass XML decoding must not double-decode &amp;quot;: ${prologOut}`,
    );
    assert.notEqual(safeProlog.layers[0].style.fillPatternSvg, deepNested);
    assert.ok(prologPaths.includes("layers[0].style.markerSvg"));
    assert.ok(prologPaths.includes("layers[0].style.fillPatternSvg"));
    assert.equal(safeProlog.layers[1].style.markerSvg, "");
    assert.ok(prologPaths.includes("layers[1].style.markerSvg"));
  });
});

describe("URL token parameters", () => {
  it("reads the first token with a value, its name in any case or percent-encoding", () => {
    const token = (url: string) => urlTokenParam(new URL(url));
    assert.equal(token("https://host/x?token=abc"), "abc");
    assert.equal(token("https://host/x?TOKEN=abc"), "abc");
    assert.equal(token("https://host/x?t%6Fken=abc"), "abc");
    assert.equal(token("https://host/x?token=&Token=abc&token=def"), "abc");
    assert.equal(token("https://host/x?token=a%2Bb+c"), "a+b c");
    assert.equal(token("https://host/x?token=&tokens=abc&%zztoken=abc"), undefined);
    assert.equal(token("https://host/x#token=abc"), undefined);
  });

  it("drops every token, an empty one too, and empty pairs, and keeps the rest of the URL as written", () => {
    const strip = (url: string) => withoutUrlTokenParams(new URL(url));
    assert.equal(strip("https://host/x?token=abc"), "https://host/x");
    assert.equal(
      strip("https://host/x?a=b%2Fc&TOKEN=abc&t%6Fken=&d=e+f#part"),
      "https://host/x?a=b%2Fc&d=e+f#part",
    );
    assert.equal(strip("https://host/x?%zz=1&token=abc"), "https://host/x?%zz=1");
    // An empty pair carries nothing, so it goes with the token. A URL with no
    // token comes back as null, empty pairs and all.
    assert.equal(strip("https://host/x?a=1&&token=abc&"), "https://host/x?a=1");
    assert.equal(strip("https://host/x?a=1&&b=2"), null);
    assert.equal(strip("https://host/x?a=1&tokens=2"), null);
    assert.equal(strip("https://host/x"), null);
  });
});

interface CredentialVectorFixture {
  urlVectors: Array<{ name: string; input: string; expected: string }>;
  configVectors: Array<{ name: string; input: unknown; expected: unknown }>;
  projectVectors: Array<{ name: string; input: GeoLibreProject; expected: unknown }>;
}

describe("shared TS/Python credential redaction test vectors", () => {
  const rootDir = path.resolve(import.meta.dirname, "..");
  const canonicalPath = path.join(rootDir, "tests/fixtures/credential-redaction-vectors.json");
  const pythonCopyPath = path.join(
    rootDir,
    "python/tests/fixtures/credential-redaction-vectors.json",
  );
  const canonicalRaw = fs.readFileSync(canonicalPath, "utf8");
  const fixture = JSON.parse(canonicalRaw) as CredentialVectorFixture;

  it("keeps the canonical and Python test-vector fixtures byte-for-byte identical", () => {
    assert.equal(
      fs.readFileSync(pythonCopyPath, "utf8"),
      canonicalRaw,
      "Run `node scripts/sync-project-constants.mjs` to sync credential-redaction-vectors.json",
    );
  });

  it("matches every shared URL redaction vector", () => {
    for (const vec of fixture.urlVectors) {
      assert.equal(redactUrlCredentials(vec.input), vec.expected, `urlVector: ${vec.name}`);
    }
  });

  it("matches every shared config redaction vector", () => {
    for (const vec of fixture.configVectors) {
      assert.deepEqual(
        JSON.parse(JSON.stringify(redactConfigurationCredentials(vec.input))),
        vec.expected,
        `configVector: ${vec.name}`,
      );
    }
  });

  it("matches every shared project redaction vector", () => {
    for (const vec of fixture.projectVectors) {
      assert.deepEqual(
        JSON.parse(JSON.stringify(redactCredentials(vec.input))),
        vec.expected,
        `projectVector: ${vec.name}`,
      );
    }
  });
});
