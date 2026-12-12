import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
