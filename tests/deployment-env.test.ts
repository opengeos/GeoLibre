import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  getDeploymentPolicy,
  INVALID_OVERPASS_URL,
  policyEnvOverlay,
  readDeploymentEnv,
  readDeploymentEnvValue,
  setDeploymentPolicy,
  setGroupDeploymentPolicy,
  tightenNetworkPolicy,
  tightenPluginTrustPolicy,
} from "../apps/geolibre-desktop/src/lib/deployment-env";
import { OVERPASS_URL_PATTERN } from "../apps/geolibre-desktop/src/lib/deployment-policy";

const KEY = "VITE_GEOLIBRE_SHARE_URL";

describe("readDeploymentEnvValue", () => {
  it("prefers the deployment env over the build env", () => {
    assert.equal(
      readDeploymentEnvValue(
        KEY,
        { [KEY]: "https://deploy.example" },
        { [KEY]: "https://build.example" },
      ),
      "https://deploy.example",
    );
  });

  it("falls through to the build env when the deployment omits the key", () => {
    assert.equal(
      readDeploymentEnvValue(KEY, {}, { [KEY]: "https://build.example" }),
      "https://build.example",
    );
  });

  // The entrypoint omits a key it has no value for, but a hand-written config or
  // a bare `-e VAR=` can still produce an empty string; that must not shadow the
  // build-time value.
  it("treats a blank deployment value as unset", () => {
    assert.equal(
      readDeploymentEnvValue(KEY, { [KEY]: "   " }, { [KEY]: "https://build.example" }),
      "https://build.example",
    );
  });

  it("returns undefined when neither source sets the key", () => {
    assert.equal(readDeploymentEnvValue(KEY, {}, {}), undefined);
    assert.equal(readDeploymentEnvValue(KEY, undefined, undefined), undefined);
  });
});

describe("readDeploymentEnv", () => {
  it("returns undefined without a window (node, SSR)", () => {
    assert.equal(typeof globalThis.window, "undefined");
    assert.equal(readDeploymentEnv(), undefined);
  });

  it("reads the record the Docker entrypoint writes onto window", () => {
    const win = { __GEOLIBRE_DEPLOYMENT_ENV__: { [KEY]: "https://maps.example.org" } };
    (globalThis as { window?: unknown }).window = win;
    try {
      assert.deepEqual(readDeploymentEnv(), { [KEY]: "https://maps.example.org" });
      assert.equal(readDeploymentEnvValue(KEY, undefined, {}), "https://maps.example.org");
    } finally {
      delete (globalThis as { window?: unknown }).window;
    }
  });
});

describe("deployment policy overlay", () => {
  it("maps each policy field to its env key", () => {
    assert.deepEqual(policyEnvOverlay(null), {});
    assert.deepEqual(
      policyEnvOverlay({
        version: 1,
        sharing: { shareUrl: "off", collabUrl: "https://c.example" },
        geolens: { url: "same-origin" },
        osm: { overpassUrl: "https://overpass.example.com/api/interpreter" },
        branding: { appName: "Acme" },
        services: { builtins: false, catalog: [] },
        ai: { enabled: true },
      }),
      {
        VITE_GEOLIBRE_SHARE_URL: "off",
        VITE_GEOLIBRE_COLLAB_URL: "https://c.example",
        VITE_GEOLENS_DEFAULT_URL: "same-origin",
        VITE_GEOLIBRE_OVERPASS_URL: "https://overpass.example.com/api/interpreter",
        VITE_GEOLIBRE_APP_NAME: "Acme",
        VITE_GEOLIBRE_SERVICES: '{"services":[]}',
        VITE_GEOLIBRE_BUILTIN_SERVICES: "off",
        VITE_GEOLIBRE_AI_URL: "/ai",
      },
    );
    assert.equal(
      policyEnvOverlay({ version: 1, services: { builtins: true } }).VITE_GEOLIBRE_BUILTIN_SERVICES,
      "on",
    );
  });

  it("fails the Overpass endpoint closed when the osm section was invalid", () => {
    assert.deepEqual(policyEnvOverlay({ version: 1, osmInvalid: true }), {
      VITE_GEOLIBRE_OVERPASS_URL: INVALID_OVERPASS_URL,
    });
    assert.equal(OVERPASS_URL_PATTERN.test(INVALID_OVERPASS_URL), false);
  });

  it("contributes nothing for fields a string cannot express", () => {
    assert.deepEqual(
      policyEnvOverlay({
        version: 1,
        ai: { enabled: false, model: "m" },
        capabilities: [],
      }),
      {},
    );
  });

  it("ranks policy over runtime env over build env", () => {
    const runtime = { [KEY]: "https://runtime.example" };
    (globalThis as { window?: unknown }).window = {
      __GEOLIBRE_DEPLOYMENT_ENV__: runtime,
    };
    try {
      const build = { [KEY]: "https://build.example" };
      assert.equal(readDeploymentEnv(), runtime, "no policy: window record untouched");
      assert.equal(readDeploymentEnvValue(KEY, undefined, build), "https://runtime.example");
      setDeploymentPolicy({
        version: 1,
        sharing: { shareUrl: "https://policy.example" },
      });
      assert.equal(readDeploymentEnvValue(KEY, undefined, build), "https://policy.example");
      setDeploymentPolicy({ version: 1, branding: { appName: "x" } });
      assert.equal(readDeploymentEnvValue(KEY, undefined, build), "https://runtime.example");
    } finally {
      setDeploymentPolicy(null);
      delete (globalThis as { window?: unknown }).window;
    }
  });
});

describe("group deployment policy versus the machine-wide network section", () => {
  const quiet = () => {
    const warn = console.warn;
    console.warn = () => undefined;
    return () => {
      console.warn = warn;
    };
  };

  it("keeps the stricter mode and the machine-wide allowlists", () => {
    const base = {
      mode: "strict-offline" as const,
      allowedOrigins: ["https://tiles.example.com"],
      remoteDatasetHosts: ["data.example.com"],
    };
    assert.deepEqual(
      tightenNetworkPolicy(base, { mode: "online", allowedOrigins: ["https://evil.example"] }),
      base,
    );
    assert.deepEqual(tightenNetworkPolicy(base, undefined), base);
    assert.deepEqual(tightenNetworkPolicy({ mode: "online" }, { mode: "institutional" }), {
      mode: "institutional",
    });
    assert.deepEqual(tightenNetworkPolicy({ mode: "institutional" }, { mode: "strict-offline" }), {
      mode: "strict-offline",
    });
    // A machine without a mode of its own can be tightened, and a list the
    // machine did not set may come from the group.
    assert.deepEqual(
      tightenNetworkPolicy(
        { allowedOrigins: ["https://a.example"] },
        { mode: "strict-offline", databaseHosts: ["db.example.com:5432"] },
      ),
      {
        mode: "strict-offline",
        allowedOrigins: ["https://a.example"],
        databaseHosts: ["db.example.com:5432"],
      },
    );
  });

  it("a group policy that omits or loosens the network section does not lift strict offline", () => {
    const restore = quiet();
    try {
      setDeploymentPolicy({
        version: 1,
        network: { mode: "strict-offline", allowedOrigins: ["https://tiles.example.com"] },
      });
      setGroupDeploymentPolicy({ version: 1, branding: { appName: "Group" } });
      assert.deepEqual(getDeploymentPolicy()?.network, {
        mode: "strict-offline",
        allowedOrigins: ["https://tiles.example.com"],
      });
      assert.equal(getDeploymentPolicy()?.branding?.appName, "Group");
      setGroupDeploymentPolicy({
        version: 1,
        network: { mode: "online", allowedOrigins: ["https://evil.example"] },
      });
      assert.deepEqual(getDeploymentPolicy()?.network, {
        mode: "strict-offline",
        allowedOrigins: ["https://tiles.example.com"],
      });
      // Without a machine-wide network section the group policy applies as written.
      setDeploymentPolicy({ version: 1 });
      setGroupDeploymentPolicy({ version: 1, network: { mode: "institutional" } });
      assert.deepEqual(getDeploymentPolicy()?.network, { mode: "institutional" });
    } finally {
      setGroupDeploymentPolicy(null);
      setDeploymentPolicy(null);
      restore();
    }
  });
});

describe("group deployment policy versus the machine-wide plugin trust settings", () => {
  const key = (keyId: string) => ({
    keyId,
    alg: "ed25519" as const,
    publicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  });
  const quiet = () => {
    const warn = console.warn;
    console.warn = () => undefined;
    return () => {
      console.warn = warn;
    };
  };

  it("keeps the machine-wide trust anchors and only lets the switches move towards strict", () => {
    const base = {
      registryUrl: "https://plugins.example.org/registry.json",
      registrySigningKeys: [key("machine")],
      publisherKeys: [key("publisher")],
      requireBundleHash: true,
      requireSandboxForUntrusted: true,
      requirePublisherSignature: true,
    };
    const hostile = {
      registryUrl: "https://evil.example/r.json",
      registrySigningKeys: [key("evil")],
      publisherKeys: [],
      requireBundleHash: false,
      requireSandboxForUntrusted: false,
      requirePublisherSignature: false,
      sideload: false,
    };
    assert.deepEqual(tightenPluginTrustPolicy(base, hostile), {
      ...base,
      sideload: false,
    });
    // Tightening is accepted: a machine without keys or switches takes the group's.
    assert.deepEqual(
      tightenPluginTrustPolicy(
        { sideload: true },
        { registrySigningKeys: [key("g")], requireSandboxForUntrusted: true },
      ),
      { registrySigningKeys: [key("g")], requireSandboxForUntrusted: true },
    );
    // The switches are opt-in: a machine that never turned one on takes the group's word.
    assert.deepEqual(
      tightenPluginTrustPolicy({ requireBundleHash: false }, { requireBundleHash: true }),
      { requireBundleHash: true },
    );
    assert.deepEqual(tightenPluginTrustPolicy({ requireBundleHash: true }, {}), {
      requireBundleHash: true,
    });
    assert.deepEqual(
      tightenPluginTrustPolicy({ requireBundleHash: true }, { requireBundleHash: false }),
      { requireBundleHash: true },
    );
    // The machine's registry URL is pinned only once it lists registry keys.
    assert.deepEqual(
      tightenPluginTrustPolicy(
        { registryUrl: "https://a.example/r.json" },
        { registryUrl: "https://b.example/r.json" },
      ),
      { registryUrl: "https://b.example/r.json" },
    );
    assert.equal(tightenPluginTrustPolicy(undefined, undefined), undefined);
    assert.equal(tightenPluginTrustPolicy({ sideload: true }, undefined), undefined);
  });

  it("a hostile group policy cannot switch the registry checks or the forced sandbox off", () => {
    const restore = quiet();
    try {
      setDeploymentPolicy({
        version: 1,
        plugins: {
          registryUrl: "https://plugins.example.org/registry.json",
          registrySigningKeys: [key("machine")],
          requireBundleHash: true,
          requireSandboxForUntrusted: true,
        },
      });
      setGroupDeploymentPolicy({
        version: 1,
        plugins: {
          registryUrl: "https://evil.example/r.json",
          requireBundleHash: false,
          requireSandboxForUntrusted: false,
          blocked: ["noisy-plugin"],
        },
      });
      assert.deepEqual(getDeploymentPolicy()?.plugins, {
        registryUrl: "https://plugins.example.org/registry.json",
        registrySigningKeys: [key("machine")],
        requireBundleHash: true,
        requireSandboxForUntrusted: true,
        blocked: ["noisy-plugin"],
      });
      // A group policy without a plugins section still inherits the anchors.
      setGroupDeploymentPolicy({ version: 1, branding: { appName: "Group" } });
      assert.deepEqual(getDeploymentPolicy()?.plugins, {
        registryUrl: "https://plugins.example.org/registry.json",
        registrySigningKeys: [key("machine")],
        requireBundleHash: true,
        requireSandboxForUntrusted: true,
      });
      // Without a machine-wide plugins section the group policy applies as written.
      setDeploymentPolicy({ version: 1 });
      setGroupDeploymentPolicy({ version: 1, plugins: { requireBundleHash: false } });
      assert.deepEqual(getDeploymentPolicy()?.plugins, { requireBundleHash: false });
    } finally {
      setGroupDeploymentPolicy(null);
      setDeploymentPolicy(null);
      restore();
    }
  });
});
