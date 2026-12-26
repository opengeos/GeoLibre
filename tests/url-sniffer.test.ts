import assert from "node:assert/strict";
import { describe, it } from "node:test";
import en from "../apps/geolibre-desktop/src/i18n/locales/en.json";
import { unsupportedDetectedUrlTitleKey } from "../apps/geolibre-desktop/src/lib/add-data-renderer";
import { isSniffableDataUrl, sniffDataUrl } from "../apps/geolibre-desktop/src/lib/url-sniffer";
import {
  hasXyzTilePlaceholders,
  normalizeTileUrlTemplate,
} from "../apps/geolibre-desktop/src/lib/xyz-url";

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

  it("detects a Google Sheets link and hands it on as pasted", () => {
    for (const link of [
      "https://docs.google.com/spreadsheets/d/1ExampleSheet_id/edit?usp=sharing",
      "https://docs.google.com/spreadsheets/d/1ExampleSheet_id/edit?gid=42#gid=42",
      "https://docs.google.com/spreadsheets/d/e/2PACX-example/pubhtml",
      "https://docs.google.com/spreadsheets/d/1ExampleSheet_id/export?format=csv",
    ]) {
      const match = sniffDataUrl(link);
      assert.equal(match?.kind, "delimited-text", link);
      assert.equal(match?.confidence, "high");
      assert.equal(match?.reasonKey, "googleSheets");
      assert.equal(match?.normalizedUrl, link);
    }
    // Google's other editors hold no rows.
    assert.notEqual(
      sniffDataUrl("https://docs.google.com/document/d/1ExampleDoc_id/edit")?.kind,
      "delimited-text",
    );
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

  it("sends the XYZ form only templates it draws, Bing-style {quadkey} included", () => {
    for (const url of [
      "https://tiles.example.com/{z}/{x}/{y}.png",
      "https://tiles.example.com/{Z}/{X}/{Y}.png",
      "https://tiles.example.com/%7Bz%7D/%7Bx%7D/%7By%7D.png",
      "https://tiles.example.com/{z}/{x}/{-y}.png",
      "https://ecn.t0.tiles.example.com/tiles/a{quadkey}.jpeg?g=1",
      "https://ecn.t0.tiles.example.com/tiles/a%7Bquadkey%7D.jpeg?g=1",
      "https://ecn.t0.tiles.example.com/tiles/a{QuadKey}.jpeg",
    ]) {
      const match = sniffDataUrl(url);
      assert.equal(match?.kind, "xyz", url);
      // The form's own check, after the same normalization it applies.
      assert.ok(hasXyzTilePlaceholders(normalizeTileUrlTemplate(match?.normalizedUrl ?? "")), url);
    }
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

  it("is sure of an ArcGIS match only with a service type or the default instance", () => {
    // Any API can have a `/rest/services` path.
    for (const [url, confidence] of [
      ["https://gis.example.gov/arcgis/rest/services", "high"],
      ["https://gis.example.gov/arcgis/rest/services/Hydro", "high"],
      ["https://gis.example.gov/server/rest/services/Parcels/MapServer", "high"],
      ["https://gis.example.gov/gis/rest/services/Roads/FeatureServer/0/query?where=1%3D1", "high"],
      ["https://proxy.example.com/Parcels/MapServer", "high"],
      ["https://gis.example.gov/server/rest/services", "medium"],
      ["https://gis.example.gov/server/rest/services/Hydro", "medium"],
      ["https://api.example.com/rest/services/orders", "medium"],
    ]) {
      const match = sniffDataUrl(url);
      assert.equal(match?.kind, "arcgis", url);
      assert.equal(match?.confidence, confidence, url);
    }
  });

  it("leaves another API's /rest/services path to the more specific rules", () => {
    // As on main: the JSON rule and the OGC API Features rule take these.
    const json = sniffDataUrl("https://api.example.com/rest/services/orders.json");
    assert.equal(json?.kind, "vector");
    assert.deepEqual(json?.alternatives, ["ogc-features", "stac"]);
    assert.equal(
      sniffDataUrl("https://api.example.com/rest/services/v1/collections/orders/items")?.kind,
      "ogc-features",
    );
    // The default instance is ArcGIS whatever its path holds, as on main too.
    assert.equal(
      sniffDataUrl("https://gis.example.gov/arcgis/rest/services/orders.json")?.kind,
      "arcgis",
    );
    // A path no other rule takes gets the ArcGIS suggestion in place of the
    // final fallback, and keeps that fallback's OGC API Features choice.
    assert.deepEqual(sniffDataUrl("https://api.example.com/rest/services/orders")?.alternatives, [
      "wms",
      "wfs",
      "ogc-features",
    ]);
    assert.deepEqual(sniffDataUrl("https://gis.example.gov/arcgis/rest/services")?.alternatives, [
      "wms",
      "wfs",
    ]);
  });

  it("hands the ArcGIS form a bare service or layer root", () => {
    const base = "https://gis.example.gov/server/rest/services";
    for (const [url, root] of [
      [`${base}/Roads/FeatureServer/0/query?where=1%3D1`, `${base}/Roads/FeatureServer/0`],
      [`${base}/Roads/FeatureServer/query?layerDefs=0`, `${base}/Roads/FeatureServer`],
      [`${base}/Parcels/MapServer/export?bbox=0,0,1,1`, `${base}/Parcels/MapServer`],
      [`${base}/Parcels/MapServer/2/query?f=json`, `${base}/Parcels/MapServer/2`],
      [`${base}/Parcels/MapServer/tile/3/2/1`, `${base}/Parcels/MapServer`],
      [`${base}/Elevation/ImageServer/exportImage?f=image`, `${base}/Elevation/ImageServer`],
      // The form rejects a FeatureServer URL with a query, and drops a map or
      // image service's itself. A token goes in the form's own field.
      [`${base}/Roads/FeatureServer/0/?f=pjson`, `${base}/Roads/FeatureServer/0`],
      [`${base}/Roads/FeatureServer/0?token=abc`, `${base}/Roads/FeatureServer/0`],
      [`${base}/Parcels/MapServer/export?bbox=0,0,1,1&token=abc`, `${base}/Parcels/MapServer`],
      [`${base}/Parcels/MapServer#legend`, `${base}/Parcels/MapServer`],
      // A folder or service named like a service type is kept.
      [`${base}/MapServer/MapServer/export?bbox=0,0,1,1`, `${base}/MapServer/MapServer`],
      [
        `${base}/FeatureServer/Roads/FeatureServer/0/query?where=1%3D1`,
        `${base}/FeatureServer/Roads/FeatureServer/0`,
      ],
      // So are a `user:password@` part and a port.
      [
        "https://user:p%40ss@gis.example.gov/server/rest/services/Roads/FeatureServer/0/query?f=json",
        "https://user:p%40ss@gis.example.gov/server/rest/services/Roads/FeatureServer/0",
      ],
      [
        "https://gis.example.gov:6443/arcgis/rest/services/Parcels/MapServer?f=pjson",
        "https://gis.example.gov:6443/arcgis/rest/services/Parcels/MapServer",
      ],
    ]) {
      const match = sniffDataUrl(url);
      assert.equal(match?.normalizedUrl, root, url);
      // The other choices get the URL as pasted.
      assert.equal(match?.pastedUrl, url, url);
    }
    // A bare root stays as pasted, trailing slash included.
    for (const url of [
      base,
      `${base}/Hydro`,
      `${base}/Roads/FeatureServer/0`,
      `${base}/Roads/FeatureServer/0/`,
      `${base}/Parcels/MapServer`,
      `${base}/MapServer/MapServer`,
      `${base}/Utilities/FeatureServer/FeatureServer/0`,
    ]) {
      const match = sniffDataUrl(url);
      assert.equal(match?.normalizedUrl, url, url);
      assert.equal(match?.pastedUrl, undefined, url);
    }
  });

  it("moves a token out of an ArcGIS URL, for the ArcGIS form's Authentication field", () => {
    const base = "https://gis.example.gov/server/rest/services";
    for (const url of [
      `${base}/Roads/FeatureServer/0?token=abc`,
      `${base}/Roads/FeatureServer/0/query?where=1%3D1&TOKEN=abc`,
      `${base}/Parcels/MapServer/export?bbox=0,0,1,1&token=abc`,
    ]) {
      const match = sniffDataUrl(url);
      assert.equal(match?.noticeKey, "arcgisToken", url);
      assert.equal(match?.token, "abc", url);
    }
    // Decoded, as ArcGIS reads it.
    assert.equal(sniffDataUrl(`${base}/Roads/FeatureServer/0?token=a%2Bb%2F%3D`)?.token, "a+b/=");
    // With no service root to cut back to, only the token is dropped.
    for (const [url, normalizedUrl] of [
      [`${base}?token=abc`, base],
      [`${base}/Hydro?f=pjson&Token=abc#top`, `${base}/Hydro?f=pjson#top`],
      [`${base}/Geocode/GeocodeServer?token=abc&f=json`, `${base}/Geocode/GeocodeServer?f=json`],
      // A percent-encoded key, a token after an empty one, and a malformed
      // escape in another key, which stays as written.
      [`${base}/Hydro?t%6Fken=abc&f=pjson`, `${base}/Hydro?f=pjson`],
      [`${base}/Hydro?token=&Token=abc`, `${base}/Hydro`],
      [`${base}/Hydro?%zz=1&token=abc`, `${base}/Hydro?%zz=1`],
    ]) {
      const match = sniffDataUrl(url);
      assert.equal(match?.normalizedUrl, normalizedUrl, url);
      assert.equal(match?.noticeKey, "arcgisToken", url);
      assert.equal(match?.token, "abc", url);
    }
    for (const url of [
      `${base}/Roads/FeatureServer/0`,
      `${base}/Roads/FeatureServer/0?f=pjson`,
      `${base}/Roads/FeatureServer/0?token=`,
      `${base}/Hydro?token=`,
      // The 3D Tiles panel reads an I3S layer's token from its URL.
      `${base}/City/SceneServer/layers/0?token=abc`,
    ]) {
      const match = sniffDataUrl(url);
      assert.equal(match?.noticeKey, undefined, url);
      assert.equal(match?.token, undefined, url);
    }
    assert.ok(en.addDataHub.notice.arcgisToken);
  });

  it("keeps the token for the other choices, which get the URL as pasted", () => {
    const pasted = "https://api.example.com/rest/services/orders?token=abc";
    const match = sniffDataUrl(`  ${pasted}\n`);
    assert.equal(match?.normalizedUrl, "https://api.example.com/rest/services/orders");
    assert.deepEqual(match?.alternatives, ["wms", "wfs", "ogc-features"]);
    assert.equal(match?.pastedUrl, pasted);
    // A URL no rule cut has only the one.
    assert.equal(sniffDataUrl("https://data.example.com/world.pmtiles")?.pastedUrl, undefined);
  });

  it("tells an I3S scene service from a folder or service named SceneServer", () => {
    const base = "https://gis.example.gov/server/rest/services";
    for (const [url, kind, normalizedUrl] of [
      [`${base}/Campus/SceneServer`, "3d-tiles", `${base}/Campus/SceneServer`],
      [
        `${base}/FeatureServer/SceneServer/layers/0`,
        "3d-tiles",
        `${base}/FeatureServer/SceneServer/layers/0`,
      ],
      [
        `${base}/SceneServer/Roads/FeatureServer/0`,
        "arcgis",
        `${base}/SceneServer/Roads/FeatureServer/0`,
      ],
      [
        `${base}/SceneServer/MapServer/export?bbox=0,0,1,1`,
        "arcgis",
        `${base}/SceneServer/MapServer`,
      ],
    ]) {
      const match = sniffDataUrl(url);
      assert.equal(match?.kind, kind, url);
      assert.equal(match?.normalizedUrl, normalizedUrl, url);
    }
  });

  it("takes a SceneServer path outside /rest/services only when it ends at the service or a layer, and cuts a longer one under it back", () => {
    // A self-hosted scene service, which the 3D Tiles panel loads too.
    for (const url of [
      "https://scenes.example.com/City/SceneServer",
      "https://scenes.example.com/City/SceneServer/layers/0/",
      "https://scenes.example.com/City/SceneServer/layers/0/sublayers/3",
      "https://host/SceneServer/?f=json",
    ]) {
      const match = sniffDataUrl(url);
      assert.equal(match?.kind, "3d-tiles", url);
      assert.equal(match?.reasonKey, "i3s", url);
    }
    // Another API's path, which only has a segment named SceneServer.
    assert.equal(sniffDataUrl("https://example.com/api/SceneServer/items.json")?.kind, "vector");
    assert.notEqual(
      sniffDataUrl("https://example.com/api/SceneServer/v2/scenes")?.kind,
      "3d-tiles",
    );
    // Under /rest/services, any path whose service type is SceneServer counts,
    // cut back to the service, layer or sublayer it points into, the URL the
    // 3D Tiles panel draws. The query stays, since the panel reads a token.
    const service = "https://gis.example.gov/server/rest/services/City/SceneServer";
    const layer = `${service}/layers/0`;
    for (const [url, normalizedUrl] of [
      [`${layer}/nodepages/0`, layer],
      [`${layer}/nodes/12/geometries/0?token=abc#x`, `${layer}?token=abc`],
      [`${layer}/sublayers/3/nodepages/1`, `${layer}/sublayers/3`],
      [`${service}/layers`, service],
      [
        "https://u:p@gis.example.gov/server/rest/services/City/SceneServer/layers/0/nodes/1",
        "https://u:p@gis.example.gov/server/rest/services/City/SceneServer/layers/0",
      ],
      [`${layer}/?token=abc`, `${layer}/?token=abc`],
      [`${layer}/sublayers/3`, `${layer}/sublayers/3`],
    ]) {
      const match = sniffDataUrl(url);
      assert.equal(match?.reasonKey, "i3s", url);
      assert.equal(match?.normalizedUrl, normalizedUrl, url);
      assert.equal(match?.pastedUrl, normalizedUrl === url ? undefined : url, url);
    }
  });

  it("sends formats that have a panel of their own to that panel", () => {
    const cases: readonly (readonly [url: string, kind: string, reasonKey: string])[] = [
      ["https://data.example.com/autzen.copc.laz", "lidar", "pointCloud"],
      ["https://data.example.com/points.las", "lidar", "pointCloud"],
      ["https://data.example.com/ept/ept.json", "lidar", "pointCloud"],
      ["https://data.example.com/lidar/tiles.vpc", "lidar", "pointCloud"],
      ["https://data.example.com/city/tileset.json", "3d-tiles", "threeDTiles"],
      [
        "https://tile.googleapis.com/v1/3dtiles/root.json?key=abc",
        "3d-tiles",
        "googlePhotorealistic",
      ],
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
      ["https://data.example.com/merra2.nc4", "netcdf", "netcdf"],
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

  it("labels .ply, .zip and .gpkg as suggested, since each can hold data its panel can't read", () => {
    assert.equal(sniffDataUrl("https://data.example.com/scan.ply")?.confidence, "medium");
    assert.equal(sniffDataUrl("https://data.example.com/roads.zip")?.confidence, "medium");
    // A GeoPackage of raster tiles only has nothing for the vector panel.
    assert.equal(sniffDataUrl("https://data.example.com/roads.gpkg")?.confidence, "medium");
    assert.equal(sniffDataUrl("https://data.example.com/garden.splat")?.confidence, "high");
    assert.equal(sniffDataUrl("https://data.example.com/roads.geojson")?.confidence, "high");
  });

  it("detects a .nc URL as surely as a .nc4 one, since the NetCDF panel reads either format by URL", () => {
    // A `.nc` file may be classic NetCDF-3 rather than NetCDF-4; the panel
    // downloads a classic file whole, so neither needs a note.
    for (const url of ["https://data.example.com/sst.nc", "https://data.example.com/merra2.nc4"]) {
      const match = sniffDataUrl(url);
      assert.equal(match?.confidence, "high", url);
      assert.equal(match?.noticeKey, undefined, url);
    }
  });

  it("offers WMS for a NetCDF URL, since a THREDDS WMS endpoint ends in the file's name", () => {
    for (const url of [
      "https://data.example.com/sst.nc",
      "https://data.example.com/merra2.nc4",
      "https://thredds.example.org/thredds/wms/ocean/sst.nc",
    ]) {
      const match = sniffDataUrl(url);
      assert.equal(match?.kind, "netcdf", url);
      assert.deepEqual(match?.alternatives, ["wms"], url);
    }
    // With its WMS query, the endpoint is WMS outright.
    const capabilities =
      "https://thredds.example.org/thredds/wms/ocean/sst.nc?service=WMS&request=GetCapabilities";
    assert.equal(sniffDataUrl(capabilities)?.kind, "wms");
  });

  it("greys out Google and I3S tiles in the ArcGIS view, whose 3D Tiles panel refuses them", () => {
    const detect = (url: string) => {
      const match = sniffDataUrl(url);
      assert.ok(match, url);
      return match;
    };
    const google = detect("https://tile.googleapis.com/v1/3dtiles/root.json?key=abc");
    const i3s = detect("https://tiles.example.com/arcgis/rest/services/SF/SceneServer/layers/0");
    const tileset = detect("https://data.example.com/city/tileset.json");
    for (const match of [google, i3s]) {
      assert.equal(
        unsupportedDetectedUrlTitleKey(match, "arcgis", true),
        "plugin.3d-tiles.arcgisSourceUnsupported",
      );
      assert.equal(unsupportedDetectedUrlTitleKey(match, "maplibre"), null);
      // Without the deck overlay the view takes no 3D Tiles at all, and says so.
      assert.equal(
        unsupportedDetectedUrlTitleKey(match, "arcgis", false),
        "renderer.layerArcgisViewUnsupported",
      );
    }
    assert.equal(unsupportedDetectedUrlTitleKey(tileset, "arcgis", true), null);
    // The hub greys out what the panel refuses by the panel's own check, not by
    // its reason for the match: it reads this URL as a tileset.json, and the
    // panel as an I3S one, which it refuses in the ArcGIS view.
    const underSceneServer = detect("https://data.example.com/SceneServer/layers/0/tileset.json");
    assert.equal(underSceneServer.reasonKey, "threeDTiles");
    assert.equal(
      unsupportedDetectedUrlTitleKey(underSceneServer, "arcgis", true),
      "plugin.3d-tiles.arcgisSourceUnsupported",
    );
    // Other sources keep the Add Data menu's own check.
    assert.equal(
      unsupportedDetectedUrlTitleKey(detect("https://data.example.com/garden.splat"), "arcgis"),
      "renderer.layerArcgisUnsupported",
    );
    assert.ok(en.plugin["3d-tiles"].arcgisSourceUnsupported);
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
