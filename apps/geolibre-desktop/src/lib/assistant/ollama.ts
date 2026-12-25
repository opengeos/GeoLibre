import { classifyFetchFailure } from "../fetch-error";

interface OllamaTagsResponse {
  models?: unknown;
}

interface OllamaPsResponse {
  models?: unknown;
}

/**
 * The discovery budget. Uses `AbortSignal.timeout` rather than a manual
 * `AbortController` + `setTimeout` so the rejection is a `TimeoutError` that
 * `classifyFetchFailure` can tell apart from a plain abort, and so the deadline
 * stays armed while the response body is read.
 */
const DISCOVERY_TIMEOUT_MS = 10_000;

/** Short budget for the diagnostic `/api/ps` lookup so it never stalls chat. */
export const OLLAMA_PS_TIMEOUT_MS = 3_000;

/** Minimum `OLLAMA_CONTEXT_LENGTH` suggested when GeoLibre's prompt overflows. */
const MIN_RECOMMENDED_CONTEXT_LENGTH = 16_384;

/**
 * Where Ollama listens out of the box. Prefilled into a new profile's base-URL
 * field — the field is required, so leaving it blank reads as "incomplete" even
 * on the default install where discovery would have worked untouched.
 */
export const DEFAULT_OLLAMA_BASE_URL = "http://localhost:11434";

/**
 * Normalize an Ollama host or `/v1` base URL to the server root URL used by
 * native endpoints (`/api/tags`, `/api/ps`).
 */
export function normalizeOllamaRootUrl(baseUrl: string): string {
  let normalized = baseUrl.trim() || DEFAULT_OLLAMA_BASE_URL;
  if (!/^https?:\/\//i.test(normalized)) normalized = `http://${normalized}`;
  return normalized.replace(/\/+$/, "").replace(/\/v1$/i, "");
}

/**
 * Whether an Ollama/OpenAI client error ultimately came from the browser's
 * network layer. The OpenAI SDK wraps `fetch` failures in an API connection
 * error, so inspect the `cause` chain instead of classifying only the wrapper.
 */
export function isOllamaNetworkFailure(error: unknown): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current != null && !seen.has(current)) {
    seen.add(current);
    if (classifyFetchFailure(current).kind === "network") return true;
    current =
      typeof current === "object" && "cause" in current
        ? (current as { cause?: unknown }).cause
        : null;
  }
  return false;
}

/** Append the exact origin as a language-neutral example for OLLAMA_ORIGINS. */
export function withOllamaOriginHint(message: string, origin?: string): string {
  const allowedOrigin = origin ?? globalThis.location?.origin;
  return allowedOrigin ? `${message} (OLLAMA_ORIGINS=${allowedOrigin})` : message;
}

/**
 * Fetch the model ids installed in an Ollama server. `signal`, when given, is
 * combined with the discovery budget so a caller that discards the result (a
 * provider change, a profile switch) can abort the request instead of leaving
 * it running to the deadline.
 */
export async function discoverOllamaModels(
  baseUrl: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const normalized = normalizeOllamaRootUrl(baseUrl);
  const budget = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
  // AbortSignal.any shipped in Chrome 116 / Firefox 124 / Safari 17.4 — later
  // than the WebViews `crypto-random-uuid-polyfill` exists for. On an older
  // engine fall back to the budget alone (mirroring `offline-tiles.ts`), so the
  // request still times out rather than throwing before it is even made.
  const combine = signal && typeof AbortSignal.any === "function";
  const response = await fetch(`${normalized}/api/tags`, {
    signal: combine ? AbortSignal.any([signal, budget]) : budget,
  });
  if (!response.ok) throw new Error(`Ollama returned HTTP ${response.status}`);
  // `Response.json()` resolves to `null` for a literal `null` body, so the
  // payload is coalesced before `models` is read.
  const payload = ((await response.json()) ?? {}) as OllamaTagsResponse;
  const entries = Array.isArray(payload.models) ? payload.models : [];
  return [
    ...new Set(
      entries
        .map((entry) => {
          // A malformed response can hold a null or non-object element; read it
          // defensively so one bad entry does not reject the whole discovery.
          const record = (entry ?? {}) as { name?: unknown; model?: unknown };
          const name = typeof record.name === "string" ? record.name.trim() : "";
          return name || (typeof record.model === "string" ? record.model.trim() : "");
        })
        .filter(Boolean),
    ),
  ].sort((a, b) => a.localeCompare(b));
}

/**
 * Whether two Ollama model ids name the same model. Ollama treats an untagged
 * name as its `:latest` tag, so `llama3.2` matches `llama3.2:latest`. A colon
 * before a `/` (such as a registry port) is kept out of tag detection.
 */
export function sameOllamaModelId(a: string, b: string): boolean {
  const left = a.trim();
  const right = b.trim();
  if (!left || !right) return false;
  const withTag = (name: string) => (/:[^/]*$/.test(name) ? name : `${name}:latest`);
  return withTag(left) === withTag(right);
}

/**
 * Whether Ollama would serve `modelId` from the `installed` list. Ollama reads
 * an untagged name as its `:latest` tag, so `llama3.2` matches an installed
 * `llama3.2:latest` (and the reverse).
 */
export function isInstalledOllamaModel(modelId: string, installed: readonly string[]): boolean {
  return installed.some((name) => sameOllamaModelId(name, modelId));
}

/** Result of probing Ollama's `/api/ps` endpoint for a model's running context. */
export interface OllamaContextProbeResult {
  /** True when `/api/ps` responded with HTTP 2xx and a parseable payload. */
  ok: boolean;
  /** Loaded context length in tokens, or `null` when unloaded or unavailable. */
  contextLength: number | null;
}

/**
 * Probe Ollama's `/api/ps` endpoint for `modelId`'s running context length.
 * Distinguishes a healthy server where the model is not yet loaded (`ok: true`,
 * `contextLength: null`) from a failed or timed-out lookup (`ok: false`).
 */
export async function probeOllamaRunningContextLength(
  baseUrl: string,
  modelId: string,
  signal?: AbortSignal,
  timeoutMs: number = OLLAMA_PS_TIMEOUT_MS,
): Promise<OllamaContextProbeResult> {
  if (!modelId.trim() || signal?.aborted || timeoutMs <= 0) {
    return { ok: false, contextLength: null };
  }
  const normalized = normalizeOllamaRootUrl(baseUrl);
  // Combine the caller's signal and the diagnostic deadline via a dedicated
  // controller so both work even on older WebViews without AbortSignal.timeout
  // or AbortSignal.any.
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onCallerAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
  }, timeoutMs);

  try {
    const response = await fetch(`${normalized}/api/ps`, { signal: controller.signal });
    if (!response.ok) return { ok: false, contextLength: null };
    const payload = ((await response.json()) ?? {}) as OllamaPsResponse;
    const entries = Array.isArray(payload.models) ? payload.models : [];
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as { name?: unknown; model?: unknown; context_length?: unknown };
      const candidates = [record.name, record.model].filter(
        (value): value is string => typeof value === "string" && value.trim().length > 0,
      );
      if (!candidates.some((candidate) => sameOllamaModelId(candidate, modelId))) continue;
      if (
        typeof record.context_length === "number" &&
        Number.isFinite(record.context_length) &&
        record.context_length > 0
      ) {
        return { ok: true, contextLength: Math.floor(record.context_length) };
      }
    }
    return { ok: true, contextLength: null };
  } catch {
    return { ok: false, contextLength: null };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onCallerAbort);
  }
}

/**
 * Read the running context length (in tokens) for `modelId` from Ollama's
 * `/api/ps` endpoint. Returns `null` when the model is not currently loaded,
 * the server omits `context_length`, or the diagnostic request fails.
 */
export async function fetchOllamaRunningContextLength(
  baseUrl: string,
  modelId: string,
  signal?: AbortSignal,
): Promise<number | null> {
  const result = await probeOllamaRunningContextLength(baseUrl, modelId, signal);
  return result.contextLength;
}

/** Tool spec fields serialized into the OpenAI Chat Completions request. */
export interface OllamaToolSpecLike {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

/** Inputs used to approximate how many prompt tokens a chat request will take. */
export interface OllamaPromptEstimateInput {
  systemPrompt: string;
  toolSpecs: readonly OllamaToolSpecLike[];
  messages: readonly unknown[];
  nextUserMessage: string;
}

const CJK_SCRIPT_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC]/gu;

function estimateStringTokens(text: string, charsPerToken: number): number {
  if (!text) return 0;
  let cjkTokens = 0;
  let cjkCodeUnits = 0;
  for (const match of text.matchAll(CJK_SCRIPT_RE)) {
    cjkTokens += 1;
    cjkCodeUnits += match[0].length;
  }
  return cjkTokens + (text.length - cjkCodeUnits) / charsPerToken;
}

function safeJsonString(value: unknown): string {
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

function estimateMessageTokens(message: unknown): number {
  if (!message || typeof message !== "object") return 0;
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return estimateStringTokens(content, 4);
  if (!Array.isArray(content)) return 0;
  let tokens = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const record = block as {
      type?: unknown;
      text?: unknown;
      name?: unknown;
      input?: unknown;
      json?: unknown;
      content?: unknown;
    };
    if (typeof record.text === "string") {
      tokens += estimateStringTokens(record.text, 4);
    } else if (record.type === "toolUseBlock") {
      if (typeof record.name === "string") tokens += estimateStringTokens(record.name, 4);
      tokens += estimateStringTokens(safeJsonString(record.input), 3);
    } else if (record.type === "toolResultBlock" && Array.isArray(record.content)) {
      for (const item of record.content) {
        if (!item || typeof item !== "object") continue;
        const inner = item as { text?: unknown; json?: unknown };
        if (typeof inner.text === "string") tokens += estimateStringTokens(inner.text, 4);
        else if (inner.json !== undefined) {
          tokens += estimateStringTokens(safeJsonString(inner.json), 3);
        }
      }
    } else if (record.json !== undefined) {
      tokens += estimateStringTokens(safeJsonString(record.json), 3);
    }
  }
  return tokens;
}

/**
 * Estimate the token count of an assistant prompt sent to Ollama's `/v1`
 * Chat Completions endpoint. Latin prose averages ~4 characters per token,
 * punctuation-dense JSON tool schemas tokenize closer to ~3 characters per
 * token, and CJK, kana, and Hangul characters tokenize near ~1 token each.
 */
export function estimateOllamaPromptTokens({
  systemPrompt,
  toolSpecs,
  messages,
  nextUserMessage,
}: OllamaPromptEstimateInput): number {
  let tokens = estimateStringTokens(systemPrompt, 4) + estimateStringTokens(nextUserMessage, 4);
  for (const message of messages) {
    tokens += estimateMessageTokens(message);
  }
  for (const spec of toolSpecs) {
    tokens += estimateStringTokens(
      safeJsonString({
        type: "function",
        function: {
          name: spec.name,
          description: spec.description,
          parameters: spec.inputSchema,
        },
      }),
      3,
    );
  }
  return Math.ceil(tokens);
}

/**
 * Suggest a power-of-two `OLLAMA_CONTEXT_LENGTH` value (at least 16384) that
 * fits `estimatedTokens` with headroom for the reply and follow-up turns.
 */
export function recommendedOllamaContextLength(estimatedTokens: number): number {
  const target = Math.max(MIN_RECOMMENDED_CONTEXT_LENGTH, Math.ceil(estimatedTokens * 1.25));
  let size = MIN_RECOMMENDED_CONTEXT_LENGTH;
  while (size < target) {
    size *= 2;
  }
  return size;
}

/**
 * The model a profile should use after discovery returns `installed`.
 *
 * A blank box runs `fallback`, so it stays blank while the server has that
 * model, and is filled with the first installed model otherwise. A built-in
 * preset (a guess at what might be pulled) that the server does not have is
 * swapped the same way. A model the user typed is kept even when discovery
 * does not list it: replacing it would silently discard their choice.
 *
 * @param current The profile's current model id.
 * @param installed The model ids the Ollama server reported.
 * @param presets The provider's built-in preset ids.
 * @param fallback The model a blank box runs.
 * @returns The model id to keep or switch to.
 */
export function reconcileOllamaModel(
  current: string,
  installed: readonly string[],
  presets: readonly string[],
  fallback: string,
): string {
  if (!installed.length) return current;
  const id = current.trim();
  if (!id) return isInstalledOllamaModel(fallback, installed) ? current : installed[0];
  if (isInstalledOllamaModel(id, installed)) return current;
  return presets.includes(id) ? installed[0] : current;
}
