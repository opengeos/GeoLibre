import { unwrapPolygonal, useAppStore } from "@geolibre/core";
import type { Point, Polygon } from "geojson";
import { mercatorFitZoom } from "./globe-fit-bounds";
import type { MapEngine, MapExtent } from "./map-engine";

type Center = [number, number];

export function searchBounds(raw: unknown): MapExtent | null {
  if (!Array.isArray(raw) || raw.length !== 4 || !raw.every(Number.isFinite)) return null;
  const [west, south, east, north] = raw;
  if (Math.abs(west) > 180 || Math.abs(east) > 180 || south < -90 || north > 90 || south > north)
    return null;
  return [west, south, east, north];
}

export function boundsCenter([west, south, east, north]: MapExtent): Center {
  const middle = (west + east + (east < west ? 360 : 0)) / 2;
  return [middle > 180 ? middle - 360 : middle, (south + north) / 2];
}

/** Fit the camera independently of the exact geometry used for highlighting. */
export function focusSearchResult(
  engine: MapEngine | null,
  center: Center,
  bounds: MapExtent | null,
  polygon?: Polygon,
  zoom?: number,
  pointZoom = 13,
  requestedPitch = 0,
): (() => void) | null {
  const store = useAppStore.getState();
  const { minZoom, maxZoom, maxPitch } = store.preferences.map;
  const pitch = Number.isFinite(requestedPitch)
    ? Math.max(0, Math.min(maxPitch, requestedPitch))
    : 0;
  const ceiling = Math.max(minZoom, Math.min(maxZoom, 20));
  const clamp = (value: number) => Math.max(minZoom, Math.min(ceiling, value));
  const current = engine?.readView().zoom ?? store.mapView.zoom;
  let level = clamp(
    Number.isFinite(zoom)
      ? zoom!
      : Math.max(pointZoom, Number.isFinite(current) ? current : pointZoom),
  );
  let geometry: Point | Polygon = { type: "Point", coordinates: center };
  let fit = false;
  let target = center;
  if (bounds) {
    const [west, south, rawEast, north] = bounds;
    // Keep the short crossing continuous for GL and for the polygon outline.
    const east = rawEast < west ? rawEast + 360 : rawEast;
    if (east > west && north > south) {
      geometry = polygon
        ? (unwrapPolygonal(polygon, (west + east) / 2) as Polygon)
        : {
            type: "Polygon",
            coordinates: [
              [
                [west, south],
                [east, south],
                [east, north],
                [west, north],
                [west, south],
              ],
            ],
          };
    }
    if (!Number.isFinite(zoom) && (east > west || north > south)) {
      const canvas = engine?.getRenderSurface?.()?.getCanvas();
      const width = canvas?.clientWidth || 512;
      const height = canvas?.clientHeight || 512;
      const padding = Math.min(40, Math.floor(Math.min(width, height) / 5));
      const extent: MapExtent = [west, south, east, north];
      const fitZoom = mercatorFitZoom(extent, { width, height }, padding);
      if (fitZoom !== null) {
        // Cesium's raw rectangle fit bypasses project zoom and terrain range
        // limits. Its flyTo converts the fitted zoom to a ground-relative range.
        level = clamp(fitZoom);
        target = boundsCenter(bounds);
        if (engine && engine.kind !== "cesium") {
          engine.fitBounds(extent, { padding, maxZoom: ceiling, pitch });
          fit = true;
        }
      }
    }
  }
  if (!engine) {
    store.setMapView({ center: target, zoom: level, pitch });
    return null;
  }
  if (!fit)
    engine.flyTo({
      center: target,
      zoom: level,
      pitch,
      ...(engine.kind === "cesium" && { bearing: 0 }),
    });
  return engine.showSearchResult(geometry);
}
