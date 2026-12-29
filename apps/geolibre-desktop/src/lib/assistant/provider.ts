import type { JSONValue, Model } from "@strands-agents/sdk";
import { getDeploymentPolicy, readDeploymentEnv } from "../deployment-env";
import { applyAiProviderPolicy, registerAssistantAvailabilityProbe } from "../ai-provider-policy";
import { isChatGptReady } from "./chatgpt";
import { reasoningEffortParams, type ReasoningEffort } from "./reasoning-effort";
import { WEBGPU_LOCAL_MODELS } from "./webgpu-local";

/**
 * Supported LLM providers for the natural-language assistant. The boundary is
 * kept deliberately small and provider-pluggable: each provider maps to a
 * Strands model class that is dynamically imported so only the selected
 * provider's SDK is pulled into the bundle. `openrouter`, `vercel`,
 * `trustedrouter`, `ollama`, and `custom` reuse the OpenAI-compatible client
 * against a base URL. `chatgpt` uses the Responses API through the desktop
 * app's Sign in with ChatGPT (`chatgpt.ts`) instead of a key.
 */
export type AssistantProviderId =
  | "google"
  | "anthropic"
  | "openai"
  | "chatgpt"
  | "openrouter"
  | "vercel"
  | "trustedrouter"
  | "ollama"
  | "webgpu"
  | "bedrock"
  | "custom";

/**
 * All provider ids, in auto-selection preference order. `chatgpt` and `webgpu`
 * are listed for the settings but never auto-selected: they are used only when
 * a profile (or `GEOLIBRE_ASSISTANT_PROVIDER`) explicitly chooses them.
 */
export const ASSISTANT_PROVIDER_IDS: readonly AssistantProviderId[] = [
  "google",
  "anthropic",
  "openai",
  "chatgpt",
  "openrouter",
  "vercel",
  "trustedrouter",
  "ollama",
  "webgpu",
  "bedrock",
  "custom",
];

/** AWS credentials for the Bedrock provider. */
export interface BedrockCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/**
 * A named, saved profile that bundles a provider, model, and credential values
 * together so users can define multiple LLM configurations and switch between
 * them. Profiles are stored in DesktopSettings (secret fields in the OS
 * credential store on desktop, localStorage on the web), never in the
 * shared project file.
 */
export interface AssistantProfile {
  /** Stable unique identifier (UUID v4). */
  id: string;
  /** User-given label, e.g. "Work Gemini" or "Local Ollama". */
  name: string;
  /** The LLM provider for this profile. */
  provider: AssistantProviderId;
  /** The model id to use (e.g. "gemini-3.5-flash"). */
  modelId: string;
  /** Reasoning effort to request; absent means the model's own default. */
  reasoningEffort?: ReasoningEffort;
  /**
   * Credential values keyed by env-var name, matching {@link PROVIDER_FIELDS}.
   * E.g. for google: `{ GEMINI_API_KEY: "AIza..." }`
   *      for ollama: `{ OLLAMA_BASE_URL: "http://localhost:11434" }`
   */
  fieldValues: Record<string, string>;
  /**
   * Non-secret list of secret field envKeys stored in the OS keychain for this
   * profile when serialized to localStorage. Lets other open desktop windows
   * tell an intentionally keyless custom profile apart from one whose optional
   * secret key is unavailable until restart.
   */
  configuredSecretKeys?: string[];
}

/** A fully resolved provider selection ready to build a model from. */
export interface AssistantProviderConfig {
  provider: AssistantProviderId;
  modelId: string;
  /** Reasoning effort to request; absent means the model's own default. */
  reasoningEffort?: ReasoningEffort;
  /** API key for key-based providers (a placeholder for ollama/custom). */
  apiKey?: string;
  /** OpenAI-compatible base URL (ollama, custom). */
  baseURL?: string;
  /** Suppress Bearer auth for same-origin proxies protected by browser auth. */
  suppressAuthorizationHeader?: boolean;
  /** AWS region (bedrock). */
  region?: string;
  /** AWS credentials (bedrock). */
  credentials?: BedrockCredentials;
}

/**
 * Environment-variable names that supply an API key for the key-based providers.
 * The first present, non-empty value wins. Read from the user's
 * Settings → Environment variables (never hard-coded).
 */
const PROVIDER_KEY_NAMES: Partial<Record<AssistantProviderId, readonly string[]>> = {
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  vercel: ["AI_GATEWAY_API_KEY"],
  trustedrouter: ["TRUSTEDROUTER_API_KEY"],
};

/**
 * The environment variables GeoLibre sources from the user's OS environment (via
 * the `read_env_vars` Tauri command) so API keys can live in the system/shell
 * environment instead of the saved project file (issue #1141).
 *
 * This is deliberately a **curated subset** of the names the assistant can read,
 * not every one. It is limited to variables whose presence is a strong signal of
 * intent to use that provider with GeoLibre: the hosted AI keys, the
 * GeoLibre/Ollama/OpenAI-compatible-specific names, and the web-search key.
 *
 * Generic cloud credentials that developers routinely have in their shell for
 * unrelated work are **excluded** so GeoLibre never silently adopts them — most
 * importantly `AWS_*` (which would otherwise auto-activate Amazon Bedrock and
 * bill the user's AWS account for LLM calls they never intended) and the ambient
 * `OLLAMA_HOST`. Those providers remain available by entering credentials in
 * Settings → Environment Variables. The Rust `read_env_vars` command enforces
 * the same allowlist server-side (the `assistant-os-env` test asserts the two
 * lists match); that test also guards the inclusions and the exclusions.
 */
export const OS_ENV_VAR_NAMES: readonly string[] = [
  // Provider / model selection overrides.
  "GEOLIBRE_ASSISTANT_PROVIDER",
  "GEOLIBRE_ASSISTANT_MODEL",
  // Google Gemini.
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENAI_API_KEY",
  // Anthropic.
  "ANTHROPIC_API_KEY",
  // OpenAI.
  "OPENAI_API_KEY",
  // OpenRouter.
  "OPENROUTER_API_KEY",
  "OPENROUTER_MODEL",
  // Vercel AI Gateway. `VERCEL_OIDC_TOKEN` is intentionally omitted — it is an
  // ambient Vercel deployment credential, not a key the user set for GeoLibre.
  "AI_GATEWAY_API_KEY",
  "AI_GATEWAY_MODEL",
  // TrustedRouter.
  "TRUSTEDROUTER_API_KEY",
  "TRUSTEDROUTER_MODEL",
  // Ollama (local). `OLLAMA_HOST` is intentionally omitted — it is the ambient
  // Ollama variable; `OLLAMA_BASE_URL` is GeoLibre's own documented setting.
  "OLLAMA_BASE_URL",
  "OLLAMA_MODEL",
  // Custom OpenAI-compatible endpoint.
  "OPENAI_COMPATIBLE_BASE_URL",
  "OPENAI_COMPATIBLE_API_KEY",
  "OPENAI_COMPATIBLE_MODEL",
  // Web-search tool (Tavily).
  "TAVILY_API_KEY",
  // TypeSafe fast path (assistant/fast-path.ts). Optional: without it the
  // assistant simply routes every request through the model as before.
  "JEV_API_KEY",
];

/**
 * Groups of {@link OS_ENV_VAR_NAMES} that are interchangeable aliases for one
 * credential. {@link firstValue} resolves aliases by *order*, not by source, so
 * without this a project value set under a different alias than the OS value
 * would not win — e.g. OS `GEMINI_API_KEY` would shadow a project `GOOGLE_API_KEY`
 * because it is checked first. {@link scopeOsEnvToProject} uses these groups so a
 * credential the project defines under any alias shadows every OS-sourced alias
 * of the same credential, keeping the "project always wins" precedence true.
 */
export const OS_ENV_ALIAS_GROUPS: readonly (readonly string[])[] = [
  ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_API_KEY"],
  // ollamaBaseUrl() resolves OLLAMA_BASE_URL then OLLAMA_HOST for one credential.
  ["OLLAMA_BASE_URL", "OLLAMA_HOST"],
];

/**
 * Drop OS-sourced variables that the project already provides. An exact-name
 * collision is left to the caller's spread order, but an alias collision (the
 * project set a *different* alias of the same credential) is resolved here by
 * removing the whole OS-sourced alias group — see {@link OS_ENV_ALIAS_GROUPS}.
 *
 * @param osEnv Variables read from the OS environment.
 * @param projectKeys The names the project's Environment variables define.
 * @returns `osEnv` without any variable the project already covers.
 */
export function scopeOsEnvToProject(
  osEnv: RuntimeEnv,
  projectKeys: ReadonlySet<string>,
): RuntimeEnv {
  const scoped: RuntimeEnv = {};
  for (const [key, value] of Object.entries(osEnv)) {
    const group = OS_ENV_ALIAS_GROUPS.find((names) => names.includes(key));
    const shadowed = group ? group.some((name) => projectKeys.has(name)) : projectKeys.has(key);
    if (!shadowed) scoped[key] = value;
  }
  return scoped;
}

/** The environment sources merged into the runtime env, from lowest to highest precedence. */
export interface RuntimeEnvSources {
  /** Variables read from the OS environment (desktop only). Lowest precedence. */
  osEnv: RuntimeEnv;
  /** Device-local AI provider credentials (Settings -> AI Providers). */
  aiEnv: Record<string, string>;
  /** Derived `VITE_GEOCODER_*` variables from the geocoding preference. */
  geocoderEnv: Record<string, string>;
  /** The device-local Cesium Ion token as `VITE_CESIUM_TOKEN`, or empty. */
  cesiumEnv: Record<string, string>;
  /** Device-local Mapbox token; explicit project entries still win. */
  mapboxEnv?: Record<string, string>;
  /** Device-local ArcGIS API key as `VITE_ARCGIS_API_KEY`; project entries still win. */
  arcgisEnv?: Record<string, string>;
  /** Device-local basemap provider credentials (e.g. Protomaps key saved in the Basemaps panel). */
  basemapEnv?: Record<string, string>;
  /** The project's explicit Environment variables. Highest precedence. */
  projectEnv: Record<string, string>;
}

/**
 * Merge the runtime environment sources into a single record, applying the
 * precedence the app relies on: an explicit project Environment variable wins,
 * then the device-local AI provider keys, and the OS environment only fills the
 * remaining gaps. {@link scopeOsEnvToProject} additionally drops OS aliases that
 * a project or device credential already covers under a different alias, so the
 * "explicit value always wins" guarantee holds across alias collisions too.
 *
 * Extracted from `useRuntimeEnvironmentVariables` so the precedence ordering can
 * be unit-tested directly (swapping two spreads here is an easy silent bug).
 */
export function mergeRuntimeEnv({
  osEnv,
  aiEnv,
  geocoderEnv,
  cesiumEnv,
  mapboxEnv,
  arcgisEnv,
  basemapEnv,
  projectEnv,
}: RuntimeEnvSources): RuntimeEnv {
  return {
    ...scopeOsEnvToProject(osEnv, new Set([...Object.keys(projectEnv), ...Object.keys(aiEnv)])),
    ...aiEnv,
    ...geocoderEnv,
    ...cesiumEnv,
    ...basemapEnv,
    ...mapboxEnv,
    ...arcgisEnv,
    ...projectEnv,
  };
}

/**
 * Selectable models per provider, recommended/newest first. The first entry is
 * the provider default. Users can pin any other id via `GEOLIBRE_ASSISTANT_MODEL`
 * (or the per-provider env var) or the model picker. For Google, Anthropic,
 * OpenAI, OpenRouter, Vercel AI Gateway, TrustedRouter, and Bedrock the picker replaces these with the provider's
 * live catalog once it loads (see `model-discovery.ts`), so the lists here are
 * only the default and the offline fallback. The hosted-model ids were
 * verified against the providers' docs as of 2026-07; the `ollama` list is
 * common examples (Ollama discovers the installed models separately). `custom` has no
 * preset — supply the model with `OPENAI_COMPATIBLE_MODEL`.
 */
export const PROVIDER_MODELS: Record<AssistantProviderId, readonly string[]> = {
  google: [
    "gemini-3.6-flash",
    "gemini-3.5-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.1-pro-preview",
  ],
  anthropic: ["claude-opus-5", "claude-fable-5", "claude-sonnet-5", "claude-haiku-4-5"],
  openai: ["gpt-5.6", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"],
  // OpenAI's example model; the signed-in plan's catalog replaces it once it
  // loads and says which models the account may use.
  chatgpt: ["gpt-6.1-sol"],
  openrouter: ["openai/gpt-5.6-luna"],
  vercel: ["openai/gpt-5.6-luna"],
  trustedrouter: ["trustedrouter/auto"],
  ollama: ["gemma4", "qwen3.6", "qwen3.5", "llama4", "gpt-oss"],
  webgpu: WEBGPU_LOCAL_MODELS.map((m) => m.id),
  bedrock: [
    "global.anthropic.claude-opus-5",
    "global.anthropic.claude-fable-5",
    "global.anthropic.claude-sonnet-5",
    "global.anthropic.claude-sonnet-4-6",
    "global.anthropic.claude-opus-4-8",
    "global.anthropic.claude-haiku-4-5",
  ],
  custom: [],
};

/** Default model per provider (empty for `custom`, which requires its own). */
const DEFAULT_MODEL: Record<AssistantProviderId, string> = {
  google: PROVIDER_MODELS.google[0],
  anthropic: PROVIDER_MODELS.anthropic[0],
  openai: PROVIDER_MODELS.openai[0],
  chatgpt: PROVIDER_MODELS.chatgpt[0],
  openrouter: PROVIDER_MODELS.openrouter[0],
  vercel: PROVIDER_MODELS.vercel[0],
  trustedrouter: PROVIDER_MODELS.trustedrouter[0],
  ollama: PROVIDER_MODELS.ollama[0],
  webgpu: PROVIDER_MODELS.webgpu[0],
  bedrock: PROVIDER_MODELS.bedrock[0],
  custom: "",
};

/** Human-readable provider labels for the UI. */
export const PROVIDER_LABELS: Record<AssistantProviderId, string> = {
  google: "Google Gemini",
  anthropic: "Anthropic",
  openai: "OpenAI",
  chatgpt: "ChatGPT (sign in)",
  openrouter: "OpenRouter",
  vercel: "Vercel AI Gateway",
  trustedrouter: "TrustedRouter",
  ollama: "Ollama (local)",
  webgpu: "WebGPU (in-browser local)",
  bedrock: "Amazon Bedrock",
  custom: "Custom (OpenAI-compatible)",
};

/**
 * Runtime environment map, populated from the user's Settings environment
 * variables by {@link ../../hooks/useRuntimeEnvironmentVariables}. Reading the
 * global keeps the assistant decoupled from React state and lets it pick up the
 * latest keys whenever a prompt is sent.
 */
export type RuntimeEnv = Record<string, string>;

function browserOrigin(): string | undefined {
  if (typeof window === "undefined") return undefined;
  const origin = window.location?.origin;
  return origin && origin !== "null" ? origin : undefined;
}

/**
 * Absolutize a configured proxy path against the page origin.
 *
 * A same-origin `/path` form is what a reverse proxy in front of the app
 * configures, and Tauri's native HTTP client cannot resolve a relative URL, so
 * it has to become absolute before it reaches either transport.
 */
function managedProxyPath(proxyUrl: string, baseOrigin?: string): string {
  const normalized = proxyUrl.trim().replace(/\/+$/, "");
  if (baseOrigin && normalized.startsWith("/")) {
    return new URL(normalized, baseOrigin).toString().replace(/\/+$/, "");
  }
  return normalized;
}

function managedProxyBaseUrl(proxyUrl: string, baseOrigin?: string): string {
  const normalized = managedProxyPath(proxyUrl, baseOrigin);
  return normalized.endsWith("/v1") ? normalized : `${normalized}/v1`;
}

/** Public AI proxy configuration embedded by Vite for a managed build. */
export function readBuildTimeAssistantEnv(
  viteEnv: Record<string, string | undefined> | undefined = (
    import.meta as ImportMeta & { env?: Record<string, string | undefined> }
  ).env,
  baseOrigin?: string,
): RuntimeEnv {
  if (!viteEnv) return {};
  const result: RuntimeEnv = {};
  // Routing endpoint for the assistant's fast path. Separate from the chat
  // proxy because the two need not be the same service: the dev server proxies
  // only routing, and a deployment may add routing without moving chat.
  const fastPathUrl = viteEnv.VITE_GEOLIBRE_FAST_PATH_URL?.trim().replace(/\/+$/, "");
  if (fastPathUrl) {
    result.GEOLIBRE_FAST_PATH_URL = managedProxyPath(fastPathUrl, baseOrigin);
  }
  // deployment.json `ai`: `enabled: false` removes the managed proxy whichever
  // env supplied it; `model` outranks the env's model.
  const aiPolicy = getDeploymentPolicy()?.ai;
  const proxyUrl =
    aiPolicy?.enabled === false
      ? undefined
      : viteEnv.VITE_GEOLIBRE_AI_URL?.trim().replace(/\/+$/, "");
  if (proxyUrl) {
    result.OPENAI_COMPATIBLE_BASE_URL = managedProxyBaseUrl(proxyUrl, baseOrigin);
    result.OPENAI_COMPATIBLE_MODEL =
      aiPolicy?.model?.trim() ||
      viteEnv.VITE_GEOLIBRE_AI_MODEL?.trim() ||
      result.OPENAI_COMPATIBLE_MODEL ||
      "openai/gpt-5.6-luna";
  }
  return result;
}

/** Public proxy configuration injected by the Docker entrypoint at container startup. */
export function readDeploymentAssistantEnv(): RuntimeEnv {
  if (typeof window === "undefined") return {};
  const deploymentEnv = readDeploymentEnv();
  const result = readBuildTimeAssistantEnv(deploymentEnv, browserOrigin());
  if (result.OPENAI_COMPATIBLE_BASE_URL) {
    result.GEOLIBRE_AI_PROXY_BASE_URL = result.OPENAI_COMPATIBLE_BASE_URL;
    result.GEOLIBRE_AI_PROXY_OMIT_AUTHORIZATION = "1";
  }
  return result;
}

/** Resolve the operator-managed proxy, ignoring project-level endpoint overrides. */
export function managedAssistantProxyBaseUrl(
  viteEnv?: Record<string, string | undefined>,
): string | undefined {
  return (
    readDeploymentAssistantEnv().OPENAI_COMPATIBLE_BASE_URL ??
    readBuildTimeAssistantEnv(viteEnv, browserOrigin()).OPENAI_COMPATIBLE_BASE_URL
  );
}

/** Whether a managed build or the Docker entrypoint supplied an AI proxy. */
export function hasManagedAssistantProxy(viteEnv?: Record<string, string | undefined>): boolean {
  return Boolean(managedAssistantProxyBaseUrl(viteEnv));
}

/** Read build-time credentials plus the live runtime environment map. */
export function readRuntimeEnv(): RuntimeEnv {
  const built = readBuildTimeAssistantEnv(undefined, browserOrigin());
  if (typeof window === "undefined") return built;
  return {
    ...built,
    ...readDeploymentAssistantEnv(),
    ...((window as unknown as { __GEOLIBRE_RUNTIME_ENV__?: RuntimeEnv }).__GEOLIBRE_RUNTIME_ENV__ ??
      {}),
  };
}

/** First non-empty value among `names` in `env`, or null. */
function firstValue(env: RuntimeEnv, ...names: string[]): string | null {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return null;
}

/** Normalize an Ollama host into an OpenAI-compatible `…/v1` base URL. */
function ollamaBaseUrl(env: RuntimeEnv): string | null {
  const raw = firstValue(env, "OLLAMA_BASE_URL", "OLLAMA_HOST");
  if (!raw) return null;
  let url = raw.replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  if (!/\/v1$/i.test(url)) url = `${url}/v1`;
  return url;
}

/** The configured API key for a key-based provider, or null. */
export function getApiKey(
  provider: AssistantProviderId,
  env: RuntimeEnv = readRuntimeEnv(),
): string | null {
  const names = PROVIDER_KEY_NAMES[provider];
  return names ? firstValue(env, ...names) : null;
}

/**
 * The default model id for a provider.
 *
 * OpenRouter, Vercel AI Gateway, TrustedRouter and Ollama honor their optional
 * model overrides here so a new profile picks that id up. Other providers apply their
 * overrides only when a request is resolved, not when the settings form
 * proposes a default.
 */
export function defaultModelFor(
  provider: AssistantProviderId,
  env: RuntimeEnv = readRuntimeEnv(),
): string {
  const override =
    provider === "openrouter"
      ? env.OPENROUTER_MODEL
      : provider === "vercel"
        ? env.AI_GATEWAY_MODEL
        : provider === "trustedrouter"
          ? env.TRUSTEDROUTER_MODEL
          : provider === "ollama"
            ? env.OLLAMA_MODEL
            : undefined;
  return override?.trim() || DEFAULT_MODEL[provider];
}

/** The optional model override a provider reads from the environment, if any. */
function perProviderModel(provider: AssistantProviderId, env: RuntimeEnv): string | undefined {
  switch (provider) {
    case "ollama":
      return env.OLLAMA_MODEL;
    case "bedrock":
      return env.BEDROCK_MODEL;
    case "custom":
      return env.OPENAI_COMPATIBLE_MODEL;
    case "openrouter":
      return env.OPENROUTER_MODEL;
    case "vercel":
      return env.AI_GATEWAY_MODEL;
    case "trustedrouter":
      return env.TRUSTEDROUTER_MODEL;
    default:
      return undefined;
  }
}

/** Resolve the model id for a provider: explicit → env → provider default. */
function resolveModelId(
  provider: AssistantProviderId,
  model: string | undefined,
  env: RuntimeEnv,
): string {
  const perProvider = perProviderModel(provider, env);
  return (
    model?.trim() ||
    env.GEOLIBRE_ASSISTANT_MODEL?.trim() ||
    perProvider?.trim() ||
    DEFAULT_MODEL[provider]
  );
}

/**
 * Build a config for an explicitly chosen provider/model (the UI picker path),
 * or null when that provider is not configured. Each provider type reads its own
 * Settings → Environment variables:
 *
 * - google / anthropic / openai / openrouter / vercel / trustedrouter — an API key (see {@link PROVIDER_KEY_NAMES}).
 * - ollama — `OLLAMA_BASE_URL` (or `OLLAMA_HOST`); keyless, local.
 * - bedrock — `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` (+ `AWS_REGION`,
 *   `AWS_SESSION_TOKEN`).
 * - custom — `OPENAI_COMPATIBLE_BASE_URL` (+ optional `OPENAI_COMPATIBLE_API_KEY`)
 *   and a model via `OPENAI_COMPATIBLE_MODEL`.
 * - chatgpt — no variable: the desktop app's Sign in with ChatGPT, signed in
 *   with the plan's use allowed.
 */
export function configForProvider(
  provider: AssistantProviderId,
  model?: string,
  env: RuntimeEnv = readRuntimeEnv(),
): AssistantProviderConfig | null {
  // The deployment policy (ai.providers / ai.endpoints) and
  // strict offline mode decide last; a refused provider reads as unconfigured.
  return applyAiProviderPolicy(unpolicedConfigForProvider(provider, model, env));
}

function unpolicedConfigForProvider(
  provider: AssistantProviderId,
  model?: string,
  env: RuntimeEnv = readRuntimeEnv(),
): AssistantProviderConfig | null {
  const modelId = resolveModelId(provider, model, env);

  switch (provider) {
    case "google":
    case "anthropic":
    case "openai": {
      const apiKey = getApiKey(provider, env);
      if (!apiKey) return null;
      return { provider, apiKey, modelId };
    }
    case "chatgpt":
      return isChatGptReady() ? { provider, modelId } : null;
    case "openrouter":
    case "vercel":
    case "trustedrouter": {
      const apiKey = getApiKey(provider, env);
      if (!apiKey) return null;
      return {
        provider,
        apiKey,
        baseURL:
          provider === "vercel"
            ? "https://ai-gateway.vercel.sh/v1"
            : provider === "trustedrouter"
              ? "https://api.trustedrouter.com/v1"
              : "https://openrouter.ai/api/v1",
        modelId,
      };
    }
    case "ollama": {
      const baseURL = ollamaBaseUrl(env);
      if (!baseURL) return null;
      return { provider, apiKey: "ollama", baseURL, modelId };
    }
    case "webgpu": {
      const optedIn =
        env.GEOLIBRE_ASSISTANT_PROVIDER?.trim().toLowerCase() === "webgpu" ||
        env.GEOLIBRE_WEBGPU_AI_ENABLED?.trim().toLowerCase() === "true" ||
        env.GEOLIBRE_WEBGPU_AI_ENABLED?.trim() === "1";
      return optedIn ? { provider, modelId } : null;
    }
    case "custom": {
      const baseURL = firstValue(env, "OPENAI_COMPATIBLE_BASE_URL");
      if (!baseURL || !modelId) return null;
      const apiKey = firstValue(env, "OPENAI_COMPATIBLE_API_KEY") ?? "not-needed";
      const normalizedBaseURL = baseURL.replace(/\/+$/, "");
      const proxyBaseURL = firstValue(env, "GEOLIBRE_AI_PROXY_BASE_URL")?.replace(/\/+$/, "");
      return {
        provider,
        apiKey,
        baseURL: normalizedBaseURL,
        modelId,
        suppressAuthorizationHeader:
          env.GEOLIBRE_AI_PROXY_OMIT_AUTHORIZATION === "1" &&
          Boolean(proxyBaseURL) &&
          normalizedBaseURL === proxyBaseURL,
      };
    }
    case "bedrock": {
      const accessKeyId = firstValue(env, "AWS_ACCESS_KEY_ID");
      const secretAccessKey = firstValue(env, "AWS_SECRET_ACCESS_KEY");
      if (!accessKeyId || !secretAccessKey) return null;
      const region = firstValue(env, "AWS_REGION", "AWS_DEFAULT_REGION") ?? "us-east-1";
      const sessionToken = firstValue(env, "AWS_SESSION_TOKEN") ?? undefined;
      return {
        provider,
        modelId,
        region,
        credentials: { accessKeyId, secretAccessKey, sessionToken },
      };
    }
  }
}

/**
 * Resolve which provider/model to use from a runtime environment map. Honors an
 * explicit `GEOLIBRE_ASSISTANT_PROVIDER` override, otherwise picks the first
 * configured provider in {@link ASSISTANT_PROVIDER_IDS} order.
 *
 * @param env Runtime environment variables (defaults to {@link readRuntimeEnv}).
 * @returns A resolved config, or null when no provider is configured.
 */
export function resolveProviderConfig(
  env: RuntimeEnv = readRuntimeEnv(),
): AssistantProviderConfig | null {
  const requested = env.GEOLIBRE_ASSISTANT_PROVIDER?.trim().toLowerCase();
  const order =
    requested && ASSISTANT_PROVIDER_IDS.includes(requested as AssistantProviderId)
      ? [requested as AssistantProviderId]
      : ASSISTANT_PROVIDER_IDS.filter(
          (provider) => provider !== "chatgpt" && provider !== "webgpu",
        );

  for (const provider of order) {
    const config = configForProvider(provider, undefined, env);
    if (config) return config;
  }
  return null;
}

/**
 * True when at least one provider is configured, a ChatGPT sign-in included
 * (which a profile must still choose; it is never auto-selected).
 */
export function hasProviderKey(env: RuntimeEnv = readRuntimeEnv()): boolean {
  return resolveProviderConfig(env) !== null || isChatGptReady();
}

/** Providers that are currently configured, in preference order. */
export function availableProviders(env: RuntimeEnv = readRuntimeEnv()): AssistantProviderId[] {
  return ASSISTANT_PROVIDER_IDS.filter(
    (provider) => configForProvider(provider, undefined, env) !== null,
  );
}

// Strict offline keeps the assistant on only while a (local) provider is usable.
registerAssistantAvailabilityProbe(() => availableProviders().length > 0);

/**
 * Headers the OpenAI SDK attaches to every request that carry no meaning for a
 * third-party OpenAI-compatible endpoint: its own telemetry (`X-Stainless-*`)
 * and a `User-Agent` override.
 *
 * They are harmless against `api.openai.com`, but they break OpenAI-compatible
 * gateways in the browser (issue #1834). Any of them makes the request
 * non-simple, so the browser sends a CORS preflight listing every one of them in
 * `Access-Control-Request-Headers`. A gateway that allows only the standard
 * `Authorization`/`Content-Type`/`Accept` trio answers that preflight without an
 * `Access-Control-Allow-Origin` header, the browser rejects it, and the SDK sees
 * the opaque `TypeError: Failed to fetch`, reported as "Connection error" with
 * three identical network diagnostics (one per SDK retry) even though the
 * endpoint's CORS policy is otherwise fine and the credentials are valid.
 *
 * Dropping them leaves the preflight asking only for headers such a gateway
 * already allows. `User-Agent` is included because the browser supplies its own
 * once the SDK's override is gone.
 *
 * This is exactly the set the client attaches to *every* request. The SDK's
 * remaining `X-Stainless-*` names (`Helper-Method`, `Poll-Helper`,
 * `Custom-Poll-Interval`) are deliberately absent: they are set per request by
 * the assistants/vector-store polling helpers, whose per-request headers are
 * merged *after* `defaultHeaders` and so cannot be stripped here anyway. The
 * assistant reaches the API through plain `chat.completions.create`, which never
 * uses those helpers. The `openAiCompatibleHeaders` test asserts the header
 * names actually put on the wire, so an SDK bump that adds one to every request
 * fails there rather than in a user's gateway.
 */
export const OPENAI_COMPATIBLE_STRIPPED_HEADERS: readonly string[] = [
  "User-Agent",
  "X-Stainless-Arch",
  "X-Stainless-Lang",
  "X-Stainless-OS",
  "X-Stainless-Package-Version",
  "X-Stainless-Retry-Count",
  "X-Stainless-Runtime",
  "X-Stainless-Runtime-Version",
  "X-Stainless-Timeout",
];

/**
 * The `defaultHeaders` to hand the OpenAI SDK for an OpenAI-compatible endpoint
 * (`ollama` / `custom`).
 *
 * A `null` value tells the SDK to *remove* that header rather than send an empty
 * one, and `defaultHeaders` is merged after the block where the client sets its
 * own, so every name in {@link OPENAI_COMPATIBLE_STRIPPED_HEADERS} is dropped
 * before the request is built. `Authorization` joins them when the endpoint is
 * the managed same-origin proxy, which is authenticated by the browser session
 * instead of a Bearer token.
 *
 * @param suppressAuthorizationHeader Also drop `Authorization` (managed proxy).
 * @returns A header map whose every value is `null`.
 */
export function openAiCompatibleHeaders(
  suppressAuthorizationHeader: boolean,
): Record<string, null> {
  const headers: Record<string, null> = {};
  for (const name of OPENAI_COMPATIBLE_STRIPPED_HEADERS) headers[name] = null;
  if (suppressAuthorizationHeader) headers.Authorization = null;
  return headers;
}

/**
 * Build a Strands {@link Model} for the resolved provider. The provider SDK is
 * dynamically imported so unused providers never enter the initial bundle.
 *
 * GeoLibre runs entirely client-side and the credentials are the user's own
 * (entered in their local Settings), so the OpenAI/Anthropic SDKs are opted into
 * browser mode — the same model as the existing GeoAgent plugin.
 *
 * @param config A resolved provider selection.
 * @returns A ready-to-use Strands model instance.
 */
export async function createModel(config: AssistantProviderConfig): Promise<Model> {
  const effortParams = reasoningEffortParams(config);
  const params = effortParams ? { params: effortParams } : {};
  switch (config.provider) {
    case "google": {
      const { GoogleModel } = await import("@strands-agents/sdk/models/google");
      return new GoogleModel({
        apiKey: config.apiKey,
        modelId: config.modelId,
        ...params,
      }) as unknown as Model;
    }
    case "anthropic": {
      const { AnthropicModel } = await import("@strands-agents/sdk/models/anthropic");
      return new AnthropicModel({
        apiKey: config.apiKey,
        modelId: config.modelId,
        ...params,
        clientConfig: { dangerouslyAllowBrowser: true },
      }) as unknown as Model;
    }
    case "openai": {
      const { OpenAIModel } = await import("@strands-agents/sdk/models/openai");
      return new OpenAIModel({
        apiKey: config.apiKey,
        modelId: config.modelId,
        ...params,
        clientConfig: { dangerouslyAllowBrowser: true },
      }) as unknown as Model;
    }
    case "chatgpt": {
      // A ChatGPT plan speaks the Responses API, streamed and stateless
      // (`store: false`, the SDK's default). Requests go through the desktop
      // backend, which puts on the signed-in account's token; the key here is
      // only a marker the SDK requires.
      const [{ OpenAIModel }, chatgpt] = await Promise.all([
        import("@strands-agents/sdk/models/openai"),
        import("./chatgpt"),
      ]);
      return new OpenAIModel({
        api: "responses",
        apiKey: chatgpt.CHATGPT_KEY_PLACEHOLDER,
        modelId: config.modelId,
        ...params,
        clientConfig: {
          baseURL: chatgpt.CHATGPT_API_BASE,
          fetch: chatgpt.chatGptFetch,
          defaultHeaders: openAiCompatibleHeaders(true),
          dangerouslyAllowBrowser: true,
        },
      }) as unknown as Model;
    }
    case "openrouter":
    case "vercel":
    case "trustedrouter":
    case "ollama":
    case "custom": {
      // Ollama, OpenRouter, Vercel AI Gateway, TrustedRouter, and custom
      // endpoints speak OpenAI Chat Completions;
      // the Responses API (OpenAI's default) is not generally supported there.
      const { OpenAIModel } = await import("@strands-agents/sdk/models/openai");
      return new OpenAIModel({
        api: "chat",
        apiKey: config.apiKey ?? "not-needed",
        modelId: config.modelId,
        ...params,
        clientConfig: {
          baseURL: config.baseURL,
          defaultHeaders: openAiCompatibleHeaders(Boolean(config.suppressAuthorizationHeader)),
          dangerouslyAllowBrowser: true,
        },
      }) as unknown as Model;
    }
    case "webgpu": {
      const { createWebGpuLocalModel } = await import("./webgpu-local");
      return createWebGpuLocalModel({ modelId: config.modelId });
    }
    case "bedrock": {
      const { BedrockModel } = await import("@strands-agents/sdk/models/bedrock");
      return new BedrockModel({
        modelId: config.modelId,
        region: config.region,
        ...(effortParams ? { additionalRequestFields: effortParams as JSONValue } : {}),
        clientConfig: {
          region: config.region,
          credentials: config.credentials,
        },
      }) as unknown as Model;
    }
  }
}
