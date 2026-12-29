import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  aiProviderPolicyFromDeployment,
  applyAiProviderPolicy,
  currentAiProviderPolicy,
  endpointOrigin,
  isLocalProviderConfig,
  judgeProviderConfig,
  localAssistantAvailable,
  registerAssistantAvailabilityProbe,
  setAiProviderPolicySource,
} from "../apps/geolibre-desktop/src/lib/ai-provider-policy";
import {
  AI_PROVIDER_IDS,
  parseDeploymentPolicy,
} from "../apps/geolibre-desktop/src/lib/deployment-policy";
import {
  ASSISTANT_PROVIDER_IDS,
  availableProviders,
  configForProvider,
  resolveProviderConfig,
  type RuntimeEnv,
} from "../apps/geolibre-desktop/src/lib/assistant/provider";

const SCHEMA = JSON.parse(
  readFileSync(fileURLToPath(new URL("../schema/deployment.schema.json", import.meta.url)), "utf8"),
);
// A locked-down profile: local providers only, one loopback endpoint.
const PROFILE = {
  version: 1,
  ai: { enabled: true, providers: ["ollama", "webgpu"], endpoints: ["http://localhost:11434"] },
};

// Credentials for every kind of provider; none is real.
const ENV: RuntimeEnv = {
  OPENAI_API_KEY: "sk-test",
  ANTHROPIC_API_KEY: "ak-test",
  OLLAMA_BASE_URL: "http://localhost:11434",
  OPENAI_COMPATIBLE_BASE_URL: "http://gpu-box.lan:8000/v1",
  OPENAI_COMPATIBLE_MODEL: "local-model",
};

describe("local model policy: verdicts", () => {
  it("knows which configurations stay on the machine", () => {
    assert.equal(isLocalProviderConfig({ provider: "webgpu" }), true);
    assert.equal(
      isLocalProviderConfig({ provider: "ollama", baseURL: "http://localhost:11434/v1" }),
      true,
    );
    assert.equal(
      isLocalProviderConfig({ provider: "ollama", baseURL: "http://127.0.0.1:11434/v1" }),
      true,
    );
    assert.equal(
      isLocalProviderConfig({ provider: "custom", baseURL: "http://[::1]:8000/v1" }),
      true,
    );
    assert.equal(
      isLocalProviderConfig({ provider: "ollama", baseURL: "http://gpu-box.lan:11434/v1" }),
      false,
    );
    assert.equal(isLocalProviderConfig({ provider: "ollama", baseURL: "not a url" }), false);
    assert.equal(isLocalProviderConfig({ provider: "openai" }), false);
    assert.equal(endpointOrigin("http://Localhost:11434/v1"), "http://localhost:11434");
    assert.equal(endpointOrigin("nope"), null);
  });

  it("applies the provider list, the endpoint list and strict offline in that order", () => {
    const openai = { provider: "openai" as const };
    const lanOllama = { provider: "ollama" as const, baseURL: "http://gpu-box.lan:11434/v1" };
    const localOllama = { provider: "ollama" as const, baseURL: "http://localhost:11434/v1" };
    assert.deepEqual(judgeProviderConfig(openai, { strictOffline: false }), {
      ok: true,
      local: false,
    });
    assert.deepEqual(judgeProviderConfig(openai, { providers: ["ollama"], strictOffline: false }), {
      ok: false,
      local: false,
      reason: "provider-not-listed",
    });
    assert.deepEqual(
      judgeProviderConfig(openai, { providers: [], strictOffline: false }).ok,
      false,
    );
    // Endpoint lists apply to ollama/custom only and compare origins, case-insensitively, path ignored.
    assert.deepEqual(
      judgeProviderConfig(lanOllama, {
        endpoints: ["http://GPU-BOX.lan:11434"],
        strictOffline: false,
      }),
      { ok: true, local: false },
    );
    assert.deepEqual(
      judgeProviderConfig(lanOllama, {
        endpoints: ["http://localhost:11434"],
        strictOffline: false,
      }),
      { ok: false, local: false, reason: "endpoint-not-listed" },
    );
    assert.deepEqual(judgeProviderConfig(openai, { endpoints: [], strictOffline: false }), {
      ok: true,
      local: false,
    });
    assert.equal(
      judgeProviderConfig(
        { provider: "ollama" },
        { endpoints: ["http://localhost:11434"], strictOffline: false },
      ).ok,
      false,
    );
    // Strict offline: only local configurations survive, whatever the lists say.
    assert.deepEqual(
      judgeProviderConfig(lanOllama, {
        endpoints: ["http://gpu-box.lan:11434"],
        strictOffline: true,
      }),
      {
        ok: false,
        local: false,
        reason: "strict-offline",
      },
    );
    assert.deepEqual(judgeProviderConfig(localOllama, { strictOffline: true }), {
      ok: true,
      local: true,
    });
    assert.deepEqual(judgeProviderConfig({ provider: "webgpu" }, { strictOffline: true }), {
      ok: true,
      local: true,
    });
    assert.equal(judgeProviderConfig(openai, { strictOffline: true }).ok, false);
  });

  it("derives the policy from a parsed deployment document", () => {
    assert.deepEqual(aiProviderPolicyFromDeployment(null, false), { strictOffline: false });
    assert.deepEqual(aiProviderPolicyFromDeployment({ ai: { enabled: false } }, true), {
      strictOffline: true,
    });
    assert.deepEqual(
      aiProviderPolicyFromDeployment(
        { ai: { providers: ["ollama"], endpoints: ["http://localhost:11434"] } },
        false,
      ),
      { providers: ["ollama"], endpoints: ["http://localhost:11434"], strictOffline: false },
    );
  });
});

describe("local model policy: deployment.json", () => {
  it("the provider id list matches the assistant module and the schema enum", () => {
    assert.deepEqual([...AI_PROVIDER_IDS], [...ASSISTANT_PROVIDER_IDS]);
    assert.deepEqual(SCHEMA.properties.ai.properties.providers.items.enum, [...AI_PROVIDER_IDS]);
    assert.equal(
      SCHEMA.properties.ai.properties.endpoints.items.pattern,
      SCHEMA.properties.network.properties.allowedOrigins.items.pattern,
    );
  });

  it("parses ai.providers and ai.endpoints, keeps empty lists, and drops malformed sections", () => {
    const good = parseDeploymentPolicy(
      JSON.stringify({
        version: 1,
        ai: { providers: ["ollama", "webgpu"], endpoints: ["http://localhost:11434"] },
      }),
    );
    assert.deepEqual(good?.ai, {
      providers: ["ollama", "webgpu"],
      endpoints: ["http://localhost:11434"],
    });
    assert.deepEqual(
      parseDeploymentPolicy(JSON.stringify({ version: 1, ai: { providers: [] } }))?.ai,
      { providers: [] },
    );
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      assert.equal(
        parseDeploymentPolicy(JSON.stringify({ version: 1, ai: { providers: ["skynet"] } }))?.ai,
        undefined,
      );
      assert.equal(
        parseDeploymentPolicy(
          JSON.stringify({ version: 1, ai: { endpoints: ["http://localhost:11434/v1"] } }),
        )?.ai,
        undefined,
      );
      assert.equal(
        parseDeploymentPolicy(
          JSON.stringify({ version: 1, ai: { providers: ["ollama", "ollama"] } }),
        )?.ai,
        undefined,
      );
    } finally {
      console.warn = warn;
    }
  });

  it("a local-only profile allows local providers only", () => {
    assert.deepEqual(PROFILE.ai.providers, ["ollama", "webgpu"]);
    assert.deepEqual(PROFILE.ai.endpoints, ["http://localhost:11434"]);
    const policy = aiProviderPolicyFromDeployment(
      parseDeploymentPolicy(JSON.stringify(PROFILE)),
      false,
    );
    assert.equal(judgeProviderConfig({ provider: "openai" }, policy).ok, false);
    assert.equal(
      judgeProviderConfig({ provider: "ollama", baseURL: "http://localhost:11434/v1" }, policy).ok,
      true,
    );
    assert.equal(
      judgeProviderConfig({ provider: "ollama", baseURL: "http://gpu-box.lan:11434/v1" }, policy)
        .ok,
      false,
    );
  });
});

describe("local model policy: provider resolution", () => {
  afterEach(() => {
    setAiProviderPolicySource(null);
  });

  it("without a policy every configured provider resolves, as upstream", () => {
    assert.deepEqual(currentAiProviderPolicy(), { strictOffline: false });
    assert.deepEqual(availableProviders(ENV), ["anthropic", "openai", "ollama", "custom"]);
    assert.equal(resolveProviderConfig(ENV)?.provider, "anthropic");
  });

  it("a provider list hides the others from resolution, auto-selection and the panel", () => {
    setAiProviderPolicySource(() => ({ providers: ["ollama", "webgpu"], strictOffline: false }));
    assert.deepEqual(availableProviders(ENV), ["ollama"]);
    assert.equal(
      configForProvider("openai", undefined, ENV),
      null,
      "a key alone no longer configures a refused provider",
    );
    assert.equal(resolveProviderConfig(ENV)?.provider, "ollama");
    assert.equal(resolveProviderConfig({ ...ENV, GEOLIBRE_ASSISTANT_PROVIDER: "openai" }), null);
    setAiProviderPolicySource(() => ({ providers: [], strictOffline: false }));
    assert.deepEqual(availableProviders(ENV), []);
  });

  it("an endpoint list pins Ollama and custom endpoints to listed origins", () => {
    setAiProviderPolicySource(() => ({
      endpoints: ["http://localhost:11434"],
      strictOffline: false,
    }));
    assert.deepEqual(
      availableProviders(ENV),
      ["anthropic", "openai", "ollama"],
      "custom points at an unlisted host",
    );
    assert.equal(
      configForProvider("ollama", undefined, { OLLAMA_BASE_URL: "gpu-box.lan:11434" }),
      null,
    );
    assert.equal(
      configForProvider("ollama", undefined, { OLLAMA_BASE_URL: "localhost:11434" })?.baseURL,
      "http://localhost:11434/v1",
    );
  });

  it("strict offline keeps only local providers, so the assistant stays on with a local model only", () => {
    setAiProviderPolicySource(() => ({ strictOffline: true }));
    assert.deepEqual(availableProviders(ENV), ["ollama"]);
    assert.deepEqual(availableProviders({ OPENAI_API_KEY: "sk-test" }), []);
    assert.equal(
      configForProvider("webgpu", undefined, { GEOLIBRE_WEBGPU_AI_ENABLED: "true" })?.provider,
      "webgpu",
    );
    // The probe the assistant module registered answers the approval context (window-less: built env only).
    assert.equal(localAssistantAvailable(), availableProviders().length > 0);
    registerAssistantAvailabilityProbe(() => {
      throw new Error("boom");
    });
    assert.equal(localAssistantAvailable(), false, "a failing probe reads as unavailable");
    registerAssistantAvailabilityProbe(() => true);
    assert.equal(localAssistantAvailable(), true);
    registerAssistantAvailabilityProbe(() => availableProviders().length > 0);
    assert.equal(applyAiProviderPolicy(null), null);
  });
});
