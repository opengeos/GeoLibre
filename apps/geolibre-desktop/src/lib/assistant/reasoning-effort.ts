import type { AssistantProviderConfig, AssistantProviderId } from "./provider";

/**
 * Reasoning effort levels a profile can pin, lowest first. A profile without
 * one sends no effort at all, so the model's own default applies.
 */
export const REASONING_EFFORTS = ["low", "medium", "high", "xhigh"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/** Validate a stored or form value; anything unknown means "model default". */
export function parseReasoningEffort(value: unknown): ReasoningEffort | undefined {
  return REASONING_EFFORTS.find((effort) => effort === value);
}

/** The in-browser WebGPU models have no effort control. */
export function supportsReasoningEffort(provider: AssistantProviderId): boolean {
  return provider !== "webgpu";
}

/**
 * The effort to send to a Claude model, or undefined to send none. Claude
 * models before 4.6 are treated as having no effort control, and `xhigh`
 * arrived with 4.7. Ids that carry no version (or a newer family name) are
 * passed through.
 */
function claudeEffort(modelId: string, effort: ReasoningEffort): ReasoningEffort | undefined {
  if (/claude-(?:v?[123](?!\d)|instant)/.test(modelId)) return undefined;
  // The minor version is one or two digits; a longer run is a release date.
  const match = /claude-(?:opus|sonnet|haiku)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(modelId);
  if (!match || Number(match[1]) > 4) return effort;
  const minor = Number(match[2] ?? 0);
  if (Number(match[1]) < 4 || minor < 6) return undefined;
  return minor < 7 && effort === "xhigh" ? "high" : effort;
}

/**
 * The effort to send to a Gemini model, or undefined to send none. Gemini 2.x
 * takes a token budget instead of a level, and Gemini 3.x stops at `high`.
 */
function geminiEffort(modelId: string, effort: ReasoningEffort): ReasoningEffort | undefined {
  if (/gemini-[12](?!\d)|gemma/.test(modelId)) return undefined;
  return /gemini-3(?!\d)/.test(modelId) && effort === "xhigh" ? "high" : effort;
}

/**
 * Translate a config's reasoning effort into the extra request fields its
 * provider's API expects.
 *
 * @param config A resolved provider selection.
 * @returns The request fields, or undefined to leave the request as it is
 *   (no effort chosen, or the model is known not to accept one).
 */
export function reasoningEffortParams(
  config: AssistantProviderConfig,
): Record<string, unknown> | undefined {
  const { provider, modelId, reasoningEffort: effort } = config;
  if (!effort) return undefined;
  switch (provider) {
    case "google": {
      const level = geminiEffort(modelId, effort);
      return level && { thinkingConfig: { thinkingLevel: level.toUpperCase() } };
    }
    case "bedrock":
      // Bedrock's extra fields are model-specific; only Claude's are known here.
      if (!modelId.includes("claude")) return undefined;
    // falls through
    case "anthropic": {
      const level = claudeEffort(modelId, effort);
      return level && { output_config: { effort: level } };
    }
    // The Responses API and OpenRouter nest the level.
    case "openai":
    case "chatgpt":
    case "openrouter":
      return { reasoning: { effort } };
    case "vercel":
    case "trustedrouter":
    case "ollama":
    case "custom":
      return { reasoning_effort: effort };
    case "webgpu":
      return undefined;
  }
}
