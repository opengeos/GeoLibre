/**
 * Basemap catalog policy.
 *
 * The 142-entry catalog ships inside `maplibre-gl-basemap-control` with
 * attribution and max zoom only. `basemap-policy-overlay.json` adds, per
 * provider (with per-entry overrides), the license or terms URL, whether a
 * key is required and where it comes from, the cache and redistribution
 * policy, a review status and a validation date. This module resolves that
 * overlay for each upstream entry, annotates the entry's description so the
 * terms are visible before first use, and filters the catalog by the active
 * deployment policy:
 *
 * - `basemaps.keylessGoogle: false`:
 *   the undocumented keyless `mt1.google.com` fallback is removed from every
 *   Google entry, which then works only through the documented Map Tiles API
 *   with the user's own key (the control prompts for it otherwise);
 * - `basemaps.unreviewed: false`: entries whose status is not `approved`
 *   (unreviewed, deprecated, blocked, or missing from the overlay) are hidden;
 * - strict offline mode / confidential projects: only entries with
 *   `confidentialAllowed` stay, which no hosted entry has;
 * - `status: blocked` entries never appear.
 *
 * `scripts/check-map-catalog.mjs` validates the overlay against the
 * upstream catalog and, on request, probes every endpoint.
 */
import type { BasemapDefinition } from "maplibre-gl-basemap-control";
import overlayJson from "./basemap-policy-overlay.json";

export type BasemapPolicyStatus = "approved" | "unreviewed" | "deprecated" | "blocked";
export type BasemapPolicyAuth = "none" | "api-key" | "oauth" | "basic" | "header-token";
export type BasemapCachePolicy =
  | "no-cache"
  | "session-cache"
  | "offline-package-allowed"
  | "redistributable";
export type BasemapRedistribution =
  | "forbidden"
  | "internal-only"
  | "attribution-required"
  | "unrestricted";

export interface BasemapPolicyRecord {
  termsUrl: string;
  /** SPDX identifier when one applies; `null` means the terms URL governs. */
  license: string | null;
  auth: BasemapPolicyAuth;
  /** `VITE_*` runtime variable, or `credentials:<id>` for a key typed in the panel. */
  keyEnvName?: string;
  commercial: boolean;
  cachePolicy: BasemapCachePolicy;
  redistribution: BasemapRedistribution;
  status: BasemapPolicyStatus;
  confidentialAllowed: boolean;
  validationMethod: "manual" | "health-job" | "vendor-doc";
  lastValidated: string | null;
  notes?: string;
}

export interface BasemapPolicyOverlay {
  version: 1;
  updated: string;
  upstream: { package: string; version: string; entries: number };
  providers: Record<string, BasemapPolicyRecord>;
  entries: Record<string, Partial<BasemapPolicyRecord>>;
}

export const BASEMAP_POLICY_OVERLAY = overlayJson as unknown as BasemapPolicyOverlay;

/** The policy record for one upstream entry, or `null` when its provider is not in the overlay. */
export function resolveBasemapPolicy(
  basemap: Pick<BasemapDefinition, "id" | "provider">,
  overlay: BasemapPolicyOverlay = BASEMAP_POLICY_OVERLAY,
): BasemapPolicyRecord | null {
  const provider = overlay.providers[basemap.provider];
  if (!provider) return null;
  const override = overlay.entries[basemap.id];
  return override ? { ...provider, ...override } : provider;
}

export interface BasemapCatalogPolicyInputs {
  /** Keep the upstream keyless Google tile fallback (default true). */
  keylessGoogle: boolean;
  /** Show entries whose status is not `approved` (default true). */
  unreviewed: boolean;
  /** Strict offline mode: only `confidentialAllowed` entries remain. */
  strictOffline: boolean;
  /** Confidential project: same restriction as strict offline. */
  confidential: boolean;
}

export const DEFAULT_BASEMAP_CATALOG_POLICY_INPUTS: BasemapCatalogPolicyInputs = {
  keylessGoogle: true,
  unreviewed: true,
  strictOffline: false,
  confidential: false,
};

let currentInputs: BasemapCatalogPolicyInputs = DEFAULT_BASEMAP_CATALOG_POLICY_INPUTS;

export function getBasemapCatalogPolicyInputs(): BasemapCatalogPolicyInputs {
  return currentInputs;
}

/** Set by the host from deployment.json and the network policy; read when the panel builds its catalog. */
export function setBasemapCatalogPolicyInputs(patch: Partial<BasemapCatalogPolicyInputs>): void {
  currentInputs = { ...currentInputs, ...patch };
}

export function resetBasemapCatalogPolicyInputs(): void {
  currentInputs = DEFAULT_BASEMAP_CATALOG_POLICY_INPUTS;
}

/** Host of the undocumented keyless Google tiles the upstream catalog falls back to. */
export const KEYLESS_GOOGLE_HOST = "mt1.google.com";

/**
 * Remove a Google entry's keyless fallback: the Map Tiles API template becomes
 * the only template, so without a key the control asks for one instead of
 * fetching `mt1.google.com`, and with a key it mints a session as before.
 */
export function withoutKeylessGoogleTiles(basemap: BasemapDefinition): BasemapDefinition {
  const source = basemap.source;
  if (source.type !== "raster" || !source.googleSession) return basemap;
  const { sessionTiles, ...rest } = source;
  if (!sessionTiles?.length) return basemap;
  return { ...basemap, source: { ...rest, tiles: [...sessionTiles] } };
}

/** Whether any tile or style URL of an entry points at the keyless Google host. */
export function usesKeylessGoogleTiles(basemap: BasemapDefinition): boolean {
  const source = basemap.source as { tiles?: string[]; url?: string };
  return [...(source.tiles ?? []), ...(source.url ? [source.url] : [])].some((url) =>
    url.includes(KEYLESS_GOOGLE_HOST),
  );
}

/**
 * Whether an upstream entry needs a provider key: an `{api-key}` placeholder,
 * a MapTiler style URL whose `key` query parameter the control fills in, or a
 * `mapbox://` tileset (token supplied by the Mapbox renderer).
 */
export function requiresApiKey(basemap: BasemapDefinition): boolean {
  const source = basemap.source as { tiles?: string[]; sessionTiles?: string[]; url?: string };
  const urls = [
    ...(source.tiles ?? []),
    ...(source.sessionTiles ?? []),
    ...(source.url ? [source.url] : []),
  ];
  return urls.some(
    (url) => url.includes("{api-key}") || /[?&]key=?$/.test(url) || url.startsWith("mapbox://"),
  );
}

/** One line a user can read before applying the basemap: license, terms, key, cache, status. */
export function describeBasemapPolicy(record: BasemapPolicyRecord): string {
  const parts = [
    record.license ? `License: ${record.license}` : "License: see terms",
    `Terms: ${record.termsUrl}`,
    record.auth === "none"
      ? "No key"
      : `API key required${record.keyEnvName ? ` (${record.keyEnvName})` : ""}`,
    `Cache: ${record.cachePolicy}`,
    `Redistribution: ${record.redistribution}`,
  ];
  if (!record.commercial) parts.push("Non-commercial");
  if (record.status !== "approved") parts.push(`Status: ${record.status}`);
  return parts.join(" · ");
}

function annotate(
  basemap: BasemapDefinition,
  record: BasemapPolicyRecord | null,
): BasemapDefinition {
  const policy = record ? describeBasemapPolicy(record) : "Status: unreviewed (no policy record)";
  const description = basemap.description ? `${basemap.description} — ${policy}` : policy;
  return { ...basemap, description };
}

/** Whether any input departs from the defaults, i.e. a deployment or the network mode set a basemap policy. */
export function hasActiveBasemapPolicy(inputs: BasemapCatalogPolicyInputs): boolean {
  return !inputs.keylessGoogle || !inputs.unreviewed || inputs.strictOffline || inputs.confidential;
}

/**
 * The upstream catalog after the policy: filtered by status and
 * mode, Google entries stripped of their keyless fallback when the deployment
 * says so. While a policy is active, every remaining entry's description is
 * extended with its policy line (licence, terms, key, cache, status) so the
 * user can see why the panel differs from the stock catalog; with the default
 * inputs the catalog is the upstream one, untouched. Order is preserved.
 */
export function applyBasemapCatalogPolicy(
  basemaps: readonly BasemapDefinition[],
  inputs: BasemapCatalogPolicyInputs = currentInputs,
  overlay: BasemapPolicyOverlay = BASEMAP_POLICY_OVERLAY,
): BasemapDefinition[] {
  const active = hasActiveBasemapPolicy(inputs);
  const out: BasemapDefinition[] = [];
  for (const basemap of basemaps) {
    const record = resolveBasemapPolicy(basemap, overlay);
    if (record?.status === "blocked") continue;
    if (!inputs.unreviewed && record?.status !== "approved") continue;
    if ((inputs.strictOffline || inputs.confidential) && !record?.confidentialAllowed) continue;
    const entry =
      !inputs.keylessGoogle && basemap.provider === "google"
        ? withoutKeylessGoogleTiles(basemap)
        : basemap;
    out.push(active ? annotate(entry, record) : entry);
  }
  return out;
}

/** Ids of upstream entries that the overlay names but the catalog no longer has (stale overrides). */
export function staleOverlayEntryIds(
  basemaps: readonly BasemapDefinition[],
  overlay: BasemapPolicyOverlay = BASEMAP_POLICY_OVERLAY,
): string[] {
  const ids = new Set(basemaps.map((basemap) => basemap.id));
  return Object.keys(overlay.entries).filter((id) => !ids.has(id));
}

/** Providers present in the catalog but missing from the overlay (shown as unreviewed). */
export function uncoveredProviders(
  basemaps: readonly BasemapDefinition[],
  overlay: BasemapPolicyOverlay = BASEMAP_POLICY_OVERLAY,
): string[] {
  return [...new Set(basemaps.map((basemap) => basemap.provider))].filter(
    (provider) => !overlay.providers[provider],
  );
}
