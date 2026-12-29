// Plugin trust levels and the sandbox policy they imply.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildPluginTrustRecord,
  classifyPluginTrust,
  decidePluginRuntime,
  registryEntryTrustLevel,
  sandboxForcedByPolicy,
} from "../apps/geolibre-desktop/src/lib/plugin-trust-level";
import type { DeploymentPolicy } from "../apps/geolibre-desktop/src/lib/deployment-policy";
import type { GeoLibreExternalPluginManifest } from "../packages/plugins/src/types";

const ENFORCED: DeploymentPolicy = {
  version: 1,
  plugins: { requireSandboxForUntrusted: true },
};
const RELAXED: DeploymentPolicy = { version: 1, plugins: { sideload: false } };
const HOST_MANIFEST: GeoLibreExternalPluginManifest = {
  id: "demo",
  name: "Demo",
  version: "1.0.0",
  entry: "entry.js",
};

describe("classifyPluginTrust", () => {
  it("classes bundled drop-ins as first-party, reviewed registry installs as registry-reviewed, the rest as unsigned", () => {
    assert.equal(classifyPluginTrust({ source: "bundled" }), "first-party-bundled");
    assert.equal(
      classifyPluginTrust({ source: "registry", reviewedHash: true }),
      "registry-reviewed",
    );
    // A registry entry without a reviewed hash (requireBundleHash: false) is
    // trust-on-first-use, which vouches for nothing.
    assert.equal(classifyPluginTrust({ source: "registry" }), "local-unsigned");
    for (const source of ["zip", "directory", "manifest-url"] as const) {
      assert.equal(classifyPluginTrust({ source, reviewedHash: true }), "local-unsigned", source);
    }
    assert.equal(registryEntryTrustLevel({ bundleSha256: "ab".repeat(32) }), "registry-reviewed");
    assert.equal(registryEntryTrustLevel({}), "local-unsigned");
  });
});

describe("sandboxForcedByPolicy", () => {
  it("is off unless the deployment opts in", () => {
    assert.equal(sandboxForcedByPolicy({ source: "zip" }, null), false);
    assert.equal(sandboxForcedByPolicy({ source: "zip" }, RELAXED), false);
    assert.equal(
      sandboxForcedByPolicy(
        { source: "zip" },
        { version: 1, plugins: { requireSandboxForUntrusted: false } },
      ),
      false,
    );
  });

  it("spares first-party bundles and registry entries the registry vouches for, and nothing else", () => {
    assert.equal(sandboxForcedByPolicy({ source: "bundled" }, ENFORCED), false);
    assert.equal(
      sandboxForcedByPolicy(
        { source: "registry", reviewedHash: true, trustedHost: true },
        ENFORCED,
      ),
      false,
    );
    assert.equal(sandboxForcedByPolicy({ source: "registry", reviewedHash: true }, ENFORCED), true);
    // trustedHost on an entry without a reviewed hash vouches for nothing.
    assert.equal(sandboxForcedByPolicy({ source: "registry", trustedHost: true }, ENFORCED), true);
    for (const source of ["zip", "directory", "manifest-url"] as const) {
      assert.equal(sandboxForcedByPolicy({ source, trustedHost: true }, ENFORCED), true, source);
    }
  });
});

describe("decidePluginRuntime", () => {
  it("keeps the manifest's runtime when policy does not force the sandbox", () => {
    assert.deepEqual(decidePluginRuntime(HOST_MANIFEST, { source: "zip" }, null), {
      trust: "local-unsigned",
      runtime: "host",
      sandboxForced: false,
    });
    assert.deepEqual(
      decidePluginRuntime({ ...HOST_MANIFEST, runtime: "iframe" }, { source: "zip" }, null),
      { trust: "local-unsigned", runtime: "iframe", sandboxForced: false },
    );
  });

  it("forces an untrusted host manifest into the worker sandbox, even one that asks for host explicitly", () => {
    assert.deepEqual(decidePluginRuntime(HOST_MANIFEST, { source: "zip" }, ENFORCED), {
      trust: "local-unsigned",
      runtime: "worker",
      sandboxForced: true,
    });
    assert.deepEqual(
      decidePluginRuntime(
        { ...HOST_MANIFEST, runtime: "host" },
        { source: "manifest-url" },
        ENFORCED,
      ),
      { trust: "local-unsigned", runtime: "worker", sandboxForced: true },
    );
    // A manifest that already sandboxes itself is not "forced"; its own choice stands.
    assert.deepEqual(
      decidePluginRuntime(
        { ...HOST_MANIFEST, runtime: "iframe", permissions: { capabilities: ["ui"] } },
        { source: "zip" },
        ENFORCED,
      ),
      { trust: "local-unsigned", runtime: "iframe", sandboxForced: false },
    );
  });

  it("lets first-party and trusted-host registry plugins keep the host runtime under the policy", () => {
    assert.equal(
      decidePluginRuntime(HOST_MANIFEST, { source: "bundled" }, ENFORCED).runtime,
      "host",
    );
    assert.equal(
      decidePluginRuntime(
        HOST_MANIFEST,
        { source: "registry", reviewedHash: true, trustedHost: true },
        ENFORCED,
      ).runtime,
      "host",
    );
  });

  it("still rejects a contradictory host manifest that declares permissions", () => {
    assert.throws(
      () =>
        decidePluginRuntime(
          { ...HOST_MANIFEST, runtime: "host", permissions: { capabilities: ["ui"] } },
          { source: "zip" },
          null,
        ),
      /cannot declare "permissions"/,
    );
  });
});

describe("buildPluginTrustRecord", () => {
  it("records the granted capabilities for a sandboxed plugin and none for a host or forced one", () => {
    const sandboxed = buildPluginTrustRecord(
      { ...HOST_MANIFEST, permissions: { capabilities: ["mapRead", "ui"] } },
      { source: "registry", reviewedHash: true },
      null,
    );
    assert.deepEqual(sandboxed, {
      pluginId: "demo",
      source: "registry",
      trust: "registry-reviewed",
      runtime: "worker",
      sandboxForced: false,
      permissions: ["mapRead", "ui"],
      hashPinned: true,
    });
    const host = buildPluginTrustRecord(HOST_MANIFEST, { source: "manifest-url" }, null);
    assert.equal(host.runtime, "host");
    assert.deepEqual(host.permissions, []);
    assert.equal(host.hashPinned, false);
    // Default deny: a forced sandbox grants nothing the manifest never asked for.
    const forced = buildPluginTrustRecord(HOST_MANIFEST, { source: "directory" }, ENFORCED);
    assert.equal(forced.runtime, "worker");
    assert.equal(forced.sandboxForced, true);
    assert.deepEqual(forced.permissions, []);
  });
});
