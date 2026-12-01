import type { GeoLibreProject, ProjectControlSetting } from "@geolibre/core";
import { Bookmark, createElement, X } from "lucide";
import * as maplibregl from "maplibre-gl";
import { getPreviewLocale, previewI18n } from "./preview-i18n";

const tBookmarks = previewI18n.getFixedT(null, "translation", "mcpPreview.bookmarks");
const tControls = previewI18n.getFixedT(null, "translation", "mcpPreview.controls");

const MAX_PREVIEW_BOOKMARKS = 200;

/** Controls rendered or honored natively by the MCP preview. */
export const SUPPORTED_PREVIEW_CONTROL_IDS: ReadonlySet<string> = new Set([
  "navigation",
  "compass",
  "scale",
  "globe",
  "fullscreen",
  "coordinates",
  "attribution",
  "bookmark",
]);

export type ScaleUnit = "metric" | "imperial" | "nautical";

export interface PreviewControlsPlan {
  showZoom: boolean;
  showCompass: boolean;
  scale: { enabled: boolean; unit: ScaleUnit };
  globe: boolean;
  fullscreen: boolean;
  coordinates: boolean;
  attribution: boolean;
  bookmarkOpenOnStart: boolean;
  unrenderedControls: string[];
}

interface ParsedControlSetting {
  visible: boolean;
  options: Record<string, string | number | boolean>;
}

function readControlSetting(
  controls: Record<string, boolean | ProjectControlSetting> | undefined,
  key: string,
): ParsedControlSetting | null {
  if (!controls || !Object.prototype.hasOwnProperty.call(controls, key)) return null;
  const raw = controls[key];
  if (typeof raw === "boolean") return { visible: raw, options: {} };
  if (raw && typeof raw === "object") {
    const { visible, ...options } = raw;
    return { visible: visible === true, options };
  }
  return null;
}

function normalizeScaleUnit(value: unknown): ScaleUnit {
  if (value === "imperial" || value === "nautical") return value;
  return "metric";
}

/** Resolve configured `project.interaction?.controls` into a preview controls plan. */
export function planPreviewControls(project: GeoLibreProject): PreviewControlsPlan {
  const controls = project.interaction?.controls;
  const navigation = readControlSetting(controls, "navigation");
  const compass = readControlSetting(controls, "compass");
  const scale = readControlSetting(controls, "scale");
  const globe = readControlSetting(controls, "globe");
  const fullscreen = readControlSetting(controls, "fullscreen");
  const coordinates = readControlSetting(controls, "coordinates");
  const attribution = readControlSetting(controls, "attribution");
  const bookmark = readControlSetting(controls, "bookmark");

  const showZoom = navigation ? navigation.visible : true;
  const showCompass = compass ? compass.visible : showZoom;

  const unrenderedControls: string[] = [];
  if (controls) {
    for (const key of Object.keys(controls)) {
      if (SUPPORTED_PREVIEW_CONTROL_IDS.has(key)) continue;
      const parsed = readControlSetting(controls, key);
      if (parsed?.visible) unrenderedControls.push(key);
    }
  }

  return {
    showZoom,
    showCompass,
    scale: {
      enabled: scale?.visible === true,
      unit: normalizeScaleUnit(scale?.options.unit),
    },
    globe: globe?.visible === true,
    fullscreen: fullscreen?.visible === true,
    coordinates: coordinates?.visible === true,
    attribution: attribution ? attribution.visible : true,
    bookmarkOpenOnStart: bookmark?.visible === true,
    unrenderedControls,
  };
}

const coordinateFormatters = new Map<string, Intl.NumberFormat>();

function getCoordinateFormatter(locale: string): Intl.NumberFormat {
  let formatter = coordinateFormatters.get(locale);
  if (!formatter) {
    if (coordinateFormatters.size >= 16) coordinateFormatters.clear();
    formatter = new Intl.NumberFormat(locale, {
      minimumFractionDigits: 4,
      maximumFractionDigits: 4,
      useGrouping: false,
    });
    coordinateFormatters.set(locale, formatter);
  }
  return formatter;
}

/** Format a longitude/latitude pair with locale-aware decimal formatting. */
export function formatCoordinateReadout(
  lng: number,
  lat: number,
  locale = getPreviewLocale(),
): string {
  let wrappedLng = ((((lng + 180) % 360) + 360) % 360) - 180;
  if (Object.is(wrappedLng, -0)) wrappedLng = 0;
  const clampedLat = Math.max(-90, Math.min(90, lat));
  const fmt = getCoordinateFormatter(locale);
  return tControls("coordinatesFormat", {
    lng: fmt.format(wrappedLng),
    lat: fmt.format(clampedLat),
  });
}

/** Lightweight read-only MapLibre IControl showing pointer lon/lat coordinates. */
export class CoordinatesPreviewControl implements maplibregl.IControl {
  private container: HTMLDivElement | null = null;
  private map: maplibregl.Map | null = null;
  private pointerLngLat: { lng: number; lat: number } | null = null;
  private onMouseMove: ((event: maplibregl.MapMouseEvent) => void) | null = null;
  private onMoveEnd: (() => void) | null = null;
  private onMouseLeave: (() => void) | null = null;

  onAdd(map: maplibregl.Map): HTMLElement {
    this.map = map;
    const el = document.createElement("div");
    el.className = "maplibregl-ctrl preview-coordinates-control";
    el.dir = "ltr";
    el.setAttribute("aria-label", tControls("coordinatesRegion"));
    el.setAttribute("aria-live", "off");
    this.container = el;

    const showCenter = (): void => {
      const center = map.getCenter();
      this.renderCoords(center.lng, center.lat);
    };

    this.onMouseMove = (event) => {
      this.pointerLngLat = { lng: event.lngLat.lng, lat: event.lngLat.lat };
      this.renderCoords(event.lngLat.lng, event.lngLat.lat);
    };
    this.onMoveEnd = () => {
      if (!this.pointerLngLat) showCenter();
    };
    this.onMouseLeave = () => {
      this.pointerLngLat = null;
      showCenter();
    };

    map.on("mousemove", this.onMouseMove);
    map.on("moveend", this.onMoveEnd);
    map.getCanvas?.()?.addEventListener("mouseleave", this.onMouseLeave);
    showCenter();
    return el;
  }

  onRemove(): void {
    if (this.map) {
      if (this.onMouseMove) this.map.off("mousemove", this.onMouseMove);
      if (this.onMoveEnd) this.map.off("moveend", this.onMoveEnd);
      if (this.onMouseLeave) {
        this.map.getCanvas?.()?.removeEventListener("mouseleave", this.onMouseLeave);
      }
    }
    this.container?.remove();
    this.container = null;
    this.map = null;
    this.pointerLngLat = null;
    this.onMouseMove = null;
    this.onMoveEnd = null;
    this.onMouseLeave = null;
  }

  updateLocale(): void {
    if (!this.container) return;
    this.container.setAttribute("aria-label", tControls("coordinatesRegion"));
    const target = this.pointerLngLat ?? this.map?.getCenter();
    if (target) this.renderCoords(target.lng, target.lat);
  }

  private renderCoords(lng: number, lat: number): void {
    if (this.container) {
      this.container.textContent = formatCoordinateReadout(lng, lat);
    }
  }
}

export interface AttachedPreviewControls {
  plan: PreviewControlsPlan;
  updateLocale(): void;
  dispose(): void;
}

/** Mount all configured MapLibre controls on `map` according to `project.interaction?.controls`. */
export function attachPreviewControls(
  map: Pick<maplibregl.Map, "addControl" | "removeControl">,
  project: GeoLibreProject,
  options: { fullscreenContainer?: HTMLElement } = {},
): AttachedPreviewControls {
  const plan = planPreviewControls(project);
  const mounted: maplibregl.IControl[] = [];
  let coordsControl: CoordinatesPreviewControl | null = null;

  const mount = (control: maplibregl.IControl, position: maplibregl.ControlPosition): void => {
    map.addControl(control, position);
    mounted.push(control);
  };

  if (plan.showZoom || plan.showCompass) {
    mount(
      new maplibregl.NavigationControl({
        showZoom: plan.showZoom,
        showCompass: plan.showCompass,
      }),
      "top-right",
    );
  }
  if (plan.globe && typeof maplibregl.GlobeControl === "function") {
    mount(new maplibregl.GlobeControl(), "top-right");
  }
  if (plan.fullscreen && typeof maplibregl.FullscreenControl === "function") {
    mount(
      new maplibregl.FullscreenControl(
        options.fullscreenContainer ? { container: options.fullscreenContainer } : undefined,
      ),
      "top-right",
    );
  }
  if (plan.scale.enabled && typeof maplibregl.ScaleControl === "function") {
    mount(new maplibregl.ScaleControl({ maxWidth: 120, unit: plan.scale.unit }), "bottom-left");
  }
  if (plan.coordinates) {
    coordsControl = new CoordinatesPreviewControl();
    mount(coordsControl, "bottom-left");
  }

  return {
    plan,
    updateLocale() {
      coordsControl?.updateLocale();
    },
    dispose() {
      for (const control of mounted.splice(0).reverse()) {
        try {
          map.removeControl(control);
        } catch {
          // Map may already be torn down.
        }
      }
      coordsControl = null;
    },
  };
}

export interface PreviewBookmarkItem {
  id: string;
  name: string;
  lng: number;
  lat: number;
  zoom: number;
  pitch: number;
  bearing: number;
  groupName?: string;
  visibleLayerIds?: string[];
}

function readGroupNames(rawGroups: unknown): Map<string, string> {
  const names = new Map<string, string>();
  if (!Array.isArray(rawGroups)) return names;
  for (const item of rawGroups) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    if (id && name) names.set(id, name);
  }
  return names;
}

function pushBookmarks(
  rawList: unknown,
  groupNames: ReadonlyMap<string, string>,
  seen: Set<string>,
  out: PreviewBookmarkItem[],
): void {
  if (!Array.isArray(rawList)) return;
  for (let index = 0; index < rawList.length; index += 1) {
    if (out.length >= MAX_PREVIEW_BOOKMARKS) break;
    const raw = rawList[index];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const lng = typeof rec.lng === "number" && Number.isFinite(rec.lng) ? rec.lng : null;
    const lat = typeof rec.lat === "number" && Number.isFinite(rec.lat) ? rec.lat : null;
    const zoom = typeof rec.zoom === "number" && Number.isFinite(rec.zoom) ? rec.zoom : null;
    if (lng === null || lat === null || zoom === null) continue;
    if (lng < -180 || lng > 180 || lat < -90 || lat > 90 || zoom < 0 || zoom > 24) continue;
    const rawId = typeof rec.id === "string" ? rec.id.trim() : "";
    const id = rawId || `bookmark-${out.length + 1}-${index}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const pitch =
      typeof rec.pitch === "number" && Number.isFinite(rec.pitch)
        ? Math.min(85, Math.max(0, rec.pitch))
        : 0;
    const bearing =
      typeof rec.bearing === "number" && Number.isFinite(rec.bearing)
        ? ((rec.bearing % 360) + 360) % 360
        : 0;
    const groupId = typeof rec.groupId === "string" ? rec.groupId.trim() : "";
    const groupName = groupId ? groupNames.get(groupId) : undefined;
    const extra =
      rec.extra && typeof rec.extra === "object" && !Array.isArray(rec.extra)
        ? (rec.extra as Record<string, unknown>)
        : undefined;
    const visibleLayerIds = Array.isArray(extra?.visibleLayerIds)
      ? extra.visibleLayerIds.filter((value): value is string => typeof value === "string")
      : undefined;

    out.push({
      id,
      name:
        typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : tBookmarks("untitled"),
      lng,
      lat,
      zoom,
      pitch,
      bearing,
      ...(groupName ? { groupName } : {}),
      ...(visibleLayerIds ? { visibleLayerIds } : {}),
    });
  }
}

function readComponentsBookmarkBlobs(project: GeoLibreProject): Array<Record<string, unknown>> {
  const blobs: Array<Record<string, unknown>> = [];
  const settingsComp = project.plugins?.settings?.["maplibre-gl-components"];
  if (settingsComp && typeof settingsComp === "object" && !Array.isArray(settingsComp)) {
    blobs.push(settingsComp as Record<string, unknown>);
  }
  const legacyStates = (
    project.plugins as
      | (GeoLibreProject["plugins"] & { pluginStates?: Record<string, unknown> })
      | undefined
  )?.pluginStates;
  const legacyComp = legacyStates?.components ?? legacyStates?.["maplibre-gl-components"];
  if (legacyComp && typeof legacyComp === "object" && !Array.isArray(legacyComp)) {
    blobs.push(legacyComp as Record<string, unknown>);
  }
  return blobs;
}

/**
 * Extract saved bookmarks from `project.bookmarks` and any legacy
 * `plugins.settings["maplibre-gl-components"]` / `plugins.pluginStates.components` blobs.
 */
export function extractPreviewBookmarks(project: GeoLibreProject): PreviewBookmarkItem[] {
  const seen = new Set<string>();
  const out: PreviewBookmarkItem[] = [];
  const projectGroupNames = readGroupNames(project.bookmarkGroups);
  pushBookmarks(project.bookmarks, projectGroupNames, seen, out);

  for (const blob of readComponentsBookmarkBlobs(project)) {
    const mergedGroups = new Map(projectGroupNames);
    for (const [id, name] of readGroupNames(blob.bookmarkGroups ?? blob.groups)) {
      if (!mergedGroups.has(id)) mergedGroups.set(id, name);
    }
    pushBookmarks(blob.bookmarks, mergedGroups, seen, out);
    const nested = blob.bookmark;
    if (Array.isArray(nested)) {
      pushBookmarks(nested, mergedGroups, seen, out);
    } else if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const nestedRec = nested as Record<string, unknown>;
      for (const [id, name] of readGroupNames(nestedRec.groups ?? nestedRec.bookmarkGroups)) {
        if (!mergedGroups.has(id)) mergedGroups.set(id, name);
      }
      pushBookmarks(nestedRec.bookmarks, mergedGroups, seen, out);
    }
  }
  return out;
}

export interface BookmarksPanelHandlers {
  onSelect(bookmark: PreviewBookmarkItem): void;
  onClose(): void;
}

/** Render the read-only Bookmarks jump-to list into `container`. */
export function renderBookmarksPanel(
  container: HTMLElement,
  bookmarks: readonly PreviewBookmarkItem[],
  handlers: BookmarksPanelHandlers,
): void {
  container.replaceChildren();
  container.setAttribute("aria-label", tBookmarks("title"));

  const header = document.createElement("div");
  header.className = "preview-panel-header";

  const titleGroup = document.createElement("div");
  titleGroup.className = "preview-panel-title-group";
  const heading = document.createElement("h2");
  heading.className = "preview-panel-title";
  heading.textContent = tBookmarks("title");
  titleGroup.append(heading);

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "preview-icon-btn";
  closeBtn.dataset.bookmarksAction = "close";
  closeBtn.setAttribute("aria-label", tBookmarks("close"));
  closeBtn.title = tBookmarks("close");
  closeBtn.append(createElement(X, { width: 14, height: 14, "aria-hidden": "true" }));
  closeBtn.addEventListener("click", () => handlers.onClose());

  header.append(titleGroup, closeBtn);
  container.append(header);

  const body = document.createElement("div");
  body.className = "preview-panel-body";

  if (bookmarks.length === 0) {
    const empty = document.createElement("p");
    empty.className = "preview-panel-empty";
    empty.textContent = tBookmarks("empty");
    body.append(empty);
    container.append(body);
    return;
  }

  const list = document.createElement("ul");
  list.className = "bookmark-list";
  const zoomFmt = new Intl.NumberFormat(getPreviewLocale(), {
    minimumFractionDigits: 0,
    maximumFractionDigits: 1,
  });

  let lastGroup: string | undefined;
  for (const bookmark of bookmarks) {
    if (bookmark.groupName && bookmark.groupName !== lastGroup) {
      lastGroup = bookmark.groupName;
      const groupHeading = document.createElement("li");
      groupHeading.className = "bookmark-group-heading";
      groupHeading.textContent = bookmark.groupName;
      list.append(groupHeading);
    } else if (!bookmark.groupName) {
      lastGroup = undefined;
    }

    const li = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "bookmark-item";
    button.dataset.bookmarkId = bookmark.id;
    button.setAttribute("aria-label", tBookmarks("jumpTo", { name: bookmark.name }));

    const icon = createElement(Bookmark, {
      width: 13,
      height: 13,
      class: "bookmark-item-icon",
      "aria-hidden": "true",
    });
    const label = document.createElement("span");
    label.className = "bookmark-item-name";
    label.textContent = bookmark.name;
    label.title = bookmark.name;

    const zoomBadge = document.createElement("span");
    zoomBadge.className = "bookmark-item-zoom";
    zoomBadge.textContent = tBookmarks("zoomLabel", { zoom: zoomFmt.format(bookmark.zoom) });

    button.append(icon, label, zoomBadge);
    button.addEventListener("click", () => handlers.onSelect(bookmark));
    li.append(button);
    list.append(li);
  }

  body.append(list);
  container.append(body);
}
