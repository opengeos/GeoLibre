import { fireEvent, mockFetch, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { DOMParser as LinkedomDOMParser } from "linkedom";
import { createElement } from "react";
import { renderAddDataSource } from "./helpers/add-data-shell";
import {
  buildWmtsLayerConfig,
  createWmtsGetCapabilitiesUrl,
  evaluateWmtsEngineCompatibility,
  formatWmtsTileUrl,
  isStandardWebMercatorTms,
  normalizeWmtsCrs,
  parseWmtsCapabilities,
  standardWebMercatorTileUrl,
  wmtsTilesCoveringBbox,
} from "@geolibre/core";
import { buildArcgisWmtsTileInfo, isWmtsTileInBounds } from "../packages/map/src/arcgis-wmts-tiles";
import {
  registerWmtsTileSource,
  resetWmtsTileRegistry,
  wmtsProtocolHandler,
} from "../packages/map/src/wmts-tile-protocol";
import { cesiumSupportedWmtsConfig } from "../packages/map/src/cesium-layer-records";
import { buildWmtsLayer } from "../apps/geolibre-desktop/src/components/layout/add-data/apply-service";

const { WmtsSource } =
  await import("../apps/geolibre-desktop/src/components/layout/add-data/sources/WmtsSource");

const happyDomParser = globalThis.DOMParser;
globalThis.DOMParser = LinkedomDOMParser as unknown as typeof globalThis.DOMParser;
after(() => {
  globalThis.DOMParser = happyDomParser;
});

const SWISSTOPO_CAPABILITIES_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Capabilities xmlns="http://www.opengis.net/wmts/1.0"
  xmlns:ows="http://www.opengis.net/ows/1.1"
  xmlns:xlink="http://www.w3.org/1999/xlink"
  version="1.0.0">
  <ows:ServiceIdentification>
    <ows:Title>swisstopo WMTS</ows:Title>
  </ows:ServiceIdentification>
  <Contents>
    <Layer>
      <ows:Title>Swiss National Map (Color)</ows:Title>
      <ows:Identifier>ch.swisstopo.pixelkarte-farbe</ows:Identifier>
      <ows:WGS84BoundingBox>
        <ows:LowerCorner>5.140242 45.398181</ows:LowerCorner>
        <ows:UpperCorner>11.47757 48.230651</ows:UpperCorner>
      </ows:WGS84BoundingBox>
      <Style isDefault="true">
        <ows:Title>Default</ows:Title>
        <ows:Identifier>default</ows:Identifier>
      </Style>
      <Format>image/jpeg</Format>
      <Format>image/png</Format>
      <Dimension>
        <ows:Identifier>Time</ows:Identifier>
        <Default>current</Default>
        <Value>current</Value>
        <Value>20240101</Value>
      </Dimension>
      <TileMatrixSetLink>
        <TileMatrixSet>2056_27</TileMatrixSet>
        <TileMatrixSetLimits>
          <TileMatrixLimits>
            <TileMatrix>10</TileMatrix>
            <MinTileRow>0</MinTileRow>
            <MaxTileRow>1</MaxTileRow>
            <MinTileCol>0</MinTileCol>
            <MaxTileCol>2</MaxTileCol>
          </TileMatrixLimits>
        </TileMatrixSetLimits>
      </TileMatrixSetLink>
      <ResourceURL format="image/jpeg" resourceType="tile"
        template="https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.pixelkarte-farbe/{Style}/{Time}/{TileMatrixSet}/{TileMatrix}/{TileCol}/{TileRow}.jpeg"/>
      <ResourceURL format="image/png" resourceType="tile"
        template="https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.pixelkarte-farbe/{Style}/{Time}/{TileMatrixSet}/{TileMatrix}/{TileCol}/{TileRow}.png"/>
    </Layer>
    <TileMatrixSet>
      <ows:Identifier>2056_27</ows:Identifier>
      <ows:SupportedCRS>urn:ogc:def:crs:EPSG::2056</ows:SupportedCRS>
      <TileMatrix>
        <ows:Identifier>0</ows:Identifier>
        <ScaleDenominator>14285714.285714285</ScaleDenominator>
        <TopLeftCorner>2420000 1350000</TopLeftCorner>
        <TileWidth>256</TileWidth>
        <TileHeight>256</TileHeight>
        <MatrixWidth>1</MatrixWidth>
        <MatrixHeight>1</MatrixHeight>
      </TileMatrix>
      <TileMatrix>
        <ows:Identifier>10</ows:Identifier>
        <ScaleDenominator>3571428.5714285714</ScaleDenominator>
        <TopLeftCorner>2420000 1350000</TopLeftCorner>
        <TileWidth>256</TileWidth>
        <TileHeight>256</TileHeight>
        <MatrixWidth>4</MatrixWidth>
        <MatrixHeight>3</MatrixHeight>
      </TileMatrix>
    </TileMatrixSet>
  </Contents>
</Capabilities>`;

const KVP_MERCATOR_CAPABILITIES_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Capabilities xmlns="http://www.opengis.net/wmts/1.0"
  xmlns:ows="http://www.opengis.net/ows/1.1"
  xmlns:xlink="http://www.w3.org/1999/xlink"
  version="1.0.0">
  <ows:OperationsMetadata>
    <ows:Operation name="GetTile">
      <ows:DCP>
        <ows:HTTP>
          <ows:Get xlink:href="https://example.org/geoserver/gwc/service/wmts?">
            <ows:Constraint name="GetEncoding">
              <ows:AllowedValues>
                <ows:Value>KVP</ows:Value>
              </ows:AllowedValues>
            </ows:Constraint>
          </ows:Get>
        </ows:HTTP>
      </ows:DCP>
    </ows:Operation>
  </ows:OperationsMetadata>
  <Contents>
    <Layer>
      <ows:Title>Topo</ows:Title>
      <ows:Identifier>topo</ows:Identifier>
      <Style isDefault="true">
        <ows:Identifier>standard</ows:Identifier>
      </Style>
      <Format>image/png</Format>
      <TileMatrixSetLink>
        <TileMatrixSet>GoogleMapsCompatible</TileMatrixSet>
      </TileMatrixSetLink>
    </Layer>
    <TileMatrixSet>
      <ows:Identifier>GoogleMapsCompatible</ows:Identifier>
      <ows:SupportedCRS>urn:ogc:def:crs:EPSG::3857</ows:SupportedCRS>
      <TileMatrix>
        <ows:Identifier>0</ows:Identifier>
        <ScaleDenominator>559082264.0287178</ScaleDenominator>
        <TopLeftCorner>-20037508.342789244 20037508.342789244</TopLeftCorner>
        <TileWidth>256</TileWidth>
        <TileHeight>256</TileHeight>
        <MatrixWidth>1</MatrixWidth>
        <MatrixHeight>1</MatrixHeight>
      </TileMatrix>
      <TileMatrix>
        <ows:Identifier>1</ows:Identifier>
        <ScaleDenominator>279541132.0143589</ScaleDenominator>
        <TopLeftCorner>-20037508.342789244 20037508.342789244</TopLeftCorner>
        <TileWidth>256</TileWidth>
        <TileHeight>256</TileHeight>
        <MatrixWidth>2</MatrixWidth>
        <MatrixHeight>2</MatrixHeight>
      </TileMatrix>
    </TileMatrixSet>
  </Contents>
</Capabilities>`;

describe("WMTS capabilities parsing and TileMatrixSet planning (#3980)", () => {
  it("normalizes OGC CRS URNs, URIs, and aliases", () => {
    assert.equal(normalizeWmtsCrs("urn:ogc:def:crs:EPSG::2056"), "EPSG:2056");
    assert.equal(normalizeWmtsCrs("urn:ogc:def:crs:EPSG:6.18.3:2056"), "EPSG:2056");
    assert.equal(normalizeWmtsCrs("http://www.opengis.net/def/crs/EPSG/0/3857"), "EPSG:3857");
    assert.equal(normalizeWmtsCrs("urn:ogc:def:crs:EPSG::900913"), "EPSG:3857");
    assert.equal(normalizeWmtsCrs("urn:ogc:def:crs:OGC:1.3:CRS84"), "EPSG:4326");
    assert.equal(normalizeWmtsCrs("custom:unknown"), null);
  });

  it("preserves RESTful WMTSCapabilities.xml URLs and adds KVP params to base endpoints", () => {
    assert.equal(
      createWmtsGetCapabilitiesUrl(
        "https://wmts.geo.admin.ch/EPSG/2056/1.0.0/WMTSCapabilities.xml",
      ),
      "https://wmts.geo.admin.ch/EPSG/2056/1.0.0/WMTSCapabilities.xml",
    );
    const kvp = new URL(
      createWmtsGetCapabilitiesUrl("https://example.org/wmts?REQUEST=GetTile&LAYER=foo"),
    );
    assert.equal(kvp.searchParams.get("SERVICE"), "WMTS");
    assert.equal(kvp.searchParams.get("REQUEST"), "GetCapabilities");
    assert.equal(kvp.searchParams.get("VERSION"), "1.0.0");
    assert.equal(kvp.searchParams.get("LAYER"), null);
  });

  it("parses swisstopo EPSG:2056 RESTful capabilities with dimensions and TileMatrixLimits", () => {
    const caps = parseWmtsCapabilities(SWISSTOPO_CAPABILITIES_XML);
    assert.equal(caps.version, "1.0.0");
    assert.equal(caps.layers.length, 1);

    const layer = caps.layers[0];
    assert.equal(layer.identifier, "ch.swisstopo.pixelkarte-farbe");
    assert.equal(layer.styles[0]?.identifier, "default");
    assert.deepEqual(layer.formats, ["image/jpeg", "image/png"]);
    assert.equal(layer.dimensions[0]?.identifier, "Time");
    assert.equal(layer.dimensions[0]?.defaultValue, "current");

    const tms = caps.tileMatrixSets["2056_27"];
    assert.equal(tms.epsgCode, "EPSG:2056");
    assert.equal(tms.tileMatrices.length, 2);
    assert.equal(Math.round(tms.tileMatrices[0].resolution), 4000);
    assert.equal(Math.round(tms.tileMatrices[1].resolution), 1000);
    assert.deepEqual(tms.tileMatrices[0].topLeftCorner, [2420000, 1350000]);
    assert.equal(isStandardWebMercatorTms(tms), false);

    const config = buildWmtsLayerConfig(caps, {
      layerId: "ch.swisstopo.pixelkarte-farbe",
      format: "image/png",
      tileMatrixSetId: "2056_27",
    });
    assert.equal(config.requestEncoding, "RESTful");
    assert.equal(
      formatWmtsTileUrl(config, "10", 1, 2),
      "https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.pixelkarte-farbe/default/current/2056_27/10/2/1.png",
    );

    // Tile inside TileMatrix 10 bounds & limits (origin 2420000, 1350000; span = 256,000 m).
    const plan = wmtsTilesCoveringBbox(config, [2500000, 1150000, 2700000, 1300000], 1000);
    assert.ok(plan);
    assert.equal(plan.matrix.identifier, "10");
    assert.ok(plan.tiles.length > 0);
    // All tiles respect TileMatrixLimits (maxTileCol=2, maxTileRow=1).
    for (const tile of plan.tiles) {
      assert.ok(tile.col >= 0 && tile.col <= 2);
      assert.ok(tile.row >= 0 && tile.row <= 1);
    }

    // Out-of-bounds bbox returns null (prevents HTTP 400).
    assert.equal(wmtsTilesCoveringBbox(config, [0, 0, 10000, 10000], 1000), null);

    // ArcGIS tile info and bounds check honor advertised matrix limits.
    const arcgisInfo = buildArcgisWmtsTileInfo(config);
    assert.equal(arcgisInfo.wkid, 2056);
    assert.equal(isWmtsTileInBounds(config, tms.tileMatrices[1], 1, 2), true);
    assert.equal(isWmtsTileInBounds(config, tms.tileMatrices[1], 2, 3), false);

    // Cesium rejects EPSG:2056 WMTS layers cleanly.
    const built = buildWmtsLayer({ name: "Swiss Map", url: "", tileSize: "256", wmts: config });
    assert.equal(cesiumSupportedWmtsConfig(built), undefined);
  });

  it("parses KVP GetTile endpoints and recognizes standard Web Mercator TileMatrixSets", () => {
    const caps = parseWmtsCapabilities(KVP_MERCATOR_CAPABILITIES_XML);
    const tms = caps.tileMatrixSets.GoogleMapsCompatible;
    assert.equal(isStandardWebMercatorTms(tms), true);

    const config = buildWmtsLayerConfig(caps, {
      layerId: "topo",
      tileMatrixSetId: "GoogleMapsCompatible",
    });
    assert.equal(config.requestEncoding, "KVP");
    assert.match(
      formatWmtsTileUrl(config, "1", 0, 1),
      /SERVICE=WMTS&REQUEST=GetTile&VERSION=1\.0\.0&LAYER=topo&STYLE=standard&FORMAT=image%2Fpng&TILEMATRIXSET=GoogleMapsCompatible&TILEMATRIX=1&TILEROW=0&TILECOL=1$/,
    );
    const direct = standardWebMercatorTileUrl(config);
    assert.ok(direct && direct.includes("TILEMATRIX={z}&TILEROW={y}&TILECOL={x}"));

    const built = buildWmtsLayer({ name: "Topo", url: "", tileSize: "256", wmts: config });
    assert.ok(cesiumSupportedWmtsConfig(built));
  });

  it("evaluates rendering engine compatibility accurately across engines", () => {
    const swissTms = parseWmtsCapabilities(SWISSTOPO_CAPABILITIES_XML).tileMatrixSets["2056_27"];
    const mercTms = parseWmtsCapabilities(KVP_MERCATOR_CAPABILITIES_XML).tileMatrixSets
      .GoogleMapsCompatible;

    assert.equal(
      evaluateWmtsEngineCompatibility(swissTms, {
        engine: "maplibre",
        mapCrs: null,
        arcgisWkid: null,
      }).status,
      "needs-map-crs",
    );
    assert.equal(
      evaluateWmtsEngineCompatibility(swissTms, {
        engine: "maplibre",
        mapCrs: "EPSG:2056",
        arcgisWkid: null,
      }).status,
      "supported",
    );
    assert.equal(
      evaluateWmtsEngineCompatibility(swissTms, {
        engine: "arcgis",
        mapCrs: null,
        arcgisWkid: 2056,
      }).status,
      "supported",
    );
    assert.equal(
      evaluateWmtsEngineCompatibility(swissTms, {
        engine: "cesium",
        mapCrs: null,
        arcgisWkid: null,
      }).status,
      "unsupported",
    );
    assert.equal(
      evaluateWmtsEngineCompatibility(swissTms, {
        engine: "mapbox",
        mapCrs: null,
        arcgisWkid: null,
      }).status,
      "unsupported",
    );
    assert.equal(
      evaluateWmtsEngineCompatibility(mercTms, {
        engine: "mapbox",
        mapCrs: null,
        arcgisWkid: null,
      }).status,
      "supported",
    );
  });

  it("returns empty buffers for out-of-bounds tiles in wmtsProtocolHandler", async () => {
    resetWmtsTileRegistry();
    const caps = parseWmtsCapabilities(SWISSTOPO_CAPABILITIES_XML);
    const config = buildWmtsLayerConfig(caps, {
      layerId: "ch.swisstopo.pixelkarte-farbe",
      tileMatrixSetId: "2056_27",
    });
    const template = registerWmtsTileSource(
      "swiss-1",
      "EPSG:2056",
      config,
      { origin: [0, 100_000], extentAtZoom0: 100_000 },
      256,
    );
    let fetchCalls = 0;
    const result = await wmtsProtocolHandler(
      { url: template.replace("{z}", "0").replace("{x}", "0").replace("{y}", "0") },
      new AbortController(),
      async () => {
        fetchCalls += 1;
        return new ArrayBuffer(16);
      },
    );
    assert.equal(fetchCalls, 0);
    assert.equal(result.data.byteLength, 0);
    resetWmtsTileRegistry();
  });
});

describe("WmtsSource GetCapabilities discovery UI (#3980)", () => {
  it("retrieves capabilities, shows CRS compatibility warning, switches Map CRS, and adds WMTS layer", async () => {
    mockFetch(async () => {
      return new Response(SWISSTOPO_CAPABILITIES_XML, {
        status: 200,
        headers: { "content-type": "application/xml" },
      });
    });

    useAppStore.getState().newProject({ name: "WMTS test" });
    const rendered = renderAddDataSource(createElement(WmtsSource));

    const capInput = screen.getByLabelText("GetCapabilities URL");
    fireEvent.change(capInput, {
      target: { value: "https://wmts.geo.admin.ch/EPSG/2056/1.0.0/WMTSCapabilities.xml" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Retrieve layers" }));

    await waitFor(() => {
      assert.ok(screen.getByLabelText("TileMatrixSet"));
    });

    // Shows needs-map-crs warning and one-click switch button for EPSG:2056.
    const switchBtn = screen.getByRole("button", { name: "Switch map CRS to EPSG:2056" });
    fireEvent.click(switchBtn);
    await waitFor(() => {
      assert.equal(useAppStore.getState().preferences.map.mapCrs, "EPSG:2056");
    });

    // Submit adds the WMTS layer with persisted TileMatrixSet config.
    fireEvent.click(screen.getByRole("button", { name: "Add layer" }));
    await waitFor(() => {
      assert.equal(rendered.added.length, 1);
    });
    const added = rendered.added[0];
    assert.equal(added.type, "wmts");
    assert.equal(added.metadata.wmtsCrs, "EPSG:2056");
    assert.ok(added.source.wmts);
  });
});
