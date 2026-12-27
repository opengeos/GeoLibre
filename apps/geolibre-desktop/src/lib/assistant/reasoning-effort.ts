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

/** Lower Extra high to High, for models whose levels stop there. */
function upToHigh(effort: ReasoningEffort): ReasoningEffort {
  return effort === "xhigh" ? "high" : effort;
}

/**
 * The effort to send to a Claude model, or undefined to send none. Effort
 * arrived with Opus 4.5 (not Sonnet or Haiku 4.5) and `xhigh` with 4.7; Mythos
 * Preview lacks `xhigh` too. Ids that carry no version (or a newer family name)
 * are passed through.
 *
 * @see https://platform.claude.com/docs/en/build-with-claude/effort
 */
function claudeEffort(modelId: string, effort: ReasoningEffort): ReasoningEffort | undefined {
  if (/claude-(?:v?[123](?!\d)|instant)/.test(modelId)) return undefined;
  if (modelId.includes("claude-mythos-preview")) return upToHigh(effort);
  // The minor version is one or two digits; a longer run is a release date.
  const match = /claude-(opus|sonnet|haiku)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(modelId);
  if (!match || Number(match[2]) > 4) return effort;
  const minor = Number(match[3] ?? 0);
  const firstMinor = match[1] === "opus" ? 5 : 6;
  if (Number(match[2]) < 4 || minor < firstMinor) return undefined;
  return minor < 7 ? upToHigh(effort) : effort;
}

/**
 * The effort to send to a Gemini model, or undefined to send none.
 * `generateContent` rejects a level for models before Gemini 3. Gemini 3.x and
 * Gemini 4 Carbon (which also serves the retired Argon id) stop at `high`, and
 * so may whatever model a `-latest` alias points to.
 *
 * @see https://ai.google.dev/gemini-api/docs/thinking#thinking-levels
 */
function geminiEffort(modelId: string, effort: ReasoningEffort): ReasoningEffort | undefined {
  if (/gemini-[12](?!\d)|gemma/.test(modelId)) return undefined;
  return /gemini-3(?!\d)|gemini-4-(?:carbon|argon)|-latest$/.test(modelId)
    ? upToHigh(effort)
    : effort;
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
