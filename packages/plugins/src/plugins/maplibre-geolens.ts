import { GEOLENS_PLUGIN_ID } from "../plugin-ids";
export { GEOLENS_PLUGIN_ID } from "../plugin-ids";
import { defineBuiltInPlugin, builtInPluginMetadata } from "../builtin-plugin-metadata";
/**
 * GeoLens catalog browser plugin.
 *
 * Connects to a self-hosted GeoLens server (base URL + optional API key),
 * searches its catalog, and adds datasets to the map over the standards GeoLens
 * already serves — signed vector tiles (the primary, scalable path), OGC API
 * Features GeoJSON (a full-feature fallback), and STAC (raster/COG). All the
 * network/parse/URL logic lives in the DOM-free `./geolens-api` so it is unit
 * testable; this file owns the panel DOM and the map wiring.
 *
 * GeoLens vector-tile tokens are short-lived (seconds to minutes), so a pasted
 * URL would stop loading tiles once the token lapses. The plugin owns that
 * lifecycle: on add it mints a token and schedules a re-mint shortly before
 * expiry, patching the layer's `tiles` in place via the store. This is why the
 * integration is a plugin and not a hand-entered Add Data URL.
 *
 * Panel DOM is built by hand (like `maplibre-source-coop.ts`): the plugin
 * `render(container)` contract hands over a bare element and external plugins
 * cannot share the host's React, so `@geolibre/ui` primitives are unavailable
 * here and inputs are plain elements styled with the shadcn HSL theme tokens.
 */

import {
  DEFAULT_LAYER_STYLE,
  parseJsonExpression,
  styleValue,
  useAppStore,
  type GeoLibreLayer,
} from "@geolibre/core";
import {
  clearTileRequestHeadersWhere,
  setTileRequestHeaders,
} from "@geolibre/map/tile-request-headers";
import { createLayerId } from "../layer-ids";
import type { GeoLibreAppAPI, GeoLibrePlugin } from "../types";
import { isTauriRuntime } from "./earth-engine-auth";
import { getControlMap } from "./style-map";
import {
  clearActiveGeoLensClients,
  geoLensEditSessions,
  getGeoLensSaveHandler,
  setActiveGeoLensClient,
} from "./geolens-edit-bridge";
import {
  applyFeatureEdits,
  captureFeatureBaseline,
  datasetPageUrl,
  defaultGeoLensFetch,
  diffFeatures,
  featureGid,
  fetchCapabilities,
  fetchDatasetFeatures,
  fetchDatasetFields,
  fetchPublishCapabilities,
  GEOLENS_API_KEY_HEADER,
  geometryKind,
  isEditPlanEmpty,
  mintTileToken,
  normalizeBaseUrl,
  normalizeTileColumns,
  pickColumns,
  rasterTemplatesForServer,
  resolveRasterTiles,
  searchDatasets,
  tileColumnsOf,
  tileUrlPrefix,
  vectorTileTemplate,
  withTileColumns,
  withTileVersion,
  type GeoLensBbox,
  type GeoLensClientOptions,
  type GeoLensDataset,
  type GeoLensEditPlan,
  type GeoLensFeatureBaseline,
  type GeoLensFetch,
  type GeoLensPublishCapabilities,
} from "./geolens-api";
import {
  getGeoLensProjectState,
  normalizeGeoLensProjectState,
  setGeoLensProjectState,
  snapshotGeoLensProjectState,
} from "./geolens-project-state";
import {
  planGeoLensPublish,
  publicationIntent,
  publishedEntries,
  publishWarningId,
  geoLensDatasetTitle,
  GeoLensPublishUnknownOutcomeError,
  runGeoLensPublish,
  type GeoLensPublishPlan,
  type GeoLensPublishResult,
  type GeoLensPublishStatus,
  type GeoLensPublishVisibility,
  type GeoLensPublishWarning,
} from "./geolens-publish";

/**
 * Metadata `sourceKind` of a layer loaded from GeoLens as editable GeoJSON —
 * distinct from `geolens-vector-tiles`, which cannot be edited in place. It,
 * together with `geolensBaseUrl`/`geolensDatasetId`, is what lets the panel
 * find a layer's origin again after a project reload.
 */
export const GEOLENS_FEATURES_SOURCE_KIND = "geolens-features";

/** One entry in the sample-server dropdown. */
export interface GeoLensSampleServer {
  /** Shown in the dropdown; the URL is the title text. */
  label: string;
  baseUrl: string;
}

/**
 * Public GeoLens deployments offered in the panel, so the plugin can be tried
 * without hunting for a server URL. Both are open catalogs that need no key.
 *
 * The labels are the deployments' own names rather than translatable strings:
 * they identify a specific server, the way a bookmark does.
 */
export const GEOLENS_SAMPLE_SERVERS: readonly GeoLensSampleServer[] = [
  { label: "GeoLibre datasets", baseUrl: "https://datasets.geolibre.app" },
  { label: "GeoLens demo", baseUrl: "https://demo.getgeolens.com" },
];

/** Number of datasets requested per catalog search. */
const SEARCH_LIMIT = 50;
/** Default maximum number of editable GeoJSON features loaded per dataset. */
export const DEFAULT_GEOLENS_FEATURE_LIMIT = 10_000;
const MAX_GEOLENS_FEATURE_LIMIT = 1_000_000;
const FEATURE_LIMIT_STORAGE_KEY = "geolibre.geolens.featureLimit";
const VIEW_ONLY_STORAGE_KEY = "geolibre.geolens.viewOnly";
export const GEOLENS_SERVER_URL_STORAGE_KEY = "geolibre.geolens.serverUrl";
/** Re-mint the tile token this many seconds before it expires. */
const TOKEN_REFRESH_LEAD_SECONDS = 30;
/** Floor on the refresh delay, so a tiny/expired TTL cannot busy-loop. */
const TOKEN_REFRESH_MIN_SECONDS = 10;
/** Cap on the backoff delay after repeated mint failures. */
const TOKEN_REFRESH_MAX_RETRY_SECONDS = 300;

// ---------------------------------------------------------------------------
// i18n. Plugins cannot read the host's locale JSON, so — like source-coop —
// English defaults are baked in and the host may override them via
// setGeoLensLabels(t(...)) on activation and every language change.
// ---------------------------------------------------------------------------

export interface GeoLensLabels {
  hint: string;
  sampleServer: string;
  sampleServerTitle: string;
  currentOrigin: (origin: string) => string;
  baseUrlPlaceholder: string;
  apiKeyPlaceholder: string;
  connect: string;
  connecting: string;
  searchPlaceholder: string;
  search: string;
  searching: string;
  noResults: string;
  loadError: (message: string) => string;
  blockedError: (host: string) => string;
  showing: (count: number) => string;
  vectorBadge: string;
  rasterBadge: string;
  addVectorTiles: string;
  addVectorTilesTitle: string;
  addRasterTiles: string;
  addRasterTilesTitle: string;
  adding: string;
  added: string;
  addGeoJson: string;
  addGeoJsonTitle: string;
  addGeoJsonViewTitle: string;
  metadata: string;
  metadataTitle: string;
  settings: string;
  featureLimit: string;
  featureLimitHelp: string;
  viewOnly: string;
  viewOnlyHelp: string;
  viewSuffix: string;
  addError: (message: string) => string;
  /** Why a keyed raster cannot be added on the Mapbox renderer. */
  privateRasterNeedsMapLibre: string;
  features: (count: number) => string;
  editsHeading: string;
  editsPending: (added: number, changed: number, deleted: number) => string;
  editsNone: string;
  saveEdits: string;
  saveEditsTitle: string;
  savingEdits: (done: number, total: number) => string;
  savedEdits: (written: number) => string;
  saveDisabledByServer: string;
  saveNeedsKey: string;
  confirmDeletes: (count: number) => string;
  saveError: (message: string) => string;
  savePartial: (failed: number, message: string) => string;
  revertEdits: string;
  revertEditsTitle: string;
  revertingEdits: string;
  refreshToView: string;
  refreshToViewTitle: string;
  refreshingToView: string;
  refreshSavePrompt: (pending: number) => string;
  refreshDiscardPrompt: (pending: number) => string;
  revertConfirm: (added: number, changed: number, deleted: number) => string;
  publishHeading: string;
  publishOpen: string;
  publishOpenTitle: string;
  publishClose: string;
  publishCloseTitle: string;
  publishHint: string;
  publishAgainHint: string;
  publishNeedsKey: string;
  publishUnsupported: string;
  publishNoPermission: string;
  publishMapName: string;
  publishDescription: string;
  publishTags: string;
  publishDetailsHint: string;
  publishTagTooLong: (limit: number) => string;
  publishVisibility: string;
  publishVisibilityKeep: string;
  publishVisibilityPrivate: string;
  publishVisibilityInternal: string;
  publishVisibilityPublic: string;
  publishGroups: string;
  publishGroupsKeep: string;
  publishGroupsChoose: string;
  publishGroupsNone: string;
  publishGroupsHint: string;
  publishGroupsRequired: string;
  publishGroupsTooMany: (limit: number) => string;
  publishLayersHeading: (published: number, total: number) => string;
  publishNoLayers: string;
  publishStatusPublishable: string;
  publishStatusLossy: string;
  publishStatusUnsupported: string;
  publishStatusExternal: string;
  publishStatusUnchecked: string;
  publishHidden: string;
  publishHiddenPublic: (count: number) => string;
  publishUncheckedKept: string;
  publishListChanged: string;
  publishBasemap: (detail: string) => string;
  publishDryRun: string;
  publishDryRunTitle: string;
  publishRun: string;
  publishRunTitle: string;
  publishCancel: string;
  publishUploading: (done: number, total: number) => string;
  publishApplying: string;
  publishProcessing: (done: number, total: number) => string;
  publishSavingMap: string;
  publishDryRunDone: string;
  publishDone: string;
  publishDonePartly: string;
  publishMapFailed: string;
  publishError: (message: string) => string;
  publishDatasetAction: (name: string, action: string, dryRun: boolean) => string;
  publishMapAction: (action: string, dryRun: boolean) => string;
  publishMessage: (
    code: string,
    name: string | null,
    message: string,
    fix: string | null,
  ) => string;
  publishWarningsHeading: (count: number) => string;
  publishWarningTheMap: string;
  publishWarningAlsoFor: (names: string) => string;
  publishWarningsStopped: string;
  publishWarningsBeforeMap: string;
  publishLateWarnings: (count: number) => string;
  publishAcceptWarnings: string;
  publishAcceptWarningsTitle: string;
  publishLayerFailed: (name: string, reason: string) => string;
  publishLayerKeepsGroups: (name: string) => string;
  publishUnchangedKeepGroups: string;
  publishLayerTagsNotAdded: (name: string) => string;
  publishUnchangedKeepTags: string;
  publishLayerPending: (name: string) => string;
  publishNothing: string;
  publishPartial: (message: string) => string;
  publishProjectChanged: string;
  publishConnectionChanged: string;
  publishCapabilitiesError: (message: string) => string;
  publishUnknownOutcome: (message: string) => string;
  publishDatasetPending: (name: string) => string;
  publishCancelledInFlight: string;
  publishImportedFrom: (host: string) => string;
  publishOpenMap: string;
  publishCancelled: string;
}

export const DEFAULT_GEOLENS_LABELS: GeoLensLabels = {
  hint: "Connect to a GeoLens server to browse and add its catalog datasets.",
  sampleServer: "Sample server…",
  sampleServerTitle: "Connect to a public GeoLens deployment",
  currentOrigin: (origin) => `Current origin (${origin})`,
  baseUrlPlaceholder: "GeoLens URL, e.g. https://datasets.geolibre.app",
  apiKeyPlaceholder: "API key (optional, for private data)",
  connect: "Connect",
  connecting: "Connecting…",
  searchPlaceholder: "Search the catalog",
  search: "Search",
  searching: "Searching…",
  noResults: "No matching datasets.",
  loadError: (message) => `Could not reach GeoLens: ${message}`,
  blockedError: (host) =>
    `Could not reach ${host}. The request never completed — the host may be ` +
    `unreachable or offline, or, if it is reachable, it may not allow ` +
    `cross-origin requests from GeoLibre (CORS).`,
  showing: (count) => `${count} dataset${count === 1 ? "" : "s"}.`,
  vectorBadge: "vector",
  rasterBadge: "raster",
  addVectorTiles: "Add vector tiles",
  addVectorTilesTitle: "Add as vector tiles — the whole dataset, best for viewing and styling",
  addRasterTiles: "Add raster tiles",
  addRasterTilesTitle: "Add as server-rendered raster tiles",
  adding: "Adding…",
  added: "Added",
  addGeoJson: "Add GeoJSON",
  addGeoJsonTitle: "Load features as editable GeoJSON for the attribute table and export",
  addGeoJsonViewTitle:
    "Load the features in the current map view as editable GeoJSON for the attribute table " +
    "and export",
  metadata: "Metadata",
  metadataTitle: "Open this dataset's page on the GeoLens server in a new tab",
  settings: "Settings",
  featureLimit: "Default GeoJSON feature limit",
  featureLimitHelp: "The loader follows paginated responses until this many features are loaded.",
  viewOnly: "Only load features in the current map view",
  viewOnlyHelp:
    "Add GeoJSON asks the server for the features inside the current view, so the limit above " +
    "caps what is loaded from that area instead of taking an arbitrary slice of the whole dataset.",
  viewSuffix: "current view",
  addError: (message) => `Could not add layer: ${message}`,
  privateRasterNeedsMapLibre:
    "Private rasters need the MapLibre renderer: only it can attach the API key to tile requests.",
  features: (count) => `${count.toLocaleString()} features`,
  editsHeading: "Edits",
  editsPending: (added, changed, deleted) =>
    [
      added ? `${added} added` : "",
      changed ? `${changed} changed` : "",
      deleted ? `${deleted} deleted` : "",
    ]
      .filter(Boolean)
      .join(" · "),
  editsNone: "No local changes.",
  saveEdits: "Save to GeoLens",
  saveEditsTitle: "Write the added, changed, and deleted features back to the GeoLens dataset",
  savingEdits: (done, total) => `Saving ${done}/${total}…`,
  savedEdits: (written) => `Saved ${written} change${written === 1 ? "" : "s"} to GeoLens.`,
  saveDisabledByServer: "This GeoLens server has dataset editing turned off.",
  saveNeedsKey: "Connect with an API key that can write to this dataset.",
  confirmDeletes: (count) =>
    `Saving will DELETE ${count} feature${count === 1 ? "" : "s"} from the GeoLens dataset — ` +
    `features that are in the dataset but no longer in this layer. Continue?`,
  saveError: (message) => `Could not save: ${message}`,
  savePartial: (failed, message) =>
    `${failed} change${failed === 1 ? "" : "s"} failed — ${message}`,
  revertEdits: "Reload",
  revertEditsTitle: "Discard local changes and reload this dataset's features from GeoLens",
  revertingEdits: "Reloading…",
  refreshToView: "Load this view",
  refreshToViewTitle: "Replace this layer's features with the ones in the current map view",
  refreshingToView: "Loading this view…",
  refreshSavePrompt: (pending) =>
    `This layer has ${pending} unsaved change${pending === 1 ? "" : "s"}. Save ` +
    `${pending === 1 ? "it" : "them"} to GeoLens before loading the current view? ` +
    `Cancel to decide whether to discard instead.`,
  refreshDiscardPrompt: (pending) =>
    `Discard ${pending} unsaved change${pending === 1 ? "" : "s"} and load the current view?`,
  revertConfirm: (added, changed, deleted) =>
    `Discard unsaved changes to this layer (${[
      added ? `${added} added` : "",
      changed ? `${changed} changed` : "",
      deleted ? `${deleted} deleted` : "",
    ]
      .filter(Boolean)
      .join(", ")}) and reload it from GeoLens?`,
  publishHeading: "Publish map",
  publishOpen: "Publish…",
  publishOpenTitle: "Publish this project's layers and map to the connected GeoLens server",
  publishClose: "Close",
  publishCloseTitle: "Close the publish section. Its fields keep what you entered.",
  publishHint:
    "Uploads each checked layer as a GeoLens dataset and saves a GeoLens map with the " +
    "layer order, visibility, opacity, view, folders and styling GeoLens can represent.",
  publishAgainHint:
    "This project was published to this server before; publishing again updates the same " +
    "datasets and map.",
  publishNeedsKey: "Connect with an API key that can upload to this server to publish.",
  publishUnsupported:
    "This GeoLens server is too old to accept published maps (it needs publish contract 2).",
  publishNoPermission: "This API key's account isn't allowed to upload datasets.",
  publishMapName: "Map name",
  publishDescription: "Description (optional)",
  publishTags: "Tags (optional, separated by commas)",
  publishDetailsHint:
    "The description goes on the map. The tags are added to the datasets this publish uploads. " +
    "Leave a field empty to keep what GeoLens has.",
  publishTagTooLong: (limit) => `A tag can have at most ${limit} characters.`,
  publishVisibility: "Visibility",
  publishVisibilityKeep: "Keep current (new items start private)",
  publishVisibilityPrivate: "Private (GeoLens admins may have access)",
  publishVisibilityInternal: "Internal (signed-in users)",
  publishVisibilityPublic: "Public (anyone)",
  publishGroups: "Groups",
  publishGroupsKeep: "Keep current (new items have none)",
  publishGroupsChoose: "Only the groups I choose",
  publishGroupsNone: "No groups",
  publishGroupsHint:
    "Every other group is removed from the map and the layers uploaded with it, even one not " +
    "listed here. Only Private limits access to the chosen groups, the owner and admins: with " +
    "Internal or Public, everyone at that level still has it.",
  publishGroupsRequired: "Choose at least one group, or pick another Groups setting.",
  publishGroupsTooMany: (limit) => `Choose at most ${limit} groups.`,
  publishLayersHeading: (published, total) => `Layers: ${published} of ${total} will be published`,
  publishNoLayers: "The project has no layers to publish.",
  publishStatusPublishable: "publishes",
  publishStatusLossy: "with losses",
  publishStatusUnsupported: "not publishable",
  publishStatusExternal: "external",
  publishStatusUnchecked: "left out",
  publishHidden: "hidden",
  publishHiddenPublic: (count) =>
    count === 1
      ? "1 hidden layer will become public. Uncheck it to leave it out."
      : `${count} hidden layers will become public. Uncheck them to leave them out.`,
  publishUncheckedKept:
    "Publishing takes this layer off the map. Its dataset and sharing in GeoLens stay as they are.",
  publishListChanged:
    "The layers or settings changed, so nothing was sent. Check them, then try again.",
  publishBasemap: (detail) => `Basemap: ${detail}`,
  publishDryRun: "Analyze",
  publishDryRunTitle: "Ask the server what publishing would do, without changing anything",
  publishRun: "Publish",
  publishRunTitle: "Upload the publishable layers and save the map on the GeoLens server",
  publishCancel: "Cancel",
  publishUploading: (done, total) => `Uploading layer ${Math.min(done + 1, total)} of ${total}…`,
  publishApplying: "Sending the map to GeoLens…",
  publishProcessing: (done, total) => `GeoLens is processing datasets (${done} of ${total} done)…`,
  publishSavingMap: "Saving the map…",
  publishDryRunDone: "Analysis complete. Nothing was published or changed.",
  publishDone: "Published.",
  publishDonePartly: "The map was saved, but not everything was published; see below.",
  publishMapFailed: "The datasets were published, but the map wasn't saved.",
  publishError: (message) => `Could not publish: ${message}`,
  publishDatasetAction: (name, action, dryRun) =>
    `${name}: ${
      (dryRun
        ? {
            create: "would create a dataset",
            update: "would update its dataset",
            skip: "would keep its dataset",
            blocked: "would be held for review on the server",
            error: "would fail",
          }
        : {
            create: "dataset created",
            update: "dataset updated",
            skip: "unchanged",
            blocked: "held for review on the server",
            error: "failed",
          })[action] ?? action
    }`,
  publishMapAction: (action, dryRun) =>
    `Map: ${
      (dryRun
        ? {
            create: "would be created",
            update: "would be updated",
            skip: "would stay unchanged",
            error: "would have errors",
          }
        : { create: "created", update: "updated", skip: "unchanged", error: "has errors" })[
        action
      ] ?? action
    }`,
  publishMessage: (code, name, message, fix) =>
    `${code}: ${name ? `${name}: ` : ""}${message}${fix ? ` ${fix}` : ""}`,
  publishWarningTheMap: "the map",
  publishWarningAlsoFor: (names) => `The same applies to: ${names}.`,
  publishWarningsHeading: (count) =>
    `${count} warning${count === 1 ? "" : "s"} from GeoLens to review`,
  publishWarningsStopped: "Nothing was published yet. Review the warnings below.",
  publishWarningsBeforeMap:
    "The datasets were published, but the map wasn't saved yet. Review the warnings below.",
  publishLateWarnings: (count) =>
    `GeoLens sent ${count} warning${count === 1 ? "" : "s"} about the layers; see below.`,
  publishAcceptWarnings: "Accept warnings and publish",
  publishAcceptWarningsTitle:
    "Publish with the warnings listed here. Any other warning stops the publish again.",
  publishLayerFailed: (name, reason) => `${name}: not published (${reason})`,
  publishLayerKeepsGroups: (name) =>
    `${name}: if its dataset is in GeoLens, it keeps the groups it had`,
  publishUnchangedKeepGroups:
    "The groups of unchanged layers stay as they are in GeoLens. They were last published with " +
    "the same Groups choice; if someone changed their sharing in GeoLens since, change it there.",
  publishLayerTagsNotAdded: (name) =>
    `${name}: if its dataset is in GeoLens, the tags weren't added to it`,
  publishUnchangedKeepTags:
    "The tags of unchanged layers stay as they are in GeoLens. They were last published with " +
    "the same tags; if someone removed one in GeoLens since, add it there.",
  publishLayerPending: (name) =>
    `${name}: GeoLens is still processing it; publish again later to add it to the map`,
  publishNothing: "Nothing was published.",
  publishPartial: (message) =>
    `Publishing stopped partway (${message}). What was already published is remembered, so publishing again continues it.`,
  publishProjectChanged:
    "Another project was opened while publishing, so the publish keys were not saved to it.",
  publishConnectionChanged:
    "The connection changed while publishing; reconnect and publish again to see the current state.",
  publishCapabilitiesError: (message) =>
    `Could not read this server's publishing settings (${message}). Reconnect to try again.`,
  publishUnknownOutcome: (message) =>
    `The server didn't answer (${message}), so the publish may or may not have gone through. Publish again: it updates whatever was created instead of copying it.`,
  publishCancelledInFlight:
    "Publishing was cancelled while the server was handling it, so it may have gone through. Publish again to update whatever was created.",
  publishImportedFrom: (host) => `GeoLens will fetch this raster from ${host}`,
  publishDatasetPending: (name) =>
    `${name}: still processing on the server; publish again later to put it on the map`,
  publishOpenMap: "Open map in GeoLens",
  publishCancelled: "Publishing was cancelled.",
};

let labels: GeoLensLabels = { ...DEFAULT_GEOLENS_LABELS };

export function normalizeGeoLensFeatureLimit(value: unknown): number {
  if (value === null || value === undefined || value === "") {
    return DEFAULT_GEOLENS_FEATURE_LIMIT;
  }
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_GEOLENS_FEATURE_LIMIT;
  return Math.min(MAX_GEOLENS_FEATURE_LIMIT, Math.max(1, Math.floor(parsed)));
}

function readFeatureLimit(): number {
  if (typeof localStorage === "undefined") return DEFAULT_GEOLENS_FEATURE_LIMIT;
  try {
    return normalizeGeoLensFeatureLimit(localStorage.getItem(FEATURE_LIMIT_STORAGE_KEY));
  } catch {
    return DEFAULT_GEOLENS_FEATURE_LIMIT;
  }
}

function writeFeatureLimit(value: number): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(FEATURE_LIMIT_STORAGE_KEY, String(value));
  } catch {
    // Storage can be unavailable in privacy-restricted webviews.
  }
}

function readViewOnly(): boolean {
  if (typeof localStorage === "undefined") return true;
  try {
    // Default on: a catalog dataset is usually far larger than the area being
    // looked at, and "the features I can see" beats an arbitrary first-N slice.
    return localStorage.getItem(VIEW_ONLY_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

function writeViewOnly(value: boolean): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(VIEW_ONLY_STORAGE_KEY, String(value));
  } catch {
    // Storage can be unavailable in privacy-restricted webviews.
  }
}

/** The most recent server whose catalog loaded successfully. */
export function readSavedGeoLensServerUrl(): string {
  if (typeof localStorage === "undefined") return "";
  try {
    return normalizeBaseUrl(localStorage.getItem(GEOLENS_SERVER_URL_STORAGE_KEY) ?? "");
  } catch {
    return "";
  }
}

function writeSavedGeoLensServerUrl(value: string): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(GEOLENS_SERVER_URL_STORAGE_KEY, normalizeBaseUrl(value));
  } catch {
    // Storage can be unavailable in privacy-restricted webviews.
  }
}

const CURRENT_ORIGIN_DEFAULT = "same-origin";
const DISABLED_DEFAULT = "off";
let configuredDefaultServerUrl = "";

/** Set the deployment's preferred GeoLens server before the panel mounts. */
export function setGeoLensDefaultServerUrl(value: string | undefined): void {
  const trimmed = value?.trim() ?? "";
  const normalizedSentinel = trimmed.toLowerCase();
  configuredDefaultServerUrl =
    normalizedSentinel === CURRENT_ORIGIN_DEFAULT || normalizedSentinel === DISABLED_DEFAULT
      ? normalizedSentinel
      : normalizeBaseUrl(trimmed);
}

/** Saved preference wins, then deployment config (including `same-origin`). */
export function resolveGeoLensInitialServerUrl(
  savedUrl: string,
  configuredUrl: string,
  currentOrigin: string,
): string {
  const normalizedConfiguredUrl = configuredUrl.trim().toLowerCase();
  if (normalizedConfiguredUrl === DISABLED_DEFAULT) return "";
  if (savedUrl) return normalizeBaseUrl(savedUrl);
  if (normalizedConfiguredUrl === CURRENT_ORIGIN_DEFAULT) return normalizeBaseUrl(currentOrigin);
  return normalizeBaseUrl(configuredUrl);
}

/** Panels currently mounted, so a language change can repaint them in place. */
const mountedPanels = new Set<() => void>();

/** Override the plugin's UI strings (host pushes `t()` values); repaints panels. */
export function setGeoLensLabels(next: Partial<GeoLensLabels>): void {
  labels = { ...labels, ...next };
  for (const remount of mountedPanels) remount();
}

// ---------------------------------------------------------------------------
// DOM helpers + styling (shadcn HSL theme tokens), mirroring source-coop.
// ---------------------------------------------------------------------------

const CSS = {
  panel:
    "display:flex;flex-direction:column;gap:8px;padding:8px;font-size:12px;" +
    "height:100%;box-sizing:border-box;color:hsl(var(--foreground));",
  hint: "font-size:11px;color:hsl(var(--muted-foreground));line-height:1.4;",
  input:
    "box-sizing:border-box;width:100%;padding:5px 8px;font-size:12px;" +
    "border-radius:6px;border:1px solid hsl(var(--border));" +
    "background:hsl(var(--background));color:hsl(var(--foreground));",
  // Like `input`, but flexes to share a row with the Search button instead of
  // claiming the full width (which would push the button onto its own line).
  searchInput:
    "flex:1 1 auto;min-width:0;box-sizing:border-box;padding:5px 8px;font-size:12px;" +
    "border-radius:6px;border:1px solid hsl(var(--border));" +
    "background:hsl(var(--background));color:hsl(var(--foreground));",
  row: "display:flex;gap:4px;",
  primaryButton:
    "padding:5px 10px;border-radius:6px;border:1px solid hsl(var(--primary));" +
    "background:hsl(var(--primary));color:hsl(var(--primary-foreground));" +
    "font-size:12px;cursor:pointer;white-space:nowrap;",
  status: "font-size:11px;color:hsl(var(--muted-foreground));line-height:1.4;",
  error: "font-size:11px;color:hsl(var(--destructive));line-height:1.4;word-break:break-word;",
  list: "display:flex;flex-direction:column;gap:6px;flex:1 1 auto;min-height:0;overflow-y:auto;",
  card:
    "display:flex;flex-direction:column;gap:4px;padding:6px;border-radius:6px;" +
    "border:1px solid hsl(var(--border));background:hsl(var(--muted));",
  titleRow: "display:flex;align-items:baseline;gap:6px;",
  title: "font-size:12px;font-weight:600;line-height:1.3;flex:1 1 auto;",
  sub:
    "font-size:10px;color:hsl(var(--muted-foreground));white-space:nowrap;" +
    "overflow:hidden;text-overflow:ellipsis;",
  desc:
    "font-size:11px;color:hsl(var(--muted-foreground));line-height:1.4;" +
    "display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;",
  badge:
    "font-size:9px;padding:1px 5px;border-radius:999px;flex:0 0 auto;" +
    "background:hsl(var(--accent));color:hsl(var(--accent-foreground));" +
    "text-transform:uppercase;letter-spacing:0.03em;",
  actions: "display:flex;gap:4px;flex-wrap:wrap;",
  action:
    "padding:2px 8px;font-size:11px;border-radius:4px;cursor:pointer;" +
    "border:1px solid hsl(var(--border));background:hsl(var(--background));" +
    "color:hsl(var(--foreground));",
  settings:
    "display:none;flex-direction:column;gap:5px;padding:7px;border-radius:6px;" +
    "border:1px solid hsl(var(--border));background:hsl(var(--muted));",
  edits:
    "display:none;flex-direction:column;gap:6px;padding:7px;border-radius:6px;" +
    "border:1px solid hsl(var(--border));background:hsl(var(--muted));",
  editsHeading: "font-size:11px;font-weight:600;",
  editRow: "display:flex;flex-direction:column;gap:3px;",
  editName:
    "font-size:11px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;",
} as const;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  style: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.style.cssText = style;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text: string, style: string, title?: string): HTMLButtonElement {
  const node = el("button", style, text);
  node.type = "button";
  if (title) node.title = title;
  return node;
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether a failure was the request never reaching the server at all.
 *
 * `fetch` rejects with a bare `TypeError` ("Failed to fetch") when the browser
 * blocks the request — a CORS policy, a DNS failure, being offline — and gives
 * the page no detail beyond that, by design. Every failure this module raises
 * itself is a plain `Error`, so the constructor is a reliable discriminator.
 *
 * It matters because CORS is the likeliest cause and the least guessable: a
 * GeoLens deployment that serves its catalog happily to `curl` is unreachable
 * from a browser unless it sends `Access-Control-Allow-Origin` for the app's
 * origin, and `demo.getgeolens.com` currently sends none at all.
 */
function isTransportFailure(error: unknown): boolean {
  return error instanceof TypeError;
}

/** The host of a base URL, for an error message; falls back to the whole URL. */
function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

/** Scheme + host + port of a base URL, or null when it is not a usable URL. */
function originOf(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Layer creation + tile-token lifecycle.
// ---------------------------------------------------------------------------

/**
 * The current map view as a bbox, or null when there is no usable map.
 *
 * A globe view can report longitudes beyond ±180 (and a fully zoomed-out map
 * covers everything), so a view that spans the world is treated as "no bbox" —
 * filtering to it would only add a pointless query parameter.
 */
function currentViewBbox(app: GeoLibreAppAPI | null): GeoLensBbox | null {
  const bounds = getControlMap(app)?.getBounds();
  if (!bounds) return null;
  const west = bounds.getWest();
  const east = bounds.getEast();
  const south = bounds.getSouth();
  const north = bounds.getNorth();
  if (![west, east, south, north].every((n) => Number.isFinite(n))) return null;
  if (east - west >= 360) return null;
  // A wrapped view (crossing the antimeridian) would need two boxes; ask for the
  // whole world rather than silently loading the wrong half.
  if (east < west) return null;
  return [west, south, east, north];
}

/** A stable identity for "this dataset from this server", for add/remove state. */
function sourcePathFor(client: GeoLensClientOptions, dataset: GeoLensDataset): string {
  return `geolens:${client.baseUrl}/${dataset.id}`;
}

/** Pending token-refresh timers, keyed by store layer id, so they can be cleared. */
const refreshTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearRefreshTimer(layerId: string): void {
  const timer = refreshTimers.get(layerId);
  if (timer !== undefined) {
    clearTimeout(timer);
    refreshTimers.delete(layerId);
  }
}

/** Clear every pending refresh (plugin deactivation). */
function clearAllRefreshTimers(): void {
  for (const timer of refreshTimers.values()) clearTimeout(timer);
  refreshTimers.clear();
}

/** Prefix of this plugin's keys in the host's tile request header registry. */
const RASTER_API_KEY_OWNER = "geolens-raster:";

/**
 * Register a private raster's tile URL so its requests carry the API key.
 *
 * MapLibre issues raster tile requests itself, so an API-key-only private raster
 * cannot carry the key the way the fetch calls in `./geolens-api` do. The host's
 * request transform adds it (see `@geolibre/map`'s `setTileRequestHeaders`). It
 * is keyed by tile-URL prefix (everything before the `{z}` placeholder) rather
 * than by origin, so a key is only ever attached to the exact GeoLens raster
 * endpoint that issued it. A basemap, another plugin's tiles, or a second
 * GeoLens server reachable on the same origin never sees it.
 */
function registerRasterApiKey(app: GeoLibreAppAPI, tiles: string, apiKey: string): void {
  // Only MapLibre maps are built with the host's request transform (mapbox-gl
  // takes one at construction and the ArcGIS and Cesium renderers have none),
  // so a private raster cannot authenticate on Mapbox, ArcGIS or the Cesium
  // globe. Say so rather than add a layer whose every tile 401s, and check
  // before registering, so the key isn't left registered for nothing.
  // engine-audit-allow: getMap-mapbox
  if (!app.getMap?.()) {
    const renderer = app.getMapRenderer?.();
    // eslint-disable-next-line local/no-renderer-kind-checks -- the request transform is MapLibre's
    if (app.getMapboxMap?.() || renderer === "arcgis" || renderer === "cesium")
      throw new Error(labels.privateRasterNeedsMapLibre);
  }
  const prefix = tileUrlPrefix(tiles);
  setTileRequestHeaders(`${RASTER_API_KEY_OWNER}${prefix}`, [prefix], {
    [GEOLENS_API_KEY_HEADER]: apiKey,
  });
}

/**
 * Drop every registered key (plugin deactivation).
 *
 * Raster layers the user added stay on the map, but a private one stops
 * rendering once its key is gone. That is deliberate: the credential was
 * entered into the plugin panel, so it should not outlive the plugin. The way
 * back is the connect handler, which re-registers templates for restored
 * layers when the user reconnects with a key.
 */
function clearRasterApiKeys(): void {
  clearTileRequestHeadersWhere((key) => key.startsWith(RASTER_API_KEY_OWNER));
}

// ---------------------------------------------------------------------------
// MVT attribute columns (`cols=`).
// ---------------------------------------------------------------------------

/**
 * Field-count ceiling for opting a dataset's whole attribute table into its
 * tiles.
 *
 * GeoLens serves attribute-free tiles below zoom 10 (see the `cols=` opt-in in
 * `geolens-api.ts`), and the host reads a tile layer's attributes from the
 * tiles themselves: the Style panel scans loaded features for a property's
 * distinct values, the Time Slider bind dialog scans them for a timestamp
 * column, popups show what a feature carries. None of those can
 * name the column they need up front — the user picks it *after* seeing it — so
 * an opt-in limited to columns already in use cannot bootstrap any of them.
 * Requesting the dataset's fields is therefore the default.
 *
 * The ceiling is what keeps that from re-creating the tile bloat the server's
 * own budget exists to prevent (its docs cite a 137-column table producing
 * 824 KB tiles). A table wider than this stays on the server default and opts
 * in only the columns the layer actually uses, which is enough to *render* a
 * style the user has already applied, just not to discover one.
 */
export const MAX_GEOLENS_TILE_COLUMNS = 24;

/** Datasets already reported as too wide for the full opt-in, so the warning fires once. */
const wideDatasetsWarned = new Set<string>();

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    : [];
}

/**
 * Feature properties a MapLibre expression reads, i.e. the string-literal
 * argument of every `["get", …]` / `["has", …]` in it.
 *
 * Only the two-argument forms count: `["get", key, object]` reads from a
 * supplied object rather than the feature, and a computed key
 * (`["get", ["concat", …]]`) names a column that is not knowable until render
 * time. An unparseable expression yields nothing, matching the renderer, which
 * ignores it.
 */
function expressionPropertyRefs(expression: string): string[] {
  const parsed = parseJsonExpression(expression);
  if (!parsed) return [];
  const refs: string[] = [];
  const walk = (node: unknown): void => {
    if (!Array.isArray(node)) return;
    // `["literal", …]` wraps data, not a sub-expression, so a `get`-shaped array
    // inside it is an array element and names no column.
    if (node[0] === "literal") return;
    if (
      node.length === 2 &&
      (node[0] === "get" || node[0] === "has") &&
      typeof node[1] === "string"
    ) {
      refs.push(node[1]);
    }
    for (const child of node) walk(child);
  };
  walk(parsed);
  return refs;
}

/**
 * The attribute names a layer's own state points at: its classification
 * property, label field, proportional-size and extrusion fields, diagram
 * fields, the Time Slider binding, and the properties read by whichever of its
 * expressions are in effect (the expression renderer, rule filters, label
 * overrides, advanced extrusion). Each is read only when the feature that uses
 * it is switched on, so a default style contributes nothing.
 */
function attributePropertiesInUse(layer: GeoLibreLayer): string[] {
  const style = layer.style;
  const names: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value === "string" && value.trim()) names.push(value.trim());
  };
  /** Add every feature property an in-effect expression reads. */
  const addRefs = (expression: unknown): void => {
    if (typeof expression === "string")
      for (const ref of expressionPropertyRefs(expression)) add(ref);
  };

  const mode = styleValue(style, "vectorStyleMode");
  // Only the two attribute-driven modes read the property; it survives a switch
  // back to "single" (and is unused by the rule/expression modes, which carry
  // their own expressions), so an ungated read would keep requesting a column
  // nothing paints from.
  if (mode === "categorized" || mode === "graduated") add(styleValue(style, "vectorStyleProperty"));
  if (mode === "expression") addRefs(styleValue(style, "vectorStyleExpression"));
  if (mode === "rule-based") {
    for (const rule of styleValue(style, "vectorRules")) addRefs(rule?.filter);
  }
  const labels = styleValue(style, "labels");
  if (labels?.enabled) {
    add(labels.field);
    // The text expression and the data-defined overrides all read attributes.
    addRefs(labels.expression);
    addRefs(labels.sizeExpression);
    addRefs(labels.colorExpression);
    addRefs(labels.opacityExpression);
    addRefs(labels.visibilityExpression);
    addRefs(labels.priorityExpression);
  }
  if (styleValue(style, "proportionalSizeEnabled")) {
    add(styleValue(style, "proportionalSizeProperty"));
  }
  if (styleValue(style, "extrusionEnabled")) {
    const advanced = styleValue(style, "extrusionAdvancedStyleEnabled");
    const heightExpression = advanced ? styleValue(style, "extrusionHeightExpression") : "";
    const baseExpression = advanced ? styleValue(style, "extrusionBaseExpression") : "";
    if (advanced) {
      addRefs(heightExpression);
      addRefs(baseExpression);
      addRefs(styleValue(style, "extrusionColorExpression"));
    }
    // The height expression wins over the property, but only when it parses: a
    // blank or half-typed one falls back to the property (`extrusionHeightValue`),
    // so gating on the advanced flag alone would drop a column still being read.
    if (!parseJsonExpression(heightExpression)) add(styleValue(style, "extrusionHeightProperty"));
    // Same fallback for the base (`extrusionBaseValue`).
    if (!parseJsonExpression(baseExpression)) add(styleValue(style, "extrusionBaseProperty"));
  }
  if (styleValue(style, "diagramType") !== "none") {
    for (const field of styleValue(style, "diagramFields")) add(field?.property);
    // Attribute sizing reads its own property alongside the slice fields
    // (`collectDiagramData`); without it every diagram would size from a value
    // that is not in the tile and collapse to the floor.
    if (styleValue(style, "diagramSizeMode") === "attribute") {
      add(styleValue(style, "diagramSizeProperty"));
    }
  }
  const timeBinding = layer.metadata.timeBinding;
  if (timeBinding && typeof timeBinding === "object") {
    add((timeBinding as { property?: unknown }).property);
  }
  return names;
}

/**
 * Resolved column sets, keyed by the layer object.
 *
 * The sync below runs on every store update that replaces the `layers` array —
 * an opacity drag on an *unrelated* layer fires it per frame — and resolving a
 * set re-parses the layer's expressions. `updateLayer` keeps the identity of
 * every layer it did not patch, so keying on the object skips that work with
 * no invalidation to get wrong: a layer that changed is a different object.
 * (`layer-sync.ts` memoizes its own label overrides for the same reason.)
 */
const tileColumnsByLayer = new WeakMap<GeoLibreLayer, string[]>();

/**
 * The `cols=` set a GeoLens vector-tile layer should be requesting right now:
 * the dataset's fields when the table is narrow enough for the whole-table
 * opt-in, plus whatever the layer's style and bindings currently point at.
 *
 * Recomputed from the layer rather than remembered, so it stays right across a
 * token re-mint and a project reload (`metadata.fields` is persisted with the
 * layer).
 *
 * @param layer - A `geolens-vector-tiles` store layer.
 * @returns Normalized column names (sorted, deduplicated); empty when the
 *   dataset is too wide and the layer uses no attributes yet.
 */
export function desiredTileColumns(layer: GeoLibreLayer): string[] {
  const memoized = tileColumnsByLayer.get(layer);
  if (memoized) return memoized;
  const datasetId = layer.metadata.geolensDatasetId;
  const columns = tileColumnsFor(
    stringArray(layer.metadata.fields),
    attributePropertiesInUse(layer),
    typeof datasetId === "string" ? datasetId : layer.id,
    layer.name,
  );
  tileColumnsByLayer.set(layer, columns);
  return columns;
}

/**
 * Resolve the `cols=` set from a dataset's field list and the columns a layer
 * currently uses. Shared by the add path (which has the field list but no layer
 * yet) and {@link desiredTileColumns}, so both apply the width budget the same
 * way and a too-wide dataset is reported once rather than per call site.
 *
 * @param fields - Every attribute column the dataset has, per its OGC items.
 * @param inUse - Columns the layer styles or binds by (empty on a fresh add).
 * @param datasetKey - Identity used to report a too-wide dataset only once.
 * @param label - Human-readable dataset/layer name for that report.
 * @returns Normalized column names to request.
 */
function tileColumnsFor(
  fields: readonly string[],
  inUse: readonly string[],
  datasetKey: string,
  label: string,
): string[] {
  const wide = fields.length > MAX_GEOLENS_TILE_COLUMNS;
  if (wide && !wideDatasetsWarned.has(datasetKey)) {
    wideDatasetsWarned.add(datasetKey);
    console.info(
      `[GeoLibre] GeoLens dataset "${label}" has ${fields.length} fields (over the ` +
        `${MAX_GEOLENS_TILE_COLUMNS}-field tile budget), so its tiles carry only the ` +
        `attributes this layer styles or binds by. Below zoom 10 the rest are absent ` +
        `from popups and the Style panel; load the dataset as GeoJSON to work with all ` +
        `of them.`,
    );
  }
  return normalizeTileColumns([...(wide ? [] : fields), ...inUse]);
}

/** Guards the apply phase against the store notification it triggers itself. */
let syncingTileColumns = false;
/** Set when a store change was dropped by that guard, so the batch rescans. */
let pendingTileColumnSync = false;

/**
 * Restamp GeoLens vector-tile layers whose `cols=` no longer matches what they
 * need — the user styled by an attribute the tiles don't carry, bound one to
 * the Time Slider, or the project was saved before this opt-in existed. The
 * token is untouched (only the query is rewritten), so this costs a tile
 * refetch and no network round trip of its own.
 *
 * Layers mid-remint are skipped: that path rebuilds the URL from the fresh
 * token with the same desired columns, so restamping the doomed URL first would
 * only queue a wasted refetch.
 */
function syncGeoLensTileColumns(): void {
  // `updateLayer` notifies Zustand's subscribers synchronously, and one of them
  // is the subscription that calls this function — so patching inside the scan
  // would re-enter here mid-loop, and the outer loop would go on to spread a
  // `layer.source` the nested pass has already replaced. Scan first, then apply
  // behind a guard, re-reading each layer at the moment it is patched.
  if (syncingTileColumns) {
    // A change landed while a batch was applying; that notification is being
    // dropped here, so ask the running pass for one more scan instead.
    pendingTileColumnSync = true;
    return;
  }
  syncingTileColumns = true;
  try {
    do {
      pendingTileColumnSync = false;
      const patches: Array<{ id: string; columns: string[] }> = [];
      for (const layer of useAppStore.getState().layers) {
        if (layer.metadata.sourceKind !== "geolens-vector-tiles") continue;
        if (restoringLayerIds.has(layer.id)) continue;
        const tiles = layer.source.tiles;
        const url = Array.isArray(tiles) && typeof tiles[0] === "string" ? tiles[0] : "";
        if (!url) continue;
        const desired = desiredTileColumns(layer);
        const current = tileColumnsOf(url);
        if (desired.length === current.length && desired.every((c, i) => c === current[i])) {
          continue;
        }
        patches.push({ id: layer.id, columns: desired });
      }
      for (const { id, columns } of patches) {
        const layer = useAppStore.getState().layers.find((l) => l.id === id);
        if (!layer) continue; // removed while the batch was applying
        const tiles = layer.source.tiles;
        const url = Array.isArray(tiles) && typeof tiles[0] === "string" ? tiles[0] : "";
        if (!url) continue;
        useAppStore.getState().updateLayer(id, {
          source: { ...layer.source, tiles: [withTileColumns(url, columns)] },
        });
      }
      // A pass that patched nothing cannot have re-entered, so this terminates
      // after one extra scan at most.
    } while (pendingTileColumnSync);
  } finally {
    syncingTileColumns = false;
  }
}

/** True when the layer's signed tile URL carries an expired (or near-expiry) token. */
function tileTokenExpired(layer: GeoLibreLayer): boolean {
  const tiles = layer.source.tiles;
  const url = Array.isArray(tiles) && typeof tiles[0] === "string" ? tiles[0] : "";
  const match = url.match(/[?&]exp=(\d+)/);
  if (!match) return false; // no signed expiry — leave it alone
  return Number(match[1]) <= Math.floor(Date.now() / 1000) + 5;
}

/** GeoLens layers currently being re-minted, to avoid overlapping restores. */
const restoringLayerIds = new Set<string>();

/**
 * Re-mint tile tokens for GeoLens vector-tile layers restored from a saved
 * project. Such a layer arrives with a dead token (tokens live seconds to
 * minutes) and no refresh timer — so its tiles 404 forever. For any GeoLens
 * layer whose token has expired and that isn't already managed, this mints a
 * fresh token, patches the layer's `tiles`, and starts the refresh loop.
 *
 * Only public datasets restore automatically: the API key is never persisted,
 * so a private layer stays blank until re-added through the panel.
 */
function healRestoredGeoLensLayers(): void {
  for (const layer of useAppStore.getState().layers) {
    if (layer.metadata.sourceKind !== "geolens-vector-tiles") continue;
    if (refreshTimers.has(layer.id) || restoringLayerIds.has(layer.id)) continue;
    if (!tileTokenExpired(layer)) continue; // a fresh add already has a live token
    const baseUrl = layer.metadata.geolensBaseUrl;
    const datasetId = layer.metadata.geolensDatasetId;
    if (typeof baseUrl !== "string" || typeof datasetId !== "string") continue;
    const client: GeoLensClientOptions = { baseUrl };
    restoringLayerIds.add(layer.id);
    void mintTileToken(client, datasetId, defaultGeoLensFetch)
      .then((token) => {
        const current = useAppStore.getState().layers.find((l) => l.id === layer.id);
        if (!current) return;
        // Columns come from the layer as it is now: a restored project may
        // already be styled by (or time-bound to) an attribute, and the fresh
        // URL has to carry it or the restored style renders against nothing.
        const { tiles } = vectorTileTemplate(client, token, desiredTileColumns(current));
        useAppStore
          .getState()
          .updateLayer(layer.id, { source: { ...current.source, tiles: [tiles] } });
        scheduleTokenRefresh(client, layer.id, datasetId, token.expiresIn, defaultGeoLensFetch);
      })
      .catch(() => {}) // a transient failure is retried on the next store change
      .finally(() => restoringLayerIds.delete(layer.id));
  }
}

// Heal when the layer set changes (covers project load and late additions),
// plus once now for layers already present when this module loads. Guarded on
// the `layers` reference so unrelated store churn (pointer, selection, map view)
// doesn't re-run the scan — useAppStore has no selector-subscribe middleware.
// The same subscription keeps each layer's `cols=` opt-in in step with what it
// styles and binds by: a style edit replaces the layer (and so the `layers`
// array), which is exactly the signal the column sync needs.
let lastLayersRef: readonly GeoLibreLayer[] | null = null;
useAppStore.subscribe((state) => {
  if (state.layers === lastLayersRef) return;
  lastLayersRef = state.layers;
  healRestoredGeoLensLayers();
  syncGeoLensTileColumns();
});
healRestoredGeoLensLayers();
syncGeoLensTileColumns();

/**
 * Schedule a re-mint of the signed tile token shortly before it expires and
 * patch the layer's `tiles` in place, so MVT keeps loading past the TTL. Stops
 * on its own once the layer leaves the store (user removed it); on a transient
 * mint failure it retries soon rather than giving up.
 */
function scheduleTokenRefresh(
  client: GeoLensClientOptions,
  layerId: string,
  datasetId: string,
  expiresIn: number,
  fetchImpl: GeoLensFetch,
  // When set (retry path), wait exactly this long instead of refreshing ahead
  // of expiry — it carries the capped exponential backoff between failures.
  retryBackoffSeconds?: number,
): void {
  clearRefreshTimer(layerId);
  const delaySeconds =
    retryBackoffSeconds ??
    Math.max(TOKEN_REFRESH_MIN_SECONDS, expiresIn - TOKEN_REFRESH_LEAD_SECONDS);
  const timer = setTimeout(() => {
    refreshTimers.delete(layerId);
    const store = useAppStore.getState();
    const layer = store.layers.find((l) => l.id === layerId);
    if (!layer) return; // removed from the Layers panel — nothing to refresh.
    void mintTileToken(client, datasetId, fetchImpl)
      .then((token) => {
        // Re-read: the layer may have been removed while the mint was in flight.
        const current = useAppStore.getState().layers.find((l) => l.id === layerId);
        if (!current) return;
        const { tiles } = vectorTileTemplate(client, token, desiredTileColumns(current));
        useAppStore
          .getState()
          .updateLayer(layerId, { source: { ...current.source, tiles: [tiles] } });
        // Success resets the backoff (no retry argument).
        scheduleTokenRefresh(client, layerId, datasetId, token.expiresIn, fetchImpl);
      })
      .catch(() => {
        if (useAppStore.getState().layers.some((l) => l.id === layerId)) {
          // Capped exponential backoff so a persistently failing token endpoint
          // is not hammered every TOKEN_REFRESH_MIN_SECONDS forever.
          const nextBackoff =
            retryBackoffSeconds === undefined
              ? TOKEN_REFRESH_MIN_SECONDS
              : Math.min(retryBackoffSeconds * 2, TOKEN_REFRESH_MAX_RETRY_SECONDS);
          scheduleTokenRefresh(client, layerId, datasetId, 0, fetchImpl, nextBackoff);
        }
      });
  }, delaySeconds * 1000);
  refreshTimers.set(layerId, timer);
}

/**
 * Add a vector dataset as a signed MVT layer. `addTileLayer` is raster-only in
 * the host, so a `"vector-tiles"` layer is built directly and pushed to the
 * store (the same shape the OGC Vector Tiles Add Data source produces).
 */
async function addVectorTilesLayer(
  app: GeoLibreAppAPI,
  client: GeoLensClientOptions,
  dataset: GeoLensDataset,
  fetchImpl: GeoLensFetch,
): Promise<void> {
  // Mint the tile token and read the dataset's field names together. A vector-
  // tile layer carries no `geojson` features, so the field list (from one OGC
  // items feature) is what lets the Style panel populate its attribute
  // dropdowns (3D extrusion height, graduated/categorical color). Best-effort:
  // if the items read fails the layer still renders, just without field hints.
  const [token, fields] = await Promise.all([
    mintTileToken(client, dataset.id, fetchImpl),
    fetchDatasetFields(client, dataset.id, fetchImpl).catch(() => [] as string[]),
  ]);
  // The same field list doubles as the tiles' `cols=` opt-in, so those dropdowns
  // lead somewhere: without it the tiles carry no attributes at all below zoom
  // 10 and every attribute-driven feature reads an empty property bag. A table
  // too wide for the budget requests nothing here and picks columns up as the
  // layer starts using them (see `desiredTileColumns`).
  const columns = tileColumnsFor(fields, [], dataset.id, dataset.title);
  const { tiles, sourceLayer } = vectorTileTemplate(client, token, columns);
  const layer: GeoLibreLayer = {
    id: createLayerId(),
    name: dataset.title,
    type: "vector-tiles",
    source: {
      type: "vector",
      tiles: [tiles],
      sourceLayer,
      sourceLayers: [sourceLayer],
      minzoom: 0,
      maxzoom: 22,
      ...(dataset.bbox ? { bounds: dataset.bbox } : {}),
    },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {
      sourceKind: "geolens-vector-tiles",
      geolensBaseUrl: client.baseUrl,
      geolensDatasetId: dataset.id,
      sourceLayers: [sourceLayer],
      fields,
      // The host's canonical geometry signal — drives the Layers-panel symbol
      // and default styling when there are no local features to inspect.
      ...(geometryKind(dataset.geometryType)
        ? { geometryType: geometryKind(dataset.geometryType) }
        : {}),
    },
    sourcePath: sourcePathFor(client, dataset),
  };
  useAppStore.getState().addLayer(layer);
  if (dataset.bbox) app.fitBounds?.(dataset.bbox);
  scheduleTokenRefresh(client, layer.id, dataset.id, token.expiresIn, fetchImpl);
}

/**
 * Add a raster dataset as server-rendered Titiler PNG tiles. The raster token
 * carries no signature/expiry, so no refresh is scheduled; access is authorized
 * per tile request (a public dataset renders anonymously). Built as an `"xyz"`
 * raster layer directly (rather than `app.addTileLayer`) so it carries the same
 * `sourcePath` the vector path uses for add/remove state.
 */
async function addRasterTilesLayer(
  app: GeoLibreAppAPI,
  client: GeoLensClientOptions,
  dataset: GeoLensDataset,
  fetchImpl: GeoLensFetch,
): Promise<void> {
  const raster = await resolveRasterTiles(client, dataset.id, fetchImpl);
  // A public raster renders anonymously; only a keyed client needs the header.
  if (client.apiKey) registerRasterApiKey(app, raster.tiles, client.apiKey);
  const layer: GeoLibreLayer = {
    id: createLayerId(),
    name: dataset.title,
    type: "xyz",
    source: {
      type: "raster",
      tiles: [raster.tiles],
      tileSize: raster.tileSize,
      minzoom: raster.minzoom,
      maxzoom: raster.maxzoom,
      ...(raster.bounds ? { bounds: raster.bounds } : {}),
    },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {
      sourceKind: "geolens-raster-tiles",
      geolensBaseUrl: client.baseUrl,
      geolensDatasetId: dataset.id,
    },
    sourcePath: sourcePathFor(client, dataset),
  };
  useAppStore.getState().addLayer(layer);
  const bounds = raster.bounds ?? dataset.bbox;
  if (bounds) app.fitBounds?.(bounds);
}

/**
 * Add a vector dataset as GeoJSON via OGC API Features. Follows `rel=next`
 * pages until `featureLimit` features are loaded; the vector-tile path is
 * preferred for large datasets. Uses the host GeoJSON layer so
 * styling/attribute-table/export all apply.
 */
async function addFeaturesLayer(
  app: GeoLibreAppAPI,
  client: GeoLensClientOptions,
  dataset: GeoLensDataset,
  featureLimit: number,
  fetchImpl: GeoLensFetch,
  bbox?: GeoLensBbox,
): Promise<void> {
  const data = await fetchDatasetFeatures(
    client,
    dataset.id,
    featureLimit,
    fetchImpl,
    undefined,
    bbox,
  );
  // Name the layer for what it holds: a view-filtered load is a subset, and the
  // Layers panel is where the user will later wonder why.
  const name = bbox ? `${dataset.title} (${labels.viewSuffix})` : dataset.title;
  const layerId = app.addGeoJsonLayer(name, data, `${sourcePathFor(client, dataset)}#items`);
  // Register the baseline before the metadata write below: that write is the
  // store change that makes the panel notice the layer, and it must already be
  // able to report "no local changes" rather than an unknown state.
  editSessions.set(layerId, { baseline: captureFeatureBaseline(data) });
  // Tag the layer with where it came from, so the panel can offer to write
  // edits back — including after a project reload, when the in-memory baseline
  // is gone but the metadata was persisted with the project.
  const store = useAppStore.getState();
  const layer = store.layers.find((l) => l.id === layerId);
  if (layer) {
    store.updateLayer(layerId, {
      metadata: {
        ...layer.metadata,
        sourceKind: GEOLENS_FEATURES_SOURCE_KIND,
        geolensBaseUrl: client.baseUrl,
        geolensDatasetId: dataset.id,
        // What this layer was loaded with. A baseline rebuilt on any other
        // terms would disagree with the layer about which features exist:
        // everything outside the recorded extent (or past the recorded limit)
        // would diff as a deletion, and the next save would delete it from the
        // dataset.
        geolensFeatureLimit: featureLimit,
        geolensDatasetTitle: dataset.title,
        ...(bbox ? { geolensBbox: [...bbox] } : {}),
      },
    });
  }
  if (dataset.bbox) app.fitBounds?.(dataset.bbox);
}

// ---------------------------------------------------------------------------
// Feature editing: change tracking and write-back.
// ---------------------------------------------------------------------------

/**
 * Per-layer baselines for the GeoLens datasets loaded this session.
 *
 * Deliberately in memory only — a baseline is a copy of the whole dataset, and
 * persisting it would bloat every saved project. A restored project therefore
 * has none, and {@link ensureBaseline} rebuilds it from the server, which also
 * means the diff is against what the dataset holds *now* rather than what it
 * held whenever the project was last saved.
 */
// Shared with the host's offline edit outbox through the edit bridge.
const editSessions = geoLensEditSessions;

/** A GeoLens GeoJSON layer in the store that can be written back. */
interface GeoLensEditableLayer {
  id: string;
  name: string;
  datasetId: string;
  baseUrl: string;
  geojson: import("geojson").FeatureCollection;
  /** The feature limit this layer was loaded with, when it was recorded. */
  featureLimit?: number;
  /** The extent this layer was loaded from, when it was view-filtered. */
  bbox?: GeoLensBbox;
  /** The dataset's catalog title, used to keep an auto-generated name accurate. */
  datasetTitle?: string;
}

/** Whether a persisted metadata value is a usable `[w, s, e, n]` extent. */
function isBbox(value: unknown): value is GeoLensBbox {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every((n) => typeof n === "number" && Number.isFinite(n))
  );
}

/** The editable GeoLens feature layers currently in the store for one server. */
export function editableLayersForServer(baseUrl: string): GeoLensEditableLayer[] {
  const out: GeoLensEditableLayer[] = [];
  for (const layer of useAppStore.getState().layers) {
    if (layer.metadata.sourceKind !== GEOLENS_FEATURES_SOURCE_KIND) continue;
    if (layer.metadata.geolensBaseUrl !== baseUrl) continue;
    const datasetId = layer.metadata.geolensDatasetId;
    if (typeof datasetId !== "string" || !layer.geojson) continue;
    const limit = layer.metadata.geolensFeatureLimit;
    const bbox = layer.metadata.geolensBbox;
    out.push({
      id: layer.id,
      name: layer.name,
      datasetId,
      baseUrl,
      geojson: layer.geojson,
      ...(typeof limit === "number" && Number.isFinite(limit) ? { featureLimit: limit } : {}),
      ...(isBbox(bbox) ? { bbox } : {}),
      ...(typeof layer.metadata.geolensDatasetTitle === "string"
        ? { datasetTitle: layer.metadata.geolensDatasetTitle }
        : {}),
    });
  }
  return out;
}

/**
 * The baseline for a layer: the one captured when it was loaded, or — after a
 * project reload or a plugin reactivation — a fresh read of the dataset from
 * the server. Reading it back is what makes "Save" work at all on a restored
 * project, and it is why a save then only writes what genuinely differs from
 * the server rather than re-writing every feature.
 *
 * A baseline read back can hold columns the layer has never seen. Those are
 * left out per feature, so they do not count as cleared.
 */
async function ensureBaseline(
  client: GeoLensClientOptions,
  layer: GeoLensEditableLayer,
  featureLimit: number,
  fetchImpl: GeoLensFetch,
  signal?: AbortSignal,
): Promise<GeoLensFeatureBaseline> {
  const existing = editSessions.get(layer.id);
  if (existing) return existing.baseline;
  const data = await fetchDatasetFeatures(
    client,
    layer.datasetId,
    // Re-read on the terms the layer was loaded with, not the panel's current
    // ones: a baseline covering more of the dataset than the layer does would
    // report every extra feature as deleted, and the save would delete them.
    layer.featureLimit ?? featureLimit,
    fetchImpl,
    signal,
    layer.bbox,
  );
  const baseline = captureFeatureBaseline(data);
  for (const feature of layer.geojson.features) {
    const entry = baseline.get(String(featureGid(feature)));
    if (entry) {
      entry.properties = pickColumns(entry.properties, Object.keys(feature.properties ?? {}));
    }
  }
  editSessions.set(layer.id, { baseline });
  return baseline;
}

/** Counts shown next to a layer in the Edits section. */
interface GeoLensPendingCounts {
  added: number;
  changed: number;
  deleted: number;
}

function planCounts(plan: GeoLensEditPlan): GeoLensPendingCounts {
  return {
    added: plan.creates.length,
    changed: plan.updates.length,
    deleted: plan.deletes.length,
  };
}

/**
 * Last computed counts per layer, keyed on the exact collection and baseline
 * they were derived from. Diffing walks every feature, and the panel repaints
 * whenever *any* layer changes, so without this an edit to one layer would
 * re-diff every other tracked dataset as well.
 */
const pendingCountsCache = new Map<
  string,
  {
    collection: import("geojson").FeatureCollection;
    baseline: GeoLensFeatureBaseline;
    counts: GeoLensPendingCounts;
  }
>();

/**
 * The pending changes for a layer whose baseline is already known, or null when
 * it is not (a restored project, before a save reads the dataset back). The
 * panel uses this for its at-a-glance counts, which is why it never triggers a
 * network read of its own.
 */
function pendingCountsFor(layer: GeoLensEditableLayer): GeoLensPendingCounts | null {
  const session = editSessions.get(layer.id);
  if (!session) return null;
  const cached = pendingCountsCache.get(layer.id);
  if (cached && cached.collection === layer.geojson && cached.baseline === session.baseline) {
    return cached.counts;
  }
  const counts = planCounts(diffFeatures(layer.geojson, session.baseline));
  pendingCountsCache.set(layer.id, {
    collection: layer.geojson,
    baseline: session.baseline,
    counts,
  });
  return counts;
}

/** The outcome of one layer's save, as the panel reports it. */
interface GeoLensSaveOutcome {
  written: number;
  errors: string[];
}

/**
 * Diff a layer against its baseline and write the differences to GeoLens.
 *
 * After the writes, the ids GeoLens assigned to newly inserted features are
 * stamped back onto the store layer, and the baseline is advanced to match —
 * but only for the writes that actually succeeded, so a partially applied save
 * leaves exactly the failed changes still pending instead of silently dropping
 * them.
 */
async function saveLayerEdits(
  client: GeoLensClientOptions,
  layer: GeoLensEditableLayer,
  featureLimit: number,
  fetchImpl: GeoLensFetch,
  onProgress: (done: number, total: number) => void,
  signal?: AbortSignal,
  // Asked before anything is written, once the plan is known. Returning false
  // cancels the save.
  confirmPlan?: (plan: GeoLensEditPlan) => boolean,
): Promise<GeoLensSaveOutcome> {
  const baseline = await ensureBaseline(client, layer, featureLimit, fetchImpl, signal);
  const plan = diffFeatures(layer.geojson, baseline);
  if (isEditPlanEmpty(plan)) return { written: 0, errors: [] };
  // A deletion is the one part of a plan the user cannot undo, and it is not
  // always deliberate: a feature the editor failed to load is simply absent
  // from the layer afterwards, which diffs identically to "the user deleted
  // it". Deletions are also the only change that can be produced without the
  // user touching the feature at all, so they get an explicit confirmation.
  if (confirmPlan && !confirmPlan(plan)) return { written: 0, errors: [] };

  const result = await applyFeatureEdits(
    client,
    layer.datasetId,
    plan,
    fetchImpl,
    onProgress,
    signal,
  );

  // Stamp the new gids onto the features that were just inserted, so a second
  // save updates those rows instead of inserting duplicates.
  const newGidByIndex = new Map<number, number>();
  for (const created of result.created) {
    if (created.gid !== null) newGidByIndex.set(created.index, created.gid);
  }
  // What the server now holds: the collection that was actually diffed and
  // written, with the assigned row ids stamped on. Deliberately NOT re-read
  // from the store — an edit made while the save was in flight is not on the
  // server, and baselining it would mark it as already saved, so it could never
  // be written and would be lost.
  const saved: import("geojson").FeatureCollection =
    newGidByIndex.size === 0
      ? layer.geojson
      : {
          ...layer.geojson,
          features: layer.geojson.features.map((feature, index) => {
            const gid = newGidByIndex.get(index);
            return gid === undefined ? feature : { ...feature, id: gid };
          }),
        };

  const current = useAppStore.getState().layers.find((l) => l.id === layer.id);
  if (newGidByIndex.size > 0 && current?.geojson === layer.geojson) {
    // Only write the stamped ids back when the layer has not been edited again
    // while the save was in flight; otherwise the indices no longer refer to the
    // same features and stamping them would attach a row id to the wrong one.
    useAppStore.getState().updateLayer(layer.id, { geojson: saved });
  }

  // Advance the baseline to the saved state, then put back the entries whose
  // write failed so they stay pending.
  const next = captureFeatureBaseline(saved);
  const updatedOk = new Set(result.updated.map(String));
  for (const update of plan.updates) {
    if (updatedOk.has(String(update.gid))) continue;
    const original = baseline.get(String(update.gid));
    if (original) next.set(String(update.gid), original);
  }
  const deletedOk = new Set(result.deleted.map(String));
  for (const gid of plan.deletes) {
    if (deletedOk.has(String(gid))) continue;
    const original = baseline.get(String(gid));
    if (original) next.set(String(gid), original);
  }
  editSessions.set(layer.id, { baseline: next });

  const written = result.updated.length + result.created.length + result.deleted.length;
  return { written, errors: result.errors };
}

/**
 * Re-point every GeoLens vector-tile layer showing `datasetId` at a freshly
 * signed tile URL, so the map drops what it cached and re-renders the dataset.
 *
 * Saving edits changes the data behind the tiles, but MapLibre keeps serving
 * the tiles it already has: only zoom levels the user had not visited yet would
 * show the edit, which reads as "the map updated when I zoom in but not out".
 * A new token means a new URL, which busts both MapLibre's tile cache and the
 * browser's HTTP cache; the layer sync pushes it into the live source.
 *
 * Best-effort: a failed mint leaves the layer exactly as it was (still showing
 * pre-save tiles), which is why this never throws into the save's result.
 */
async function refreshVectorTilesForDataset(
  client: GeoLensClientOptions,
  datasetId: string,
  fetchImpl: GeoLensFetch,
): Promise<void> {
  const targets = useAppStore
    .getState()
    .layers.filter(
      (l) =>
        l.metadata.sourceKind === "geolens-vector-tiles" &&
        l.metadata.geolensBaseUrl === client.baseUrl &&
        l.metadata.geolensDatasetId === datasetId,
    );
  for (const target of targets) {
    try {
      const token = await mintTileToken(client, datasetId, fetchImpl);
      const current = useAppStore.getState().layers.find((l) => l.id === target.id);
      if (!current) continue;
      // The token alone is not enough: GeoLens hands back the same signature
      // for the rest of its time bucket, so the URL would be unchanged and the
      // caches would answer with the pre-save tiles. The columns are rebuilt
      // here too — dropping them would serve attribute-free tiles until the
      // store subscription restamped them, costing a second refetch.
      const tiles = withTileVersion(
        vectorTileTemplate(client, token, desiredTileColumns(current)).tiles,
        Date.now(),
      );
      useAppStore.getState().updateLayer(target.id, {
        source: { ...current.source, tiles: [tiles] },
      });
      scheduleTokenRefresh(client, target.id, datasetId, token.expiresIn, fetchImpl);
    } catch {
      // Leave this layer on its existing token; the next scheduled refresh retries.
    }
  }
}

/**
 * Discard a layer's local changes by reloading the dataset from GeoLens. Also
 * re-captures the baseline, so the layer starts clean rather than immediately
 * looking edited again.
 */
async function reloadLayerFeatures(
  client: GeoLensClientOptions,
  layer: GeoLensEditableLayer,
  featureLimit: number,
  fetchImpl: GeoLensFetch,
  signal?: AbortSignal,
): Promise<void> {
  // Same terms the layer was loaded with, so a reload restores the same slice
  // of the dataset rather than silently widening or narrowing it.
  const data = await fetchDatasetFeatures(
    client,
    layer.datasetId,
    layer.featureLimit ?? featureLimit,
    fetchImpl,
    signal,
    layer.bbox,
  );
  useAppStore.getState().updateLayer(layer.id, { geojson: data });
  editSessions.set(layer.id, { baseline: captureFeatureBaseline(data) });
}

/**
 * Drop bookkeeping for layers that have left the store.
 *
 * A baseline is a full copy of its dataset, so without this a session of adding
 * and removing GeoLens layers retains one dataset per layer the user has since
 * discarded. Called from the panel's store subscription, which already runs on
 * every `layers` change.
 */
function pruneEditSessions(): void {
  const live = new Set(useAppStore.getState().layers.map((l) => l.id));
  for (const id of editSessions.keys()) {
    if (!live.has(id)) editSessions.delete(id);
  }
  for (const id of pendingCountsCache.keys()) {
    if (!live.has(id)) pendingCountsCache.delete(id);
  }
}

/**
 * Re-scope a layer to a different extent: load the dataset's features for
 * `bbox` (or the whole dataset when there is none), replace the layer's
 * features, and record the new terms so the baseline and any later reload agree
 * with what the layer now holds.
 *
 * The layer's name is only rewritten when it is still the one this plugin
 * generated, so a rename the user made survives while an untouched name stays
 * truthful about whether the layer is the whole dataset or one view of it.
 */
async function refreshLayerToExtent(
  client: GeoLensClientOptions,
  layer: GeoLensEditableLayer,
  featureLimit: number,
  fetchImpl: GeoLensFetch,
  bbox: GeoLensBbox | undefined,
  viewSuffix: string,
  signal?: AbortSignal,
): Promise<void> {
  const data = await fetchDatasetFeatures(
    client,
    layer.datasetId,
    featureLimit,
    fetchImpl,
    signal,
    bbox,
  );
  const store = useAppStore.getState();
  const current = store.layers.find((l) => l.id === layer.id);
  if (!current) return;

  const title = layer.datasetTitle;
  const generatedNames = title ? [title, `${title} (${viewSuffix})`] : [];
  const name = generatedNames.includes(current.name)
    ? bbox
      ? `${title} (${viewSuffix})`
      : (title as string)
    : current.name;

  const { geolensBbox: _dropped, ...metadata } = current.metadata as Record<string, unknown>;
  void _dropped;
  store.updateLayer(layer.id, {
    name,
    geojson: data,
    metadata: {
      ...metadata,
      geolensFeatureLimit: featureLimit,
      ...(bbox ? { geolensBbox: [...bbox] } : {}),
    },
  });
  editSessions.set(layer.id, { baseline: captureFeatureBaseline(data) });
}

/** Forget every tracked baseline (plugin deactivation). */
function clearEditSessions(): void {
  editSessions.clear();
  pendingCountsCache.clear();
}

// ---------------------------------------------------------------------------
// Panel.
// ---------------------------------------------------------------------------

interface PanelState {
  client: GeoLensClientOptions | null;
  datasets: GeoLensDataset[];
  /** Monotonic token to ignore superseded in-flight requests. */
  generation: number;
  controller: AbortController | null;
  featureLimit: number;
  /** Whether Add GeoJSON restricts the load to the current map view. */
  viewOnly: boolean;
  /** Whether the connected server has dataset editing enabled. */
  editingEnabled: boolean;
  /** Layer ids with a save/reload in flight, so the row can't be re-triggered. */
  busyLayerIds: Set<string>;
}

// ---------------------------------------------------------------------------
// Publish map (issue #3106). The conversion and the upload/apply flow live in
// the DOM-free `./geolens-publish`; this section only collects the options,
// shows the plan and reports the outcome.
// ---------------------------------------------------------------------------

declare const __GEOLIBRE_VERSION__: string | undefined;

/** The host app version sent as the manifest's client version. */
function clientVersion(): string {
  // `typeof` doesn't throw for an identifier the build didn't define.
  return typeof __GEOLIBRE_VERSION__ === "string" && __GEOLIBRE_VERSION__
    ? __GEOLIBRE_VERSION__
    : "dev";
}

const projectRestoreListeners = new Set<() => void>();
// The `projectLoadCount` of a project that was published while it had no plugin
// settings, else null. Its keys can't be written to the store (a null plugin
// snapshot asks the host to choose default activations), so when a style reload
// restores that project with nothing stored, `applyProjectState` keeps them.
let publishedWithoutSettings: number | null = null;

interface PublishSection {
  element: HTMLElement;
  /** Show the section for a live connection, or hide it (null). */
  setConnection: (
    client: GeoLensClientOptions | null,
    capabilities: GeoLensPublishCapabilities | null,
    capabilitiesError?: string | null,
  ) => void;
  /** Repaint the open plan (an edit save changed what it reports). */
  refresh: () => void;
  /** The connection the section publishes with, or null. */
  client: () => GeoLensClientOptions | null;
  dispose: () => void;
}

/** The most groups GeoLens accepts on one dataset or map (`MAX_MANIFEST_GROUPS` on the server). */
const MAX_PUBLISH_GROUPS = 100;
const MAX_PUBLISH_TAG_LENGTH = 100;

const PUBLISH_STATUS_COLORS: Record<GeoLensPublishStatus, string> = {
  publishable: "background:hsl(142 70% 40% / 0.18);color:hsl(var(--foreground));",
  lossy: "background:hsl(38 92% 50% / 0.22);color:hsl(var(--foreground));",
  unsupported: "background:hsl(var(--destructive) / 0.18);color:hsl(var(--foreground));",
  external: "background:hsl(var(--accent));color:hsl(var(--accent-foreground));",
};

function buildPublishSection(app: GeoLibreAppAPI | null, fetchImpl: GeoLensFetch): PublishSection {
  let client: GeoLensClientOptions | null = null;
  let capabilities: GeoLensPublishCapabilities | null = null;
  let capabilitiesError: string | null = null;
  let open = false;
  let busy: AbortController | null = null;

  const section = el("div", CSS.edits);
  section.style.display = "none";
  const headerRow = el("div", "display:flex;align-items:center;gap:6px;");
  const heading = el("div", `${CSS.editsHeading}flex:1 1 auto;`, labels.publishHeading);
  const toggle = button(labels.publishOpen, CSS.action, labels.publishOpenTitle);
  toggle.setAttribute("aria-expanded", "false");
  headerRow.append(heading, toggle);

  const body = el("div", "display:none;flex-direction:column;gap:6px;");
  const hint = el("div", CSS.hint, labels.publishHint);
  const againHint = el("div", CSS.hint, labels.publishAgainHint);
  const blocker = el("div", CSS.error, "");

  const nameLabel = el("label", "font-size:11px;font-weight:600;", labels.publishMapName);
  const nameInput = el("input", `${CSS.input}display:block;margin-top:3px;`) as HTMLInputElement;
  nameInput.maxLength = 255;
  nameLabel.append(nameInput);

  // The project doesn't store these two, so they start empty, and empty fields aren't sent.
  const descriptionLabel = el(
    "label",
    "font-size:11px;font-weight:600;",
    labels.publishDescription,
  );
  const descriptionInput = el(
    "textarea",
    `${CSS.input}display:block;margin-top:3px;resize:vertical;`,
  );
  descriptionInput.rows = 3;
  descriptionInput.maxLength = 2000;
  descriptionLabel.append(descriptionInput);
  const tagsLabel = el("label", "font-size:11px;font-weight:600;", labels.publishTags);
  const tagsInput = el("input", `${CSS.input}display:block;margin-top:3px;`);
  tagsLabel.append(tagsInput);
  const detailsHint = el("div", CSS.hint, labels.publishDetailsHint);
  const chosenTags = (): string[] => [
    ...new Set(
      tagsInput.value
        .split(",")
        .map((tag) => tag.trim())
        .filter(Boolean),
    ),
  ];

  /** What is wrong with the tags, or "" when they can be sent. */
  const tagsError = (): string =>
    chosenTags().some((tag) => tag.length > MAX_PUBLISH_TAG_LENGTH)
      ? labels.publishTagTooLong(MAX_PUBLISH_TAG_LENGTH)
      : "";
  /** The tags error as it was shown: the labels may change language meanwhile. */
  let shownTagsError = "";
  tagsInput.addEventListener("input", () => {
    if (!shownTagsError || tagsError()) return;
    // Another error stays: changing the tags doesn't answer it.
    if (errorLine.textContent === shownTagsError) errorLine.textContent = "";
    shownTagsError = "";
  });

  let nameServer = "";
  let nameKey: string | null = null;
  let nameEdited = false;
  nameInput.addEventListener("input", () => {
    nameEdited = true;
  });
  const syncName = (plan: GeoLensPublishPlan): void => {
    // Unsaved plans get a new key on every redraw.
    const savedKey = plan.previous?.mapKey ?? null;
    if (nameServer !== plan.serverUrl || nameKey !== savedKey) nameEdited = false;
    nameServer = plan.serverUrl;
    nameKey = savedKey;
    nameInput.required = savedKey !== null;
    if (!nameEdited) {
      nameInput.value = savedKey ? "" : useAppStore.getState().projectName;
    }
  };

  const visibilityLabel = el("label", "font-size:11px;font-weight:600;", labels.publishVisibility);
  const visibilitySelect = el(
    "select",
    `${CSS.input}display:block;margin-top:3px;`,
  ) as HTMLSelectElement;
  // "Keep current" sends no visibility, so GeoLens keeps the level of what
  // was published before (and creates new datasets and maps private) instead
  // of a republish quietly moving everything back to private.
  for (const [value, text] of [
    ["", labels.publishVisibilityKeep],
    ["private", labels.publishVisibilityPrivate],
    ["internal", labels.publishVisibilityInternal],
    ["public", labels.publishVisibilityPublic],
  ] as const) {
    const option = el("option", "", text);
    option.value = value;
    visibilitySelect.append(option);
  }
  visibilitySelect.value = "";
  visibilityLabel.append(visibilitySelect);

  const hiddenPublic = el("div", CSS.error, "");
  hiddenPublic.setAttribute("role", "status");
  const choices = new Map<string, boolean>();
  // The server doesn't say which groups an item has, so the choice is between
  // leaving them alone and replacing them. It goes back to "keep" after a
  // publish, or the next one would undo sharing changed in GeoLens meanwhile.
  const groupsBox = el("div", "display:none;flex-direction:column;gap:4px;");
  const groupsLabel = el("label", "font-size:11px;font-weight:600;", labels.publishGroups);
  const groupsSelect = el(
    "select",
    `${CSS.input}display:block;margin-top:3px;`,
  ) as HTMLSelectElement;
  for (const [value, text] of [
    ["", labels.publishGroupsKeep],
    ["choose", labels.publishGroupsChoose],
    ["none", labels.publishGroupsNone],
  ] as const) {
    const option = el("option", "", text);
    option.value = value;
    groupsSelect.append(option);
  }
  groupsLabel.append(groupsSelect);
  const groupsList = el(
    "fieldset",
    "display:none;margin:0;padding:4px 6px;max-height:120px;overflow-y:auto;" +
      "border:1px solid hsl(var(--border));border-radius:6px;",
  );
  groupsList.setAttribute("aria-label", labels.publishGroupsChoose);
  const groupsHint = el("div", CSS.hint, labels.publishGroupsHint);
  groupsBox.append(groupsLabel, groupsList, groupsHint);
  const groupInputs = (): HTMLInputElement[] => [...groupsList.querySelectorAll("input")];
  const showGroupList = (): void => {
    groupsList.style.display = groupsSelect.value === "choose" ? "block" : "none";
    groupsHint.style.display = groupsSelect.value ? "" : "none";
  };
  const keepGroups = (): void => {
    groupsSelect.value = "";
    for (const input of groupInputs()) input.checked = false;
    showGroupList();
    clearGroupsError();
  };
  const offerGroups = (groups: GeoLensPublishCapabilities["groups"]): void => {
    const offered = new Map(groupInputs().map((input) => [input.value, input.checked]));
    // Reconnecting to the same account keeps what was picked. A renamed group
    // may also have moved in the list.
    const sameGroups =
      offered.size === groups.length && groups.every((group) => offered.has(group.id));
    groupsList.replaceChildren(
      ...groups.map((group) => {
        const label = el("label", "display:flex;gap:6px;align-items:baseline;font-size:11px;");
        const input = el("input", "") as HTMLInputElement;
        input.type = "checkbox";
        input.value = group.id;
        input.checked = sameGroups && offered.get(group.id) === true;
        label.append(input, el("span", "word-break:break-word;", group.name));
        return label;
      }),
    );
    groupsBox.style.display = groups.length ? "flex" : "none";
    if (!sameGroups) keepGroups();
  };
  /** The groups to send: undefined keeps the current ones. */
  const chosenGroups = (): string[] | undefined =>
    groupsSelect.value === "choose"
      ? groupInputs()
          .filter((input) => input.checked)
          .map((input) => input.value)
      : groupsSelect.value === "none"
        ? []
        : undefined;
  /** What is wrong with the choice, or "" when it can be sent. */
  const groupsError = (): string => {
    if (groupsSelect.value !== "choose") return "";
    const count = chosenGroups()?.length ?? 0;
    if (count === 0) return labels.publishGroupsRequired;
    return count > MAX_PUBLISH_GROUPS ? labels.publishGroupsTooMany(MAX_PUBLISH_GROUPS) : "";
  };
  /** The groups error as it was shown: the labels may change language meanwhile. */
  let shownGroupsError = "";
  const clearGroupsError = (): void => {
    if (!shownGroupsError || groupsError()) return;
    // Another error stays: changing the groups doesn't answer it.
    if (errorLine.textContent === shownGroupsError) errorLine.textContent = "";
    shownGroupsError = "";
  };
  groupsSelect.addEventListener("change", showGroupList);
  groupsBox.addEventListener("change", () => {
    clearGroupsError();
    renderPlan();
  });
  showGroupList();

  const layersHeading = el("div", CSS.editsHeading, "");
  const layerList = el("div", "display:flex;flex-direction:column;gap:4px;");
  const basemapLine = el("div", CSS.hint, "");

  const actions = el("div", CSS.actions);
  const dryRunButton = button(labels.publishDryRun, CSS.action, labels.publishDryRunTitle);
  const publishButton = button(labels.publishRun, CSS.primaryButton, labels.publishRunTitle);
  const cancelButton = button(labels.publishCancel, CSS.action);
  cancelButton.style.display = "none";
  actions.append(dryRunButton, publishButton, cancelButton);

  const status = el("div", CSS.status, "");
  status.setAttribute("role", "status");
  status.tabIndex = -1;
  const errorLine = el("div", CSS.error, "");
  errorLine.setAttribute("role", "alert");
  const results = el("div", "display:flex;flex-direction:column;gap:3px;");

  body.append(
    hint,
    againHint,
    blocker,
    nameLabel,
    descriptionLabel,
    tagsLabel,
    detailsHint,
    visibilityLabel,
    groupsBox,
    layersHeading,
    layerList,
    basemapLine,
    hiddenPublic,
    actions,
    status,
    errorLine,
    results,
  );
  section.append(headerRow, body);

  // The host applies plugin settings after the map is ready. While it loads,
  // the open panel must already target the incoming project's keys.
  let incomingState: ReturnType<typeof getGeoLensProjectState> | null = null;
  const projectState = () => incomingState ?? getGeoLensProjectState();
  const currentPlan = (): GeoLensPublishPlan | null => {
    if (!client) return null;
    const store = useAppStore.getState();
    // Built on first use, once per plan.
    let editable: Map<string, GeoLensEditableLayer> | undefined;
    return planGeoLensPublish({
      serverUrl: client.baseUrl,
      layers: store.layers,
      layerGroups: store.layerGroups,
      mapView: store.mapView,
      basemapStyleUrl: store.basemapStyleUrl,
      basemapVisible: store.basemapVisible,
      serverBasemaps: capabilities?.basemaps ?? [],
      state: projectState(),
      choices,
      hasPendingEdits: (layer) => {
        editable ??= new Map(editableLayersForServer(client!.baseUrl).map((l) => [l.id, l]));
        const entry = editable.get(layer.id);
        const counts = entry ? pendingCountsFor(entry) : null;
        return counts !== null && counts.added + counts.changed + counts.deleted > 0;
      },
    });
  };

  /** Why publishing is unavailable on this connection, or "". */
  const blockedReason = (): string => {
    if (!client?.apiKey) return labels.publishNeedsKey;
    if (capabilitiesError) return labels.publishCapabilitiesError(capabilitiesError);
    if (!capabilities || capabilities.publishContract < 2) return labels.publishUnsupported;
    if (!capabilities.canUpload) return labels.publishNoPermission;
    return "";
  };

  const statusLabel = (value: GeoLensPublishStatus): string =>
    ({
      publishable: labels.publishStatusPublishable,
      lossy: labels.publishStatusLossy,
      unsupported: labels.publishStatusUnsupported,
      external: labels.publishStatusExternal,
    })[value];

  /** What the user judges before publishing: the settings and the layers with their folders. */
  const listed = (plan: GeoLensPublishPlan | null): string =>
    JSON.stringify([
      visibilitySelect.value,
      groupsSelect.value,
      chosenGroups(),
      plan?.entries.map((entry) => {
        const builder = entry.mapLayer?.style_config?.builder as
          | Record<string, unknown>
          | undefined;
        return [
          entry.layerId,
          entry.name,
          entry.selected,
          entry.hidden,
          entry.losses,
          entry.source?.kind === "url" ? entry.source.url : null,
          builder?.folder_group_id,
          builder?.folder_group_name,
        ];
      }),
    ]);
  let drawn = "";
  /** The list as it was for the run whose warnings are shown, or as the user changed it since. */
  let warnedList = "";
  /** That run's map name, description and tags, or the ones the user was last asked to check. */
  let warnedDetails = "";

  const renderPlan = (): void => {
    const plan = currentPlan();
    drawn = listed(plan);
    const reason = blockedReason();
    blocker.textContent = reason;
    blocker.style.display = reason ? "" : "none";
    againHint.style.display = plan?.previous?.mapKey ? "" : "none";
    // The rows are rebuilt, so a focused checkbox needs its focus back.
    const focused = [...layerList.querySelectorAll("input")].find(
      (input) => input === document.activeElement,
    )?.value;
    layerList.replaceChildren();
    if (!plan) return;
    syncName(plan);
    const published = publishedEntries(plan).length;
    layersHeading.textContent = plan.entries.length
      ? labels.publishLayersHeading(published, plan.entries.length)
      : labels.publishNoLayers;
    const hiddenCount =
      visibilitySelect.value === "public"
        ? publishedEntries(plan).filter((entry) => entry.hidden).length
        : 0;
    const hiddenText = hiddenCount ? labels.publishHiddenPublic(hiddenCount) : "";
    // Setting the same text again would have a screen reader repeat it.
    if (hiddenPublic.textContent !== hiddenText) hiddenPublic.textContent = hiddenText;
    for (const entry of plan.entries) {
      const row = el("div", CSS.editRow);
      const titleRow = el(entry.mapLayer ? "label" : "div", CSS.titleRow);
      if (entry.mapLayer) {
        const checkbox = el("input", "flex:0 0 auto;margin:0;") as HTMLInputElement;
        checkbox.type = "checkbox";
        checkbox.value = entry.layerId;
        checkbox.checked = entry.selected;
        checkbox.disabled = busy !== null;
        checkbox.addEventListener("change", () => {
          // Changing a checkbox doesn't call for another look at the list, unless
          // it already differed from the one the warnings were given for. A layer
          // added since the last redraw hasn't been seen yet.
          const seen = warnedList === drawn && listed(currentPlan()) === drawn;
          choices.set(entry.layerId, checkbox.checked);
          renderPlan();
          if (seen) warnedList = drawn;
        });
        titleRow.append(checkbox);
      }
      titleRow.append(el("span", `${CSS.editName}flex:1 1 auto;`, entry.name));
      if (entry.hidden) titleRow.append(el("span", CSS.badge, labels.publishHidden));
      titleRow.append(
        entry.selected || !entry.mapLayer
          ? el(
              "span",
              `${CSS.badge}${PUBLISH_STATUS_COLORS[entry.status]}`,
              statusLabel(entry.status),
            )
          : el("span", CSS.badge, labels.publishStatusUnchecked),
      );
      row.append(titleRow);
      if (!entry.selected && entry.mapLayer) {
        if (entry.publishedBefore) row.append(el("div", CSS.hint, labels.publishUncheckedKept));
        layerList.append(row);
        continue;
      }
      // The GeoLens server fetches a URL source itself, so say from where.
      if (entry.source?.kind === "url") {
        let host = entry.source.url;
        try {
          host = new URL(entry.source.url).host;
        } catch {
          // Keep the raw URL.
        }
        row.append(el("div", CSS.hint, labels.publishImportedFrom(host)));
      }
      for (const loss of entry.losses) row.append(el("div", CSS.hint, loss.detail));
      layerList.append(row);
    }
    if (focused !== undefined) {
      [...layerList.querySelectorAll("input")].find((input) => input.value === focused)?.focus();
    }
    const basemapLoss = plan.mapLosses.find((loss) => loss.kind === "basemap");
    basemapLine.textContent = basemapLoss ? labels.publishBasemap(basemapLoss.detail) : "";
    basemapLine.style.display = basemapLoss ? "" : "none";
    const idle = busy === null;
    dryRunButton.disabled = !idle || !!reason || published === 0;
    publishButton.disabled = !idle || !!reason || published === 0;
  };

  // Enter held down would press the button again as soon as the run ends.
  actions.addEventListener("keydown", (event) => {
    if (event.repeat && event.key === "Enter") event.preventDefault();
  });
  let started = publishButton;
  const setBusy = (controller: AbortController | null): void => {
    // The button in use is about to be disabled or hidden, which would drop
    // the keyboard focus to the page.
    const active = document.activeElement;
    const pressed = [dryRunButton, publishButton].find((b) => b === active);
    if (controller) started = pressed ?? publishButton;
    const leaving = !controller && (active === status || active === cancelButton);
    busy = controller;
    cancelButton.style.display = controller ? "" : "none";
    // Not Cancel: a second Enter would stop the run.
    if (controller && pressed) status.focus();
    nameInput.disabled = !!controller;
    descriptionInput.disabled = !!controller;
    tagsInput.disabled = !!controller;
    visibilitySelect.disabled = !!controller;
    groupsSelect.disabled = !!controller;
    groupsList.disabled = !!controller;
    renderPlan();
    if (leaving) (started.disabled ? toggle : started).focus();
  };

  /**
   * List the warnings to accept, with the button that publishes with them. A
   * warning that differs only in the item it quotes is shown once, for all of them.
   */
  const warningsToAccept = (
    warnings: readonly GeoLensPublishWarning[],
    mapName: string,
  ): HTMLElement => {
    const alike = new Map<string, GeoLensPublishWarning[]>();
    for (const warning of warnings) {
      const item =
        warning.name === null ? `The map '${mapName}'` : `'${geoLensDatasetTitle(warning.name)}'`;
      const id = JSON.stringify([warning.code, warning.message.replace(item, ""), warning.fix]);
      alike.set(id, [...(alike.get(id) ?? []), warning]);
    }
    const heading = labels.publishWarningsHeading(alike.size);
    const box = el("div", CSS.card);
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", heading);
    box.tabIndex = -1;
    const list = el("ul", "margin:0;padding-inline-start:16px;");
    for (const same of alike.values()) {
      // The message quotes the first item only, so the others are named after it.
      const [{ code, name, message, fix }, ...others] = same;
      const names = others.map((other) => other.name ?? labels.publishWarningTheMap).join(", ");
      const text = labels.publishMessage(code, name, message, fix);
      list.append(
        el("li", CSS.hint, names ? `${text} ${labels.publishWarningAlsoFor(names)}` : text),
      );
    }
    const accept = button(
      labels.publishAcceptWarnings,
      CSS.primaryButton,
      labels.publishAcceptWarningsTitle,
    );
    accept.style.alignSelf = "flex-start";
    accept.addEventListener("click", () => {
      // This button goes away when the run starts, so keep the focus nearby.
      status.focus();
      void run(false, new Set(warnings.map(publishWarningId)));
    });
    box.append(el("div", CSS.editsHeading, heading), list, accept);
    return box;
  };

  const showResult = (
    plan: GeoLensPublishPlan,
    result: GeoLensPublishResult,
    toAccept: readonly GeoLensPublishWarning[],
    sent: { mapName: string; groups?: readonly string[]; tags?: readonly string[] },
  ): void => {
    results.replaceChildren();
    if (toAccept.length) results.append(warningsToAccept(toAccept, sent.mapName));
    // A publish that stopped first only has the answers of its check.
    const planned = result.dryRun || result.stopped === "before-publish";
    const listedIds = new Set(toAccept.map(publishWarningId));
    const nameByDatasetKey = new Map(
      plan.entries.filter((e) => e.datasetKey).map((e) => [e.datasetKey!, e.name]),
    );
    const entryByLayerKey = new Map(
      plan.entries.filter((e) => e.mapLayer).map((e) => [e.mapLayer!.key, e]),
    );
    const line = (text: string, error = false) =>
      results.append(el("div", error ? CSS.error : CSS.hint, text));
    // One final outcome per dataset: a failed or still-running ingest
    // overrides the action the first apply reported.
    // Matched by layer id: two layers may share a name.
    const layerByDatasetKey = new Map(
      plan.entries.filter((e) => e.datasetKey).map((e) => [e.datasetKey!, e.layerId]),
    );
    const failedIds = new Set(result.failed.map((f) => f.layerId));
    const pendingIds = new Set(result.pending.map((p) => p.layerId));
    let late = 0;
    let unchanged = false;
    for (const dataset of result.datasets) {
      const name = nameByDatasetKey.get(dataset.datasetKey) ?? dataset.datasetKey;
      const layerId = layerByDatasetKey.get(dataset.datasetKey);
      // A failed layer is listed below with its reason, so only its warnings go here.
      const failed = !planned && !!layerId && failedIds.has(layerId);
      const waiting = !planned && !!layerId && pendingIds.has(layerId);
      if (dataset.action === "skip" && !failed && !waiting) unchanged = true;
      if (waiting) line(labels.publishDatasetPending(name));
      else if (!failed) {
        line(
          labels.publishDatasetAction(name, dataset.action, planned),
          dataset.action === "error",
        );
      }
      for (const message of dataset.messages) {
        const { code, severity, message: text, fix = null } = message;
        if (severity === "info" || (severity === "error" && (failed || waiting))) continue;
        if (
          planned &&
          listedIds.has(publishWarningId({ code, layerId: layerId ?? null, message: text }))
        )
          continue;
        if (!planned && severity === "warning") late++;
        line(labels.publishMessage(code, name, text, fix), severity === "error");
      }
      if (planned) for (const error of dataset.errors) line(`${name}: ${error}`, true);
    }
    // GeoLens skips an entry that repeats the last publish, groups and tags included, without
    // comparing them with what the dataset has now: a group added there since still has access,
    // and a tag removed there isn't added again.
    if (sent.groups && unchanged) line(labels.publishUnchangedKeepGroups);
    if (sent.tags?.length && unchanged) line(labels.publishUnchangedKeepTags);
    for (const failure of result.failed) {
      line(labels.publishLayerFailed(failure.name, failure.reason), true);
      // GeoLens sets a dataset's groups and tags when it imports the upload, so this one has the
      // ones it had before.
      if (planned || !plan.previous?.layerKeys[failure.layerId]) continue;
      if (sent.groups) line(labels.publishLayerKeepsGroups(failure.name), true);
      if (sent.tags?.length) line(labels.publishLayerTagsNotAdded(failure.name), true);
    }
    for (const waiting of result.pending) {
      if (!result.datasets.some((d) => layerByDatasetKey.get(d.datasetKey) === waiting.layerId)) {
        line(labels.publishLayerPending(waiting.name));
      }
    }
    if (result.map) {
      line(labels.publishMapAction(result.map.action, planned), result.map.action === "error");
      for (const message of result.map.messages) {
        // A052 only means "wait for the job", which the run already did.
        if (!planned && message.code === "A052" && result.map.action !== "error") continue;
        const entry = message.layer ? entryByLayerKey.get(message.layer) : undefined;
        const { code, message: text, fix = null } = message;
        if (
          listedIds.has(publishWarningId({ code, layerId: entry?.layerId ?? null, message: text }))
        ) {
          continue;
        }
        line(
          labels.publishMessage(code, entry?.name ?? null, text, fix),
          message.severity === "error",
        );
      }
      const viewer = result.map.viewerUrl;
      if (!planned && viewer && result.map.action !== "error") {
        const link = button(labels.publishOpenMap, CSS.action);
        link.style.alignSelf = "flex-start";
        link.addEventListener("click", () => {
          if (app?.openExternalUrl) app.openExternalUrl(viewer);
          else window.open(viewer, "_blank", "noopener,noreferrer");
        });
        results.append(link);
      }
    }
    // The status line is what a screen reader announces.
    if (late)
      status.textContent = `${status.textContent} ${labels.publishLateWarnings(late)}`.trim();
  };

  const run = async (dryRun: boolean, acceptedWarnings?: ReadonlySet<string>): Promise<void> => {
    if (!client || busy || blockedReason()) return;
    const plan = currentPlan();
    // A project renamed since the last redraw changes the name that is sent.
    if (plan) syncName(plan);
    const mapName = nameInput.value.trim();
    const description = descriptionInput.value.trim();
    const tags = chosenTags();
    const details = JSON.stringify([mapName, description, tags]);
    // The list redraws a moment after a change, and later while changes keep
    // coming. A layer added, shown or renamed since must be seen before it is sent.
    // Warnings are accepted for the layers and settings they were given for.
    if (
      listed(plan) !== drawn ||
      (acceptedWarnings && (drawn !== warnedList || details !== warnedDetails))
    ) {
      renderPlan();
      warnedList = drawn;
      warnedDetails = details;
      errorLine.textContent = "";
      status.textContent = labels.publishListChanged;
      return;
    }
    if (!plan || publishedEntries(plan).length === 0) return;
    if (plan.previous?.mapKey && !mapName) {
      // The outcome of an earlier run would read as this one's.
      status.textContent = "";
      errorLine.textContent = "";
      nameInput.value = "";
      nameInput.reportValidity();
      return;
    }
    const tagsProblem = tagsError();
    if (tagsProblem) {
      status.textContent = "";
      errorLine.textContent = tagsProblem;
      shownTagsError = tagsProblem;
      tagsInput.focus();
      return;
    }
    const groups = chosenGroups();
    const groupsProblem = groupsError();
    if (groupsProblem) {
      status.textContent = "";
      errorLine.textContent = groupsProblem;
      shownGroupsError = groupsProblem;
      groupInputs()[0]?.focus();
      return;
    }
    warnedList = drawn;
    warnedDetails = details;
    let review: HTMLElement | null = null;
    const controller = new AbortController();
    setBusy(controller);
    errorLine.textContent = "";
    results.replaceChildren();
    status.textContent = labels.publishApplying;
    const store = useAppStore.getState();
    // The keys belong to the project and connection that started the run.
    const runClient = client;
    const projectLoad = store.projectLoadCount;
    const sentName = mapName || store.projectName;
    const original = projectState();
    const targetChanged = (): boolean => {
      const current = projectState();
      return (
        useAppStore.getState().projectLoadCount !== projectLoad ||
        current.serverUrl !== original.serverUrl ||
        current.mapKey !== original.mapKey
      );
    };
    const rememberKeys = (state: GeoLensPublishResult["state"]): void => {
      incomingState = null;
      setGeoLensProjectState(state);
      const saved = getGeoLensProjectState();
      const current = useAppStore.getState();
      const plugins = current.projectPlugins;
      const changed = JSON.stringify(original) !== JSON.stringify(saved);
      publishedWithoutSettings = plugins ? null : projectLoad;
      if (plugins) {
        // Style reloads restore this snapshot again. Merge into the latest
        // settings so other plugins' edits during the request survive.
        current.setProjectPlugins(
          { ...plugins, settings: { ...plugins.settings, [GEOLENS_PLUGIN_ID]: saved } },
          changed,
        );
      } else if (changed) {
        useAppStore.setState({ isDirty: true });
      }
    };
    const sent = { mapName: sentName, groups, tags };
    const keepFirstName = (key: string | null): void => {
      if (client !== runClient || plan.previous?.mapKey || key !== plan.mapKey) return;
      nameKey = key;
      nameInput.value = sentName;
      nameEdited = true;
    };
    try {
      const result = await runGeoLensPublish(runClient, plan, {
        visibility: (visibilitySelect.value || undefined) as GeoLensPublishVisibility | undefined,
        ...sent,
        description,
        intent: publicationIntent(
          capabilities?.statusOrder ?? [],
          capabilities?.requireMetadataForPublish ?? false,
        ),
        dryRun,
        acceptedWarnings,
        clientVersion: clientVersion(),
        maxFileSizeBytes: capabilities?.maxFileSizeBytes,
        fetchImpl,
        signal: controller.signal,
        layers: new Map(useAppStore.getState().layers.map((l) => [l.id, l])),
        onProgress: (progress) => {
          status.textContent =
            progress.phase === "upload"
              ? labels.publishUploading(progress.done, progress.total)
              : progress.phase === "process"
                ? labels.publishProcessing(progress.done, progress.total)
                : progress.phase === "map"
                  ? labels.publishSavingMap
                  : labels.publishApplying;
        },
      });
      const projectChanged = targetChanged();
      const mapOutcomeUnknown =
        result.error !== null && result.map === null && result.state.mapKey === plan.mapKey;
      if (!dryRun && !projectChanged) {
        const hasIdentity =
          result.state.mapKey !== null || Object.keys(result.state.layerKeys).length > 0;
        // A run on another server that left nothing there must not wipe the
        // keys of the server this project was published to before.
        if (result.state.serverUrl === original.serverUrl || hasIdentity) {
          rememberKeys(result.state);
          if (
            mapOutcomeUnknown ||
            (result.map?.mapKey === plan.mapKey &&
              (result.map.action === "create" || result.map.action === "update"))
          ) {
            keepFirstName(result.state.mapKey);
          }
        }
      }
      if (projectChanged && !dryRun) {
        status.textContent = labels.publishProjectChanged;
        return;
      }
      if (client !== runClient) {
        status.textContent = labels.publishConnectionChanged;
        return;
      }
      if (mapOutcomeUnknown && result.error !== null) {
        status.textContent = "";
        errorLine.textContent = result.cancelled
          ? labels.publishCancelledInFlight
          : labels.publishUnknownOutcome(result.error);
        showResult(plan, result, [], sent);
        return;
      }
      if (result.stopped) {
        status.textContent =
          result.stopped === "before-map"
            ? labels.publishWarningsBeforeMap
            : labels.publishWarningsStopped;
        showResult(plan, result, result.warnings, sent);
        review = results.firstElementChild as HTMLElement;
        return;
      }
      // A dataset counts as published once this run changed it: not when it was
      // unchanged, failed or still pending.
      const unsettled = new Set([
        ...result.failed.map((f) => f.layerId),
        ...result.pending.map((p) => p.layerId),
      ]);
      const changedKeys = new Set(
        result.datasets
          .filter((d) => !["skip", "error", "blocked"].includes(d.action))
          .map((d) => d.datasetKey),
      );
      const anyDataset = plan.entries.some(
        (e) => e.datasetKey && changedKeys.has(e.datasetKey) && !unsettled.has(e.layerId),
      );
      const mapSaved = result.map !== null && result.map.action !== "error";
      if (!dryRun && mapSaved && !result.error && unsettled.size === 0) keepGroups();
      status.textContent = dryRun
        ? labels.publishDryRunDone
        : mapSaved && (result.error !== null || unsettled.size > 0)
          ? labels.publishDonePartly
          : mapSaved
            ? labels.publishDone
            : anyDataset
              ? labels.publishMapFailed
              : labels.publishNothing;
      if (result.error) {
        errorLine.textContent = result.cancelled
          ? labels.publishCancelled
          : mapSaved || anyDataset
            ? labels.publishPartial(result.error)
            : labels.publishError(result.error);
      }
      // Warnings about a project that was closed meanwhile can't be accepted here.
      showResult(plan, result, projectChanged ? [] : result.warnings, sent);
    } catch (error) {
      status.textContent = "";
      if (error instanceof GeoLensPublishUnknownOutcomeError && !targetChanged()) {
        // The server may have created what was sent; keep the planned keys so
        // the retry updates it.
        rememberKeys(error.state);
        keepFirstName(error.state.mapKey);
        errorLine.textContent = error.cancelled
          ? labels.publishCancelledInFlight
          : labels.publishUnknownOutcome(error.message);
        return;
      }
      errorLine.textContent = isAbort(error)
        ? labels.publishCancelled
        : labels.publishError(messageOf(error));
    } finally {
      setBusy(null);
      // Bring keyboard and screen reader users to the question, unless they
      // have moved on to another part of the app.
      const active = document.activeElement;
      if (review && (!active || active === document.body || section.contains(active))) {
        // The accept button ends the list, so a long list would leave it out of view.
        review.focus({ preventScroll: true });
        review.querySelector("button")?.scrollIntoView({ block: "nearest" });
      }
    }
  };

  toggle.addEventListener("click", () => {
    open = !open;
    body.style.display = open ? "flex" : "none";
    toggle.setAttribute("aria-expanded", String(open));
    // An open section has its own Publish button below.
    toggle.textContent = open ? labels.publishClose : labels.publishOpen;
    toggle.title = open ? labels.publishCloseTitle : labels.publishOpenTitle;
    if (open) renderPlan();
  });
  visibilitySelect.addEventListener("change", renderPlan);
  dryRunButton.addEventListener("click", () => void run(true));
  publishButton.addEventListener("click", () => void run(false));
  cancelButton.addEventListener("click", () => busy?.abort());

  // Moving the view doesn't affect the layer list or the map name.
  let lastLayers: unknown = null;
  let lastGroups: unknown = null;
  let lastBasemap: unknown = null;
  let lastBasemapVisible: unknown = null;
  // A style slider changes `layers` on every tick, and a plan compiles every
  // layer's style, so repaint once the changes settle.
  let renderTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleRender = (): void => {
    if (renderTimer) clearTimeout(renderTimer);
    renderTimer = setTimeout(() => {
      renderTimer = null;
      if (open && client && busy === null) renderPlan();
    }, 250);
  };
  const onProjectRestore = (): void => {
    incomingState = null;
    if (open && client) renderPlan();
  };
  projectRestoreListeners.add(onProjectRestore);
  const unsubscribe = useAppStore.subscribe((store, previous) => {
    if (store.projectLoadCount !== previous.projectLoadCount) {
      incomingState = normalizeGeoLensProjectState(
        store.projectPlugins?.settings?.[GEOLENS_PLUGIN_ID],
      );
      choices.clear();
      visibilitySelect.value = "";
      keepGroups();
      nameEdited = false;
      nameInput.value = "";
      descriptionInput.value = "";
      tagsInput.value = "";
      if (!busy) {
        results.replaceChildren();
        status.textContent = "";
        errorLine.textContent = "";
      }
      if (open && client) renderPlan();
      return;
    }
    if (
      (nameEdited || store.projectName === previous.projectName) &&
      store.layers === lastLayers &&
      store.layerGroups === lastGroups &&
      store.basemapStyleUrl === lastBasemap &&
      store.basemapVisible === lastBasemapVisible
    ) {
      return;
    }
    lastLayers = store.layers;
    lastGroups = store.layerGroups;
    lastBasemap = store.basemapStyleUrl;
    lastBasemapVisible = store.basemapVisible;
    scheduleRender();
  });

  return {
    element: section,
    setConnection: (nextClient, nextCapabilities, nextError = null) => {
      if (nextClient?.baseUrl !== client?.baseUrl) {
        // Checking a hidden layer was meant for the server it was checked for.
        for (const [id, checked] of choices) if (checked) choices.delete(id);
        busy?.abort();
        results.replaceChildren();
        status.textContent = "";
        errorLine.textContent = "";
      }
      client = nextClient;
      capabilities = nextCapabilities;
      capabilitiesError = nextError;
      offerGroups(nextCapabilities?.groups ?? []);
      section.style.display = client ? "flex" : "none";
      if (open) renderPlan();
    },
    refresh: scheduleRender,
    client: () => client,
    dispose: () => {
      unsubscribe();
      projectRestoreListeners.delete(onProjectRestore);
      if (renderTimer) clearTimeout(renderTimer);
      busy?.abort();
    },
  };
}

/**
 * Build the panel DOM and return a teardown. `fetchImpl` is injectable for the
 * same reason the API module's is — the panel logic can be exercised without a
 * live server.
 */
function buildPanel(
  container: HTMLElement,
  app: GeoLibreAppAPI | null,
  fetchImpl: GeoLensFetch,
): () => void {
  const state: PanelState = {
    client: null,
    datasets: [],
    generation: 0,
    controller: null,
    featureLimit: readFeatureLimit(),
    viewOnly: readViewOnly(),
    editingEnabled: false,
    busyLayerIds: new Set(),
  };

  const panel = el("div", CSS.panel);
  const hintRow = el("div", "display:flex;align-items:flex-start;gap:8px;");
  const hint = el("div", `${CSS.hint}flex:1 1 auto;`, labels.hint);
  const settingsButton = button("⚙", CSS.action, labels.settings);
  settingsButton.setAttribute("aria-label", labels.settings);
  hintRow.append(hint, settingsButton);

  const settingsPanel = el("div", CSS.settings);
  const featureLimitLabel = el("label", "font-size:11px;font-weight:600;", labels.featureLimit);
  const featureLimitInput = el("input", CSS.input) as HTMLInputElement;
  featureLimitInput.type = "number";
  featureLimitInput.min = "1";
  featureLimitInput.max = String(MAX_GEOLENS_FEATURE_LIMIT);
  featureLimitInput.step = "1";
  featureLimitInput.value = String(state.featureLimit);
  featureLimitInput.style.display = "block";
  featureLimitInput.style.marginTop = "4px";
  featureLimitLabel.append(featureLimitInput);
  const viewOnlyLabel = el(
    "label",
    "display:flex;align-items:flex-start;gap:6px;font-size:11px;font-weight:600;",
  );
  const viewOnlyInput = el("input", "margin:2px 0 0 0;") as HTMLInputElement;
  viewOnlyInput.type = "checkbox";
  viewOnlyInput.checked = state.viewOnly;
  viewOnlyLabel.append(viewOnlyInput, el("span", "font-weight:600;", labels.viewOnly));
  settingsPanel.append(
    featureLimitLabel,
    el("div", CSS.hint, labels.featureLimitHelp),
    viewOnlyLabel,
    el("div", CSS.hint, labels.viewOnlyHelp),
  );

  // A shortcut to the public deployments. It fills the URL field and connects,
  // rather than only filling it: picking a sample server is the whole intent, so
  // leaving the user to press Connect afterwards would just be a second click.
  const sampleSelect = el("select", CSS.input) as HTMLSelectElement;
  sampleSelect.title = labels.sampleServerTitle;
  sampleSelect.setAttribute("aria-label", labels.sampleServerTitle);
  const samplePlaceholder = el("option", "", labels.sampleServer);
  samplePlaceholder.value = "";
  sampleSelect.append(samplePlaceholder);
  for (const server of GEOLENS_SAMPLE_SERVERS) {
    const option = el("option", "", server.label);
    option.value = server.baseUrl;
    option.title = server.baseUrl;
    sampleSelect.append(option);
  }

  const browserOrigin =
    typeof window !== "undefined" &&
    /^https?:$/.test(window.location?.protocol ?? "") &&
    !isTauriRuntime()
      ? normalizeBaseUrl(window.location.origin)
      : "";
  if (browserOrigin && !GEOLENS_SAMPLE_SERVERS.some((server) => server.baseUrl === browserOrigin)) {
    const option = el("option", "", labels.currentOrigin(browserOrigin));
    option.value = browserOrigin;
    option.title = browserOrigin;
    sampleSelect.append(option);
  }

  const baseUrlInput = el("input", CSS.input) as HTMLInputElement;
  baseUrlInput.placeholder = labels.baseUrlPlaceholder;
  baseUrlInput.autocomplete = "off";
  baseUrlInput.value = resolveGeoLensInitialServerUrl(
    readSavedGeoLensServerUrl(),
    configuredDefaultServerUrl,
    browserOrigin,
  );

  const apiKeyInput = el("input", CSS.input) as HTMLInputElement;
  apiKeyInput.placeholder = labels.apiKeyPlaceholder;
  apiKeyInput.autocomplete = "off";
  // Mask the key like a password so it isn't shown in the clear when pasted.
  apiKeyInput.type = "password";

  const connectRow = el("div", CSS.row);
  const connectButton = button(labels.connect, CSS.primaryButton);
  connectRow.append(connectButton);

  // Wider gap than CSS.row: the input's focus ring renders a few px outside its
  // border box, and a 4px gap lets that ring touch the Search button on focus.
  const searchRow = el("div", "display:flex;gap:8px;");
  const searchInput = el("input", CSS.searchInput) as HTMLInputElement;
  searchInput.placeholder = labels.searchPlaceholder;
  const searchButton = button(labels.search, CSS.primaryButton);
  searchRow.append(searchInput, searchButton);
  searchRow.style.display = "none";

  const status = el("div", CSS.status, "");
  const errorLine = el("div", CSS.error, "");
  errorLine.style.display = "none";
  const edits = el("div", CSS.edits);
  edits.style.display = "none";
  const publish = buildPublishSection(app, fetchImpl);
  const list = el("div", CSS.list);

  panel.append(
    hintRow,
    settingsPanel,
    sampleSelect,
    baseUrlInput,
    apiKeyInput,
    connectRow,
    searchRow,
    status,
    errorLine,
    edits,
    publish.element,
    list,
  );
  container.replaceChildren(panel);

  const showError = (message: string): void => {
    errorLine.textContent = message;
    errorLine.style.display = "";
  };
  const clearError = (): void => {
    errorLine.textContent = "";
    errorLine.style.display = "none";
  };

  // Resolves true when the search completed and populated the catalog, false
  // on error or when superseded — so the caller can gate UI on a real result.
  const runSearch = async (query: string): Promise<boolean> => {
    if (!state.client) return false;
    state.controller?.abort();
    const controller = new AbortController();
    state.controller = controller;
    const generation = ++state.generation;
    clearError();
    status.textContent = labels.searching;
    try {
      const datasets = await searchDatasets(
        state.client,
        query,
        SEARCH_LIMIT,
        fetchImpl,
        controller.signal,
      );
      if (generation !== state.generation) return false; // superseded
      state.datasets = datasets;
      renderList();
      status.textContent = datasets.length ? labels.showing(datasets.length) : labels.noResults;
      return true;
    } catch (error) {
      if (isAbort(error) || generation !== state.generation) return false;
      // Show no catalog rather than a stale one: after a failed request the
      // panel does not know what this server holds, and leaving the previous
      // results up presents them as the answer to a query that never ran.
      state.datasets = [];
      renderList();
      status.textContent = "";
      showError(
        isTransportFailure(error)
          ? labels.blockedError(hostOf(state.client?.baseUrl ?? ""))
          : labels.loadError(messageOf(error)),
      );
      return false;
    }
  };

  // Buttons currently mid-add (skip store-driven resync so it doesn't clobber
  // the transient "Adding…" state) and the per-button resync callbacks that
  // re-derive add/added state from the store (rebuilt on each renderList).
  const addingButtons = new Set<HTMLButtonElement>();
  const resyncers: Array<() => void> = [];

  // Reconcile one add-style button with the store: if a layer with `sourcePath`
  // is present it reads "Added" and is disabled; otherwise it offers `addLabel`
  // and is enabled. Derived from the store (not remembered) so the button stays
  // correct after the user removes the layer from the Layers panel.
  const syncButtonState = (btn: HTMLButtonElement, sourcePath: string, addLabel: string): void => {
    if (addingButtons.has(btn)) return;
    const present = useAppStore.getState().layers.some((l) => l.sourcePath === sourcePath);
    btn.disabled = present;
    btn.textContent = present ? labels.added : addLabel;
  };

  const renderList = (): void => {
    resyncers.length = 0;
    list.replaceChildren();
    for (const dataset of state.datasets) {
      list.append(renderCard(dataset));
    }
  };

  // Per-layer status lines in the Edits section, so a save in progress can
  // report "Saving 12/48…" into its own row without repainting the section.
  const rowStatusNodes = new Map<string, HTMLElement>();

  /**
   * Repaint the Edits section: one row per GeoLens GeoJSON layer on the map that
   * came from the connected server. Hidden entirely when there are none, so the
   * panel looks exactly as it did before for read-only use.
   */
  const renderEdits = (): void => {
    rowStatusNodes.clear();
    // A save can clear the unsaved-edits warning the publish plan shows.
    publish.refresh();
    const client = state.client;
    const layers = client ? editableLayersForServer(client.baseUrl) : [];
    if (!client || layers.length === 0) {
      edits.replaceChildren();
      edits.style.display = "none";
      return;
    }
    const children: HTMLElement[] = [el("div", CSS.editsHeading, labels.editsHeading)];
    // Say *why* saving is unavailable rather than showing a dead button: the
    // server's editing flag is off, or the connection carries no API key (the
    // write endpoints reject anonymous requests).
    if (!state.editingEnabled) {
      children.push(el("div", CSS.hint, labels.saveDisabledByServer));
    } else if (!client.apiKey) {
      children.push(el("div", CSS.hint, labels.saveNeedsKey));
    }
    for (const layer of layers) children.push(renderEditRow(layer));
    edits.replaceChildren(...children);
    edits.style.display = "flex";
  };

  const renderEditRow = (layer: GeoLensEditableLayer): HTMLElement => {
    const row = el("div", CSS.editRow);
    row.append(el("div", CSS.editName, layer.name));

    const counts = pendingCountsFor(layer);
    const pending = counts ? counts.added + counts.changed + counts.deleted : null;
    const rowStatus = el(
      "div",
      CSS.hint,
      // A restored project has no baseline yet, so the counts are unknown until
      // a save reads the dataset back — leave the line blank rather than claim
      // there is nothing to save.
      counts === null
        ? ""
        : pending === 0
          ? labels.editsNone
          : labels.editsPending(counts.added, counts.changed, counts.deleted),
    );
    rowStatusNodes.set(layer.id, rowStatus);
    row.append(rowStatus);

    const busy = state.busyLayerIds.has(layer.id);
    const canWrite = state.editingEnabled && !!state.client?.apiKey;
    const actions = el("div", CSS.actions);

    const saveButton = button(labels.saveEdits, CSS.action, labels.saveEditsTitle);
    saveButton.disabled = busy || !canWrite || pending === 0;
    saveButton.addEventListener("click", () => void handleSave(layer));

    const viewButton = button(labels.refreshToView, CSS.action, labels.refreshToViewTitle);
    viewButton.disabled = busy;
    viewButton.addEventListener("click", () => void handleRefreshToView(layer));

    const reloadButton = button(labels.revertEdits, CSS.action, labels.revertEditsTitle);
    reloadButton.disabled = busy;
    reloadButton.addEventListener("click", () => void handleReload(layer));

    actions.append(saveButton, viewButton, reloadButton);
    row.append(actions);
    return row;
  };

  /** The layer's current store state, or null when it has since been removed. */
  const currentEditableLayer = (layerId: string): GeoLensEditableLayer | null => {
    if (!state.client) return null;
    return editableLayersForServer(state.client.baseUrl).find((l) => l.id === layerId) ?? null;
  };

  const handleSave = async (layer: GeoLensEditableLayer): Promise<void> => {
    const client = state.client;
    if (!client || state.busyLayerIds.has(layer.id)) return;
    state.busyLayerIds.add(layer.id);
    clearError();
    renderEdits();
    try {
      // Re-read from the store: the row was built from a snapshot that may be a
      // few edits old by the time the button is pressed.
      const fresh = currentEditableLayer(layer.id) ?? layer;
      const handler = getGeoLensSaveHandler();
      if (handler) {
        // The host queues the save in its offline edit outbox and syncs it,
        // with conflict detection against the dataset's current rows.
        const baseline = await ensureBaseline(client, fresh, state.featureLimit, fetchImpl);
        const pending = diffFeatures(fresh.geojson, baseline);
        if (
          pending.deletes.length > 0 &&
          !window.confirm(labels.confirmDeletes(pending.deletes.length))
        ) {
          return;
        }
        const result = await handler({
          layerId: fresh.id,
          layerName: fresh.name,
          datasetId: fresh.datasetId,
          client,
          baseline,
          featureLimit: fresh.featureLimit ?? state.featureLimit,
        });
        if (result.errors.length > 0) {
          showError(labels.savePartial(result.errors.length, result.errors[0]));
        }
        status.textContent = result.message ?? labels.savedEdits(result.written);
        if (result.written > 0) {
          await refreshVectorTilesForDataset(client, fresh.datasetId, fetchImpl);
        }
        return;
      }
      const outcome = await saveLayerEdits(
        client,
        fresh,
        state.featureLimit,
        fetchImpl,
        (done, total) => {
          const node = rowStatusNodes.get(layer.id);
          if (node) node.textContent = labels.savingEdits(done, total);
        },
        undefined,
        (plan) =>
          plan.deletes.length === 0 || window.confirm(labels.confirmDeletes(plan.deletes.length)),
      );
      if (outcome.errors.length > 0) {
        showError(labels.savePartial(outcome.errors.length, outcome.errors[0]));
      }
      status.textContent = labels.savedEdits(outcome.written);
      // The same dataset may also be on the map as vector tiles, which are now
      // out of date at every zoom the user has already looked at.
      if (outcome.written > 0) {
        await refreshVectorTilesForDataset(client, fresh.datasetId, fetchImpl);
      }
    } catch (error) {
      showError(labels.saveError(messageOf(error)));
    } finally {
      state.busyLayerIds.delete(layer.id);
      renderEdits();
    }
  };

  /**
   * Re-scope a layer to the current map view without removing and re-adding it.
   *
   * Unsaved work is never discarded silently: the user is offered the save
   * first, and a save that did not fully succeed aborts the reload so nothing
   * is lost. Declining the save asks separately about discarding, so all three
   * outcomes (save, discard, cancel) are reachable from the one button.
   */
  const handleRefreshToView = async (layer: GeoLensEditableLayer): Promise<void> => {
    const client = state.client;
    if (!client || state.busyLayerIds.has(layer.id)) return;

    const pending = pendingCountsFor(layer);
    const pendingCount = pending ? pending.added + pending.changed + pending.deleted : 0;
    let saveFirst = false;
    if (pendingCount > 0) {
      saveFirst = window.confirm(labels.refreshSavePrompt(pendingCount));
      if (!saveFirst && !window.confirm(labels.refreshDiscardPrompt(pendingCount))) return;
    }

    state.busyLayerIds.add(layer.id);
    clearError();
    renderEdits();
    const rowStatus = rowStatusNodes.get(layer.id);
    if (rowStatus) rowStatus.textContent = labels.refreshingToView;
    try {
      if (saveFirst) {
        const outcome = await saveLayerEdits(
          client,
          currentEditableLayer(layer.id) ?? layer,
          state.featureLimit,
          fetchImpl,
          (done, total) => {
            const node = rowStatusNodes.get(layer.id);
            if (node) node.textContent = labels.savingEdits(done, total);
          },
          undefined,
          (plan) =>
            plan.deletes.length === 0 || window.confirm(labels.confirmDeletes(plan.deletes.length)),
        );
        if (outcome.errors.length > 0) {
          // Reloading now would replace the features those writes failed on.
          showError(labels.savePartial(outcome.errors.length, outcome.errors[0]));
          return;
        }
        status.textContent = labels.savedEdits(outcome.written);
        if (outcome.written > 0) {
          await refreshVectorTilesForDataset(client, layer.datasetId, fetchImpl);
        }
      }
      await refreshLayerToExtent(
        client,
        currentEditableLayer(layer.id) ?? layer,
        state.featureLimit,
        fetchImpl,
        (state.viewOnly ? currentViewBbox(app) : null) ?? undefined,
        labels.viewSuffix,
      );
    } catch (error) {
      showError(labels.loadError(messageOf(error)));
    } finally {
      state.busyLayerIds.delete(layer.id);
      renderEdits();
    }
  };

  const handleReload = async (layer: GeoLensEditableLayer): Promise<void> => {
    const client = state.client;
    if (!client || state.busyLayerIds.has(layer.id)) return;
    // Reloading throws away unsaved work, and there is no undo, so confirm when
    // there is something to lose. A clean layer still reloads on one click.
    const pending = pendingCountsFor(layer);
    if (pending && pending.added + pending.changed + pending.deleted > 0) {
      const proceed = window.confirm(
        labels.revertConfirm(pending.added, pending.changed, pending.deleted),
      );
      if (!proceed) return;
    }
    state.busyLayerIds.add(layer.id);
    clearError();
    renderEdits();
    const rowStatus = rowStatusNodes.get(layer.id);
    if (rowStatus) rowStatus.textContent = labels.revertingEdits;
    try {
      await reloadLayerFeatures(client, layer, state.featureLimit, fetchImpl);
    } catch (error) {
      showError(labels.loadError(messageOf(error)));
    } finally {
      state.busyLayerIds.delete(layer.id);
      renderEdits();
    }
  };

  const renderCard = (dataset: GeoLensDataset): HTMLElement => {
    const card = el("div", CSS.card);

    const titleRow = el("div", CSS.titleRow);
    const title = el("div", CSS.title, dataset.title);
    const badge = el("span", CSS.badge, dataset.isRaster ? labels.rasterBadge : labels.vectorBadge);
    titleRow.append(title, badge);

    const facts: string[] = [];
    if (dataset.geometryType) facts.push(dataset.geometryType.toLowerCase());
    if (dataset.featureCount !== null) facts.push(labels.features(dataset.featureCount));
    if (dataset.license) facts.push(dataset.license);
    const sub = el("div", CSS.sub, facts.join(" · "));

    card.append(titleRow, sub);
    if (dataset.description) card.append(el("div", CSS.desc, dataset.description));

    const actions = el("div", CSS.actions);
    const tilesSourcePath = sourcePathFor(state.client!, dataset);
    // Raster datasets render as server-side Titiler PNG tiles; vector datasets
    // as signed MVT vector tiles. The button says which.
    const addLabel = dataset.isRaster ? labels.addRasterTiles : labels.addVectorTiles;
    const addTitle = dataset.isRaster ? labels.addRasterTilesTitle : labels.addVectorTilesTitle;
    const addButton = button(addLabel, CSS.action, addTitle);
    const syncAdd = () => syncButtonState(addButton, tilesSourcePath, addLabel);
    resyncers.push(syncAdd);
    syncAdd();
    const addPrimary = dataset.isRaster
      ? () => addRasterTilesLayer(app!, state.client!, dataset, fetchImpl)
      : () => addVectorTilesLayer(app!, state.client!, dataset, fetchImpl);
    addButton.addEventListener("click", () => {
      void handleAdd(addButton, syncAdd, addPrimary);
    });
    actions.append(addButton);

    // Full-feature GeoJSON is only meaningful for vector datasets.
    if (dataset.isVector) {
      const geoJsonSourcePath = `${tilesSourcePath}#items`;
      const geoJsonButton = button(
        labels.addGeoJson,
        CSS.action,
        state.viewOnly ? labels.addGeoJsonViewTitle : labels.addGeoJsonTitle,
      );
      const syncGeoJson = () =>
        syncButtonState(geoJsonButton, geoJsonSourcePath, labels.addGeoJson);
      resyncers.push(syncGeoJson);
      syncGeoJson();
      geoJsonButton.addEventListener("click", () => {
        // Resolve the extent at click time, so it is the view the user is
        // actually looking at rather than whatever it was when the card rendered.
        void handleAdd(geoJsonButton, syncGeoJson, () =>
          addFeaturesLayer(
            app!,
            state.client!,
            dataset,
            state.featureLimit,
            fetchImpl,
            (state.viewOnly ? currentViewBbox(app) : null) ?? undefined,
          ),
        );
      });
      actions.append(geoJsonButton);
    }

    // Opens the dataset's page on the GeoLens server for the full record. Route
    // through the host's opener (the Tauri webview ignores window.open and would
    // open the link inside the app); fall back to window.open on older hosts.
    const metadataButton = button(labels.metadata, CSS.action, labels.metadataTitle);
    metadataButton.addEventListener("click", () => {
      if (!state.client) return;
      const url = datasetPageUrl(state.client, dataset.id);
      if (app?.openExternalUrl) app.openExternalUrl(url);
      else window.open(url, "_blank", "noopener,noreferrer");
    });
    actions.append(metadataButton);

    card.append(actions);
    return card;
  };

  const handleAdd = async (
    trigger: HTMLButtonElement,
    settle: () => void,
    add: () => Promise<void>,
  ): Promise<void> => {
    if (!app || !state.client) return;
    addingButtons.add(trigger);
    trigger.disabled = true;
    trigger.textContent = labels.adding;
    clearError();
    try {
      await add();
    } catch (error) {
      showError(labels.addError(messageOf(error)));
    } finally {
      // Settle from store truth: "Added"+disabled on success, back to the add
      // label+enabled on failure (the layer never entered the store).
      addingButtons.delete(trigger);
      settle();
      // A GeoJSON add introduces a layer the Edits section tracks, and it
      // finishes after the store change that would otherwise have repainted it.
      renderEdits();
    }
  };

  /**
   * Forget the API key when the server being pointed at changes origin.
   *
   * A key is issued by one deployment. Carrying it across — which is what
   * picking a sample server or retyping the host would otherwise do — would send
   * a private host's credential to a different, possibly public one.
   */
  const dropKeyOnOriginChange = (nextBaseUrl: string): void => {
    const next = originOf(normalizeBaseUrl(nextBaseUrl));
    const current = originOf(normalizeBaseUrl(baseUrlInput.value));
    if (!next || !current || next === current) return;
    apiKeyInput.value = "";
  };

  // Each connect bumps this; an older attempt that resumes after a newer one
  // started must not touch the publish section.
  let connectAttempt = 0;

  const capabilitiesFor = async (client: GeoLensClientOptions): Promise<boolean> => {
    const { datasetEditing } = await fetchCapabilities(client, fetchImpl);
    return datasetEditing;
  };

  const connect = async (): Promise<void> => {
    const baseUrl = normalizeBaseUrl(baseUrlInput.value);
    if (!baseUrl) return;
    const attempt = ++connectAttempt;
    // Until this attempt's capabilities arrive, Publish must not target the
    // server the panel was connected to before. Reconnecting to the same
    // server with the same key leaves a publish in progress alone.
    const publishing = publish.client();
    const apiKey = apiKeyInput.value.trim() || undefined;
    if (publishing?.baseUrl === baseUrl && publishing.apiKey === apiKey) {
      state.client = publishing;
    } else {
      publish.setConnection(null, null);
      state.client = { baseUrl, apiKey };
    }
    // Drop the outgoing server's catalog before the new one is queried. Those
    // cards belong to a server this panel is no longer pointed at: their Add
    // buttons would build source paths for the old base URL, and if the new
    // connection fails they would sit there looking like its catalog.
    state.datasets = [];
    renderList();
    connectButton.disabled = true;
    connectButton.textContent = labels.connecting;
    const connected = await runSearch("");
    connectButton.disabled = false;
    connectButton.textContent = labels.connect;
    // Reveal search only once a connection produced a catalog. On failure, drop
    // the client so a later attempt starts clean and the search row stays hidden.
    // Restore "flex" (not "") so the row keeps its flex layout and gap — setting
    // display to "" would wipe the inline `display:flex` and collapse to block.
    if (!connected) state.client = null;
    else writeSavedGeoLensServerUrl(baseUrl);
    // Let queued outbox edits for this server sync with this connection.
    setActiveGeoLensClient(baseUrl, state.client ? { client: state.client, fetchImpl } : null);
    searchRow.style.display = connected ? "flex" : "none";
    // Ask the server whether it allows dataset editing at all. Public endpoint,
    // and a failure resolves to "no editing", so this never blocks connecting.
    state.editingEnabled = connected && state.client ? await capabilitiesFor(state.client) : false;
    renderEdits();
    // Publishing reads its own capabilities document; a server too old to have
    // one leaves the section explaining why it can't publish.
    // A newer connect owns the publish section; only its publish update is
    // skipped, the raster-key registration below still runs as before.
    const publishClient = connected && attempt === connectAttempt ? state.client : null;
    let publishCapabilities: GeoLensPublishCapabilities | null = null;
    let capabilitiesError: string | null = null;
    if (publishClient) {
      try {
        publishCapabilities = await fetchPublishCapabilities(publishClient, fetchImpl);
      } catch (error) {
        // 404 means the server predates publishing; anything else is a
        // failure worth showing as such.
        const status = /HTTP (\d+)/.exec(messageOf(error))?.[1];
        capabilitiesError = status === "404" ? null : messageOf(error);
      }
    }
    if (attempt === connectAttempt) {
      publish.setConnection(publishClient, publishCapabilities, capabilitiesError);
    }
    // Restored private rasters (project reopen, plugin reactivation) are in the
    // store but hold no registered key — and their Add button is disabled, so
    // re-adding is not a path back. The key entered here is the one credential
    // they can get; register their templates so their tiles authenticate again.
    if (connected && app && state.client?.apiKey) {
      const layers = useAppStore.getState().layers;
      for (const template of rasterTemplatesForServer(layers, state.client.baseUrl)) {
        try {
          registerRasterApiKey(app, template, state.client.apiKey);
        } catch (error) {
          // A restored private raster on Mapbox: connecting still succeeds, the
          // layer just cannot authenticate there (see registerRasterApiKey).
          showError(messageOf(error));
          break;
        }
      }
    }
  };

  connectButton.addEventListener("click", () => void connect());
  sampleSelect.addEventListener("change", () => {
    const baseUrl = sampleSelect.value;
    // Reset to the placeholder: the URL field is the source of truth (the user
    // can edit it afterwards), so a stuck selection would soon be a lie.
    sampleSelect.value = "";
    if (!baseUrl) return;
    dropKeyOnOriginChange(baseUrl);
    baseUrlInput.value = baseUrl;
    void connect();
  });
  // Typing a different host clears the key for the same reason as above; the
  // check runs on `change` (commit), not on every keystroke, so editing a path
  // or fixing a typo within one host leaves the key alone.
  baseUrlInput.addEventListener("change", () => dropKeyOnOriginChange(baseUrlInput.value));
  settingsButton.addEventListener("click", () => {
    const open = settingsPanel.style.display !== "flex";
    settingsPanel.style.display = open ? "flex" : "none";
    settingsButton.setAttribute("aria-expanded", String(open));
  });
  settingsButton.setAttribute("aria-expanded", "false");
  viewOnlyInput.addEventListener("change", () => {
    state.viewOnly = viewOnlyInput.checked;
    writeViewOnly(state.viewOnly);
    renderList();
  });
  featureLimitInput.addEventListener("change", () => {
    state.featureLimit = normalizeGeoLensFeatureLimit(featureLimitInput.value);
    featureLimitInput.value = String(state.featureLimit);
    writeFeatureLimit(state.featureLimit);
  });
  baseUrlInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") void connect();
  });
  searchButton.addEventListener("click", () => void runSearch(searchInput.value));
  searchInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") void runSearch(searchInput.value);
  });

  // Re-derive every card's add/added button whenever the layer set changes, so
  // removing a layer from the Layers panel re-enables its "Add" button.
  //
  // The Edits section repaints with it — that is what makes the pending counts
  // follow along as the user edits geometry or attributes elsewhere in the app —
  // but only when the `layers` array itself changed. Repainting diffs every
  // tracked collection against its baseline, and this subscription fires on all
  // store churn (pointer moves, map view), which would run that diff continuously.
  let lastLayersRef: readonly GeoLibreLayer[] | null = null;
  const unsubscribe = useAppStore.subscribe((store) => {
    for (const resync of resyncers) resync();
    if (store.layers === lastLayersRef) return;
    lastLayersRef = store.layers;
    pruneEditSessions();
    if (state.busyLayerIds.size === 0) renderEdits();
  });

  // A remembered or deployment-provided server should be ready as soon as the
  // panel opens. The Docker runtime explicitly supplies `same-origin`, giving
  // co-located reverse-proxy deployments zero-click behavior while plain static
  // builds stay idle until the user chooses a server.
  if (baseUrlInput.value) void connect();

  return () => {
    unsubscribe();
    publish.dispose();
    state.controller?.abort();
  };
}

// ---------------------------------------------------------------------------
// Plugin.
// ---------------------------------------------------------------------------

interface GeoLensPluginConfig {
  id: string;
  name: string;
  /** Injectable transport, so the plugin can be driven in tests. */
  fetchImpl?: GeoLensFetch;
}

function createGeoLensPlugin(config: GeoLensPluginConfig): GeoLibrePlugin {
  const fetchImpl = config.fetchImpl ?? defaultGeoLensFetch;
  let appRef: GeoLibreAppAPI | null = null;
  let unregisterPanel: (() => void) | null = null;
  let panelContainer: HTMLElement | null = null;
  let disposePanel: (() => void) | null = null;

  const mountPanel = (container: HTMLElement): void => {
    disposePanel?.();
    container.replaceChildren();
    panelContainer = container;
    disposePanel = buildPanel(container, appRef, fetchImpl);
  };

  const remount = (): void => {
    if (panelContainer) mountPanel(panelContainer);
  };

  return {
    id: config.id,
    name: config.name,
    version: "0.1.0",
    // Public rasters and vector data are store layers; only a keyed raster
    // needs MapLibre's request transform (see registerRasterApiKey).
    engines: ["maplibre", "mapbox", "arcgis", "cesium"],
    // The publish keys are project data, so a project without them must not
    // inherit the previous project's.
    clearsStateOnProjectLoad: true,
    getProjectState: snapshotGeoLensProjectState,
    applyProjectState: (_app: GeoLibreAppAPI, value: unknown) => {
      const store = useAppStore.getState();
      if (
        value !== undefined ||
        store.projectPlugins !== null ||
        publishedWithoutSettings !== store.projectLoadCount
      ) {
        publishedWithoutSettings = null;
        setGeoLensProjectState(value);
      }
      for (const listener of projectRestoreListeners) listener();
    },
    activate: (app: GeoLibreAppAPI) => {
      appRef = app;
      mountedPanels.add(remount);
      unregisterPanel =
        app.registerRightPanel?.({
          id: config.id,
          title: config.name,
          dock: "replace-style",
          defaultWidth: 340,
          render: (container) => {
            mountPanel(container);
            return () => {
              disposePanel?.();
              disposePanel = null;
              if (panelContainer === container) panelContainer = null;
            };
          },
        }) ?? null;
      app.openRightPanel?.(config.id);
    },
    deactivate: (app: GeoLibreAppAPI) => {
      app.closeRightPanel?.(config.id);
      unregisterPanel?.();
      unregisterPanel = null;
      mountedPanels.delete(remount);
      // Layers the user added stay on the map (ordinary GeoLibre layers now),
      // but the token-refresh timers and the raster API keys we own must not
      // outlive the plugin.
      clearAllRefreshTimers();
      clearRasterApiKeys();
      // Baselines are the plugin's own bookkeeping and hold a full copy of each
      // loaded dataset; on reactivation they are read back from the server.
      clearEditSessions();
      // Queued outbox edits then wait for the panel to be connected again
      // instead of syncing with a key the user turned off.
      clearActiveGeoLensClients();
      appRef = null;
    },
  };
}

export const maplibreGeoLensPlugin: GeoLibrePlugin = defineBuiltInPlugin(
  "maplibre-gl-geolens",
  createGeoLensPlugin({
    id: GEOLENS_PLUGIN_ID,
    name: builtInPluginMetadata("maplibre-gl-geolens").name,
  }),
);

/** Exposed for unit tests: build a plugin over an injected transport. */
export { createGeoLensPlugin };

/** Exposed for unit tests: the save path and the pending-change readout. */
export {
  clearEditSessions,
  pendingCountsFor,
  refreshLayerToExtent,
  saveLayerEdits,
  type GeoLensEditableLayer,
};
