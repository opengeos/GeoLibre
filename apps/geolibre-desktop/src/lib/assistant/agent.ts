import {
  getAssistantToolsVersion,
  listAssistantToolEntries,
} from "@geolibre/plugins/assistant-tool-registry";
import { OPENFREEMAP_BASEMAPS, useAppStore } from "@geolibre/core";
import { Agent, type MessageData, type Tool } from "@strands-agents/sdk";
import i18next from "i18next";
import { configForProvider, createModel, readRuntimeEnv, resolveProviderConfig } from "./provider";
import {
  OLLAMA_PS_TIMEOUT_MS,
  estimateOllamaPromptTokens,
  probeOllamaRunningContextLength,
  recommendedOllamaContextLength,
} from "./ollama";
import { NAMED_TILE_BASEMAPS } from "./basemaps";
import { isChatGptReady } from "./chatgpt";
import {
  resolveFastPathAction,
  runToolDirectly,
  type FastPathAction,
  type FastPathState,
} from "./fast-path";
import { resolveSystemOneEndpoint } from "./system-one";
import { typesafeFetch } from "./typesafe-fetch";
import {
  assistantSelectionKey,
  configForProfile,
  type AssistantProviderSelection,
} from "./profiles";
import type { AssistantProfile, AssistantProviderConfig } from "./provider";
import { portableHistory } from "./conversation-history";
import { describeLayers } from "./layer-summary";
import {
  activatablePluginsKey,
  activateAssistantPlugin,
  createActivatePluginTool,
} from "./plugin-activation";
import { buildSystemPrompt } from "./system-prompt";
import {
  frameAssistantTool,
  frameAssistantTools,
  layerContextMessage,
  pluginOwnerLookup,
} from "./untrusted-content";
import {
  ConversationPluginTools,
  createLoadPluginToolsTool,
  formatPluginToolCatalog,
  type PluginToolLoadResult,
} from "./tool-scope";
import { createHostAssistantTools, type AssistantToolDeps } from "./tools";

/** A streamed update surfaced to the chat UI. */
export type AssistantStreamEvent =
  | { type: "text"; text: string }
  | {
      type: "tool";
      name: string;
      input: unknown;
      error?: string;
      /**
       * True when the fast path routed this call instead of the model.
       *
       * Surfaced because the feature is built to fail silently: without a mark
       * on the turn, "the fast path is off" and "the fast path is not helping"
       * look identical, which is how a misbuilt endpoint URL survived a whole
       * benchmarking round.
       */
      routed?: boolean;
    }
  | {
      type: "warning";
      code: "ollama_context_too_small";
      modelId: string;
      estimatedTokens: number;
      contextLength: number;
      recommendedContextLength: number;
    };

/**
 * The live map state the fast path routes against.
 *
 * Only the layers the user could name are offered: a layer the model cannot see
 * is one it cannot pick by mistake, and the choice list is what bounds the
 * request's size.
 */
function fastPathState(): FastPathState {
  return {
    layers: useAppStore.getState().layers.map((layer) => ({
      id: layer.id,
      name: layer.name,
      type: layer.type,
    })),
    styleBasemaps: OPENFREEMAP_BASEMAPS.map((basemap) => ({
      id: basemap.id,
      name: basemap.name,
    })),
    tileBasemaps: NAMED_TILE_BASEMAPS.map((basemap) => ({
      id: basemap.id,
      name: basemap.label,
    })),
  };
}

/**
 * A long-lived assistant session wrapping a Strands {@link Agent}. The agent is
 * built lazily on first use (so it picks up whichever provider key is
 * configured) and can be {@link reset} when settings change. Conversation
 * history persists across {@link stream} calls for multi-turn chat.
 */
export class AssistantSession {
  private agent: Agent | null = null;
  /** Resolved provider configuration that built {@link agent}. */
  private activeConfig: AssistantProviderConfig | null = null;
  /**
   * The tool registry version and activatable-plugin list the agent's tools
   * were composed from; a change to either refreshes them before the next prompt.
   */
  private inputsKey = "";
  private streaming = false;
  /** Explicit provider/model chosen in the UI; null means auto-resolve. */
  private selection: AssistantProviderSelection | null = null;
  /**
   * When set, the user chose a named profile from Settings → AI Providers.
   * The profile's own credential fieldValues are used directly rather than
   * going through the shared runtime env — this is the source of truth for
   * profile-based credential resolution and avoids cross-profile collisions.
   */
  private profile: AssistantProfile | null = null;
  /** Last layer context sent, so it is only re-sent when it actually changes. */
  private lastContext: string | null = null;
  /**
   * Value identity of the currently applied selection, so re-applying an
   * equivalent one is a no-op. Starts as the key for `null` (auto-resolve),
   * matching the initial `selection`/`profile` state above.
   */
  private selectionKey: string = assistantSelectionKey(null);
  /** Aborts an in-flight fast-path request when the user stops the run. */
  private fastPathAbort: AbortController | null = null;
  /** Aborts an in-flight Ollama `/api/ps` context-length check on stop. */
  private contextCheckAbort: AbortController | null = null;
  /** Set when {@link cancel} or {@link dropAgent} stops the active turn. */
  private turnCancelled = false;
  /**
   * Plugin tools this conversation can call, including those the model loaded
   * with `load_plugin_tools`; cleared with the conversation in {@link reset}.
   */
  private readonly pluginTools = new ConversationPluginTools();
  /** Tool instances for direct (non-model) invocation by the fast path. */
  private cachedTools: Tool[] | null = null;
  private cachedToolsVersion = -1;
  /**
   * Conversation carried over from an agent dropped by {@link rebuild}, used to
   * seed the next one so a profile switch does not wipe the model's memory.
   */
  private carriedHistory: MessageData[] = [];

  constructor(private readonly deps: AssistantToolDeps) {}

  /** True when a provider API key is currently configured. */
  get available(): boolean {
    return resolveProviderConfig() !== null;
  }

  /**
   * Pin the provider/model (from the legacy UI picker) or pass a full
   * {@link AssistantProfile} for profile-based credential resolution.
   * Pass null to auto-resolve from the configured keys. Rebuilds the agent
   * on the next prompt, but only when the selection actually changed.
   *
   * Re-applying an equivalent selection must stay a no-op: callers re-run this
   * whenever their inputs are recomputed, and resetting there would discard the
   * conversation history this session exists to keep across {@link stream}
   * calls. Equivalence is by value, not object identity, so a profile object
   * rebuilt with the same provider, model, and credentials still matches.
   */
  setSelection(selection: AssistantProviderSelection | AssistantProfile | null): void {
    const key = assistantSelectionKey(selection);
    if (key === this.selectionKey) return;
    this.selectionKey = key;

    if (selection && "fieldValues" in selection) {
      // Profile-based: store the full profile, clear the legacy selection.
      this.profile = selection;
      this.selection = null;
    } else {
      // Legacy provider+model pair, or null for auto-resolve.
      this.selection = selection as AssistantProviderSelection | null;
      this.profile = null;
    }
    this.rebuild();
  }

  /**
   * Drop the underlying agent so the next prompt rebuilds it (and its key),
   * keeping the conversation: the next agent is seeded with this one's history,
   * so the model still knows what the transcript on screen shows. Used for a
   * profile switch or a credential change; {@link reset} clears instead.
   */
  rebuild(): void {
    if (this.agent) this.carriedHistory = portableHistory(this.agent.messages);
    this.dropAgent();
  }

  /** Drop the underlying agent and its conversation history (a fresh chat). */
  reset(): void {
    this.dropAgent();
    this.carriedHistory = [];
    this.pluginTools.clear();
  }

  private dropAgent(): void {
    this.turnCancelled = true;
    this.contextCheckAbort?.abort();
    this.agent?.cancel();
    this.agent = null;
    this.activeConfig = null;
    // The layer context is re-sent to the next agent, which may be a different
    // model; the carried history holds it, but restating it costs one message.
    this.lastContext = null;
  }

  /** Cancel the in-flight model/tool run, if any. */
  cancel(): void {
    this.turnCancelled = true;
    this.fastPathAbort?.abort();
    this.contextCheckAbort?.abort();
    this.agent?.cancel();
  }

  /**
   * Try to answer the prompt without the model, yielding the events the agent
   * would have produced. Returns false when the request is not a fast-path one,
   * which is the common case and must cost nothing but the routing request.
   */
  private async *streamFastPath(prompt: string): AsyncGenerator<AssistantStreamEvent, boolean> {
    const endpoint = resolveSystemOneEndpoint(readRuntimeEnv());
    if (!endpoint) return false;

    const state = fastPathState();
    const abort = new AbortController();
    this.fastPathAbort = abort;
    let action: FastPathAction | null = null;
    try {
      action = await resolveFastPathAction({
        prompt,
        state,
        endpoint,
        fetchImpl: await typesafeFetch(),
        signal: abort.signal,
      });
    } finally {
      this.fastPathAbort = null;
    }
    // `resolveFastPathAction` reports a cancelled request the same way as a
    // timeout or a refusal — as "no action" — so the abort has to be read from
    // the signal. Falling through here would send the prompt to the model the
    // user just pressed Stop on, and on the first turn of a session
    // `agent?.cancel()` is a no-op because no agent exists yet. Only `cancel()`
    // touches this signal; the routing timeout aborts a controller of its own.
    if (abort.signal.aborted) return true;
    if (!action) return false;

    const tool = this.toolNamed(action.tool);
    // A tool the fast path names but the registry does not hold would be a bug,
    // not a user-visible failure: fall through rather than surface it.
    if (!tool) return false;

    const error = await runToolDirectly(tool, action.input);
    console.debug(
      `[geolibre] assistant fast path: ${action.tool} ${JSON.stringify(action.input)}` +
        (error ? ` — failed: ${error}` : ""),
    );
    yield { type: "tool", name: action.tool, input: action.input, error, routed: true };
    // The transcript already shows the call; this line is what voice mode reads
    // back, so a silent success would leave a hands-free user with no answer.
    yield {
      type: "text",
      text: error ? i18next.t("assistant.fastPath.failed") : i18next.t("assistant.fastPath.done"),
    };
    return true;
  }

  /** The host tool with this name, from a cache shared across prompts. */
  private toolNamed(name: string): Tool | null {
    const version = getAssistantToolsVersion();
    if (!this.cachedTools || this.cachedToolsVersion !== version) {
      this.cachedTools = createHostAssistantTools(this.deps);
      this.cachedToolsVersion = version;
    }
    return this.cachedTools.find((tool) => tool.name === name) ?? null;
  }

  /**
   * The tools and system prompt for the next model call. Host tools are always
   * sent; plugin tools are sent in full only while they fit under the eager
   * limit, and otherwise are listed in the prompt and loaded on demand.
   */
  private composeAgentInputs(): { tools: Tool[]; systemPrompt: string } {
    const entries = listAssistantToolEntries();
    const scope = this.pluginTools.scope(entries);
    // Every result the model reads back is framed as untrusted data; plugin
    // tools are labelled with the plugin that owns them.
    const tools = [
      ...frameAssistantTools(scope.active, pluginOwnerLookup(entries)),
      ...frameAssistantTools(createHostAssistantTools(this.deps)),
    ];
    if (scope.catalog.length > 0) {
      tools.push(
        frameAssistantTool(createLoadPluginToolsTool((names) => this.loadPluginTools(names))),
      );
    }
    const host = this.deps.plugins;
    const activatable = host?.listActivatable() ?? [];
    if (host && activatable.length > 0) {
      // A turned-on plugin's tools are loaded like load_plugin_tools loads
      // deferred ones, so they are callable in the same turn.
      tools.push(
        frameAssistantTool(
          createActivatePluginTool(activatable, (id) =>
            activateAssistantPlugin(host, id, (owner) => this.loadPluginTools([owner])),
          ),
        ),
      );
    }
    return {
      tools,
      systemPrompt: buildSystemPrompt(undefined, formatPluginToolCatalog(scope.catalog)),
    };
  }

  /**
   * Make deferred plugin tools callable on the live agent. Called from inside
   * a model turn; the SDK reads the tool registry before each model call, so
   * the loaded specs reach the model on its next step.
   */
  private loadPluginTools(names: string[]): PluginToolLoadResult {
    const entries = listAssistantToolEntries();
    const { tools, result } = this.pluginTools.load(entries, names);
    if (tools.length > 0) {
      this.agent?.toolRegistry.addOrReplace(frameAssistantTools(tools, pluginOwnerLookup(entries)));
    }
    return result;
  }

  /** Identifies what {@link composeAgentInputs} would build from right now. */
  private currentInputsKey(): string {
    const activatable = this.deps.plugins?.listActivatable() ?? [];
    return `${getAssistantToolsVersion()}|${activatablePluginsKey(activatable)}`;
  }

  private async ensureAgent(): Promise<Agent> {
    if (this.agent) {
      const inputsKey = this.currentInputsKey();
      if (this.inputsKey !== inputsKey) {
        // Refresh between prompts, retaining the agent and its conversation.
        // Plugin guidance shares the version counter, so the prompt is
        // recomposed alongside the tools.
        const { tools, systemPrompt } = this.composeAgentInputs();
        this.agent.toolRegistry.clear();
        this.agent.toolRegistry.add(tools);
        this.agent.systemPrompt = systemPrompt;
        this.inputsKey = inputsKey;
      }
      return this.agent;
    }

    // Profile-based: resolve credentials directly from the profile's own
    // fieldValues, bypassing the shared runtime env. This prevents all-
    // profiles-flattened env collisions.
    const config = this.profile
      ? configForProfile(this.profile)
      : this.selection
        ? configForProvider(this.selection.provider, this.selection.model)
        : resolveProviderConfig();

    if (!config) {
      const pinned = this.selection?.provider ?? this.profile?.provider;
      if (!pinned && isChatGptReady()) {
        // A ChatGPT sign-in is never auto-selected, so it counts as configured
        // (the panel is enabled) but only a profile can choose it.
        throw new Error(
          'You\'re signed in with ChatGPT, but no AI profile uses it. Choose a "ChatGPT (sign in)" profile in the assistant panel or under Settings → AI Providers.',
        );
      }
      if (pinned === "chatgpt") {
        throw new Error(
          "Not signed in with ChatGPT, or GeoLibre isn't allowed to use your plan. Sign in under Settings → AI Providers, or pick another provider.",
        );
      }
      throw new Error(
        pinned
          ? `No API key for the selected provider "${pinned}". Add its key in Settings → Environment variables, or pick another provider.`
          : "No LLM API key is configured. Add GEMINI_API_KEY, GOOGLE_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY, AI_GATEWAY_API_KEY, or TRUSTEDROUTER_API_KEY in Settings → Environment variables.",
      );
    }
    const model = await createModel(config);
    const inputsKey = this.currentInputsKey();
    const { tools, systemPrompt } = this.composeAgentInputs();
    this.agent = new Agent({ model, tools, systemPrompt, messages: this.carriedHistory });
    this.activeConfig = config;
    this.carriedHistory = [];
    this.inputsKey = inputsKey;
    return this.agent;
  }

  /** Query Ollama's `/api/ps` for the running context length, respecting {@link cancel}. */
  private async readOllamaContextLength(
    baseUrl: string,
    modelId: string,
    timeoutMs: number = OLLAMA_PS_TIMEOUT_MS,
  ): Promise<{ ok: boolean; contextLength: number | null; aborted: boolean }> {
    const abort = new AbortController();
    this.contextCheckAbort = abort;
    try {
      const { ok, contextLength } = await probeOllamaRunningContextLength(
        baseUrl,
        modelId,
        abort.signal,
        timeoutMs,
      );
      return { ok, contextLength, aborted: abort.signal.aborted };
    } finally {
      if (this.contextCheckAbort === abort) this.contextCheckAbort = null;
    }
  }

  /**
   * Send a user prompt and stream back text deltas and tool-call notifications.
   * The current layer context is prepended so the model stays grounded across
   * turns without rebuilding the agent.
   *
   * @param prompt The user's natural-language request.
   * @yields {@link AssistantStreamEvent} updates as the model and tools run.
   */
  async *stream(prompt: string): AsyncGenerator<AssistantStreamEvent> {
    // Guard before ensureAgent can refresh tools, including callers outside the UI.
    if (this.streaming) throw new Error("An assistant response is already in progress.");
    this.streaming = true;
    this.turnCancelled = false;
    try {
      // Simple map commands are routed and executed without the model at all.
      // This runs before ensureAgent so it also works while no LLM provider is
      // configured — and, crucially, before any conversation state is touched,
      // so a fast-path turn leaves the agent's history exactly as it found it.
      if (yield* this.streamFastPath(prompt)) return;

      const agent = await this.ensureAgent();
      if (this.turnCancelled) return;
      // Only prepend the layer context when it changed since the last message, so
      // long conversations don't re-send the full layer list on every turn.
      // The layer list is data from the user's files (names a file author
      // chose), so it travels inside the untrusted-data frame.
      const context = describeLayers(useAppStore.getState().layers);
      const message = context === this.lastContext ? prompt : layerContextMessage(context, prompt);

      const ollamaConfig =
        this.activeConfig?.provider === "ollama" && this.activeConfig.baseURL
          ? { baseURL: this.activeConfig.baseURL, modelId: this.activeConfig.modelId }
          : null;
      let estimatedTokens = 0;
      let warnedContext = false;
      let preflightOk = false;
      let runningContextLength: number | null = null;
      let pendingPreflight: Promise<{
        ok: boolean;
        contextLength: number | null;
        aborted: boolean;
      }> | null = null;

      if (ollamaConfig) {
        estimatedTokens = estimateOllamaPromptTokens({
          systemPrompt: typeof agent.systemPrompt === "string" ? agent.systemPrompt : "",
          toolSpecs: agent.toolRegistry.toolSpecs(),
          messages: agent.messages,
          nextUserMessage: message,
        });
        // Start /api/ps concurrently with the chat request so a slow or remote
        // Ollama server never adds diagnostic latency before the prompt is sent,
        // while a fast local response still surfaces the warning immediately.
        pendingPreflight = this.readOllamaContextLength(ollamaConfig.baseURL, ollamaConfig.modelId);
      }

      this.lastContext = context;
      const iterator = agent.stream(message)[Symbol.asyncIterator]();
      let streamDone = false;
      let streamStopReason: string | undefined;
      let nextEvent: ReturnType<typeof iterator.next> | null = null;

      try {
        while (true) {
          if (!nextEvent) nextEvent = iterator.next();
          let result: Awaited<ReturnType<typeof iterator.next>>;
          if (pendingPreflight) {
            const winner = await Promise.race([
              pendingPreflight.then((check) => ({ kind: "preflight" as const, check })),
              nextEvent.then((step) => ({ kind: "stream" as const, step })),
            ]);
            if (winner.kind === "preflight") {
              pendingPreflight = null;
              preflightOk = winner.check.ok;
              runningContextLength = winner.check.contextLength;
              if (
                !winner.check.aborted &&
                !this.turnCancelled &&
                runningContextLength !== null &&
                estimatedTokens > runningContextLength
              ) {
                warnedContext = true;
                yield {
                  type: "warning",
                  code: "ollama_context_too_small",
                  modelId: ollamaConfig!.modelId,
                  estimatedTokens,
                  contextLength: runningContextLength,
                  recommendedContextLength: recommendedOllamaContextLength(estimatedTokens),
                };
              }
              continue;
            }
            nextEvent = null;
            result = winner.step;
          } else {
            result = await nextEvent;
            nextEvent = null;
          }

          if (result.done) {
            streamDone = true;
            streamStopReason = result.value?.stopReason;
            break;
          }

          const event = result.value;
          // Text deltas as the model writes its reply. `event.event` is the SDK's
          // normalized ModelStreamEvent (provider-agnostic), so we narrow on its
          // public discriminants rather than casting to an ad-hoc shape.
          if (event.type === "modelStreamUpdateEvent") {
            const inner = event.event;
            if (
              inner.type === "modelContentBlockDeltaEvent" &&
              inner.delta.type === "textDelta" &&
              inner.delta.text
            ) {
              yield { type: "text", text: inner.delta.text };
            }
            continue;
          }
          // A tool finished — surface it (with any error) in the transcript.
          if (event.type === "afterToolCallEvent") {
            yield {
              type: "tool",
              name: event.toolUse.name,
              input: event.toolUse.input,
              error: event.error?.message,
            };
          }
        }
      } finally {
        if (!streamDone) {
          // On early consumer exit (e.g. break after a warning) cancel the
          // captured agent and wait for SDK cleanup before releasing `streaming`.
          agent.cancel();
          if (nextEvent) await nextEvent.catch(() => {});
          await (iterator as AsyncIterator<unknown>).return?.().catch(() => {});
        } else if (nextEvent) {
          void nextEvent.catch(() => {});
        }
      }

      const wasCancelled = this.turnCancelled || streamStopReason === "cancelled";
      if (ollamaConfig && !warnedContext && !wasCancelled) {
        // Bound the combined post-reply diagnostic wait to one PS timeout so a
        // stalled /api/ps endpoint cannot stack two sequential 3 s waits.
        const postReplyDeadline = Date.now() + OLLAMA_PS_TIMEOUT_MS;
        if (pendingPreflight) {
          const check = await pendingPreflight;
          pendingPreflight = null;
          if (check.aborted || this.turnCancelled) return;
          preflightOk = check.ok;
          runningContextLength = check.contextLength;
        }
        // Measure the input sent to the last model step (every message before a
        // trailing assistant reply) so large mid-turn tool results are caught too.
        const lastStepMessages =
          agent.messages.length > 0 && agent.messages.at(-1)?.role === "assistant"
            ? agent.messages.slice(0, -1)
            : agent.messages;
        const peakEstimatedTokens = Math.max(
          estimatedTokens,
          estimateOllamaPromptTokens({
            systemPrompt: typeof agent.systemPrompt === "string" ? agent.systemPrompt : "",
            toolSpecs: agent.toolRegistry.toolSpecs(),
            messages: lastStepMessages,
            nextUserMessage: "",
          }),
        );
        // On a cold start `/api/ps` succeeded before the turn with no loaded
        // model; now that the turn ran, probe again within the remaining budget.
        // If pre-flight failed or timed out, skip the second lookup.
        const remainingBudgetMs = postReplyDeadline - Date.now();
        if (preflightOk && runningContextLength === null && remainingBudgetMs > 0) {
          const postCheck = await this.readOllamaContextLength(
            ollamaConfig.baseURL,
            ollamaConfig.modelId,
            remainingBudgetMs,
          );
          if (postCheck.aborted || this.turnCancelled) return;
          runningContextLength = postCheck.contextLength;
        }
        if (runningContextLength !== null && peakEstimatedTokens > runningContextLength) {
          yield {
            type: "warning",
            code: "ollama_context_too_small",
            modelId: ollamaConfig.modelId,
            estimatedTokens: peakEstimatedTokens,
            contextLength: runningContextLength,
            recommendedContextLength: recommendedOllamaContextLength(peakEstimatedTokens),
          };
        }
      }
    } finally {
      this.contextCheckAbort?.abort();
      this.streaming = false;
    }
  }
}
