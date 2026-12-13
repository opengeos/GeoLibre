import { useEffect, useMemo, useRef } from "react";
import { useAppStore, type ProjectComment } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import type { Geometry } from "geojson";
import type { Map as MapLibreMap } from "maplibre-gl";
import { useShallow } from "zustand/react/shallow";
import { mountProjectedElement } from "../../lib/projected-map-overlay";

interface CommentMapOverlayProps {
  mapControllerRef: React.RefObject<MapEngine | null>;
  mapReadyGeneration: number;
  onSelectComment?: (commentId: string) => void;
  showResolved?: boolean;
}

function extractGeometryCoords(geometry: Geometry | null | undefined): [number, number] | null {
  if (!geometry) return null;
  if (geometry.type === "Point" && Array.isArray(geometry.coordinates)) {
    return geometry.coordinates as [number, number];
  }
  if (geometry.type === "MultiPoint" && Array.isArray(geometry.coordinates?.[0])) {
    return geometry.coordinates[0] as [number, number];
  }
  if (geometry.type === "LineString" && Array.isArray(geometry.coordinates?.[0])) {
    return geometry.coordinates[0] as [number, number];
  }
  if (geometry.type === "MultiLineString" && Array.isArray(geometry.coordinates?.[0]?.[0])) {
    return geometry.coordinates[0][0] as [number, number];
  }
  if (geometry.type === "Polygon" && Array.isArray(geometry.coordinates?.[0]?.[0])) {
    return geometry.coordinates[0][0] as [number, number];
  }
  if (geometry.type === "MultiPolygon" && Array.isArray(geometry.coordinates?.[0]?.[0]?.[0])) {
    return geometry.coordinates[0][0][0] as [number, number];
  }
  if (geometry.type === "GeometryCollection" && Array.isArray(geometry.geometries)) {
    for (const g of geometry.geometries) {
      const coords = extractGeometryCoords(g);
      if (coords) return coords;
    }
  }
  return null;
}

export function resolveCommentCoordinates(
  comment: ProjectComment,
  map: MapLibreMap | null,
): [number, number] | null {
  // 1. Direct lngLat on point or feature anchor
  if (comment.anchor.lngLat) {
    return comment.anchor.lngLat;
  }

  // 2. Query rendered features on active layer
  if (comment.anchor.type === "feature" && map) {
    const { layerId, featureId } = comment.anchor;
    const storeLayer = useAppStore.getState().layers.find((l) => l.id === layerId);
    const sourceIds = new Set(
      storeLayer && Array.isArray(storeLayer.metadata?.sourceIds)
        ? (storeLayer.metadata.sourceIds as string[])
        : [layerId],
    );
    const styleLayers = map.getStyle()?.layers ?? [];
    const validLayers: string[] = [];
    for (const sl of styleLayers) {
      const slSource = "source" in sl && typeof sl.source === "string" ? sl.source : undefined;
      if (sl.id === layerId || (slSource && sourceIds.has(slSource))) {
        try {
          if (map.getLayer(sl.id)) {
            validLayers.push(sl.id);
          }
        } catch {
          // ignore layer lookup error
        }
      }
    }
    if (validLayers.length === 0 && map.getLayer(layerId)) {
      validLayers.push(layerId);
    }

    if (validLayers.length > 0) {
      try {
        const features = map.queryRenderedFeatures(undefined, {
          layers: validLayers,
          filter: ["==", ["id"], featureId],
        });
        if (features.length > 0 && features[0].geometry) {
          const coords = extractGeometryCoords(features[0].geometry);
          if (coords) return coords;
        }
      } catch {
        // Ignore query errors
      }
    }
  }

  // 3. Fallback to GeoJSON features in store layers. This path is renderer
  // neutral and also covers Mapbox, whose engine deliberately exposes no
  // MapLibre map instance.
  if (comment.anchor.type === "feature") {
    const { layerId, featureId } = comment.anchor;
    const layer = useAppStore.getState().layers.find((l) => l.id === layerId);
    if (layer?.geojson?.features) {
      const feat = layer.geojson.features.find((f) => String(f.id) === String(featureId));
      if (feat?.geometry) {
        const coords = extractGeometryCoords(feat.geometry);
        if (coords) return coords;
      }
    }
  }

  return null;
}

export function CommentMapOverlay({
  mapControllerRef,
  mapReadyGeneration,
  onSelectComment,
  showResolved = false,
}: CommentMapOverlayProps): null {
  const comments = useAppStore((s) => s.comments);
  const featureAnchorLayerIds = useMemo(
    () =>
      new Set(
        comments.flatMap((comment) =>
          comment.anchor.type === "feature" ? [comment.anchor.layerId] : [],
        ),
      ),
    [comments],
  );
  // Rebuild pins when an anchored layer's geometry or source mapping changes,
  // but not for unrelated layer mutations such as opacity slider updates.
  const featureAnchorLayerInputs = useAppStore(
    useShallow((s) =>
      s.layers.flatMap((layer) =>
        featureAnchorLayerIds.has(layer.id)
          ? [layer.id, layer.geojson, layer.metadata?.sourceIds]
          : [],
      ),
    ),
  );
  const markerDisposersRef = useRef<Array<() => void>>([]);
  const primaryRenderer = useAppStore((s) => s.primaryRenderer);

  useEffect(() => {
    const engine = mapControllerRef.current;
    if (!engine) return;
    const map = engine.getMap();

    const renderMarkers = () => {
      // Clear existing markers
      markerDisposersRef.current.forEach((dispose) => dispose());
      markerDisposersRef.current = [];

      comments.forEach((comment, idx) => {
        if (comment.resolved && !showResolved) return;

        const coords = resolveCommentCoordinates(comment, map);
        if (!coords) return;

        const pinColor = comment.author?.color || "#3b82f6";

        // MapLibre writes its geographic translate transform onto the marker
        // element itself. Keep that outer element transform-free and animate a
        // child instead; a hover transform on `container` would replace
        // MapLibre's translate and make the marker jump across the viewport.
        const container = document.createElement("div");
        container.className = "geolibre-comment-marker relative cursor-pointer select-none";
        container.style.zIndex = comment.resolved ? "9" : "10";

        const hoverTarget = document.createElement("div");
        hoverTarget.className =
          "origin-bottom transition-transform duration-150 ease-out hover:scale-[1.15]";

        // Build the pin with DOM APIs so the author color is set as a style
        // property, never interpolated into markup — defense-in-depth against
        // a hand-edited project file with a hostile color value.
        const pin = document.createElement("div");
        pin.style.cssText = [
          "display:flex",
          "align-items:center",
          "justify-content:center",
          "width:28px",
          "height:28px",
          "border-radius:50% 50% 50% 0",
          "transform:rotate(-45deg)",
          `border:2px solid ${comment.resolved ? "#10b981" : "#ffffff"}`,
          "box-shadow:0 4px 10px rgba(0,0,0,0.35)",
          `opacity:${comment.resolved ? 0.65 : 1}`,
        ].join(";");
        pin.style.backgroundColor = pinColor;

        const label = document.createElement("span");
        label.style.cssText =
          "transform:rotate(45deg);color:#ffffff;font-size:11px;font-weight:700;font-family:system-ui,sans-serif;line-height:1";
        label.textContent = `#${idx + 1}`;
        pin.appendChild(label);
        hoverTarget.appendChild(pin);
        container.appendChild(hoverTarget);

        container.addEventListener("click", (e) => {
          e.stopPropagation();
          onSelectComment?.(comment.id);
        });

        markerDisposersRef.current.push(
          mountProjectedElement(engine, container, coords, "bottom").remove,
        );
      });
    };

    renderMarkers();

    return () => {
      markerDisposersRef.current.forEach((dispose) => dispose());
      markerDisposersRef.current = [];
    };
  }, [
    comments,
    featureAnchorLayerInputs,
    showResolved,
    primaryRenderer,
    mapReadyGeneration,
    mapControllerRef,
    onSelectComment,
  ]);

  return null;
}
