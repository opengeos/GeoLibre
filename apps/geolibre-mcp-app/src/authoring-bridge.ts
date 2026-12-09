import {
  visiblePopupFields,
  type GeoLibreLayer,
  type GeoLibreProject,
  type LayerGroup,
} from "@geolibre/core";
import type { App, McpUiHostCapabilities } from "@modelcontextprotocol/ext-apps";
import type { Geometry, Position } from "geojson";
import { z } from "zod";
import type { IdentifiedFeatureItem } from "./feature-inspector";
import type { PreviewToolTransport } from "./network-consent";
import { previewI18n } from "./preview-i18n";
import type { AuthoringNotice } from "./status-banner";
import {
  diffLayerStyleDraft,
  extractLayerStyleDraft,
  getLayerStyleEditMode,
  type LayerStyleDraft,
  type LayerStyleEditMode,
} from "./style-editor";
import { classifyPreviewLayer } from "./unsupported-content";

const tFeature = previewI18n.getFixedT(null, "translation", "mcpPreview.feature");
const tLayers = previewI18n.getFixedT(null, "translation", "mcpPreview.layers");
const tStatus = previewI18n.getFixedT(null, "translation", "mcpPreview.status");

export const MAX_CONTEXT_PROPERTIES = 24;
export const MAX_CONTEXT_VALUE_LENGTH = 200;
export const MAX_CONTEXT_TEXT_LENGTH = 4000;
const MAX_GEOMETRY_POINTS_SCANNED = 50_000;

export interface PreviewCameraState {
  center: [number, number];
  zoom: number;
  bearing: number;
  pitch: number;
}

export type PreviewWriteResult =
  | {
      ok: true;
      projectVersion: string;
      mapView?: PreviewCameraState;
      layerVisibility?: Record<string, boolean>;
      appliedStyle?: Record<string, string | number>;
    }
  | {
      ok: false;
      code: "STALE_PROJECT";
      currentVersion?: string;
      error: string;
    }
  | {
      ok: false;
      code: "ERROR";
      error: string;
    };

export interface PreviewModelContextHost {
  getHostCapabilities(): McpUiHostCapabilities | undefined;
  updateModelContext: App["updateModelContext"];
  sendMessage: App["sendMessage"];
}

export interface ModelContextPayload {
  text: string;
  structuredContent: Record<string, unknown>;
}

export interface FeatureGeometrySummary {
  type: string;
  coordinates?: [number, number];
  bbox?: [number, number, number, number];
}

export interface SelectedFeatureContextInput {
  projectName?: string;
  projectPath?: string;
  item: IdentifiedFeatureItem;
  title: string;
  clickLngLat?: { lng: number; lat: number };
  camera: PreviewCameraState;
}

export interface SavedStateContextInput {
  projectName?: string;
  projectPath?: string;
  cameraSaved?: PreviewCameraState;
  visibilityChanges?: ReadonlyArray<{ id: string; name: string; visible: boolean }>;
  styleChange?: {
    layerId: string;
    layerName: string;
    appliedStyle: Record<string, string | number>;
  };
}

const cameraSchema = z.object({
  center: z.tuple([z.number().finite(), z.number().finite()]),
  zoom: z.number().finite(),
  bearing: z.number().finite().optional().default(0),
  pitch: z.number().finite().optional().default(0),
});

const writeSuccessSchema = z.object({
  ok: z.literal(true),
  projectVersion: z.string().min(1),
  mapView: cameraSchema.optional(),
  layerVisibility: z.record(z.string(), z.boolean()).optional(),
  appliedStyle: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});

const writeConflictSchema = z.object({
  ok: z.literal(false),
  code: z.literal("STALE_PROJECT"),
  currentVersion: z.string().optional(),
  error: z.string().min(1),
});

function roundCoord(value: number, decimals = 6): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function normalizeBearing(bearing: number): number {
  const mod = ((bearing % 360) + 360) % 360;
  return mod > 180 ? mod - 360 : mod;
}

/** Normalize a MapLibre or project camera object to bounded finite numbers. */
export function normalizeCameraState(view: {
  center: readonly [number, number] | [number, number];
  zoom: number;
  bearing?: number;
  pitch?: number;
}): PreviewCameraState {
  const lng = Number.isFinite(view.center[0]) ? Math.max(-180, Math.min(180, view.center[0])) : 0;
  const lat = Number.isFinite(view.center[1]) ? Math.max(-90, Math.min(90, view.center[1])) : 0;
  const zoom = Number.isFinite(view.zoom) ? Math.max(0, Math.min(24, view.zoom)) : 0;
  const bearing =
    typeof view.bearing === "number" && Number.isFinite(view.bearing)
      ? normalizeBearing(view.bearing)
      : 0;
  const pitch =
    typeof view.pitch === "number" && Number.isFinite(view.pitch)
      ? Math.max(0, Math.min(85, view.pitch))
      : 0;
  return {
    center: [roundCoord(lng, 6), roundCoord(lat, 6)],
    zoom: roundCoord(zoom, 3),
    bearing: roundCoord(bearing, 2),
    pitch: roundCoord(pitch, 2),
  };
}

/** Compare live camera state against the saved baseline with jitter tolerance. */
export function isCameraDirty(current: PreviewCameraState, saved: PreviewCameraState): boolean {
  const lngDiff = Math.abs(current.center[0] - saved.center[0]);
  const latDiff = Math.abs(current.center[1] - saved.center[1]);
  const zoomDiff = Math.abs(current.zoom - saved.zoom);
  const rawBearingDiff = Math.abs(
    normalizeBearing(current.bearing) - normalizeBearing(saved.bearing),
  );
  const bearingDiff = Math.min(rawBearingDiff, 360 - rawBearingDiff);
  const pitchDiff = Math.abs(current.pitch - saved.pitch);
  return (
    lngDiff > 1e-4 || latDiff > 1e-4 || zoomDiff > 0.02 || bearingDiff > 0.25 || pitchDiff > 0.25
  );
}

/** Return ids of layers hidden by any ancestor group (`group.visible === false`). */
export function getGroupHiddenLayerIds(
  layers: readonly Pick<GeoLibreLayer, "id" | "groupId">[],
  groups: readonly LayerGroup[] | undefined,
): Set<string> {
  const hidden = new Set<string>();
  if (!groups || groups.length === 0) return hidden;
  const byId = new Map(groups.map((group) => [group.id, group] as const));
  for (const layer of layers) {
    if (!layer.groupId) continue;
    const visited = new Set<string>();
    let currentId: string | undefined = layer.groupId;
    while (currentId && !visited.has(currentId)) {
      visited.add(currentId);
      const group = byId.get(currentId);
      if (!group) break;
      if (group.visible === false) {
        hidden.add(layer.id);
        break;
      }
      currentId = group.parentId;
    }
  }
  return hidden;
}

/** Collect only layer ids whose current visibility differs from the saved baseline. */
export function getDirtyLayerVisibility(
  current: ReadonlyMap<string, boolean>,
  saved: ReadonlyMap<string, boolean>,
  excludedIds?: ReadonlySet<string>,
): Record<string, boolean> {
  const dirty: Record<string, boolean> = {};
  for (const [layerId, savedVisible] of saved.entries()) {
    if (excludedIds?.has(layerId)) continue;
    const currentVisible = current.get(layerId);
    if (typeof currentVisible === "boolean" && currentVisible !== savedVisible) {
      dirty[layerId] = currentVisible;
    }
  }
  return dirty;
}

/** Parse the tool result from `save_map_preview_state` or `apply_map_preview_style`. */
export function parsePreviewWriteResponse(data: {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: unknown;
}): PreviewWriteResult {
  if (data.isError) {
    const message =
      data.content?.find((item) => item.type === "text")?.text ?? tStatus("writeRequestFailed");
    return { ok: false, code: "ERROR", error: message };
  }
  const conflict = writeConflictSchema.safeParse(data.structuredContent);
  if (conflict.success) {
    return {
      ok: false,
      code: "STALE_PROJECT",
      currentVersion: conflict.data.currentVersion,
      error: conflict.data.error,
    };
  }
  const success = writeSuccessSchema.safeParse(data.structuredContent);
  if (success.success) {
    return {
      ok: true,
      projectVersion: success.data.projectVersion,
      mapView: success.data.mapView ? normalizeCameraState(success.data.mapView) : undefined,
      layerVisibility: success.data.layerVisibility,
      appliedStyle: success.data.appliedStyle,
    };
  }
  return {
    ok: false,
    code: "ERROR",
    error: tStatus("unexpectedSaveResponse"),
  };
}

/** Persist explicit user-triggered camera and/or layer visibility changes. */
export async function saveMapPreviewState(
  callTool: PreviewToolTransport,
  params: {
    previewId: string;
    expectedVersion: string;
    mapView?: PreviewCameraState;
    layerVisibility?: Record<string, boolean>;
  },
): Promise<PreviewWriteResult> {
  const args: Record<string, unknown> = {
    preview_id: params.previewId,
    expected_version: params.expectedVersion,
  };
  if (params.mapView) args.map_view = normalizeCameraState(params.mapView);
  if (params.layerVisibility && Object.keys(params.layerVisibility).length > 0) {
    args.layer_visibility = params.layerVisibility;
  }
  try {
    const result = await callTool({ name: "save_map_preview_state", arguments: args });
    return parsePreviewWriteResponse(
      result as {
        isError?: boolean;
        content?: Array<{ type?: string; text?: string }>;
        structuredContent?: unknown;
      },
    );
  } catch (error) {
    return {
      ok: false,
      code: "ERROR",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Persist explicit user-triggered bounded style changes on one layer. */
export async function applyMapPreviewStyle(
  callTool: PreviewToolTransport,
  params: {
    previewId: string;
    expectedVersion: string;
    layerId: string;
    style: Record<string, string | number>;
  },
): Promise<PreviewWriteResult> {
  try {
    const result = await callTool({
      name: "apply_map_preview_style",
      arguments: {
        preview_id: params.previewId,
        expected_version: params.expectedVersion,
        layer_id: params.layerId,
        style: params.style,
      },
    });
    return parsePreviewWriteResponse(
      result as {
        isError?: boolean;
        content?: Array<{ type?: string; text?: string }>;
        structuredContent?: unknown;
      },
    );
  } catch (error) {
    return {
      ok: false,
      code: "ERROR",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

const CREDENTIAL_PARAM_RE =
  /^(?:api[_-]?key|access[_-]?token|token|auth|auth[_-]?key|authorization|bearer|secret|secret[_-]?key|client[_-]?secret|password|pwd|key|sig|signature|sas[_-]?token|subscription[_-]?key|x-amz-.*|x-goog-.*)$/i;

const INLINE_SECRET_RE =
  /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|pk\.[A-Za-z0-9._-]{12,}|sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,})\b/g;

function redactUrlCredentials(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
    }
    const keys = [...parsed.searchParams.keys()];
    for (const key of keys) {
      if (CREDENTIAL_PARAM_RE.test(key)) {
        parsed.searchParams.set(key, "REDACTED");
      }
    }
    return parsed.toString();
  } catch {
    return rawUrl.replace(/([?&][^=\s&]+)=[^&\s]+/g, "$1=REDACTED");
  }
}

/** Redact credential-like URLs and tokens and cap string length for model context. */
export function redactContextString(raw: string, maxLength = MAX_CONTEXT_VALUE_LENGTH): string {
  if (/^data:image\//i.test(raw.trim())) {
    return "[inline image omitted]";
  }
  let sanitized = raw.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => redactUrlCredentials(match));
  sanitized = sanitized.replace(INLINE_SECRET_RE, "[REDACTED]");
  sanitized = sanitized.replace(/[\r\n\t]+/g, " ").trim();
  if (sanitized.length > maxLength) {
    return `${sanitized.slice(0, Math.max(1, maxLength - 1))}…`;
  }
  return sanitized;
}

/** Redact user home directories or embedded URL credentials in a project path. */
export function redactContextPath(rawPath: string | undefined): string {
  if (!rawPath) return "";
  const normalized = rawPath.replace(/\\/g, "/").trim();
  if (!normalized) return "";
  if (/^https?:\/\//i.test(normalized)) {
    return redactUrlCredentials(normalized);
  }
  const homeRedacted = normalized
    .replace(/^\/(?:Users|home)\/[^/]+\//i, "~/")
    .replace(/^[A-Za-z]:\/Users\/[^/]+\//i, "~/");
  return redactContextString(homeRedacted, 180);
}

/** Compute bounded representative coordinates and bounding box from a GeoJSON geometry. */
export function extractFeatureGeometrySummary(
  geometry: Geometry | null | undefined,
  clickLngLat?: { lng: number; lat: number },
): FeatureGeometrySummary {
  const fallbackPoint: [number, number] | undefined =
    clickLngLat && Number.isFinite(clickLngLat.lng) && Number.isFinite(clickLngLat.lat)
      ? [roundCoord(clickLngLat.lng), roundCoord(clickLngLat.lat)]
      : undefined;

  if (!geometry) {
    return {
      type: "Unknown",
      ...(fallbackPoint ? { coordinates: fallbackPoint } : {}),
    };
  }

  if (geometry.type === "Point") {
    const pos = geometry.coordinates;
    if (
      Array.isArray(pos) &&
      pos.length >= 2 &&
      Number.isFinite(pos[0]) &&
      Number.isFinite(pos[1])
    ) {
      return {
        type: "Point",
        coordinates: [roundCoord(pos[0]), roundCoord(pos[1])],
      };
    }
    return {
      type: "Point",
      ...(fallbackPoint ? { coordinates: fallbackPoint } : {}),
    };
  }

  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  let count = 0;
  let truncated = false;

  const visitPosition = (pos: Position): void => {
    if (pos.length < 2 || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) return;
    if (count >= MAX_GEOMETRY_POINTS_SCANNED) {
      truncated = true;
      return;
    }
    count += 1;
    if (pos[0] < west) west = pos[0];
    if (pos[0] > east) east = pos[0];
    if (pos[1] < south) south = pos[1];
    if (pos[1] > north) north = pos[1];
  };

  const visitCoords = (coords: unknown): void => {
    if (truncated || !Array.isArray(coords) || coords.length === 0) {
      return;
    }
    if (typeof coords[0] === "number") {
      visitPosition(coords as Position);
      return;
    }
    for (const child of coords) {
      if (truncated) break;
      visitCoords(child);
    }
  };

  const visitGeometry = (geom: Geometry): void => {
    if (truncated || !geom) return;
    if (geom.type === "GeometryCollection") {
      for (const child of Array.isArray(geom.geometries) ? geom.geometries : []) {
        if (truncated) break;
        if (!child) continue;
        visitGeometry(child);
      }
      return;
    }
    visitCoords(geom.coordinates);
  };

  visitGeometry(geometry);

  if (count === 0) {
    return {
      type: geometry.type,
      ...(fallbackPoint ? { coordinates: fallbackPoint } : {}),
    };
  }

  if (truncated) {
    return {
      type: geometry.type,
      ...(fallbackPoint ? { coordinates: fallbackPoint } : {}),
    };
  }

  const bbox: [number, number, number, number] = [
    roundCoord(west),
    roundCoord(south),
    roundCoord(east),
    roundCoord(north),
  ];
  const representative: [number, number] = fallbackPoint ?? [
    roundCoord((west + east) / 2),
    roundCoord((south + north) / 2),
  ];
  return {
    type: geometry.type,
    coordinates: representative,
    bbox,
  };
}

const MAX_NESTED_DEPTH = 3;
const MAX_NESTED_ENTRIES = 12;
const MAX_CONTEXT_KEY_LENGTH = 80;
const MAX_CONTEXT_ID_LENGTH = 100;

function sanitizeNestedValue(
  value: unknown,
  depth: number,
  budget: { remaining: number },
): unknown {
  if (budget.remaining <= 0) return "[truncated]";
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const clean = redactContextString(value, Math.min(MAX_CONTEXT_VALUE_LENGTH, budget.remaining));
    budget.remaining = Math.max(0, budget.remaining - clean.length);
    return clean;
  }
  if (depth >= MAX_NESTED_DEPTH) return "[truncated]";
  if (Array.isArray(value)) {
    const limit = Math.min(value.length, MAX_NESTED_ENTRIES);
    const out: unknown[] = [];
    for (let i = 0; i < limit && budget.remaining > 0; i += 1) {
      out.push(sanitizeNestedValue(value[i], depth + 1, budget));
    }
    if (value.length > limit) out.push(`…(+${value.length - limit})`);
    return out;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort((a, b) => a.localeCompare(b));
    const limit = Math.min(keys.length, MAX_NESTED_ENTRIES);
    const out: Record<string, unknown> = {};
    for (let i = 0; i < limit && budget.remaining > 0; i += 1) {
      const rawKey = keys[i];
      const safeKey = redactContextString(rawKey, MAX_CONTEXT_KEY_LENGTH);
      if (CREDENTIAL_PARAM_RE.test(rawKey)) {
        out[safeKey] = "[REDACTED]";
        budget.remaining = Math.max(0, budget.remaining - safeKey.length - 12);
      } else {
        budget.remaining = Math.max(0, budget.remaining - safeKey.length - 4);
        out[safeKey] = sanitizeNestedValue(record[rawKey], depth + 1, budget);
      }
    }
    if (keys.length > limit) out["…"] = `+${keys.length - limit} keys`;
    return out;
  }
  return "[unserializable]";
}

function sanitizeContextPropertyValue(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") return redactContextString(value);
  try {
    const sanitized = sanitizeNestedValue(value, 0, { remaining: MAX_CONTEXT_VALUE_LENGTH * 2 });
    return redactContextString(JSON.stringify(sanitized));
  } catch {
    return "[unserializable]";
  }
}

function sanitizeFeatureId(id: string | number | undefined): string | number | undefined {
  if (id === undefined || id === null) return undefined;
  if (typeof id === "number") return Number.isFinite(id) ? id : undefined;
  return redactContextString(String(id), MAX_CONTEXT_ID_LENGTH);
}

/** Build a deterministic, bounded, credential-redacted context payload for a selected feature. */
export function buildSelectedFeatureContext(
  input: SelectedFeatureContextInput,
): ModelContextPayload {
  const projectPath = redactContextPath(input.projectPath);
  const projectName = redactContextString(input.projectName ?? "", 120);
  const camera = normalizeCameraState(input.camera);
  const geom = extractFeatureGeometrySummary(input.item.feature.geometry, input.clickLngLat);
  const safeLayerId = redactContextString(input.item.layer.id, MAX_CONTEXT_ID_LENGTH);
  const safeLayerName = redactContextString(input.item.layer.name, 120);
  const safeTitle = redactContextString(input.title, 140);
  const safeFeatureId = sanitizeFeatureId(input.item.featureId);

  const rawProps = input.item.properties ?? {};
  // Respect layer fieldVisibility (hidden/excluded) and internal popup fields.
  const visibleKeys = visiblePopupFields(rawProps, input.item.layer.fieldVisibility).sort((a, b) =>
    a.localeCompare(b),
  );
  const boundedKeys = visibleKeys.slice(0, MAX_CONTEXT_PROPERTIES);
  let truncatedPropertyCount = Math.max(0, visibleKeys.length - boundedKeys.length);

  const properties: Record<string, string | number | boolean | null> = {};
  const includedPairs: Array<[string, string | number | boolean | null]> = [];
  for (const rawKey of boundedKeys) {
    const safeKey = redactContextString(rawKey, MAX_CONTEXT_KEY_LENGTH);
    const val = CREDENTIAL_PARAM_RE.test(rawKey)
      ? "[REDACTED]"
      : sanitizeContextPropertyValue(rawProps[rawKey]);
    properties[safeKey] = val;
    includedPairs.push([safeKey, val]);
  }

  const featureNode: Record<string, unknown> = {
    ...(safeFeatureId !== undefined ? { id: safeFeatureId } : {}),
    title: safeTitle,
    geometryType: geom.type,
    ...(geom.coordinates ? { coordinates: geom.coordinates } : {}),
    ...(geom.bbox ? { bbox: geom.bbox } : {}),
    properties,
    truncatedPropertyCount,
  };

  const structuredContent: Record<string, unknown> = {
    kind: "geolibre.selected_feature",
    project: {
      ...(projectName ? { name: projectName } : {}),
      ...(projectPath ? { path: projectPath } : {}),
    },
    layer: {
      id: safeLayerId,
      name: safeLayerName,
      type: input.item.layer.type,
    },
    feature: featureNode,
    camera,
  };

  // Enforce total serialized structuredContent size budget by trimming tail properties.
  while (
    includedPairs.length > 0 &&
    JSON.stringify(structuredContent).length > MAX_CONTEXT_TEXT_LENGTH
  ) {
    const dropped = includedPairs.pop();
    if (dropped) {
      delete properties[dropped[0]];
      truncatedPropertyCount += 1;
      featureNode.truncatedPropertyCount = truncatedPropertyCount;
    }
  }

  const lines: string[] = ["Selected map feature from GeoLibre preview:"];
  if (projectName || projectPath) {
    const label = [projectName, projectPath ? `(${projectPath})` : ""].filter(Boolean).join(" ");
    lines.push(`- Project: ${label}`);
  }
  lines.push(`- Layer: ${safeLayerName} (id: ${safeLayerId}, type: ${input.item.layer.type})`);
  if (safeFeatureId !== undefined) {
    lines.push(`- Feature ID: ${String(safeFeatureId)}`);
  }
  lines.push(`- Geometry: ${geom.type}`);
  if (geom.coordinates) {
    lines.push(`- Coordinates (lng, lat): [${geom.coordinates[0]}, ${geom.coordinates[1]}]`);
  }
  if (geom.bbox) {
    lines.push(`- Bounding box: [${geom.bbox.join(", ")}]`);
  }
  lines.push(
    `- Camera: center [${camera.center[0]}, ${camera.center[1]}], zoom ${camera.zoom}, bearing ${camera.bearing}, pitch ${camera.pitch}`,
  );
  if (includedPairs.length > 0) {
    lines.push("- Properties:");
    for (const [key, value] of includedPairs) {
      lines.push(`  - ${key}: ${String(value)}`);
    }
    if (truncatedPropertyCount > 0) {
      lines.push(`  - (${truncatedPropertyCount} additional properties omitted)`);
    }
  }

  let text = lines.join("\n");
  if (text.length > MAX_CONTEXT_TEXT_LENGTH) {
    text = `${text.slice(0, MAX_CONTEXT_TEXT_LENGTH - 1)}…`;
  }

  return { text, structuredContent };
}

/** Build a concise model context update after the user explicitly saves project changes. */
export function buildSavedStateContext(input: SavedStateContextInput): ModelContextPayload {
  const projectPath = redactContextPath(input.projectPath);
  const projectName = redactContextString(input.projectName ?? "", 120);
  const lines: string[] = ["User saved changes in GeoLibre map preview:"];
  if (projectName || projectPath) {
    const label = [projectName, projectPath ? `(${projectPath})` : ""].filter(Boolean).join(" ");
    lines.push(`- Project: ${label}`);
  }
  const structuredContent: Record<string, unknown> = {
    kind: "geolibre.saved_preview_changes",
    project: {
      ...(projectName ? { name: projectName } : {}),
      ...(projectPath ? { path: projectPath } : {}),
    },
  };
  if (input.cameraSaved) {
    const cam = normalizeCameraState(input.cameraSaved);
    structuredContent.mapView = cam;
    lines.push(
      `- Saved camera: center [${cam.center[0]}, ${cam.center[1]}], zoom ${cam.zoom}, bearing ${cam.bearing}, pitch ${cam.pitch}`,
    );
  }
  if (input.visibilityChanges && input.visibilityChanges.length > 0) {
    const changes = input.visibilityChanges.slice(0, MAX_CONTEXT_PROPERTIES).map((entry) => ({
      id: entry.id,
      name: redactContextString(entry.name, 100),
      visible: entry.visible,
    }));
    structuredContent.layerVisibility = changes;
    lines.push(
      `- Saved layer visibility: ${changes.map((c) => `${c.name}=${c.visible ? "visible" : "hidden"}`).join(", ")}`,
    );
  }
  if (input.styleChange) {
    const layerName = redactContextString(input.styleChange.layerName, 100);
    structuredContent.styleChange = {
      layerId: input.styleChange.layerId,
      layerName,
      appliedStyle: input.styleChange.appliedStyle,
    };
    const pairs = Object.entries(input.styleChange.appliedStyle)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(", ");
    lines.push(`- Saved style on ${layerName} (${input.styleChange.layerId}): ${pairs}`);
  }
  let text = lines.join("\n");
  if (text.length > MAX_CONTEXT_TEXT_LENGTH) {
    text = `${text.slice(0, MAX_CONTEXT_TEXT_LENGTH - 1)}…`;
  }
  return { text, structuredContent };
}

/** Update model context when supported by the host; silently skips unsupported hosts. */
export async function syncModelContext(
  host: PreviewModelContextHost,
  payload: ModelContextPayload,
): Promise<{ ok: boolean; unsupported?: boolean; error?: string }> {
  const caps = host.getHostCapabilities();
  if (!caps?.updateModelContext) {
    return { ok: false, unsupported: true };
  }
  try {
    const params: Parameters<App["updateModelContext"]>[0] = {
      content: [{ type: "text", text: payload.text }],
      ...(caps.updateModelContext.structuredContent
        ? { structuredContent: payload.structuredContent }
        : {}),
    };
    await host.updateModelContext(params);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Share a selected feature with the AI host via model context or a user message. */
export async function shareFeatureWithAi(
  host: PreviewModelContextHost,
  input: SelectedFeatureContextInput,
  mode: "context" | "message",
): Promise<{ ok: boolean; unsupported?: boolean; error?: string }> {
  try {
    const caps = host.getHostCapabilities();
    const payload = buildSelectedFeatureContext(input);

    if (mode === "context") {
      return syncModelContext(host, payload);
    }

    if (!caps?.message) {
      return { ok: false, unsupported: true };
    }

    let contextUpdated = false;
    if (caps.updateModelContext) {
      const ctxOutcome = await syncModelContext(host, payload);
      contextUpdated = ctxOutcome.ok;
    }

    const prompt = tFeature("askAiPrompt", {
      title: redactContextString(input.title, 100),
      layer: redactContextString(input.item.layer.name, 100),
    });
    const messageText = contextUpdated ? prompt : `${prompt}\n\n${payload.text}`;

    const result = await host.sendMessage({
      role: "user",
      content: [{ type: "text", text: messageText }],
    });
    if (result?.isError) {
      return { ok: false, error: tFeature("hostRejectedMessage") };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Extract a baseline camera state from a loaded project's `mapView`. */
export function projectBaselineCamera(project: GeoLibreProject): PreviewCameraState {
  return normalizeCameraState(project.mapView);
}

export interface PreviewAuthoringSnapshot {
  canSave: boolean;
  cameraDirty: boolean;
  visibilityDirty: boolean;
  savePending: boolean;
  expandedStyleLayerId: string | null;
  styleDrafts: ReadonlyMap<string, LayerStyleDraft>;
  styleBaselines: ReadonlyMap<string, LayerStyleDraft>;
  styleSavePendingLayerId: string | null;
  staleConflict: string | undefined;
  authoringNotice: AuthoringNotice | null;
}

export interface PreviewAuthoringSession {
  getSnapshot(currentVisibility?: ReadonlyMap<string, boolean>): PreviewAuthoringSnapshot;
  setCurrentCamera(camera: PreviewCameraState): void;
  toggleStyleEditor(layerId: string): void;
  updateStyleDraft(
    layerId: string,
    draft: LayerStyleDraft,
    options?: { silent?: boolean },
  ): { mode: Exclude<LayerStyleEditMode, null>; baseline: LayerStyleDraft; dirty: boolean } | null;
  resetStyleDraft(layerId: string): {
    baseline: LayerStyleDraft;
    mode: Exclude<LayerStyleEditMode, null>;
    layerName: string;
  } | null;
  saveState(options: {
    includeCamera: boolean;
    currentVisibility: ReadonlyMap<string, boolean>;
    onSavedCamera?(camera: PreviewCameraState): void;
  }): Promise<PreviewWriteResult | null>;
  applyStyle(
    layerId: string,
    onCommittedStyle?: (layerId: string, updatedLayer: GeoLibreLayer) => void,
  ): Promise<PreviewWriteResult | null>;
  shareFeature(
    item: IdentifiedFeatureItem,
    title: string,
    mode: "context" | "message",
    clickLngLat: { lng: number; lat: number } | undefined,
    camera: PreviewCameraState,
  ): Promise<boolean>;
  dismissNotice(): void;
  dispose(): void;
  getProjectVersion(): string | undefined;
}

/** Stateful authoring controller coordinating explicit saves, style drafts, and AI sharing. */
export function createPreviewAuthoringSession(options: {
  project: GeoLibreProject;
  projectPath?: string;
  previewId: string;
  projectVersion?: string;
  initialVisibility: ReadonlyMap<string, boolean>;
  callTool: PreviewToolTransport;
  host: PreviewModelContextHost;
  onChange(): void;
  onAnnounce(message: string): void;
}): PreviewAuthoringSession {
  const { project, projectPath, previewId, callTool, host, onChange, onAnnounce } = options;
  let active = true;
  let projectVersion = options.projectVersion;
  let savedCamera = projectBaselineCamera(project);
  let currentCamera = savedCamera;
  const groupHiddenLayerIds = getGroupHiddenLayerIds(project.layers, project.layerGroups);
  // Seed saved visibility from each layer's persisted `visible` flag (falling back to
  // `initialVisibility` only for layers absent from raw `project.layers`), and exclude
  // layers under hidden groups so toggling them locally never offers a no-op save.
  const savedVisibility = new Map<string, boolean>(options.initialVisibility);
  for (const layer of project.layers) {
    savedVisibility.set(layer.id, layer.visible);
  }
  const styleModes = new Map<string, Exclude<LayerStyleEditMode, null>>();
  const styleBaselines = new Map<string, LayerStyleDraft>();
  const styleDrafts = new Map<string, LayerStyleDraft>();

  for (const layer of project.layers) {
    const mode = getLayerStyleEditMode(layer, classifyPreviewLayer(layer).kind);
    if (mode !== null) {
      styleModes.set(layer.id, mode);
      styleBaselines.set(layer.id, extractLayerStyleDraft(layer, mode));
    }
  }

  let expandedStyleLayerId: string | null = null;
  let savePending = false;
  let styleSavePendingLayerId: string | null = null;
  let staleConflict: string | undefined;
  let authoringNotice: AuthoringNotice | null = null;

  return {
    getSnapshot(currentVisibility) {
      const dirtyVis = currentVisibility
        ? getDirtyLayerVisibility(currentVisibility, savedVisibility, groupHiddenLayerIds)
        : {};
      return {
        canSave: Boolean(projectVersion),
        cameraDirty: isCameraDirty(currentCamera, savedCamera),
        visibilityDirty: Object.keys(dirtyVis).length > 0,
        savePending: savePending || Boolean(styleSavePendingLayerId),
        expandedStyleLayerId,
        styleDrafts,
        styleBaselines,
        styleSavePendingLayerId,
        staleConflict,
        authoringNotice,
      };
    },

    setCurrentCamera(camera) {
      currentCamera = normalizeCameraState(camera);
    },

    toggleStyleEditor(layerId) {
      if (!active) return;
      expandedStyleLayerId = expandedStyleLayerId === layerId ? null : layerId;
      onChange();
    },

    updateStyleDraft(layerId, draft, updateOpts) {
      if (!active) return null;
      const mode = styleModes.get(layerId);
      const baseline = styleBaselines.get(layerId);
      if (!mode || !baseline) return null;
      styleDrafts.set(layerId, draft);
      const dirty = Object.keys(diffLayerStyleDraft(draft, baseline, mode)).length > 0;
      if (!updateOpts?.silent) onChange();
      return { mode, baseline, dirty };
    },

    resetStyleDraft(layerId) {
      if (!active) return null;
      const mode = styleModes.get(layerId);
      const baseline = styleBaselines.get(layerId);
      const layer = project.layers.find((candidate) => candidate.id === layerId);
      if (!mode || !baseline || !layer) return null;
      styleDrafts.delete(layerId);
      onChange();
      onAnnounce(tLayers("announcedStyleReset", { name: layer.name }));
      return { baseline, mode, layerName: layer.name };
    },

    async saveState({ includeCamera, currentVisibility, onSavedCamera }) {
      if (!active || !projectVersion || savePending || styleSavePendingLayerId) return null;
      const cameraDirty = includeCamera && isCameraDirty(currentCamera, savedCamera);
      const dirtyVisibility = getDirtyLayerVisibility(
        currentVisibility,
        savedVisibility,
        groupHiddenLayerIds,
      );
      const visibilityKeys = Object.keys(dirtyVisibility);
      if (!cameraDirty && visibilityKeys.length === 0) return null;

      savePending = true;
      authoringNotice = null;
      onChange();

      const cameraToSave = cameraDirty ? normalizeCameraState(currentCamera) : undefined;
      const result = await saveMapPreviewState(callTool, {
        previewId,
        expectedVersion: projectVersion,
        ...(cameraToSave ? { mapView: cameraToSave } : {}),
        ...(visibilityKeys.length > 0 ? { layerVisibility: dirtyVisibility } : {}),
      });
      savePending = false;
      if (!active) return null;

      if (result.ok) {
        projectVersion = result.projectVersion;
        staleConflict = undefined;
        if (cameraToSave) {
          savedCamera = result.mapView ?? cameraToSave;
          project.mapView = { ...project.mapView, ...savedCamera };
          onSavedCamera?.(savedCamera);
        }
        const visibilityChanges: Array<{ id: string; name: string; visible: boolean }> = [];
        for (const layerId of visibilityKeys) {
          const nextVis = dirtyVisibility[layerId];
          savedVisibility.set(layerId, nextVis);
          const layer = project.layers.find((candidate) => candidate.id === layerId);
          if (layer) {
            layer.visible = nextVis;
            visibilityChanges.push({ id: layerId, name: layer.name, visible: nextVis });
          }
        }
        const message =
          cameraToSave && visibilityKeys.length > 0
            ? tStatus("savedCameraAndVisibility")
            : cameraToSave
              ? tStatus("savedCamera")
              : tStatus("savedVisibility");
        authoringNotice = { kind: "saved", message };
        onChange();
        void syncModelContext(
          host,
          buildSavedStateContext({
            projectName: project.name,
            projectPath,
            ...(cameraToSave ? { cameraSaved: savedCamera } : {}),
            ...(visibilityChanges.length > 0 ? { visibilityChanges } : {}),
          }),
        );
        return result;
      }

      if (result.code === "STALE_PROJECT") {
        staleConflict = result.error || tStatus("staleProjectSummary");
      } else {
        authoringNotice = {
          kind: "error",
          message: tStatus("saveFailed", { message: result.error }),
        };
      }
      onChange();
      return result;
    },

    async applyStyle(layerId, onCommittedStyle) {
      if (!active || !projectVersion || savePending || styleSavePendingLayerId) return null;
      const mode = styleModes.get(layerId);
      const baseline = styleBaselines.get(layerId);
      const draft = styleDrafts.get(layerId);
      const layer = project.layers.find((candidate) => candidate.id === layerId);
      if (!mode || !baseline || !draft || !layer) return null;
      const patch = diffLayerStyleDraft(draft, baseline, mode);
      if (Object.keys(patch).length === 0) return null;

      styleSavePendingLayerId = layerId;
      authoringNotice = null;
      onChange();

      const result = await applyMapPreviewStyle(callTool, {
        previewId,
        expectedVersion: projectVersion,
        layerId,
        style: patch,
      });
      styleSavePendingLayerId = null;
      if (!active) return null;

      if (result.ok) {
        projectVersion = result.projectVersion;
        staleConflict = undefined;
        const { opacity: nextOpacity, ...stylePatch } = patch;
        if (typeof nextOpacity === "number") layer.opacity = nextOpacity;
        if (Object.keys(stylePatch).length > 0) {
          layer.style = { ...layer.style, ...stylePatch };
        }
        styleBaselines.set(layerId, extractLayerStyleDraft(layer, mode));
        if (styleDrafts.get(layerId) === draft) {
          styleDrafts.delete(layerId);
        }
        onCommittedStyle?.(layerId, layer);
        authoringNotice = { kind: "saved", message: tStatus("savedStyle", { name: layer.name }) };
        onAnnounce(tLayers("announcedStyleApplied", { name: layer.name }));
        onChange();
        void syncModelContext(
          host,
          buildSavedStateContext({
            projectName: project.name,
            projectPath,
            styleChange: {
              layerId,
              layerName: layer.name,
              appliedStyle: result.appliedStyle ?? patch,
            },
          }),
        );
        return result;
      }

      if (result.code === "STALE_PROJECT") {
        staleConflict = result.error || tStatus("staleProjectSummary");
      } else {
        authoringNotice = {
          kind: "error",
          message: tStatus("saveFailed", { message: result.error }),
        };
      }
      onChange();
      return result;
    },

    async shareFeature(item, title, mode, clickLngLat, camera) {
      if (!active) return false;
      const outcome = await shareFeatureWithAi(
        host,
        {
          projectName: project.name,
          projectPath,
          item,
          title,
          clickLngLat,
          camera,
        },
        mode,
      );
      if (!active) return false;
      if (!outcome.ok) {
        authoringNotice = {
          kind: "error",
          message: outcome.unsupported
            ? tFeature("shareUnsupported")
            : tFeature("shareFailed", { message: outcome.error ?? "" }),
        };
        onChange();
        return false;
      }
      return true;
    },

    dismissNotice() {
      if (!active) return;
      authoringNotice = null;
      onChange();
    },

    dispose() {
      active = false;
    },

    getProjectVersion() {
      return projectVersion;
    },
  };
}
