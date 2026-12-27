import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { Agent } from "@strands-agents/sdk";
import { normalizeDesktopSettings } from "../apps/geolibre-desktop/src/hooks/useDesktopSettings";
import {
  assistantSelectionKey,
  configForProfile,
} from "../apps/geolibre-desktop/src/lib/assistant/profiles";
import {
  createModel,
  type AssistantProfile,
  type AssistantProviderId,
} from "../apps/geolibre-desktop/src/lib/assistant/provider";
import {
  reasoningEffortParams,
  type ReasoningEffort,
} from "../apps/geolibre-desktop/src/lib/assistant/reasoning-effort";
import { mergeEditedAiProfile } from "../apps/geolibre-desktop/src/lib/desktop-settings-sync";

const FIELDS: Partial<Record<AssistantProviderId, Record<string, string>>> = {
  google: { GEMINI_API_KEY: "k" },
  anthropic: { ANTHROPIC_API_KEY: "k" },
  openai: { OPENAI_API_KEY: "k" },
  openrouter: { OPENROUTER_API_KEY: "k" },
  vercel: { AI_GATEWAY_API_KEY: "k" },
  trustedrouter: { TRUSTEDROUTER_API_KEY: "k" },
  ollama: { OLLAMA_BASE_URL: "http://localhost:11434" },
  bedrock: { AWS_ACCESS_KEY_ID: "a", AWS_SECRET_ACCESS_KEY: "s" },
  custom: { OPENAI_COMPATIBLE_BASE_URL: "https://llm.example.com/v1" },
};

function profile(
  provider: AssistantProviderId,
  modelId: string,
  reasoningEffort?: ReasoningEffort,
): AssistantProfile {
  return {
    id: "prof_1",
    name: "Test",
    provider,
    modelId,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    fieldValues: FIELDS[provider] ?? {},
  };
}

const params = (provider: AssistantProviderId, modelId: string, effort?: ReasoningEffort) =>
  reasoningEffortParams({ provider, modelId, reasoningEffort: effort });

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** The JSON body a profile's first request puts on the wire. */
async function sentBody(p: AssistantProfile): Promise<Record<string, unknown>> {
  let body = "";
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const text = await request.text();
    body ||= text;
    // A non-retryable failure: only the request matters here.
    return new Response(JSON.stringify({ error: { message: "stop" } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  };
  const config = configForProfile(p, {});
  assert.ok(config);
  const agent = new Agent({ model: await createModel(config), printer: false });
  await assert.rejects(agent.invoke("hello"));
  return JSON.parse(body);
}

describe("reasoning effort on the wire", () => {
  const cases: [AssistantProviderId, string, string, unknown][] = [
    ["openai", "gpt-5.6", "reasoning", { effort: "xhigh" }],
    ["openrouter", "openai/gpt-5.6-luna", "reasoning", { effort: "xhigh" }],
    ["vercel", "openai/gpt-5.6-luna", "reasoning_effort", "xhigh"],
    ["trustedrouter", "trustedrouter/auto", "reasoning_effort", "xhigh"],
    ["ollama", "gpt-oss", "reasoning_effort", "xhigh"],
    ["custom", "some-model", "reasoning_effort", "xhigh"],
    ["anthropic", "claude-opus-5", "output_config", { effort: "xhigh" }],
  ];
  for (const [provider, modelId, field, expected] of cases) {
    it(`sends it to ${provider}, and nothing by default`, async () => {
      assert.deepEqual((await sentBody(profile(provider, modelId, "xhigh")))[field], expected);
      assert.equal(field in (await sentBody(profile(provider, modelId))), false);
    });
  }

  it("sets Bedrock's additional request fields", async () => {
    const config = configForProfile(
      profile("bedrock", "global.anthropic.claude-opus-5", "low"),
      {},
    );
    assert.ok(config);
    const settings = (await createModel(config)).getConfig() as Record<string, unknown>;
    assert.deepEqual(settings.additionalRequestFields, { output_config: { effort: "low" } });
  });
});

describe("reasoningEffortParams model limits", () => {
  it("adapts to the Claude version", () => {
    const effort = (id: string, level: ReasoningEffort) => params("anthropic", id, level);
    const xhigh = { output_config: { effort: "xhigh" } };
    const high = { output_config: { effort: "high" } };
    for (const id of ["claude-opus-5", "claude-haiku-5-5", "claude-opus-4-8", "claude-fable-5"]) {
      assert.deepEqual(effort(id, "xhigh"), xhigh, id);
    }
    for (const id of [
      "claude-sonnet-4-6",
      "claude-opus-4-6",
      "claude-opus-4-5",
      "claude-opus-4-5-20251101",
      "claude-mythos-preview",
    ]) {
      assert.deepEqual(effort(id, "xhigh"), high, id);
      assert.deepEqual(effort(id, "low"), { output_config: { effort: "low" } }, id);
    }
    for (const id of [
      "claude-haiku-4-5",
      "claude-haiku-4-5-20251001",
      "claude-sonnet-4-5",
      "claude-opus-4-1-20250805",
      "claude-sonnet-4-20250514",
      "claude-3-5-sonnet-20241022",
    ]) {
      assert.equal(effort(id, "high"), undefined, id);
    }
  });

  it("applies the same limits to Claude on Bedrock and skips other vendors", () => {
    assert.equal(params("bedrock", "global.anthropic.claude-haiku-4-5", "high"), undefined);
    assert.equal(params("bedrock", "amazon.nova-pro-v1:0", "high"), undefined);
  });

  // Asserted here rather than on the wire: @google/genai is installed under the
  // app workspace, where a root-level test cannot resolve it.
  it("adapts to the Gemini version", () => {
    const level = (value: string) => ({ thinkingConfig: { thinkingLevel: value } });
    assert.deepEqual(params("google", "gemini-3.6-flash", "xhigh"), level("HIGH"));
    assert.deepEqual(params("google", "gemini-3.6-flash", "low"), level("LOW"));
    assert.equal(params("google", "gemini-3.6-flash"), undefined);
    assert.deepEqual(params("google", "gemini-4-neon", "xhigh"), level("XHIGH"));
    assert.deepEqual(params("google", "gemini-helium", "xhigh"), level("XHIGH"));
    for (const id of ["gemini-4-carbon", "gemini-4-argon", "gemini-flash-latest"]) {
      assert.deepEqual(params("google", id, "xhigh"), level("HIGH"), id);
      assert.deepEqual(params("google", id, "medium"), level("MEDIUM"), id);
    }
    assert.equal(params("google", "gemini-2.5-pro", "high"), undefined);
  });

  it("never applies to WebGPU models", () => {
    assert.equal(params("webgpu", "any", "high"), undefined);
  });
});

describe("reasoning effort in a saved profile", () => {
  it("survives normalization, and an unknown level is dropped", () => {
    const load = (reasoningEffort: unknown) =>
      normalizeDesktopSettings({
        aiProfiles: [{ ...profile("openai", "gpt-5.6"), reasoningEffort } as AssistantProfile],
      }).aiProfiles[0];
    assert.equal(load("high").reasoningEffort, "high");
    assert.equal("reasoningEffort" in load("extreme"), false);
    assert.equal("reasoningEffort" in load(undefined), false);
  });

  it("counts as a different selection, so the agent is rebuilt", () => {
    assert.notEqual(
      assistantSelectionKey(profile("openai", "gpt-5.6")),
      assistantSelectionKey(profile("openai", "gpt-5.6", "high")),
    );
  });

  it("merges an edit onto a profile another window changed", () => {
    const prev = profile("openai", "gpt-5.6", "low");
    const base = { ...prev, name: "Renamed elsewhere" };
    const raised = mergeEditedAiProfile(base, prev, { ...prev, reasoningEffort: "high" });
    assert.equal(raised.reasoningEffort, "high");
    assert.equal(raised.name, "Renamed elsewhere");
    const cleared = mergeEditedAiProfile(base, prev, { ...prev, reasoningEffort: undefined });
    assert.equal(cleared.reasoningEffort, undefined);
    assert.equal(mergeEditedAiProfile(base, prev, prev).reasoningEffort, "low");
  });
});
