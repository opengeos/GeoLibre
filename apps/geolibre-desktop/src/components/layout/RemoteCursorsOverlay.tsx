import { useAppStore, type CollaborationPresence } from "@geolibre/core";
import { useEffect, useRef } from "react";
import type { RefObject } from "react";
import type { MapEngine } from "@geolibre/map";
import {
  appendCursorTrailPoint,
  renderCursorTrail,
  type CursorTrailMap,
} from "../../lib/collab-presence";
import {
  mountProjectedElement,
  mountProjectedExtent,
  type ProjectedElementHandle,
  type ProjectedExtentHandle,
} from "../../lib/projected-map-overlay";

interface TrailDotOverlay {
  handle: ProjectedElementHandle;
  element: HTMLDivElement;
}

interface ParticipantOverlays {
  cursor?: ProjectedElementHandle;
  cursorElement?: HTMLDivElement;
  extent?: ProjectedExtentHandle;
  trailDots?: TrailDotOverlay[];
  color?: string;
}

const TRAIL_MAX_POINTS = 10;
const TRAIL_MAX_AGE_MS = 2200;
const TRAIL_TICK_MS = 150;

/**
 * Renders remote participants' presence on the map during a live session:
 * cursors, fading cursor trails, and viewport outlines as renderer-neutral
 * projected DOM overlays.
 *
 * Non-visual component (returns null) — it imperatively attaches to the live map
 * via the engine render surface. It owns and tears down only its own elements,
 * so it is independent of the map style and deck.gl overlay lifecycles.
 *
 * @param mapControllerRef - Ref to the live map controller.
 */
export function RemoteCursorsOverlay({
  mapControllerRef,
  mapReadyGeneration,
}: {
  mapControllerRef: RefObject<MapEngine | null>;
  mapReadyGeneration: number;
}): null {
  const presence = useAppStore((s) => s.collaboration.presence);
  const isActive = useAppStore((s) => s.collaboration.isActive);
  const primaryRenderer = useAppStore((s) => s.primaryRenderer);
  const overlaysRef = useRef<Map<string, ParticipantOverlays>>(new Map());
  const trailsRef = useRef<CursorTrailMap>({});
  const engineRef = useRef<MapEngine | null>(null);

  useEffect(() => {
    const engine = mapControllerRef.current;
    if (engineRef.current !== engine || !isActive) {
      clearOverlays(overlaysRef.current);
      trailsRef.current = {};
      engineRef.current = engine;
    }
    if (!engine || !isActive) return;

    const now = Date.now();
    const participantIds = new Set(Object.keys(presence));
    for (const [id, overlays] of overlaysRef.current) {
      if (!participantIds.has(id)) {
        removeParticipantOverlay(overlays);
        overlaysRef.current.delete(id);
        if (Object.prototype.hasOwnProperty.call(trailsRef.current, id)) {
          const nextTrails: Record<string, CursorTrailMap[string]> = { ...trailsRef.current };
          delete nextTrails[id];
          trailsRef.current = nextTrails;
        }
      }
    }

    for (const [id, participant] of Object.entries(presence)) {
      const overlays = overlaysRef.current.get(id) ?? {};
      overlays.color = participant.color;
      if (participant.cursor) {
        const existingTrail = trailsRef.current[id];
        const lastPoint = existingTrail?.[existingTrail.length - 1];
        const cursorMoved =
          !lastPoint ||
          lastPoint.lng !== participant.cursor.lng ||
          lastPoint.lat !== participant.cursor.lat;
        if (cursorMoved) {
          trailsRef.current = appendCursorTrailPoint(
            trailsRef.current,
            id,
            participant.cursor,
            now,
            {
              maxPoints: TRAIL_MAX_POINTS,
              maxAgeMs: TRAIL_MAX_AGE_MS,
            },
          );
        }
        if (overlays.cursor) {
          if (overlays.cursorElement) updateCursorElement(overlays.cursorElement, participant);
          overlays.cursor.setCoordinate([participant.cursor.lng, participant.cursor.lat]);
        } else {
          const cursorElement = createCursorElement(participant);
          overlays.cursor = mountProjectedElement(
            engine,
            cursorElement,
            [participant.cursor.lng, participant.cursor.lat],
            "top-left",
          );
          overlays.cursorElement = cursorElement;
        }
      } else {
        overlays.cursor?.remove();
        delete overlays.cursor;
        delete overlays.cursorElement;
      }

      syncTrailDots(engine, overlays, trailsRef.current, id, participant.color, now);

      if (participant.view?.bbox) {
        if (overlays.extent) {
          overlays.extent.setExtent(participant.view.bbox);
          overlays.extent.setColor(participant.color);
        } else {
          overlays.extent = mountProjectedExtent(engine, participant.view.bbox, participant.color);
        }
      } else {
        overlays.extent?.remove();
        delete overlays.extent;
      }
      overlaysRef.current.set(id, overlays);
    }
  }, [presence, isActive, primaryRenderer, mapReadyGeneration, mapControllerRef]);

  // Smoothly fade out and prune cursor trail dots as they age even while peers stop moving.
  useEffect(() => {
    if (!isActive) return;
    const timer = window.setInterval(() => {
      const engine = engineRef.current;
      if (!engine) return;
      const now = Date.now();
      for (const [id, overlays] of overlaysRef.current) {
        if (!overlays.trailDots || overlays.trailDots.length === 0) continue;
        syncTrailDots(engine, overlays, trailsRef.current, id, overlays.color ?? "#3b82f6", now);
      }
    }, TRAIL_TICK_MS);
    return () => window.clearInterval(timer);
  }, [isActive]);

  useEffect(
    () => () => {
      clearOverlays(overlaysRef.current);
      trailsRef.current = {};
      engineRef.current = null;
    },
    [],
  );

  return null;
}

function syncTrailDots(
  engine: MapEngine,
  overlays: ParticipantOverlays,
  trails: CursorTrailMap,
  clientId: string,
  color: string,
  now: number,
): void {
  const rendered = renderCursorTrail(trails, clientId, now, { maxAgeMs: TRAIL_MAX_AGE_MS });
  // Drop the newest point only when a live cursor head already sits on top of it;
  // when the peer cursor leaves the map, keep all unexpired trail points visible.
  const trailPoints = overlays.cursor
    ? rendered.length > 1
      ? rendered.slice(0, -1)
      : []
    : rendered;
  const existing = overlays.trailDots ?? [];

  while (existing.length > trailPoints.length) {
    existing.pop()?.handle.remove();
  }

  for (let i = 0; i < trailPoints.length; i++) {
    const pt = trailPoints[i];
    const opacity = (pt.opacity * 0.65).toFixed(3);
    const size = Math.max(4, Math.round(4 + pt.opacity * 4));
    const slot = existing[i];
    if (slot) {
      slot.element.style.background = color;
      slot.element.style.opacity = opacity;
      slot.element.style.width = `${size}px`;
      slot.element.style.height = `${size}px`;
      slot.handle.setCoordinate([pt.lng, pt.lat]);
    } else {
      const el = createTrailDotElement(color, opacity, size);
      const handle = mountProjectedElement(engine, el, [pt.lng, pt.lat], "top-left");
      existing.push({ handle, element: el });
    }
  }
  overlays.trailDots = existing;
}

function createTrailDotElement(color: string, opacity: string, size: number): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "geolibre-collab-cursor-trail";
  el.style.cssText =
    "pointer-events:none;border-radius:9999px;transform:translate(-50%,-50%);box-shadow:0 0 2px rgba(0,0,0,.25);will-change:transform,opacity;";
  el.style.background = color;
  el.style.opacity = opacity;
  el.style.width = `${size}px`;
  el.style.height = `${size}px`;
  return el;
}

function removeParticipantOverlay(entry: ParticipantOverlays): void {
  entry.cursor?.remove();
  entry.extent?.remove();
  if (entry.trailDots) {
    for (const dot of entry.trailDots) dot.handle.remove();
  }
}

function clearOverlays(overlays: Map<string, ParticipantOverlays>): void {
  for (const entry of overlays.values()) {
    removeParticipantOverlay(entry);
  }
  overlays.clear();
}

const SVG_NS = "http://www.w3.org/2000/svg";

// `color` and `displayName` come from a remote participant and are stored and
// re-broadcast by the relay without trust. Build the cursor with DOM/SVG APIs
// and set the color as an attribute/style property (never interpolated into
// markup) so a hostile value can't become executable markup — the server also
// validates `color`, but this is the defense-in-depth client half.
function createCursorElement(p: CollaborationPresence): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "geolibre-collab-cursor";
  el.style.cssText =
    "pointer-events:none;display:flex;align-items:flex-start;gap:2px;transform:translate(-2px,-2px);will-change:transform;";
  el.appendChild(createCursorSvg(p.color));
  const label = document.createElement("span");
  label.className = "geolibre-collab-cursor-label";
  label.style.cssText =
    "color:#fff;font-size:11px;line-height:1;padding:2px 5px;border-radius:6px;white-space:nowrap;margin-top:10px;box-shadow:0 1px 2px rgba(0,0,0,.3);";
  label.style.background = p.color;
  label.textContent = p.displayName;
  el.appendChild(label);
  return el;
}

function updateCursorElement(el: HTMLElement, p: CollaborationPresence): void {
  const path = el.querySelector<SVGPathElement>("path");
  if (path) path.setAttribute("fill", p.color);
  const label = el.querySelector<HTMLElement>(".geolibre-collab-cursor-label");
  if (label) {
    label.style.background = p.color;
    label.textContent = p.displayName;
  }
}

// Inline SVG arrow cursor tinted with the participant's color, built with DOM
// APIs so the color is set as an attribute rather than injected into markup.
function createCursorSvg(color: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "18");
  svg.setAttribute("height", "18");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M3 2l7.5 18 2.2-7.3L20 10.5 3 2z");
  path.setAttribute("fill", color);
  path.setAttribute("stroke", "#fff");
  path.setAttribute("stroke-width", "1.2");
  path.setAttribute("stroke-linejoin", "round");
  svg.appendChild(path);
  return svg;
}
