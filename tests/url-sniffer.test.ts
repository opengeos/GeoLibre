import assert from "node:assert/strict";
import { describe, it } from "node:test";
import en from "../apps/geolibre-desktop/src/i18n/locales/en.json";
import { isSniffableDataUrl, sniffDataUrl } from "../apps/geolibre-desktop/src/lib/url-sniffer";

describe("url-sniffer", () => {
  it("rejects non-URLs and disallowed schemes", () => {
    assert.equal(isSniffableDataUrl(""), false);
    assert.equal(isSniffableDataUrl("not a url"), false);
    assert.equal(isSniffableDataUrl("javascript:alert(1)"), false);
    assert.equal(isSniffableDataUrl("data:text/plain;base64,SGVsbG8="), false);
    assert.equal(isSniffableDataUrl("file:///etc/passwd"), false);
    assert.equal(sniffDataUrl("javascript:alert(1)"), null);
    assert.equal(sniffDataUrl("roads.geojson"), null);
  });

  it("detects cloud-native and file formats with high confidence", () => {
    assert.equal(sniffDataUrl("https://data.example.com/world.pmtiles")?.kind, "pmtiles");
    assert.equal(sniffDataUrl("https://data.example.com/temp.zarr/")?.kind, "zarr");
    assert.equal(sniffDataUrl("https://data.example.com/dem.tif")?.kind, "raster");
    assert.equal(sniffDataUrl("https://data.example.com/parcels.parquet")?.kind, "vector");
    assert.equal(sniffDataUrl("https://data.example.com/cities.geojson")?.kind, "vector");
    assert.equal(sniffDataUrl("https://data.example.com/sites.csv")?.kind, "delimited-text");
    assert.equal(sniffDataUrl("https://data.example.com/track.gpx")?.kind, "gpx");
    assert.equal(sniffDataUrl("https://data.example.com/places.kmz")?.kind, "kml");
    assert.equal(sniffDataUrl("https://data.example.com/orbit.czml")?.kind, "czml");
    assert.equal(sniffDataUrl("https://data.example.com/quakes.rss")?.kind, "georss");
  });

  it("detects OGC, ArcGIS, STAC, and XYZ tile services", () => {
    assert.equal(
      sniffDataUrl("https://maps.example.com/ows?service=WMS&request=GetCapabilities")?.kind,
      "wms",
    );
    assert.equal(
      sniffDataUrl("https://maps.example.com/ows?service=WMTS&request=GetCapabilities")?.kind,
      "wmts",
    );
    assert.equal(
      sniffDataUrl("https://maps.example.com/ows?service=WFS&request=GetCapabilities")?.kind,
      "wfs",
    );
    // Uppercase OGC parameters and path-specific GetCapabilities must resolve accurately.
    assert.equal(
      sniffDataUrl("https://maps.example.com/ows?SERVICE=WFS&REQUEST=GetCapabilities")?.kind,
      "wfs",
    );
    assert.equal(sniffDataUrl("https://maps.example.com/wfs?request=GetCapabilities")?.kind, "wfs");
    // Malformed percent-escapes must never throw URIError during render-time sniffing.
    assert.equal(sniffDataUrl("https://example.com/a%zz.geojson")?.kind, "vector");
    assert.equal(sniffDataUrl("https://x.test/?filter=50%")?.kind, "wms");
    assert.equal(
      sniffDataUrl("https://maps.example.com/ows?service=WCS&request=GetCapabilities")?.kind,
      "wcs",
    );
    assert.equal(
      sniffDataUrl("https://maps.example.com/ows?service=CSW&request=GetCapabilities")?.kind,
      "csw",
    );
    assert.equal(
      sniffDataUrl("https://sampleserver6.arcgisonline.com/arcgis/rest/services/USA/MapServer")
        ?.kind,
      "arcgis",
    );
    assert.equal(sniffDataUrl("https://tiles.example.com/{z}/{x}/{y}.png")?.kind, "xyz");
    assert.equal(sniffDataUrl("https://earth-search.aws.element84.com/v1/stac")?.kind, "stac");
    assert.equal(sniffDataUrl("https://example.com/stac.json")?.kind, "stac");
    assert.equal(sniffDataUrl("https://example.com/stac-api")?.kind, "stac");
    assert.equal(sniffDataUrl("https://stacapi.example.com/")?.kind, "stac");
    assert.notEqual(sniffDataUrl("https://stackoverflow.com/questions/123")?.kind, "stac");
    assert.equal(
      sniffDataUrl("https://api.example.com/collections/buildings/items")?.kind,
      "ogc-features",
    );
    assert.equal(
      sniffDataUrl("https://api.example.com/collections/events/items")?.kind,
      "ogc-features",
    );
    assert.equal(
      sniffDataUrl("https://api.example.com/collections/roads/tiles/WebMercatorQuad")?.kind,
      "ogc-vector-tiles",
    );
  });

  it("detects TMS {-y} tile templates, which the XYZ form accepts", () => {
    assert.equal(sniffDataUrl("https://tiles.example.com/{z}/{x}/{-y}.png")?.kind, "xyz");
    assert.equal(
      sniffDataUrl("https://tiles.example.com/%7Bz%7D/%7Bx%7D/%7B-y%7D.png")?.kind,
      "xyz",
    );
    // A /tiles/ segment no longer turns it into an OGC API Tiles guess.
    assert.equal(sniffDataUrl("https://example.com/tiles/{z}/{x}/{-y}.png")?.kind, "xyz");
  });

  it("detects ArcGIS REST services whatever the server instance is called", () => {
    for (const url of [
      "https://gis.example.gov/server/rest/services",
      "https://gis.example.gov/server/rest/services/Parcels/MapServer/export?bbox=0,0,1,1",
      "https://gis.example.gov/gis/rest/services/Roads/FeatureServer/0/query?where=1%3D1",
    ]) {
      assert.equal(sniffDataUrl(url)?.kind, "arcgis", url);
    }
    // Only a whole `services` segment marks the REST root.
    assert.notEqual(sniffDataUrl("https://example.com/rest/servicesdesk")?.kind, "arcgis");
  });

  it("sends formats that have a panel of their own to that panel", () => {
    const cases: readonly (readonly [url: string, kind: string, reasonKey: string])[] = [
      ["https://data.example.com/autzen.copc.laz", "lidar", "pointCloud"],
      ["https://data.example.com/points.las", "lidar", "pointCloud"],
      ["https://data.example.com/ept/ept.json", "lidar", "pointCloud"],
      ["https://data.example.com/city/tileset.json", "3d-tiles", "threeDTiles"],
      ["https://tile.googleapis.com/v1/3dtiles/root.json?key=abc", "3d-tiles", "threeDTiles"],
      [
        "https://tiles.example.com/arcgis/rest/services/SF_Bldgs/SceneServer/layers/0",
        "3d-tiles",
        "i3s",
      ],
      ["https://gis.example.gov/server/rest/services/Campus/SceneServer", "3d-tiles", "i3s"],
      ["https://data.example.com/garden.splat", "splatting", "gaussianSplats"],
      ["https://data.example.com/garden.spz", "splatting", "gaussianSplats"],
      ["https://data.example.com/scan.ply", "splatting", "gaussianSplats"],
      ["https://data.example.com/duck.glb", "gltf-model", "gltfModel"],
      ["https://data.example.com/sst.nc", "netcdf", "netcdf"],
      ["https://download.example.com/monaco-latest.osm.pbf", "osm-pbf", "osmPbf"],
      ["https://data.example.com/basemap.vtpk", "vtpk", "tilePackage"],
      ["https://data.example.com/basemap.tpkx", "vtpk", "tilePackage"],
      ["https://data.example.com/den_haag.city.json", "cityjson", "cityjson"],
      ["https://data.example.com/roads.gpkg", "vector", "vectorFile"],
      ["https://data.example.com/roads.zip", "vector", "vectorFile"],
      // A file on a STAC-named host is still the file.
      ["https://stac-assets.example.com/autzen.copc.laz", "lidar", "pointCloud"],
    ];
    const reasons: Record<string, string> = en.addDataHub.reason;
    for (const [url, kind, reasonKey] of cases) {
      const match = sniffDataUrl(url);
      assert.equal(match?.kind, kind, url);
      assert.equal(match?.reasonKey, reasonKey, url);
      assert.ok(reasons[reasonKey], `addDataHub.reason.${reasonKey} has English text`);
    }
    // A vector tile is not an OSM extract.
    assert.notEqual(sniffDataUrl("https://tiles.example.com/14/8185/5449.pbf")?.kind, "osm-pbf");
  });

  it("labels .ply and .zip as suggested, since either can hold other data", () => {
    assert.equal(sniffDataUrl("https://data.example.com/scan.ply")?.confidence, "medium");
    assert.equal(sniffDataUrl("https://data.example.com/roads.zip")?.confidence, "medium");
    assert.equal(sniffDataUrl("https://data.example.com/garden.splat")?.confidence, "high");
    assert.equal(sniffDataUrl("https://data.example.com/roads.gpkg")?.confidence, "high");
  });

  it("detects live streaming protocols (WebSocket, MQTT, SSE, SensorThings)", () => {
    const ws = sniffDataUrl("wss://stream.example.com/vehicles");
    assert.equal(ws?.kind, "streaming");
    assert.equal(ws?.streamingProtocol, "websocket");

    const mqtt = sniffDataUrl("wss://broker.example.com:8084/mqtt");
    assert.equal(mqtt?.kind, "streaming");
    assert.equal(mqtt?.streamingProtocol, "mqtt");

    const st = sniffDataUrl("https://frost.example.com/v1.1/Observations");
    assert.equal(st?.kind, "streaming");
    assert.equal(st?.streamingProtocol, "sensorthings");

    const sse = sniffDataUrl("https://api.example.com/events/live");
    assert.equal(sse?.kind, "streaming");
    assert.equal(sse?.streamingProtocol, "sse");
  });
});
