/**
 * Zero-key in-browser WebGPU AI provider tier for GeoLibre's AI Assistant.
 *
 * Detects WebGPU adapter capabilities (`navigator.gpu`), recommends quantized
 * local tool-calling models that fit the device's GPU buffer limits, and wraps
 * an opt-in browser-local WebGPU inference engine (such as `@mlc-ai/web-llm`)
 * behind a Strands-compatible Model interface with `<tool_call>` JSON parsing
 * and zero API keys required.
 */

import type { Model } from "@strands-agents/sdk";

export interface WebGpuModelPreset {
  id: string;
  label: string;
  /** Approximate download size in MiB for the quantized weights. */
  approxSizeMb: number;
  /** Minimum GPU `maxBufferSize` in bytes recommended for smooth inference. */
  minBufferBytes: number;
  supportsToolCalling: boolean;
}

/** Curated local small tool-calling models runnable in-browser over WebGPU. */
export const WEBGPU_LOCAL_MODELS: readonly WebGpuModelPreset[] = [
  {
    id: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC",
    label: "Qwen 2.5 1.5B Instruct (WebGPU q4f16)",
    approxSizeMb: 1100,
    minBufferBytes: 1024 * 1024 * 1024,
    supportsToolCalling: true,
  },
  {
    id: "Llama-3.2-1B-Instruct-q4f16_1-MLC",
    label: "Llama 3.2 1B Instruct (WebGPU q4f16)",
    approxSizeMb: 880,
    minBufferBytes: 768 * 1024 * 1024,
    supportsToolCalling: true,
  },
  {
    id: "SmolLM2-1.7B-Instruct-q4f16_1-MLC",
    label: "SmolLM2 1.7B Instruct (WebGPU q4f16)",
    approxSizeMb: 1200,
    minBufferBytes: 1024 * 1024 * 1024,
    supportsToolCalling: true,
  },
  {
    id: "Phi-3.5-mini-instruct-q4f16_1-MLC",
    label: "Phi-3.5 Mini Instruct (WebGPU q4f16)",
    approxSizeMb: 2300,
    minBufferBytes: 2048 * 1024 * 1024,
    supportsToolCalling: true,
  },
] as const;

export interface WebGpuCapabilityReport {
  available: boolean;
  reason?: string;
  shaderF16: boolean;
  maxBufferSize: number;
  recommendedModelId: string | null;
}

interface NavigatorWithGpu {
  gpu?: {
    requestAdapter: () => Promise<{
      features?: { has?: (feature: string) => boolean };
      limits?: { maxBufferSize?: number };
    } | null>;
  };
}

/**
 * Probe browser WebGPU availability and recommend the highest-capability local
 * tool-calling model that fits the adapter's buffer budget.
 */
export async function detectWebGpuCapabilities(
  nav: NavigatorWithGpu | undefined = typeof navigator !== "undefined"
    ? (navigator as unknown as NavigatorWithGpu)
    : undefined,
): Promise<WebGpuCapabilityReport> {
  if (!nav?.gpu || typeof nav.gpu.requestAdapter !== "function") {
    return {
      available: false,
      reason: "WebGPU (navigator.gpu) is not available in this browser or context.",
      shaderF16: false,
      maxBufferSize: 0,
      recommendedModelId: null,
    };
  }

  try {
    const adapter = await nav.gpu.requestAdapter();
    if (!adapter) {
      return {
        available: false,
        reason: "No compatible WebGPU graphics adapter was found.",
        shaderF16: false,
        maxBufferSize: 0,
        recommendedModelId: null,
      };
    }
    const shaderF16 = Boolean(adapter.features?.has?.("shader-f16"));
    const maxBufferSize =
      typeof adapter.limits?.maxBufferSize === "number"
        ? adapter.limits.maxBufferSize
        : 256 * 1024 * 1024;
    const fitting = [...WEBGPU_LOCAL_MODELS]
      .sort((a, b) => b.minBufferBytes - a.minBufferBytes)
      .find((m) => maxBufferSize >= m.minBufferBytes);
    const recommendedModelId = fitting?.id ?? null;
    return {
      available: true,
      shaderF16,
      maxBufferSize,
      recommendedModelId,
    };
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : "Failed to initialize WebGPU adapter.",
      shaderF16: false,
      maxBufferSize: 0,
      recommendedModelId: null,
    };
  }
}

export interface ParsedLocalToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

/**
 * Extract structured `<tool_call>{...}</tool_call>` invocations emitted by small
 * local instruction-tuned models (Qwen2.5, Llama-3.2, SmolLM2) along with any
 * surrounding assistant prose.
 */
export function parseLocalToolCalls(rawText: string): {
  text: string;
  toolCalls: ParsedLocalToolCall[];
} {
  const toolCalls: ParsedLocalToolCall[] = [];
  const remaining = rawText
    .replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi, (_match, inner: string) => {
      try {
        const parsed = JSON.parse(inner) as { name?: unknown; arguments?: unknown };
        if (typeof parsed.name === "string" && parsed.name.trim()) {
          const args =
            parsed.arguments &&
            typeof parsed.arguments === "object" &&
            !Array.isArray(parsed.arguments)
              ? (parsed.arguments as Record<string, unknown>)
              : {};
          toolCalls.push({ name: parsed.name.trim(), arguments: args });
          return "";
        }
      } catch {
        // Leave malformed tool_call text untouched so the user sees it.
      }
      return _match;
    })
    .trim();

  return { text: remaining, toolCalls };
}

/** Minimal chat completion engine interface satisfied by `@mlc-ai/web-llm` and test doubles. */
export interface WebGpuChatEngine {
  chat: {
    completions: {
      create: (request: {
        messages: Array<{ role: string; content: string }>;
        temperature?: number;
        max_tokens?: number;
      }) => Promise<{
        choices?: Array<{ message?: { content?: string | null } }>;
      }>;
    };
  };
}

export type WebGpuEngineLoader = (
  modelId: string,
  onProgress?: (report: { progress: number; text: string }) => void,
) => Promise<WebGpuChatEngine>;

let customWebGpuEngineLoader: WebGpuEngineLoader | null = null;
let nextWebGpuToolUseSeq = 0;

/** Register a custom WebGPU engine loader (for tests or bundled WebLLM runtimes). */
export function setWebGpuEngineLoader(loader: WebGpuEngineLoader | null): void {
  customWebGpuEngineLoader = loader;
}

async function defaultWebGpuEngineLoader(
  modelId: string,
  onProgress?: (report: { progress: number; text: string }) => void,
): Promise<WebGpuChatEngine> {
  if (customWebGpuEngineLoader) {
    return customWebGpuEngineLoader(modelId, onProgress);
  }
  const caps = await detectWebGpuCapabilities();
  if (!caps.available) {
    throw new Error(caps.reason ?? "WebGPU is not available on this device.");
  }
  // Dynamically look up a host-injected or pre-bundled WebLLM runtime without
  // hard-coupling the core web bundle to a multi-MB optional package.
  const globalWebLlm = (
    globalThis as { __GEOLIBRE_WEBLLM__?: { CreateMLCEngine?: WebGpuEngineLoader } }
  ).__GEOLIBRE_WEBLLM__;
  if (globalWebLlm?.CreateMLCEngine) {
    return globalWebLlm.CreateMLCEngine(modelId, onProgress);
  }
  throw new Error(
    `Local WebGPU model "${modelId}" requires an enabled WebLLM runtime in this browser session.`,
  );
}

interface StrandsMessageLike {
  role: string;
  content?: Array<{
    text?: string;
    type?: string;
    name?: string;
    toolUseId?: string;
    input?: unknown;
    toolUse?: { name?: string; toolUseId?: string; input?: unknown };
    toolResult?: {
      toolUseId?: string;
      status?: string;
      content?: Array<{ text?: string; json?: unknown }>;
    };
    content?: Array<{ text?: string; json?: unknown }>;
  }>;
}

function serializeStrandsContentBlock(
  block: NonNullable<StrandsMessageLike["content"]>[number],
): string {
  if (typeof block.text === "string" && block.text.length > 0) {
    return block.text;
  }
  const toolUse =
    block.toolUse ?? (block.type === "toolUseBlock" || block.name ? block : undefined);
  if (toolUse && typeof toolUse.name === "string") {
    return `<tool_call>${JSON.stringify({
      name: toolUse.name,
      arguments: toolUse.input ?? {},
    })}</tool_call>`;
  }
  const toolResult =
    block.toolResult ?? (block.type === "toolResultBlock" || block.content ? block : undefined);
  if (toolResult && Array.isArray(toolResult.content)) {
    const parts = toolResult.content
      .map((item) => {
        if (typeof item.text === "string") return item.text;
        if (item.json !== undefined) return JSON.stringify(item.json);
        return "";
      })
      .filter(Boolean);
    if (parts.length > 0) {
      const id = toolResult.toolUseId ? ` (${toolResult.toolUseId})` : "";
      return `[Tool result${id}]: ${parts.join("\n")}`;
    }
  }
  return "";
}

interface StrandsToolSpecLike {
  name: string;
  description?: string;
}

function formatToolSystemPrompt(
  baseSystemPrompt: string | undefined,
  toolSpecs: readonly StrandsToolSpecLike[] | undefined,
): string {
  const parts: string[] = [];
  if (baseSystemPrompt) parts.push(baseSystemPrompt);
  if (toolSpecs && toolSpecs.length > 0) {
    const list = toolSpecs.map((t) => `- ${t.name}: ${t.description ?? ""}`).join("\n");
    parts.push(
      `To call a tool, emit <tool_call>{"name":"<tool_name>","arguments":{...}}</tool_call>.\nAvailable tools:\n${list}`,
    );
  }
  return parts.join("\n\n");
}

/**
 * Create a Strands-compatible local WebGPU {@link Model} that runs in-browser
 * without any API key and supports structured tool calling.
 */
export function createWebGpuLocalModel(options: {
  modelId: string;
  engineLoader?: WebGpuEngineLoader;
  onProgress?: (report: { progress: number; text: string }) => void;
}): Model {
  let config = { modelId: options.modelId };
  let enginePromise: Promise<WebGpuChatEngine> | null = null;
  const loadEngine = options.engineLoader ?? defaultWebGpuEngineLoader;

  const getEngine = () => {
    if (!enginePromise) {
      enginePromise = loadEngine(config.modelId, options.onProgress).catch((err) => {
        enginePromise = null;
        throw err;
      });
    }
    return enginePromise;
  };

  const modelImpl = {
    getConfig: () => config,
    updateConfig: (next: { modelId?: string }) => {
      if (next.modelId && next.modelId !== config.modelId) {
        config = { ...config, modelId: next.modelId };
        enginePromise = null;
      }
    },
    async *stream(
      messages: readonly StrandsMessageLike[],
      streamOptions?: { systemPrompt?: string; toolSpecs?: readonly StrandsToolSpecLike[] },
    ) {
      const engine = await getEngine();
      const chatMessages: Array<{ role: string; content: string }> = [];
      const systemText = formatToolSystemPrompt(
        typeof streamOptions?.systemPrompt === "string" ? streamOptions.systemPrompt : undefined,
        streamOptions?.toolSpecs,
      );
      if (systemText) chatMessages.push({ role: "system", content: systemText });

      for (const msg of messages) {
        const text = (msg.content ?? [])
          .map((block) => serializeStrandsContentBlock(block))
          .filter(Boolean)
          .join("\n");
        if (text) chatMessages.push({ role: msg.role, content: text });
      }

      const completion = await engine.chat.completions.create({
        messages: chatMessages,
        temperature: 0.1,
      });
      const rawContent = completion.choices?.[0]?.message?.content ?? "";
      const parsed = parseLocalToolCalls(rawContent);

      yield { type: "modelMessageStartEvent", role: "assistant" };

      if (parsed.text) {
        yield { type: "modelContentBlockStartEvent" };
        yield {
          type: "modelContentBlockDeltaEvent",
          delta: { type: "textDelta", text: parsed.text },
        };
        yield { type: "modelContentBlockStopEvent" };
      }

      for (let i = 0; i < parsed.toolCalls.length; i++) {
        const call = parsed.toolCalls[i];
        const toolUseId = `webgpu-tool-${++nextWebGpuToolUseSeq}`;
        yield {
          type: "modelContentBlockStartEvent",
          start: { type: "toolUseStart", name: call.name, toolUseId },
        };
        yield {
          type: "modelContentBlockDeltaEvent",
          delta: { type: "toolUseInputDelta", input: JSON.stringify(call.arguments) },
        };
        yield { type: "modelContentBlockStopEvent" };
      }

      yield {
        type: "modelMessageStopEvent",
        stopReason: parsed.toolCalls.length > 0 ? "toolUse" : "endTurn",
      };
    },
  };

  return modelImpl as unknown as Model;
}
