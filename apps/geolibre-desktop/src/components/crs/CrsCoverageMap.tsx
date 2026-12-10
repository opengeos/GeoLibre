import type { GeoJSONSource, Map as MapLibreMap, StyleSpecification } from "maplibre-gl";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import {
  coverageCenter,
  coverageFeature,
  coverageFitBounds,
  coverageWidth,
  type CoverageBounds,
} from "../../lib/crs-coverage";

/** The graticule drawn under the coverage, so the map reads without a basemap. */
function graticule(): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  for (let lng = -180; lng <= 180; lng += 30) {
    const coordinates: [number, number][] = [];
    for (let lat = -85; lat <= 85; lat += 5) coordinates.push([lng, lat]);
    features.push({
      type: "Feature",
      properties: {},
      geometry: { type: "LineString", coordinates },
    });
  }
  for (let lat = -60; lat <= 60; lat += 30) {
    const coordinates: [number, number][] = [];
    for (let lng = -180; lng <= 180; lng += 5) coordinates.push([lng, lat]);
    features.push({
      type: "Feature",
      properties: {},
      geometry: { type: "LineString", coordinates },
    });
  }
  return { type: "FeatureCollection", features };
}

const EMPTY: GeoJSON.FeatureCollection = { type: "FeatureCollection", features: [] };

/** A globe with a graticule and the OpenStreetMap raster underneath when online. */
const buildStyle = (): StyleSpecification => ({
  version: 8,
  projection: { type: "globe" },
  sources: {
    osm: {
      type: "raster",
      tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
      tileSize: 256,
      maxzoom: 6,
      attribution:
        '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors',
    },
    graticule: { type: "geojson", data: graticule() },
    coverage: { type: "geojson", data: EMPTY },
  },
  layers: [
    { id: "background", type: "background", paint: { "background-color": "#dbe9f4" } },
    { id: "osm", type: "raster", source: "osm", paint: { "raster-opacity": 0.85 } },
    {
      id: "graticule",
      type: "line",
      source: "graticule",
      paint: { "line-color": "#6b7f94", "line-width": 0.6, "line-opacity": 0.5 },
    },
    {
      id: "coverage-fill",
      type: "fill",
      source: "coverage",
      paint: { "fill-color": "#e11d48", "fill-opacity": 0.25 },
    },
    {
      id: "coverage-line",
      type: "line",
      source: "coverage",
      paint: { "line-color": "#e11d48", "line-width": 2 },
    },
  ],
});

export interface CrsCoverageMapProps {
  /** `[west, south, east, north]` in degrees. */
  bounds: CoverageBounds;
  className?: string;
}

/**
 * A small globe showing a system's area of use. The area is a box from the
 * registry, drawn along meridians and parallels (see `crs-coverage.ts`), so the
 * caption says so. Where WebGL is not available the box is still reported as
 * text by the details next to it, so nothing depends on this map drawing.
 *
 * @param props - The box to show.
 */
export function CrsCoverageMap({ bounds, className }: CrsCoverageMapProps): ReactElement {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const readyRef = useRef(false);
  const boundsRef = useRef(bounds);
  boundsRef.current = bounds;
  const [failed, setFailed] = useState(false);

  // Draw the current box on the map once its style is up, and bring it into view.
  const show = (map: MapLibreMap) => {
    const box = boundsRef.current;
    const source = map.getSource("coverage") as GeoJSONSource | undefined;
    if (!source) return;
    void source.setData(coverageFeature(box));
    const width = coverageWidth(box);
    const height = box[3] - box[1];
    if (width > 120 || height > 100) {
      map.jumpTo({ center: coverageCenter(box), zoom: 0.8 });
    } else {
      map.fitBounds(coverageFitBounds(box), { padding: 24, maxZoom: 7, duration: 0 });
    }
  };

  useEffect(() => {
    let cancelled = false;
    let created: MapLibreMap | null = null;
    const container = containerRef.current;
    if (!container) return;
    void import("maplibre-gl")
      .then((maplibre) => {
        if (cancelled) return;
        const map = new maplibre.Map({
          container,
          style: buildStyle(),
          center: [0, 20],
          zoom: 0.8,
          interactive: true,
          attributionControl: { compact: true },
        });
        created = map;
        mapRef.current = map;
        // Not "load": that one waits for the basemap tiles, and the box does not need them.
        map.on("style.load", () => {
          readyRef.current = true;
          show(map);
        });
      })
      .catch(() => {
        // No WebGL (or the library failed to load): the details still give the box as text.
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      readyRef.current = false;
      mapRef.current = null;
      created?.remove();
    };
    // `show` reads the latest bounds through a ref; the map is built once.
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (map && readyRef.current) show(map);
  }, [bounds]);

  return (
    <figure className={className}>
      <div
        ref={containerRef}
        role="group"
        aria-label={t("crsExplorer.coverage.mapLabel")}
        className="h-48 w-full overflow-hidden rounded-md border bg-muted"
      />
      <figcaption className="mt-1 text-[11px] text-muted-foreground">
        {failed ? t("crsExplorer.coverage.noMap") : t("crsExplorer.coverage.caption")}
      </figcaption>
    </figure>
  );
}
