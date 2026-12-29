#!/usr/bin/env node
// Basemap catalog validation and health check.
//
//   npm run catalog:check            # offline: overlay vs upstream catalog, schema, forbidden patterns
//   npm run catalog:check -- --live  # also probe every keyless (or key-configured) endpoint
//
// Offline validation needs no network and runs in CI. The live probe sends one
// request per entry (a low-zoom tile or the style JSON) and writes
// dist/catalog-health-report.json; run it manually or from a scheduled
// job, never on every PR. Exits 1 when any check fails. Nothing here bumps
// `lastValidated`: a human reviews the report and edits the overlay.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { DEFAULT_BASEMAPS } from "maplibre-gl-basemap-control";
import {
  BASEMAP_POLICY_OVERLAY,
  applyBasemapCatalogPolicy,
  requiresApiKey,
  resolveBasemapPolicy,
  staleOverlayEntryIds,
  uncoveredProviders,
  usesKeylessGoogleTiles,
} from "../packages/plugins/src/plugins/basemap-catalog-policy.ts";

const root = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const SCHEMA = JSON.parse(readFileSync(root("schema/basemap-policy-overlay.schema.json"), "utf8"));
const REPORT = root("dist/catalog-health-report.json");
const live = process.argv.includes("--live");
const TIMEOUT_MS = 15_000;
const CONCURRENCY = 6;

/** Looks like a literal credential rather than a `{api-key}` placeholder. */
const LITERAL_KEY = /[?&](key|api_key|apiKey|access_token|token|tk)=(?!\{)[A-Za-z0-9._~-]{16,}/;

const failures = [];
const fail = (message) => failures.push(message);

// --- offline validation ---------------------------------------------------------

const ajv = new Ajv2020({ allErrors: true, strict: true });
addFormats(ajv);
const validate = ajv.compile(SCHEMA);
if (!validate(BASEMAP_POLICY_OVERLAY)) {
  fail(`overlay schema: ${JSON.stringify(validate.errors)}`);
}
if (BASEMAP_POLICY_OVERLAY.upstream.entries !== DEFAULT_BASEMAPS.length) {
  fail(
    `overlay.upstream.entries is ${BASEMAP_POLICY_OVERLAY.upstream.entries}, catalog has ${DEFAULT_BASEMAPS.length}`,
  );
}
for (const provider of uncoveredProviders(DEFAULT_BASEMAPS))
  fail(`provider without policy record: ${provider}`);
for (const id of staleOverlayEntryIds(DEFAULT_BASEMAPS))
  fail(`overlay entry override for unknown id: ${id}`);

for (const basemap of DEFAULT_BASEMAPS) {
  const record = resolveBasemapPolicy(basemap);
  if (!record) continue;
  const urls = [
    ...(basemap.source.tiles ?? []),
    ...(basemap.source.sessionTiles ?? []),
    basemap.source.url,
  ].filter(Boolean);
  const keyed = requiresApiKey(basemap);
  if (!record.license && !record.termsUrl) fail(`${basemap.id}: neither license nor termsUrl`);
  if (keyed && record.auth === "none") fail(`${basemap.id}: URL has {api-key} but auth is none`);
  if (keyed && !record.keyEnvName) fail(`${basemap.id}: keyed entry without keyEnvName`);
  if (!keyed && record.auth !== "none") {
    fail(`${basemap.id}: auth ${record.auth} but no {api-key} placeholder`);
  }
  if (record.status === "approved" && (!record.lastValidated || !record.validationMethod)) {
    fail(`${basemap.id}: approved without lastValidated/validationMethod`);
  }
  if (!basemap.attribution || !basemap.attribution.trim()) fail(`${basemap.id}: empty attribution`);
  for (const url of urls) {
    if (!/^(https:|mapbox:)/.test(url)) fail(`${basemap.id}: non-https URL ${url}`);
    if (LITERAL_KEY.test(url)) fail(`${basemap.id}: literal credential in URL`);
  }
}

// With keylessGoogle=false no entry may reference the keyless host.
const strictGoogle = applyBasemapCatalogPolicy(DEFAULT_BASEMAPS, {
  keylessGoogle: false,
  unreviewed: true,
  strictOffline: false,
  confidential: false,
});
for (const basemap of strictGoogle) {
  if (usesKeylessGoogleTiles(basemap))
    fail(`${basemap.id}: keyless Google host survives keylessGoogle=false`);
}

const summary = {};
for (const basemap of DEFAULT_BASEMAPS) {
  const status = resolveBasemapPolicy(basemap)?.status ?? "missing";
  summary[status] = (summary[status] ?? 0) + 1;
}
console.log(
  `catalog: ${DEFAULT_BASEMAPS.length} entries, ${Object.keys(BASEMAP_POLICY_OVERLAY.providers).length} providers; status ${JSON.stringify(summary)}`,
);

// --- live probe -------------------------------------------------------------------

function probeUrl(basemap, record) {
  const env = process.env;
  const key =
    record.keyEnvName && !record.keyEnvName.startsWith("credentials:")
      ? env[record.keyEnvName]
      : undefined;
  const source = basemap.source;
  if (source.type === "raster") {
    if (source.googleSession) return null; // needs a Map Tiles API session; not probed
    let template = source.tiles?.[0];
    if (!template) return null;
    if (template.includes("{api-key}")) {
      if (!key) return null;
      template = template.split("{api-key}").join(encodeURIComponent(key));
    }
    return template
      .replace("{z}", "1")
      .replace("{x}", "1")
      .replace("{y}", "0")
      .replace("{aws-region}", env.VITE_AMAZON_LOCATION_AWS_REGION ?? "us-east-1");
  }
  if (source.type === "style" || source.type === "vector-style") {
    let url = source.url;
    if (!url || !url.startsWith("https:")) return null;
    if (url.includes("{api-key}")) {
      if (!key) return null;
      url = url.split("{api-key}").join(encodeURIComponent(key));
    }
    return url.replace("{aws-region}", env.VITE_AMAZON_LOCATION_AWS_REGION ?? "us-east-1");
  }
  return null;
}

async function probe(basemap, record) {
  const url = probeUrl(basemap, record);
  if (!url)
    return {
      id: basemap.id,
      provider: basemap.provider,
      status: record.status,
      skipped: "needs a key or a session",
    };
  const started = performance.now();
  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "User-Agent": "GeoLibre-catalog-check/1.0 (+https://github.com/opengeos/GeoLibre)",
      },
    });
    // Drain a little so keep-alive sockets are reusable, then discard.
    await response.arrayBuffer().catch(() => undefined);
    return {
      id: basemap.id,
      provider: basemap.provider,
      status: record.status,
      httpStatus: response.status,
      ok: response.ok,
      latencyMs: Math.round(performance.now() - started),
      contentType: response.headers.get("content-type"),
      cors: response.headers.get("access-control-allow-origin"),
    };
  } catch (error) {
    return {
      id: basemap.id,
      provider: basemap.provider,
      status: record.status,
      ok: false,
      latencyMs: Math.round(performance.now() - started),
      error: error instanceof Error ? error.name : String(error),
    };
  }
}

if (live) {
  const queue = DEFAULT_BASEMAPS.map((basemap) => [basemap, resolveBasemapPolicy(basemap)]).filter(
    ([, r]) => r,
  );
  const results = [];
  const workers = Array.from({ length: CONCURRENCY }, async () => {
    for (;;) {
      const next = queue.shift();
      if (!next) return;
      results.push(await probe(next[0], next[1]));
    }
  });
  await Promise.all(workers);
  results.sort((a, b) => a.id.localeCompare(b.id));
  const report = {
    generatedAt: new Date().toISOString(),
    upstream: BASEMAP_POLICY_OVERLAY.upstream,
    probed: results.filter((r) => !r.skipped).length,
    skipped: results.filter((r) => r.skipped).length,
    failed: results.filter((r) => !r.skipped && !r.ok).map((r) => r.id),
    results,
  };
  writeFileSync(REPORT, JSON.stringify(report, null, 2) + "\n");
  console.log(
    `live: probed ${report.probed}, skipped ${report.skipped}, failed ${report.failed.length} → ${REPORT}`,
  );
  for (const id of report.failed) {
    const record = resolveBasemapPolicy(DEFAULT_BASEMAPS.find((b) => b.id === id));
    if (record?.status === "approved") fail(`approved entry unreachable: ${id}`);
  }
}

if (failures.length > 0) {
  console.error(`\n${failures.length} problem(s):`);
  for (const message of failures) console.error(`  - ${message}`);
  process.exit(1);
}
console.log("map catalog OK");
