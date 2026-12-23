import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { strToU8, zipSync } from "fflate";
import {
  dataUrlParameters,
  serviceUrlParameter,
  stacUrlParameter,
  fetchRemoteData,
  isKmlDownload,
  isStreamedLidarUrl,
  layerPointsAt,
  loadDataUrlBatch,
  mapboxStyleForDataLayer,
  parseRasterUrlStyle,
} from "../apps/geolibre-desktop/src/lib/data-url";

const collection = (id: string) => ({
  type: "FeatureCollection" as const,
  features: [{ type: "Feature" as const, id, properties: {}, geometry: null }],
});

describe("stacUrlParameter", () => {
  it("reads an http(s) STAC URL, decoded", () => {
    assert.equal(
      stacUrlParameter("?stac=https%3A%2F%2Fstac.example.com%2Fcollections%2Fsst%3Fx%3D1"),
      "https://stac.example.com/collections/sst?x=1",
    );
  });

  it("ignores a missing, blank, or non-http value", () => {
    assert.equal(stacUrlParameter("?data=https://example.com/a.geojson"), null);
    assert.equal(stacUrlParameter("?stac="), null);
    assert.equal(stacUrlParameter("?stac=javascript:alert(1)"), null);
    assert.equal(stacUrlParameter("?stac=file:///etc/passwd"), null);
  });
});

describe("serviceUrlParameter", () => {
  it("accepts supported service-prefill links", () => {
    assert.deepEqual(
      serviceUrlParameter(
        "?add=xyz&serviceUrl=https%3A%2F%2Ftiles.example.com%2F%7Bz%7D%2F%7Bx%7D%2F%7By%7D.png",
      ),
      {
        kind: "xyz",
        url: "https://tiles.example.com/{z}/{x}/{y}.png",
        layer: null,
        styleUrl: null,
      },
    );
  });

  it("carries the requested layer and a vector tileset's style", () => {
    assert.deepEqual(
      serviceUrlParameter(
        "?add=wfs&serviceUrl=https%3A%2F%2Fmaps.example.com%2Fwfs&serviceLayer=osm%3Awater_areas",
      ),
      {
        kind: "wfs",
        url: "https://maps.example.com/wfs",
        layer: "osm:water_areas",
        styleUrl: null,
      },
    );
    assert.deepEqual(
      serviceUrlParameter(
        "?add=ogc-vector-tiles&serviceUrl=https%3A%2F%2Ftiles.example.com%2F%7Bz%7D%2F%7Bx%7D%2F%7By%7D.pbf&serviceStyle=https%3A%2F%2Ftiles.example.com%2Fstyle.json",
      ),
      {
        kind: "ogc-vector-tiles",
        url: "https://tiles.example.com/{z}/{x}/{y}.pbf",
        layer: null,
        styleUrl: "https://tiles.example.com/style.json",
      },
    );
  });

  it("prefills a WCS endpoint, leaving its braces alone", () => {
    // WCS is a KVP service, not a tile template, so a vendor parameter that
    // encodes a brace reaches the server exactly as the link carried it.
    assert.deepEqual(
      serviceUrlParameter(
        "?add=wcs&serviceUrl=https%3A%2F%2Felevation.example.com%2FWCSServer%3Ftoken%3Da%257Bb%257Dc",
      ),
      {
        kind: "wcs",
        url: "https://elevation.example.com/WCSServer?token=a%7Bb%7Dc",
        layer: null,
        styleUrl: null,
      },
    );
  });

  it("restores tile-template braces only for the kinds that use them", () => {
    // A WMS token that legitimately encodes a brace must reach the server as it
    // was signed, not as a literal brace.
    assert.equal(
      serviceUrlParameter(
        "?add=wms&serviceUrl=https%3A%2F%2Fmaps.example.com%2Fwms%3Ftoken%3Da%257Bb%257Dc",
      )?.url,
      "https://maps.example.com/wms?token=a%7Bb%7Dc",
    );
    assert.equal(
      serviceUrlParameter(
        "?add=wmts&serviceUrl=https%3A%2F%2Ftiles.example.com%2Fwmts%3FTileMatrix%3D%257Bz%257D",
      )?.url,
      "https://tiles.example.com/wmts?TileMatrix={z}",
    );
  });

  it("ignores a blank layer and a non-web style link", () => {
    assert.deepEqual(
      serviceUrlParameter(
        "?add=wms&serviceUrl=https://maps.example.com/wms&serviceLayer=%20&serviceStyle=file:///tmp/style.json",
      ),
      { kind: "wms", url: "https://maps.example.com/wms", layer: null, styleUrl: null },
    );
  });

  it("restores lower-case encoded tile-template braces", () => {
    assert.deepEqual(
      serviceUrlParameter(
        "?add=xyz&serviceUrl=https://tiles.example.com/%257bz%257d/%257bx%257d/%257by%257d.png",
      ),
      {
        kind: "xyz",
        url: "https://tiles.example.com/{z}/{x}/{y}.png",
        layer: null,
        styleUrl: null,
      },
    );
  });

  it("opens a vector tileset carried by its style alone", () => {
    // A style that names its tiles inline is the whole service: the tileset
    // field stays empty and the style is resolved for both.
    assert.deepEqual(
      serviceUrlParameter(
        "?add=ogc-vector-tiles&serviceStyle=https://tiles.example.com/style.json",
      ),
      {
        kind: "ogc-vector-tiles",
        url: "",
        layer: null,
        styleUrl: "https://tiles.example.com/style.json",
      },
    );
  });

  it("rejects unsupported kinds and non-web URLs", () => {
    assert.equal(serviceUrlParameter("?add=bogus&serviceUrl=https://example.com"), null);
    assert.equal(serviceUrlParameter("?add=xyz&serviceUrl=file:///tmp/tiles"), null);
    // Every other kind still needs a service URL: a style cannot stand in.
    assert.equal(
      serviceUrlParameter("?add=wms&serviceStyle=https://x.example.com/style.json"),
      null,
    );
    assert.equal(serviceUrlParameter("?add=ogc-vector-tiles"), null);
  });
});

describe("per-file ZIP styles", () => {
  const style = {
    version: 8,
    layers: [
      { id: "shared-label", type: "symbol" },
      { id: "parks-fill", source: "parks", type: "fill" },
      { id: "counties-fill", source: "counties.geojson", type: "fill" },
      { id: "roads-line", source: "folder/roads.json", type: "line" },
    ],
  };

  it("keeps shared layers and layers whose source matches the filename stem", () => {
    const selected = mapboxStyleForDataLayer(style, "parks") as typeof style;
    assert.deepEqual(
      selected.layers.map((layer) => layer.id),
      ["shared-label", "parks-fill"],
    );
  });

  it("normalizes source paths and GeoJSON extensions", () => {
    const counties = mapboxStyleForDataLayer(style, "counties") as typeof style;
    const roads = mapboxStyleForDataLayer(style, "roads") as typeof style;
    assert.deepEqual(
      counties.layers.map((layer) => layer.id),
      ["shared-label", "counties-fill"],
    );
    assert.deepEqual(
      roads.layers.map((layer) => layer.id),
      ["shared-label", "roads-line"],
    );
  });

  it("preserves legacy styles that do not declare sources", () => {
    const shared = { version: 8, layers: [{ id: "fill", type: "fill" }] };
    assert.equal(mapboxStyleForDataLayer(shared, "parks"), shared);
  });
});

describe("raster URL styles", () => {
  it("accepts renderer state for an RGB raster", () => {
    assert.deepEqual(
      parseRasterUrlStyle({
        mode: "rgb",
        bands: [4, 3, 2],
        rescale: [
          [0, 3000],
          [0, 3000],
          [0, 3000],
        ],
        opacity: 0.8,
        gamma: 1.1,
        stretch: "sqrt",
      }),
      {
        mode: "rgb",
        bands: [4, 3, 2],
        rescale: [
          [0, 3000],
          [0, 3000],
          [0, 3000],
        ],
        opacity: 0.8,
        gamma: 1.1,
        stretch: "sqrt",
      },
    );
  });

  it("accepts single-band colormap settings", () => {
    assert.deepEqual(
      parseRasterUrlStyle({
        mode: "single",
        bands: [1],
        colormap: "viridis",
        reversed: true,
        nodata: "auto",
      }),
      { mode: "single", bands: [1], colormap: "viridis", reversed: true, nodata: "auto" },
    );
  });

  it("rejects invalid raster settings", () => {
    assert.throws(() => parseRasterUrlStyle({ opacity: 2 }), /between 0 and 1/);
    assert.throws(() => parseRasterUrlStyle({ bands: [0, 1] }), /positive integer/);
    assert.throws(() => parseRasterUrlStyle({ stretch: "cubic" }), /linear, log, or sqrt/);
    assert.throws(() => parseRasterUrlStyle({ version: 8, layers: [] }), /supported raster fields/);
  });
});

describe("data URL deep links", () => {
  it("parses data and style URLs, including an encoded REST endpoint query", () => {
    const endpoint = "https://api.example.com/features?category=parks&limit=20";
    const style = "https://example.com/parks.style.json";
    const parsed = dataUrlParameters(
      `?data=${encodeURIComponent(endpoint)}&style=${encodeURIComponent(style)}`,
    );
    assert.equal(parsed?.[0]?.dataUrl, endpoint);
    assert.equal(parsed?.[0]?.styleUrl, style);
  });

  it("parses raw, unencoded data and style URLs as documented", () => {
    // The spelling docs/user-guide/embedding.md leads with: `:` and `/` are legal
    // in a query value, so a plain https URL needs no encodeURIComponent.
    const parsed = dataUrlParameters(
      "?data=https://assets.geolibre.app/data/places.geojson" +
        "&style=https://assets.geolibre.app/data/sample.style.json",
    );
    assert.equal(parsed?.[0]?.dataUrl, "https://assets.geolibre.app/data/places.geojson");
    assert.equal(parsed?.[0]?.styleUrl, "https://assets.geolibre.app/data/sample.style.json");

    // Only the first `=` of each `&`-delimited pair separates name from value,
    // so a nested `=` survives unencoded — the docs tell readers not to escape it.
    const nested = dataUrlParameters("?data=https://api.example.com/features?category=parks");
    assert.equal(nested?.[0]?.dataUrl, "https://api.example.com/features?category=parks");
  });

  it("parses repeated data URLs and pairs repeated styles by position", () => {
    assert.deepEqual(
      dataUrlParameters(
        "?data=https://example.com/roads.geojson" +
          "&data=https://example.com/buildings.parquet" +
          "&style=https://example.com/roads.style.json" +
          "&style=https://example.com/buildings.style.json",
      ),
      [
        {
          dataUrl: "https://example.com/roads.geojson",
          styleUrl: "https://example.com/roads.style.json",
          dataType: null,
        },
        {
          dataUrl: "https://example.com/buildings.parquet",
          styleUrl: "https://example.com/buildings.style.json",
          dataType: null,
        },
      ],
    );
  });

  it("allows an empty positional style when only a later dataset is styled", () => {
    assert.deepEqual(
      dataUrlParameters(
        "?data=https://example.com/roads.geojson" +
          "&data=https://example.com/dem.tif" +
          "&style=&style=https://example.com/dem.style.json",
      ),
      [
        { dataUrl: "https://example.com/roads.geojson", styleUrl: null, dataType: null },
        {
          dataUrl: "https://example.com/dem.tif",
          styleUrl: "https://example.com/dem.style.json",
          dataType: null,
        },
      ],
    );
  });

  it("pairs repeated dataType hints by position and keeps plugin hint names", () => {
    const endpoint = "https://api.example.com/download/42?token=abc";
    assert.deepEqual(
      dataUrlParameters(
        "?data=https://example.com/roads.geojson" +
          `&data=${encodeURIComponent(endpoint)}` +
          "&data=https://example.com/dem.tif" +
          "&dataType=&dataType=LiDAR&dataType=isoxml",
      ),
      [
        { dataUrl: "https://example.com/roads.geojson", styleUrl: null, dataType: null },
        { dataUrl: endpoint, styleUrl: null, dataType: "lidar" },
        { dataUrl: "https://example.com/dem.tif", styleUrl: null, dataType: "isoxml" },
      ],
    );
  });

  it("drops a dataType hint that is not a lower-case [a-z0-9-] name of at most 32 characters", () => {
    const data =
      "?data=https://example.com/a&data=https://example.com/b&data=https://example.com/c";
    assert.deepEqual(
      dataUrlParameters(
        `${data}&dataType=${"x".repeat(33)}&dataType=has_underscore&dataType=${encodeURIComponent("a b")}`,
      )?.map((entry) => entry.dataType),
      [null, null, null],
    );
    assert.equal(
      dataUrlParameters(`?data=https://example.com/a&dataType=${"x".repeat(32)}`)?.[0]?.dataType,
      "x".repeat(32),
    );
  });

  it("warns about a malformed dataType hint it drops, but not about an empty one", () => {
    const seen: string[] = [];
    const original = console.warn;
    console.warn = (message: unknown) => void seen.push(String(message));
    try {
      dataUrlParameters("?data=https://example.com/a&data=https://example.com/b&dataType=Bad_Name");
      dataUrlParameters("?data=https://example.com/a&dataType=");
    } finally {
      console.warn = original;
    }
    assert.equal(seen.length, 1);
    assert.match(seen[0]!, /dataType.*bad_name/);
  });

  it("rejects non-http data URLs", () => {
    assert.equal(dataUrlParameters("?data=file:///tmp/private.geojson"), null);
  });

  it("loads an extensionless REST endpoint that returns a FeatureCollection", async () => {
    let requested = "";
    const endpoint = "https://api.example.com/v1/features?limit=10";
    const fetchImpl = (async (url: string) => {
      requested = url;
      return Response.json(collection("park"));
    }) as unknown as typeof fetch;
    const result = await fetchRemoteData(endpoint, { fetchImpl });
    assert.equal(requested, endpoint);
    assert.equal(result.kind, "geojson");
    if (result.kind === "geojson") assert.equal(result.layers[0]?.data.features[0]?.id, "park");
  });

  it("loads every GeoJSON file in a ZIP as a separate layer", async () => {
    const archive = zipSync({
      "areas/parks.geojson": strToU8(JSON.stringify(collection("parks"))),
      "roads.json": strToU8(JSON.stringify(collection("roads"))),
      "readme.txt": strToU8("ignored"),
    });
    const fetchImpl = (async () => new Response(archive)) as unknown as typeof fetch;
    const result = await fetchRemoteData("https://example.com/bundle.zip", { fetchImpl });
    assert.equal(result.kind, "geojson");
    if (result.kind === "geojson")
      assert.deepEqual(
        result.layers.map((layer) => layer.name),
        ["parks", "roads"],
      );
  });

  it("detects a ZIP returned by an extensionless REST API endpoint", async () => {
    const archive = zipSync({
      "cities.geojson": strToU8(JSON.stringify(collection("cities"))),
      "counties.geojson": strToU8(JSON.stringify(collection("counties"))),
    });
    const fetchImpl = (async () =>
      new Response(archive, {
        headers: { "Content-Type": "application/zip" },
      })) as unknown as typeof fetch;
    const result = await fetchRemoteData("https://api.example.com/v1/export?format=geojson", {
      fetchImpl,
    });
    assert.equal(result.kind, "geojson");
    if (result.kind === "geojson")
      assert.deepEqual(
        result.layers.map((layer) => layer.name),
        ["cities", "counties"],
      );
  });

  it("detects an API ZIP by its file signature when the content type is generic", async () => {
    const archive = zipSync({ "places.geojson": strToU8(JSON.stringify(collection("places"))) });
    const fetchImpl = (async () =>
      new Response(archive, {
        headers: { "Content-Type": "application/octet-stream" },
      })) as unknown as typeof fetch;
    const result = await fetchRemoteData("https://api.example.com/download/42", { fetchImpl });
    assert.equal(result.kind, "geojson");
    if (result.kind === "geojson") assert.equal(result.layers[0]?.name, "places");
  });

  it("recognizes a COG without downloading the whole raster", async () => {
    let fetched = false;
    const fetchImpl = (async () => {
      fetched = true;
      throw new Error("unexpected");
    }) as unknown as typeof fetch;
    const result = await fetchRemoteData("https://example.com/elevation.tif?token=abc", {
      fetchImpl,
    });
    assert.equal(result.kind, "cog");
    assert.equal(fetched, false);
  });

  it("recognizes PMTiles without downloading the archive", async () => {
    let fetched = false;
    const fetchImpl = (async () => {
      fetched = true;
      throw new Error("unexpected");
    }) as unknown as typeof fetch;
    const result = await fetchRemoteData("https://example.com/basemap.pmtiles?token=abc", {
      fetchImpl,
    });
    assert.deepEqual(result, {
      kind: "pmtiles",
      name: "basemap",
      url: "https://example.com/basemap.pmtiles?token=abc",
    });
    assert.equal(fetched, false);
  });

  it("recognizes Parquet and GeoParquet without downloading the file eagerly", async () => {
    let fetched = false;
    const fetchImpl = (async () => {
      fetched = true;
      throw new Error("unexpected");
    }) as unknown as typeof fetch;
    const parquet = await fetchRemoteData("https://example.com/countries.parquet", { fetchImpl });
    const geoparquet = await fetchRemoteData("https://example.com/roads.geoparquet", {
      fetchImpl,
    });
    assert.deepEqual(parquet, {
      kind: "vector",
      name: "countries",
      url: "https://example.com/countries.parquet",
      format: "geoparquet",
    });
    assert.deepEqual(geoparquet, {
      kind: "vector",
      name: "roads",
      url: "https://example.com/roads.geoparquet",
      format: "geoparquet",
    });
    assert.equal(fetched, false);
  });

  it("recognizes streamed COPC and EPT point clouds without fetching them", async () => {
    let fetched = false;
    const fetchImpl = (async () => {
      fetched = true;
      throw new Error("unexpected");
    }) as unknown as typeof fetch;
    const cases: [string, string][] = [
      ["https://s3.amazonaws.com/hobu-lidar/autzen-classified.copc.laz", "autzen-classified"],
      ["https://example.com/tile.copc.laz?token=abc", "tile"],
      ["https://example.com/autzen/ept.json", "autzen"],
      // A virtual point cloud lists tiles and streams them, so it is never downloaded whole.
      ["https://example.com/lidar/county.vpc", "county"],
      ["https://example.com/lidar/county.vpc?token=abc", "county"],
    ];
    for (const [url, name] of cases) {
      assert.deepEqual(await fetchRemoteData(url, { fetchImpl }), { kind: "lidar", name, url });
    }
    assert.equal(fetched, false);
  });

  /** A server answering a one-byte range request for a file of `size` bytes. */
  const rangeServer = (size: number, requests: { url: string; range: string | null }[] = []) =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(input),
        range: new Headers(init?.headers).get("range"),
      });
      return new Response(new Uint8Array(1), {
        status: 206,
        headers: { "Content-Range": `bytes 0-0/${size}`, "Content-Length": "1" },
      });
    }) as unknown as typeof fetch;

  it("checks the size of a LAS/LAZ file the LiDAR control downloads whole", async () => {
    const requests: { url: string; range: string | null }[] = [];
    const fetchImpl = rangeServer(80 * 1024 * 1024, requests);
    const cases: [string, string][] = [
      ["https://example.com/tile.LAZ?token=abc", "tile"],
      ["https://example.com/survey.las", "survey"],
    ];
    for (const [url, name] of cases) {
      assert.deepEqual(await fetchRemoteData(url, { fetchImpl }), { kind: "lidar", name, url });
    }
    // One byte each, carrying the token the link came with.
    assert.deepEqual(requests, [
      { url: "https://example.com/tile.LAZ?token=abc", range: "bytes=0-0" },
      { url: "https://example.com/survey.las", range: "bytes=0-0" },
    ]);
  });

  it("refuses a whole-download point cloud past the download ceiling", async () => {
    await assert.rejects(
      fetchRemoteData("https://example.com/huge.laz", {
        fetchImpl: rangeServer(300 * 1024 * 1024),
      }),
      /too large to open from a URL \(300 MB\).*COPC/,
    );
  });

  it("lets a point cloud through when the server reports no size", async () => {
    const fetchImpl = (async () =>
      new Response(new Uint8Array(1), { status: 206 })) as unknown as typeof fetch;
    const url = "https://example.com/survey.las";
    assert.deepEqual(await fetchRemoteData(url, { fetchImpl }), {
      kind: "lidar",
      name: "survey",
      url,
    });
  });

  it("lets a point cloud through when the size check cannot get past CORS", async () => {
    // `Range` forces a preflight a plain download endpoint may reject, which
    // fetch reports as a TypeError; maplibre-gl-lidar then falls back to a
    // plain GET, so the probe must not fail the load on its behalf.
    const url = "https://api.example.com/download/42";
    for (const fetchImpl of [
      (async () => {
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch,
      (async () => new Response(null, { status: 416 })) as unknown as typeof fetch,
    ]) {
      assert.deepEqual(await fetchRemoteData(url, { fetchImpl, dataType: "lidar" }), {
        kind: "lidar",
        name: "42",
        url,
      });
    }
  });

  it("stops at an aborted size check", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = (async () => {
      throw new DOMException("The operation was aborted", "AbortError");
    }) as unknown as typeof fetch;
    await assert.rejects(
      fetchRemoteData("https://example.com/survey.las", {
        fetchImpl,
        signal: controller.signal,
      }),
      { name: "AbortError" },
    );
  });

  it("reports an endpoint that refuses the size check", async () => {
    const fetchImpl = (async () =>
      new Response("unauthorized", { status: 401 })) as unknown as typeof fetch;
    await assert.rejects(
      fetchRemoteData("https://api.example.com/download/42", { fetchImpl, dataType: "lidar" }),
      /HTTP 401/,
    );
  });

  it("treats an extensionless endpoint as LiDAR when hinted", async () => {
    const requests: { url: string; range: string | null }[] = [];
    const url = "https://api.example.com/download/42?token=abc";
    assert.deepEqual(
      await fetchRemoteData(url, { fetchImpl: rangeServer(1024, requests), dataType: "lidar" }),
      { kind: "lidar", name: "42", url },
    );
    assert.deepEqual(requests, [{ url, range: "bytes=0-0" }]);
  });

  it("mirrors maplibre-gl-lidar's streaming routing", () => {
    assert.equal(isStreamedLidarUrl("https://example.com/a.copc.laz"), true);
    assert.equal(isStreamedLidarUrl("https://example.com/a.COPC.LAZ?token=x"), true);
    assert.equal(isStreamedLidarUrl("https://example.com/autzen/ept.json"), true);
    assert.equal(isStreamedLidarUrl("https://example.com/autzen/ept.json?token=x"), true);
    assert.equal(isStreamedLidarUrl("https://example.com/tiles.vpc"), true);
    assert.equal(isStreamedLidarUrl("https://example.com/tiles.VPC?token=x"), true);
    assert.equal(isStreamedLidarUrl("https://example.com/tiles.vpc.json"), false);
    assert.equal(isStreamedLidarUrl("https://example.com/a.laz"), false);
    assert.equal(isStreamedLidarUrl("https://api.example.com/download/42"), false);
  });

  it("names a file whose path carries a literal percent sign", async () => {
    const fetchImpl = (async () => {
      throw new Error("unexpected");
    }) as unknown as typeof fetch;
    const result = await fetchRemoteData("https://example.com/slope-100%.tif", { fetchImpl });
    assert.equal(result.kind, "cog");
    if (result.kind === "cog") assert.equal(result.name, "slope-100%");
  });

  it("refuses a response whose advertised length exceeds the download ceiling", async () => {
    const fetchImpl = (async () =>
      new Response(strToU8("{}"), {
        headers: { "Content-Length": String(400 * 1024 * 1024) },
      })) as unknown as typeof fetch;
    await assert.rejects(
      fetchRemoteData("https://api.example.com/export", { fetchImpl }),
      /too large to open from a URL \(400 MB\)/,
    );
  });

  it("stops reading a chunked response that streams past the ceiling", async () => {
    const chunk = new Uint8Array(8 * 1024 * 1024);
    let served = 0;
    let cancelled = false;
    const fetchImpl = (async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            served += 1;
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
          },
        }),
      )) as unknown as typeof fetch;
    await assert.rejects(
      fetchRemoteData("https://api.example.com/stream", { fetchImpl }),
      /too large to open from a URL/,
    );
    assert.equal(cancelled, true);
    // The ceiling is 250 MB, so an endless 8 MB stream is cut off well before
    // it could have buffered an unbounded body.
    assert.ok(served <= 34, `read ${served} chunks`);
  });
});

describe("KML/KMZ data URLs", () => {
  const kmz = () =>
    zipSync({
      "doc.kml": strToU8('<kml xmlns="http://www.opengis.net/kml/2.2"><Document/></kml>'),
    });

  it("hands a .kmz to the KML importer instead of reading it as zipped GeoJSON", async () => {
    const fetchImpl = (async () =>
      new Response(kmz(), {
        headers: { "Content-Type": "application/vnd.google-earth.kmz" },
      })) as unknown as typeof fetch;
    const result = await fetchRemoteData("https://data.example.com/landmarks.kmz", { fetchImpl });
    assert.equal(result.kind, "kml");
    if (result.kind === "kml") {
      assert.equal(result.name, "landmarks");
      assert.equal(result.file.name, "landmarks.kmz");
      assert.equal(result.file.type, "application/vnd.google-earth.kmz");
    }
  });

  it("names an extensionless KMZ download from its payload", async () => {
    const fetchImpl = (async () =>
      new Response(kmz(), {
        headers: { "Content-Disposition": 'attachment; filename="export.kmz"' },
      })) as unknown as typeof fetch;
    const result = await fetchRemoteData("https://api.example.com/export?id=7", { fetchImpl });
    assert.equal(result.kind, "kml");
    if (result.kind === "kml") assert.match(result.file.name, /\.kmz$/);
  });

  it("recognizes KML by extension, media type, or attachment name", () => {
    assert.equal(isKmlDownload("kmz", "", ""), true);
    assert.equal(isKmlDownload("kml", "", ""), true);
    assert.equal(isKmlDownload("", "application/vnd.google-earth.kml+xml", ""), true);
    assert.equal(isKmlDownload("", "", 'attachment; filename="a.kml"'), true);
    assert.equal(isKmlDownload("zip", "application/zip", 'attachment; filename="a.zip"'), false);
  });
});

describe("layerPointsAt", () => {
  it("matches a PMTiles layer recorded behind the pmtiles:// protocol", () => {
    const url = "https://data.example.com/buildings.pmtiles";
    const layer = { source: { url: `pmtiles://${url}` }, sourcePath: `pmtiles://${url}` };
    assert.equal(layerPointsAt(layer as never, url), true);
    assert.equal(layerPointsAt(layer as never, "https://data.example.com/other.pmtiles"), false);
  });

  it("matches a plain source path or source URL", () => {
    const url = "https://data.example.com/a.parquet";
    assert.equal(layerPointsAt({ source: {}, sourcePath: url } as never, url), true);
    assert.equal(layerPointsAt({ source: { url } } as never, url), true);
  });
});

describe("loadDataUrlBatch", () => {
  const options = () => {
    const removed: string[] = [];
    const reported: unknown[] = [];
    return {
      removed,
      reported,
      removeLayer: (id: string) => removed.push(id),
      onEntryError: (error: unknown) => reported.push(error),
    };
  };

  it("keeps the entries that load when another fails, and reports the failure", async () => {
    const opts = options();
    const failure = new Error("The ZIP archive does not contain any GeoJSON files.");
    const ids = await loadDataUrlBatch(
      ["a", "bad", "c"],
      async (entry) => {
        if (entry === "bad") throw failure;
        return [`layer-${entry}`];
      },
      opts,
    );
    assert.deepEqual(ids, ["layer-a", "layer-c"]);
    assert.deepEqual(opts.reported, [failure]);
    assert.deepEqual(opts.removed, []);
  });

  it("rejects with the first error when nothing loads, still reporting the rest", async () => {
    const opts = options();
    const first = new Error("first");
    const second = new Error("second");
    await assert.rejects(
      loadDataUrlBatch(
        [first, second],
        async (error) => {
          throw error;
        },
        opts,
      ),
      first,
    );
    assert.deepEqual(opts.reported, [second]);
  });

  it("takes back the added layers when the load is aborted", async () => {
    const opts = options();
    await assert.rejects(
      loadDataUrlBatch(
        ["a", "b"],
        async (entry) => {
          if (entry === "b") throw new DOMException("aborted", "AbortError");
          return ["layer-a"];
        },
        opts,
      ),
      { name: "AbortError" },
    );
    assert.deepEqual(opts.removed, ["layer-a"]);
  });

  it("is not an error when an entry adds no layer of its own (a striped GeoTIFF)", async () => {
    const opts = options();
    assert.deepEqual(await loadDataUrlBatch(["striped"], async () => [], opts), []);
    assert.deepEqual(opts.reported, []);
  });
});
