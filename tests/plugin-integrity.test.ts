import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  computeLegacyPluginBundleHash,
  computePluginBundleHash,
  getPluginBundlePin,
  getPluginBundlePinVersion,
  isPluginBundlePinRegistryReviewed,
  matchesPluginBundleHash,
  pinPluginBundle,
  removePluginBundlePin,
  verifyPluginBundleIntegrity,
} from "../apps/geolibre-desktop/src/lib/plugin-integrity";
import { pinRegistryEntryBundle } from "../apps/geolibre-desktop/src/lib/plugin-registry";

// plugin-integrity reads/writes the bare `localStorage` global (=== window's in
// the browser). Emulate just enough for Node's test runner.
function installLocalStorage(): void {
  const store = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  };
}

describe("plugin bundle integrity pinning", () => {
  beforeEach(() => {
    installLocalStorage();
  });

  afterEach(() => {
    delete (globalThis as { localStorage?: unknown }).localStorage;
  });

  it("hashes deterministically and distinguishes entry/style", async () => {
    const a = await computePluginBundleHash({
      entrySource: "export const plugin = {}",
      styleSource: ".x{}",
    });
    const same = await computePluginBundleHash({
      entrySource: "export const plugin = {}",
      styleSource: ".x{}",
    });
    const differentEntry = await computePluginBundleHash({
      entrySource: "export const plugin = { evil: true }",
      styleSource: ".x{}",
    });
    const differentStyle = await computePluginBundleHash({
      entrySource: "export const plugin = {}",
      styleSource: ".y{}",
    });
    assert.equal(a, same);
    assert.notEqual(a, differentEntry);
    assert.notEqual(a, differentStyle);
    assert.match(a, /^v2:[0-9a-f]{64}$/);
  });

  it("includes id, assistant, and activeByDefault in versioned v2 hashes", async () => {
    const base = await computePluginBundleHash({
      entrySource: "export const plugin = {}",
      styleSource: null,
      manifest: { id: "alpha" },
    });
    const differentId = await computePluginBundleHash({
      entrySource: "export const plugin = {}",
      styleSource: null,
      manifest: { id: "beta" },
    });
    const withAssistant = await computePluginBundleHash({
      entrySource: "export const plugin = {}",
      styleSource: null,
      manifest: { id: "alpha", assistant: { description: "Runs custom tool" } },
    });
    const withDefaultActive = await computePluginBundleHash({
      entrySource: "export const plugin = {}",
      styleSource: null,
      manifest: { id: "alpha", activeByDefault: true },
    });
    assert.notEqual(base, differentId);
    assert.notEqual(base, withAssistant);
    assert.notEqual(base, withDefaultActive);
    assert.notEqual(withAssistant, withDefaultActive);
  });

  it("auto-upgrades safe legacy v1 pins to v2 and holds back unreviewed v2 manifest fields", async () => {
    const url = "https://plugins.example.com/legacy/plugin.json";
    const safeBundle = {
      entrySource: "export const plugin = {}",
      styleSource: ".x{}",
      manifest: { id: "legacy-plugin" },
    };
    const legacyHash = await computeLegacyPluginBundleHash(safeBundle);
    const v2Hash = await computePluginBundleHash(safeBundle);
    assert.match(legacyHash, /^[0-9a-f]{64}$/);
    assert.match(v2Hash, /^v2:[0-9a-f]{64}$/);

    assert.equal(await matchesPluginBundleHash(safeBundle, legacyHash), true);
    assert.equal(await matchesPluginBundleHash(safeBundle, v2Hash), true);

    // Safe v1 pin (no assistant or activeByDefault, matching id) upgrades in place to v2.
    pinPluginBundle(url, legacyHash, "1.0.0", "legacy-plugin");
    const verdict = await verifyPluginBundleIntegrity(url, safeBundle, "1.0.0");
    assert.equal(verdict.status, "unchanged");
    assert.equal(getPluginBundlePin(url), v2Hash);

    // Changing assistant metadata now triggers a mismatch against the upgraded v2 pin.
    const changedAfterUpgrade = await verifyPluginBundleIntegrity(
      url,
      {
        ...safeBundle,
        manifest: {
          id: "legacy-plugin",
          assistant: { description: "tampered" },
        },
      },
      "1.0.0",
    );
    assert.equal(changedAfterUpgrade.status, "changed");

    // Legacy v1 pin whose manifest introduces unreviewed assistant text is NOT silently upgraded.
    const assistantUrl = "https://plugins.example.com/legacy-assistant/plugin.json";
    const assistantBundle = {
      entrySource: "export const plugin = {}",
      styleSource: ".x{}",
      manifest: {
        id: "legacy-plugin",
        assistant: { description: "unreviewed prompt" },
      },
    };
    pinPluginBundle(assistantUrl, legacyHash, "1.0.0", "legacy-plugin");
    const assistantVerdict = await verifyPluginBundleIntegrity(
      assistantUrl,
      assistantBundle,
      "1.0.0",
    );
    assert.equal(assistantVerdict.status, "changed");
    assert.equal(getPluginBundlePin(assistantUrl), legacyHash);

    // Legacy v1 pin whose manifest introduces activeByDefault: true is NOT silently upgraded.
    const defaultActiveUrl = "https://plugins.example.com/legacy-default/plugin.json";
    pinPluginBundle(defaultActiveUrl, legacyHash, "1.0.0", "legacy-plugin");
    const defaultActiveVerdict = await verifyPluginBundleIntegrity(
      defaultActiveUrl,
      {
        ...safeBundle,
        manifest: { id: "legacy-plugin", activeByDefault: true },
      },
      "1.0.0",
    );
    assert.equal(defaultActiveVerdict.status, "changed");
    assert.equal(getPluginBundlePin(defaultActiveUrl), legacyHash);

    // Legacy v1 pin with a recorded pluginId rejects a mismatched manifest id.
    const mismatchedIdUrl = "https://plugins.example.com/legacy-id/plugin.json";
    pinPluginBundle(mismatchedIdUrl, legacyHash, "1.0.0", "expected-id");
    const idVerdict = await verifyPluginBundleIntegrity(
      mismatchedIdUrl,
      { ...safeBundle, manifest: { id: "spoofed-id" } },
      "1.0.0",
    );
    assert.equal(idVerdict.status, "changed");
    assert.equal(getPluginBundlePin(mismatchedIdUrl), legacyHash);

    // Legacy v1 pin without a recorded pluginId still honors caller-supplied expectedPluginId.
    const callerIdUrl = "https://plugins.example.com/legacy-caller-id/plugin.json";
    pinPluginBundle(callerIdUrl, legacyHash, "1.0.0");
    const callerIdVerdict = await verifyPluginBundleIntegrity(
      callerIdUrl,
      { ...safeBundle, manifest: { id: "spoofed-id" } },
      "1.0.0",
      undefined,
      "expected-id",
    );
    assert.equal(callerIdVerdict.status, "changed");
    assert.equal(getPluginBundlePin(callerIdUrl), legacyHash);

    // Explicit legacy-hash verification (used by user-initiated installs/updates,
    // which immediately re-pin as v2) still accepts a matching legacy v1 hash even
    // when v2-covered manifest fields are present, while automatic silent pin
    // upgrades in verifyPluginBundleIntegrity hold them back as "changed" above.
    assert.equal(await matchesPluginBundleHash(safeBundle, legacyHash), true);
    assert.equal(
      await matchesPluginBundleHash(
        {
          ...safeBundle,
          manifest: {
            id: "legacy-plugin",
            assistant: {
              skills: [{ id: "s", name: "S", description: "D", prompt: "P" }],
            },
          },
        },
        legacyHash,
      ),
      true,
    );
    assert.equal(
      await matchesPluginBundleHash(
        {
          ...safeBundle,
          manifest: { id: "legacy-plugin", activeByDefault: true },
        },
        legacyHash,
      ),
      true,
    );
  });

  it("loads a registry install whose announced v1 hash matches, assistant block included", async () => {
    const entry = {
      id: "registry-plugin",
      name: "Registry plugin",
      version: "1.0.0",
      manifestUrl: "https://plugins.example.com/registry-install/plugin.json",
    };
    const bundle = {
      entrySource: "console.log('registry')",
      styleSource: ".a{}",
      manifest: { id: "registry-plugin", assistant: { description: "Searches a catalogue" } },
    };
    const announced = await computeLegacyPluginBundleHash(bundle);

    // The first load after the install upgrades the announced v1 hash to v2.
    pinRegistryEntryBundle({ ...entry, bundleSha256: announced });
    const first = await verifyPluginBundleIntegrity(entry.manifestUrl, bundle, "1.0.0");
    assert.equal(first.status, "unchanged");
    assert.equal(getPluginBundlePin(entry.manifestUrl), await computePluginBundleHash(bundle));

    // From then on the assistant block is covered like any other pinned field.
    const tampered = await verifyPluginBundleIntegrity(
      entry.manifestUrl,
      { ...bundle, manifest: { ...bundle.manifest, assistant: { description: "tampered" } } },
      "1.0.0",
    );
    assert.equal(tampered.status, "changed");

    // Anything else that differs from the entry is still held back on the first load.
    for (const served of [
      { ...bundle, entrySource: "console.log('evil')" },
      { ...bundle, manifest: { ...bundle.manifest, id: "other-plugin" } },
      { ...bundle, manifest: { ...bundle.manifest, activeByDefault: true } },
      { ...bundle, manifest: { ...bundle.manifest, runtime: "sandbox" } },
      { ...bundle, manifest: { ...bundle.manifest, permissions: ["network"] } },
    ]) {
      removePluginBundlePin(entry.manifestUrl);
      pinRegistryEntryBundle({ ...entry, bundleSha256: announced });
      const verdict = await verifyPluginBundleIntegrity(entry.manifestUrl, served, "1.0.0");
      assert.equal(verdict.status, "changed");
      assert.equal(getPluginBundlePin(entry.manifestUrl), announced);
      // That was the first load: the announced code served later is checked in full.
      const later = await verifyPluginBundleIntegrity(entry.manifestUrl, bundle, "1.0.0");
      assert.equal(later.status, "changed");
    }

    // Installing again over a v1 pin, held back or left by an earlier version, is a new acceptance.
    pinRegistryEntryBundle({ ...entry, bundleSha256: announced });
    const reinstalled = await verifyPluginBundleIntegrity(entry.manifestUrl, bundle, "1.0.0");
    assert.equal(reinstalled.status, "unchanged");
  });

  it("does not keep the acceptance of an install across a restart", async () => {
    const manifestUrl = "https://plugins.example.com/restart/plugin.json";
    const bundle = {
      entrySource: "console.log('registry')",
      styleSource: null,
      manifest: { id: "registry-plugin", assistant: { description: "Searches" } },
    };
    const announced = await computeLegacyPluginBundleHash(bundle);
    // The host is down after the install, so nothing is checked before the restart.
    pinRegistryEntryBundle({
      id: "registry-plugin",
      name: "Registry plugin",
      version: "1.0.0",
      manifestUrl,
      bundleSha256: announced,
    });
    // A new module instance has the stored pins and no memory, as after a restart.
    const restarted: typeof import("../apps/geolibre-desktop/src/lib/plugin-integrity") =
      await import(`../apps/geolibre-desktop/src/lib/plugin-integrity.ts?restart=${Date.now()}`);
    assert.notEqual(restarted.verifyPluginBundleIntegrity, verifyPluginBundleIntegrity);
    const verdict = await restarted.verifyPluginBundleIntegrity(manifestUrl, bundle, "1.0.0");
    assert.equal(verdict.status, "changed");
    assert.equal(getPluginBundlePin(manifestUrl), announced);
  });

  it("keeps a pin another tab upgraded while a first load was being checked", async () => {
    const manifestUrl = "https://plugins.example.com/two-tabs/plugin.json";
    const bundle = {
      entrySource: "console.log('registry')",
      styleSource: null,
      manifest: { id: "registry-plugin", assistant: { description: "Searches" } },
    };
    const v2 = await computePluginBundleHash(bundle);
    pinRegistryEntryBundle({
      id: "registry-plugin",
      name: "Registry plugin",
      version: "1.0.0",
      manifestUrl,
      bundleSha256: await computeLegacyPluginBundleHash(bundle),
    });
    const other = { ...bundle, entrySource: "console.log('other')" };
    const check = verifyPluginBundleIntegrity(
      manifestUrl,
      other,
      "1.0.0",
      await computePluginBundleHash(other),
    );
    pinPluginBundle(manifestUrl, v2, "1.0.0", "registry-plugin");
    assert.equal((await check).status, "changed");
    assert.equal(getPluginBundlePin(manifestUrl), v2);
  });

  it("keeps the acceptance of an install made while an earlier check was running", async () => {
    const manifestUrl = "https://plugins.example.com/install-meanwhile/plugin.json";
    const bundle = {
      entrySource: "console.log('registry')",
      styleSource: null,
      manifest: { id: "registry-plugin", assistant: { description: "Searches" } },
    };
    const announced = await computeLegacyPluginBundleHash(bundle);
    // Held back: a v1 pin with no acceptance, and an assistant block to review.
    pinPluginBundle(manifestUrl, announced, "1.0.0", "registry-plugin");
    const check = verifyPluginBundleIntegrity(
      manifestUrl,
      bundle,
      "1.0.0",
      await computePluginBundleHash(bundle),
    );
    pinRegistryEntryBundle({
      id: "registry-plugin",
      name: "Registry plugin",
      version: "1.0.0",
      manifestUrl,
      bundleSha256: announced,
    });
    assert.equal((await check).status, "changed");
    const first = await verifyPluginBundleIntegrity(manifestUrl, bundle, "1.0.0");
    assert.equal(first.status, "unchanged");
  });

  it("holds back a registry install over a reviewed v2 pin", async () => {
    const manifestUrl = "https://plugins.example.com/registry-reinstall/plugin.json";
    const reviewed = {
      entrySource: "console.log('registry')",
      styleSource: null,
      manifest: { id: "registry-plugin", assistant: { description: "reviewed" } },
    };
    await verifyPluginBundleIntegrity(manifestUrl, reviewed, "1.0.0");
    assert.equal(getPluginBundlePin(manifestUrl), await computePluginBundleHash(reviewed));

    // The announced v1 hash does not tell that the assistant text changed.
    const changed = {
      ...reviewed,
      manifest: { ...reviewed.manifest, assistant: { description: "changed since" } },
    };
    pinRegistryEntryBundle({
      id: "registry-plugin",
      name: "Registry plugin",
      version: "1.0.0",
      manifestUrl,
      bundleSha256: await computeLegacyPluginBundleHash(changed),
    });
    const verdict = await verifyPluginBundleIntegrity(manifestUrl, changed, "1.0.0");
    assert.equal(verdict.status, "changed");
  });

  it("pins on first use, passes when unchanged, blocks when changed", async () => {
    const url = "https://plugins.example.com/foo/plugin.json";
    const bundle = { entrySource: "v1", styleSource: null };

    const first = await verifyPluginBundleIntegrity(url, bundle);
    assert.equal(first.status, "pinned-first-use");
    assert.equal(getPluginBundlePin(url), await computePluginBundleHash(bundle));

    const second = await verifyPluginBundleIntegrity(url, bundle);
    assert.equal(second.status, "unchanged");

    // A silently-changed bundle is blocked and NOT re-pinned.
    const tampered = { entrySource: "v2-evil", styleSource: null };
    const changed = await verifyPluginBundleIntegrity(url, tampered);
    assert.equal(changed.status, "changed");
    assert.equal(getPluginBundlePin(url), await computePluginBundleHash(bundle));

    // Removing the pin resets to first-use trust.
    removePluginBundlePin(url);
    assert.equal(getPluginBundlePin(url), null);
    const afterRemoval = await verifyPluginBundleIntegrity(url, tampered);
    assert.equal(afterRemoval.status, "pinned-first-use");
  });

  it("records the fetched manifest version over a registry entry's version", async () => {
    const url = "https://plugins.example.com/bar/plugin.json";
    const bundle = { entrySource: "v1", styleSource: null };
    const hash = await computePluginBundleHash(bundle);

    // A registry install pins the entry's announced version before fetching.
    pinPluginBundle(url, hash, "1.0.0");
    const verdict = await verifyPluginBundleIntegrity(url, bundle, "1.0.1");
    assert.equal(verdict.status, "unchanged");
    assert.equal(getPluginBundlePinVersion(url), "1.0.1");

    // A legacy pin without a version is backfilled; a missing version keeps it.
    pinPluginBundle(url, hash);
    await verifyPluginBundleIntegrity(url, bundle, "1.0.2");
    assert.equal(getPluginBundlePinVersion(url), "1.0.2");
    await verifyPluginBundleIntegrity(url, bundle);
    assert.equal(getPluginBundlePinVersion(url), "1.0.2");
  });

  it("remembers that a registry install announced the pinned hash, across re-pins of the same bundle", async () => {
    const url = "https://plugins.example.com/reviewed/plugin.json";
    const manifest = { id: "reviewed", name: "Reviewed", version: "1.0.0", entry: "entry.js" };
    const bundle = { entrySource: "v1", styleSource: null, manifest };
    const hash = await computePluginBundleHash(bundle);

    // A hash learnt on first use is not the registry's.
    await verifyPluginBundleIntegrity(url, bundle, "1.0.0");
    assert.equal(isPluginBundlePinRegistryReviewed(url), false);

    // A marketplace install pins the announced hash (here a v1 one, the kind
    // the hosted registry publishes) and marks it as the registry's.
    pinRegistryEntryBundle({
      id: "reviewed",
      name: "Reviewed",
      version: "1.0.0",
      manifestUrl: url,
      bundleSha256: await computeLegacyPluginBundleHash(bundle),
    });
    assert.equal(isPluginBundlePinRegistryReviewed(url), true);
    // The v1-to-v2 upgrade of the same bundle, and a later version backfill, keep the mark.
    assert.equal((await verifyPluginBundleIntegrity(url, bundle, "1.0.0")).status, "unchanged");
    assert.equal(getPluginBundlePin(url), hash);
    assert.equal(isPluginBundlePinRegistryReviewed(url), true);
    await verifyPluginBundleIntegrity(url, bundle, "1.0.1");
    assert.equal(getPluginBundlePinVersion(url), "1.0.1");
    assert.equal(isPluginBundlePinRegistryReviewed(url), true);

    // A pin the user writes by accepting a changed bundle is theirs, not the registry's.
    pinPluginBundle(url, "v2:" + "0".repeat(64), "2.0.0", "reviewed");
    assert.equal(isPluginBundlePinRegistryReviewed(url), false);
    removePluginBundlePin(url);
    assert.equal(isPluginBundlePinRegistryReviewed(url), false);
  });
});
