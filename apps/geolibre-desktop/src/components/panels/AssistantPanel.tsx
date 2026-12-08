import { useAppStore } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { Button, Select, Textarea, cn } from "@geolibre/ui";
import {
  AlertCircle,
  Eraser,
  Loader2,
  Mic,
  Send,
  Settings,
  ShieldAlert,
  Sparkles,
  Square,
  Volume2,
  VolumeX,
  Wrench,
  X,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { AssistantSession } from "../../lib/assistant/agent";
import {
  ASSISTANT_PROMPT_EVENT,
  consumePendingAssistantPrompt,
} from "../../lib/assistant-prompt-request";
import { renderAssistantMarkdown } from "../../lib/assistant/markdown";
import { isOllamaNetworkFailure, withOllamaOriginHint } from "../../lib/assistant/ollama";
import { configForProfile, selectActiveAssistantProfile } from "../../lib/assistant/profiles";
import { openReplyLink } from "../../lib/assistant/reply-links";
import { isSendKey } from "../../lib/assistant/send-key";
import {
  followsAfterScroll,
  isAtLiveEdge,
  maxScrollTop,
} from "../../lib/assistant/transcript-follow";
import { openExternalLink } from "../../lib/open-external";
import { openSettingsSection } from "../layout/SettingsDialog";
import { bedrockAuthFromConfig, hasModelPicker } from "../../lib/assistant/model-discovery";
import { ProviderModelPicker } from "../ProviderModelPicker";
import { useChatGptStatus } from "../../hooks/useChatGptStatus";
import { isChatGptSignInAvailable } from "../../lib/assistant/chatgpt";
import {
  ASSISTANT_PROVIDER_IDS,
  availableProviders,
  defaultModelFor,
  hasManagedAssistantProxy,
  hasProviderKey,
  PROVIDER_MODELS,
  PROVIDER_LABELS,
  resolveProviderConfig,
  type AssistantProfile,
  type AssistantProviderId,
} from "../../lib/assistant/provider";
import { useDesktopSettingsStore } from "../../hooks/useDesktopSettings";
import {
  activatePluginForAssistant,
  createAppAPI,
  listAssistantActivatablePlugins,
} from "../../hooks/usePlugins";
import { shouldIgnoreVoiceButtonClick, useVoiceCommands } from "../../hooks/useVoiceCommands";
import type { VoiceMode, VoiceStatus } from "../../lib/assistant/voice-session";
// Paired with MapCanvas so it suspends pointer interaction while dragging.
import { PANEL_RESIZE_END_EVENT, PANEL_RESIZE_START_EVENT } from "../../lib/panel-resize";

const DEFAULT_PANEL_HEIGHT = 360;
const MIN_PANEL_HEIGHT = 160;
const MAX_PANEL_HEIGHT = 640;
const RUNTIME_ENV_EVENT = "geolibre:runtime-env-change";
const PROFILE_STORAGE_KEY = "geolibre.assistant.profileId";
/** Bars in the microphone meter, matching the voice control it is modelled on. */
const VOICE_VISUALIZER_BARS = 15;

/**
 * Providers shown in the no-key setup card, each with the env var(s) that
 * activate it, ordered to mirror `ASSISTANT_PROVIDER_IDS`. Bedrock and custom
 * need all listed vars before configForProvider() resolves them, so both are
 * listed (and rendered as separate chips) rather than leaving the user stuck.
 */
const SETUP_PROVIDERS: ReadonlyArray<{
  id: AssistantProviderId;
  envs: readonly string[];
}> = [
  // Within a row the listed vars are all required (not alternatives), so Google
  // shows only its primary name; GOOGLE_API_KEY / GOOGLE_GENAI_API_KEY also work
  // but listing them as extra chips would wrongly read as "all three required".
  { id: "google", envs: ["GEMINI_API_KEY"] },
  { id: "anthropic", envs: ["ANTHROPIC_API_KEY"] },
  { id: "openai", envs: ["OPENAI_API_KEY"] },
  // No variable: signed in under Settings → AI Providers (desktop only).
  { id: "chatgpt", envs: [] },
  { id: "openrouter", envs: ["OPENROUTER_API_KEY"] },
  { id: "vercel", envs: ["AI_GATEWAY_API_KEY"] },
  { id: "trustedrouter", envs: ["TRUSTEDROUTER_API_KEY"] },
  { id: "ollama", envs: ["OLLAMA_BASE_URL"] },
  { id: "bedrock", envs: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"] },
  { id: "custom", envs: ["OPENAI_COMPATIBLE_BASE_URL", "OPENAI_COMPATIBLE_MODEL"] },
];

/** Read a persisted string setting, ignoring storage failures. */
function loadStored(key: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Persist a string setting; ignore quota/privacy-mode failures. */
function saveStored(key: string, value: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Best-effort persistence only.
  }
}

/** One rendered line in the conversation transcript. */
interface Turn {
  /** Stable, monotonic id — used as the React key and to target updates. */
  id: number;
  role: "user" | "assistant" | "tool" | "error";
  text: string;
  /** Tool name for `role === "tool"`. */
  tool?: string;
  /** Whether the fast path routed this call instead of the model. */
  routed?: boolean;
  /** Whether a tool call errored. */
  failed?: boolean;
}

interface AssistantPanelProps {
  mapControllerRef: RefObject<MapEngine | null>;
}

/** Short human-readable summary of a finished tool call. */
function describeTool(name: string, input: unknown): string {
  if (name === "run_sql" && input && typeof input === "object") {
    const sql = (input as { sql?: string }).sql;
    if (sql) return sql;
  }
  if (input && typeof input === "object" && Object.keys(input).length > 0) {
    try {
      return JSON.stringify(input);
    } catch {
      return "";
    }
  }
  return "";
}

/**
 * The catalog key describing what voice mode is doing right now.
 *
 * The strip reports the *turn*, not just that the microphone is on: push-to-talk
 * says how to send, an open mic says it is listening, and a run in flight keeps
 * saying so, because those are the moments a user wonders whether it heard them.
 */
function voiceStatusKey(status: VoiceStatus, mode: VoiceMode | null) {
  if (status === "executing") return "assistant.voice.working" as const;
  if (status === "speaking") return "assistant.voice.speaking" as const;
  if (mode === "push-to-talk") return "assistant.voice.releaseToSend" as const;
  return "assistant.voice.listening" as const;
}

/**
 * The natural-language assistant: a bottom-docked chat panel powered by a
 * GeoLibre-native Strands agent. The agent drives the app exclusively through
 * store actions, the SQL Workspace, and the symbology helpers, so every change
 * is reconciled by the normal one-way data flow and covered by undo/redo.
 * Rendered only while open.
 *
 * @param mapControllerRef - Live map controller, read lazily by camera tools.
 */
export function AssistantPanel({ mapControllerRef }: AssistantPanelProps) {
  const { t } = useTranslation();
  const setAssistantOpen = useAppStore((s) => s.setAssistantOpen);

  const sectionRef = useRef<HTMLElement>(null);
  const outputRef = useRef<HTMLDivElement>(null);
  // Whether the transcript follows new output. It does while the reader is at
  // the bottom; scrolling up to reread stops it, and scrolling back down,
  // sending a prompt or clearing the chat starts it again.
  const followOutputRef = useRef(true);
  // The transcript's scroll offset and max scroll offset at its last
  // observation, to tell a reader scroll up from the panel's own scroll to
  // the bottom or a browser clamp after shrinking content.
  const lastScrollTopRef = useRef(0);
  const lastMaxScrollTopRef = useRef(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // Session-local prompt history. `null` means the user is editing a fresh
  // draft; otherwise it is the recalled entry's index.
  const promptHistoryRef = useRef<string[]>([]);
  const promptHistoryIndexRef = useRef<number | null>(null);
  const promptDraftRef = useRef("");
  // Guards a synchronous double-submit before `running` re-renders.
  const runningRef = useRef(false);
  // A runtime credential change that arrived mid-run, deferred because reset()
  // would cancel the in-flight agent. Flushed when the run finishes.
  const envResetPendingRef = useRef(false);
  // Generation that was stopped (0 = none), so a stopped run's rejection isn't
  // shown as an error even after a newer send has started.
  const cancelledGenerationRef = useRef(0);
  // Monotonic id source for transcript turns (stable React keys + update target).
  const turnIdRef = useRef(0);
  // Identifies the current send so a stopped run's cleanup can't reset the
  // running state of a newer send started right after Stop.
  const sendGenerationRef = useRef(0);
  // Tears down an in-flight drag's window listeners if the panel unmounts
  // mid-drag (e.g. the user closes it while dragging).
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  const [height, setHeight] = useState(DEFAULT_PANEL_HEIGHT);

  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [running, setRunning] = useState(false);
  // Loads the ChatGPT sign-in once; a change fires the runtime-env event the
  // effect below already rebuilds the provider state on.
  useChatGptStatus();
  const [hasKey, setHasKey] = useState(() => hasProviderKey());
  const [providers, setProviders] = useState<AssistantProviderId[]>(() => availableProviders());

  // Read profiles + default from DesktopSettings (localStorage).
  const { aiProfiles, defaultAiProfileId } = useDesktopSettingsStore((s) => s.desktopSettings);
  const setDesktopSettings = useDesktopSettingsStore((s) => s.setDesktopSettings);

  // Whether the user has explicitly changed the profile via the dropdown in
  // this session. When false, we always follow the default profile so that
  // changing the default in Settings takes effect immediately. Once the user
  // picks a profile from the dropdown, that choice is respected.
  const userExplicitlyChoseProfile = useRef(false);

  // The selected profile id, persisted to localStorage.
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(() => {
    const storeSettings = useDesktopSettingsStore.getState().desktopSettings;
    // If a default profile is set, pre-select it so the panel always starts on
    // the default. An explicit past selection only overrides when the user
    // opens the dropdown (tracked by userExplicitlyChoseProfile).
    if (storeSettings.defaultAiProfileId) {
      return storeSettings.defaultAiProfileId;
    }
    const stored = loadStored(PROFILE_STORAGE_KEY);
    if (!stored) return null;
    return storeSettings.aiProfiles.some((p) => p.id === stored) ? stored : null;
  });

  const deploymentProxyConfigured = hasManagedAssistantProxy();

  // The currently active profile: if the user hasn't explicitly chosen one,
  // follow the default. Otherwise respect their explicit selection.
  const activeProfile: AssistantProfile | null = useMemo(() => {
    return selectActiveAssistantProfile({
      profiles: aiProfiles,
      defaultProfileId: defaultAiProfileId,
      selectedProfileId,
      userExplicitlyChoseProfile: userExplicitlyChoseProfile.current,
      deploymentProxyConfigured,
    });
  }, [selectedProfileId, aiProfiles, defaultAiProfileId, deploymentProxyConfigured]);
  // The model picker's discovery credentials, resolved only when the picker is
  // shown. Not memoized: the runtime env it reads can change without the
  // profile changing.
  const activeProfileConfig =
    activeProfile && hasModelPicker(activeProfile.provider)
      ? configForProfile(activeProfile)
      : null;

  // Queue of model-generated code snippets (run_python / run_maplibre_js)
  // awaiting the user's approval, each with the promise resolver its tool
  // callback is blocked on. A queue (not a single slot) so two tool calls
  // dispatched before the user responds to the first don't drop the first
  // request's resolver — they are shown and resolved one at a time.
  //
  // The ref is authoritative: it's read/drained synchronously (including in the
  // unmount cleanup, where a React state updater is not guaranteed to run and
  // must not carry side effects). The state only mirrors the ref for rendering.
  type PendingCode = {
    id: number;
    tool: "run_python" | "run_maplibre_js";
    code: string;
    resolve: (approved: boolean) => void;
  };
  const codeQueueRef = useRef<PendingCode[]>([]);
  const [codeQueue, setCodeQueue] = useState<PendingCode[]>([]);
  // Once the user opts in, skip the prompt for the rest of this session.
  const alwaysAllowCodeRef = useRef(false);
  // Monotonic id so each queued prompt has a stable React key.
  const codeReqIdRef = useRef(0);

  // Stable (only touches the ref + the stable state setter) so the session
  // useMemo below can depend on it without rebuilding the session each render.
  const commitQueue = useCallback((next: PendingCode[]): void => {
    codeQueueRef.current = next;
    setCodeQueue(next);
  }, []);

  // Resolve the head request and advance the queue. "Always allow" only skips
  // *future* confirmations (via alwaysAllowCodeRef); items already queued behind
  // the head are still surfaced for individual review — otherwise a second,
  // unreviewed snippet the model queued in the same turn would be rubber-stamped.
  const decideCode = (approved: boolean, alwaysAllow: boolean): void => {
    if (approved && alwaysAllow) alwaysAllowCodeRef.current = true;
    const queue = codeQueueRef.current;
    if (queue.length === 0) return;
    const [head, ...rest] = queue;
    head.resolve(approved);
    commitQueue(rest);
  };

  // Decline every queued request (used when the run is stopped/torn down).
  const declineAllPendingCode = (): void => {
    for (const item of codeQueueRef.current) item.resolve(false);
    commitQueue([]);
  };

  // One session per mounted panel; conversation history lives inside it.
  const session = useMemo(
    () =>
      new AssistantSession({
        getMapController: () => mapControllerRef.current,
        getAppApi: () => createAppAPI(mapControllerRef),
        plugins: {
          listActivatable: listAssistantActivatablePlugins,
          activate: (pluginId) => activatePluginForAssistant(pluginId, mapControllerRef),
        },
        // Gate assistant-authored code behind an explicit confirmation (unless
        // the user has opted into always-allow for this session). Prompt-injected
        // content could otherwise make the model run code that exfiltrates data.
        confirmCodeExecution: ({ tool, code }) =>
          alwaysAllowCodeRef.current
            ? Promise.resolve(true)
            : new Promise<boolean>((resolve) => {
                const id = (codeReqIdRef.current += 1);
                commitQueue([...codeQueueRef.current, { id, tool, code, resolve }]);
              }),
      }),
    [mapControllerRef, commitQueue],
  );

  // Tear down the session and any in-flight run on unmount. Drain the queue ref
  // synchronously (resolving each pending approval as declined) so their blocked
  // tool promises don't hang; done directly on the ref, not via a state updater
  // that may never run after unmount.
  useEffect(
    () => () => {
      session.cancel();
      for (const item of codeQueueRef.current) item.resolve(false);
      codeQueueRef.current = [];
    },
    [session],
  );

  // On unmount mid-drag, tear down the drag's window listeners.
  useEffect(() => () => resizeCleanupRef.current?.(), []);

  // Track which provider keys are configured; rebuild the agent on change so a
  // newly-added key takes effect without reopening the panel. Credentials are
  // read when the agent is built, so the reset has to be explicit here — the
  // profile effect below deliberately does nothing when the profile itself is
  // unchanged, and would leave the agent on the superseded key.
  //
  // The rebuild keeps the conversation, so the next agent still knows the turns
  // on screen.
  //
  // Deferred rather than dropped while a response is streaming: rebuild() cancels
  // the in-flight agent, and that cancellation is not user-initiated, so send()'s
  // catch would surface it as an error turn and drop the reply. The effect below
  // flushes the deferred reset once the run finishes.
  useEffect(() => {
    const onEnvChange = () => {
      setHasKey(hasProviderKey());
      setProviders(availableProviders());
      if (runningRef.current) {
        envResetPendingRef.current = true;
        return;
      }
      session.rebuild();
    };
    window.addEventListener(RUNTIME_ENV_EVENT, onEnvChange);
    return () => window.removeEventListener(RUNTIME_ENV_EVENT, onEnvChange);
  }, [session]);

  // Flush a credential change that arrived mid-run, now that the run is over.
  // Nothing else would: the profile effect below no-ops when the profile itself
  // is unchanged, so without this the agent would keep serving the superseded
  // key until some later env change or profile switch happened to reset it.
  useEffect(() => {
    if (running || !envResetPendingRef.current) return;
    envResetPendingRef.current = false;
    session.rebuild();
  }, [running, session]);

  // When the default profile changes (user set a new default in Settings),
  // reset the "user explicitly chose" flag so the new default takes effect.
  // This ensures that changing the default in Settings always overrides a
  // previous dropdown selection — matching the user's mental model.
  const prevDefaultRef = useRef(defaultAiProfileId);
  if (prevDefaultRef.current !== defaultAiProfileId) {
    prevDefaultRef.current = defaultAiProfileId;
    if (userExplicitlyChoseProfile.current) {
      userExplicitlyChoseProfile.current = false;
      setSelectedProfileId(defaultAiProfileId);
      saveStored(PROFILE_STORAGE_KEY, defaultAiProfileId ?? "");
    }
  }

  // Push the active profile into the session. When no profile is available,
  // fall back to auto-resolution (which reads from the runtime env directly).
  //
  // A changed profile rebuilds the agent on the new provider and seeds it with
  // the conversation so far, so switching profiles keeps the context.
  //
  // Deferred while a response is streaming: applying a *changed* profile
  // rebuilds the agent, which cancels the in-flight one. That cancellation is not
  // user-initiated, so send()'s catch would surface it as an error turn and drop
  // the reply. The panel dropdown is disabled while running, but Settings can
  // still change the default profile, so guard here. `running` is a dependency,
  // so the latest activeProfile is applied as soon as the run finishes — and it
  // flips back to false after every turn, which re-runs this effect on turns
  // where nothing changed. setSelection compares the selection by value and
  // no-ops on those, so the agent is not rebuilt after every turn.
  useEffect(() => {
    if (running) return;
    session.setSelection(activeProfile ?? null);
  }, [activeProfile, session, running]);

  // Keep the latest turn in view while the reader is following it, so a
  // streaming reply doesn't pull someone back down who scrolled up to reread.
  // Skip when there is no conversation (e.g. the no-key setup card) so its
  // heading stays pinned to the top instead of being scrolled out of view.
  useEffect(() => {
    if (turns.length === 0 || !followOutputRef.current) return;
    const el = outputRef.current;
    if (!el) return;
    // Honour a reader scroll-up that has already moved scrollTop even if its
    // scroll event has not been dispatched yet.
    followOutputRef.current = followsAfterScroll(
      true,
      el,
      lastScrollTopRef.current,
      lastMaxScrollTopRef.current,
    );
    if (!followOutputRef.current) {
      lastScrollTopRef.current = el.scrollTop;
      lastMaxScrollTopRef.current = maxScrollTop(el);
      return;
    }
    el.scrollTop = el.scrollHeight;
    // This scroll's event fires a frame later. Measure the reader's next scroll
    // from where it left the transcript, so a scroll up in between still counts.
    lastScrollTopRef.current = el.scrollTop;
    lastMaxScrollTopRef.current = maxScrollTop(el);
  }, [turns]);

  // Making the panel taller can bring the bottom into view without a scroll
  // event (when nothing needed clamping), so a resize that reaches the bottom
  // starts following again. A resize never stops it: one that shrinks the
  // panel while following is caught up by the next streamed chunk.
  useEffect(() => {
    const el = outputRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (isAtLiveEdge(el)) {
        followOutputRef.current = true;
        lastScrollTopRef.current = el.scrollTop;
        lastMaxScrollTopRef.current = maxScrollTop(el);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Links in a reply open outside the app instead of navigating its webview
  // (system browser on the desktop, new tab on the web); see openReplyLink.
  useEffect(() => {
    const el = outputRef.current;
    if (!el) return;
    const onClick = (event: MouseEvent) => {
      // The middle button opens a link through auxclick, not click.
      if (event.type === "auxclick" && event.button !== 1) return;
      openReplyLink(event, (url) => void openExternalLink(url));
    };
    el.addEventListener("click", onClick);
    el.addEventListener("auxclick", onClick);
    return () => {
      el.removeEventListener("click", onClick);
      el.removeEventListener("auxclick", onClick);
    };
  }, []);

  // Mirror of `input` for the mount-once hand-off listener below, so it can
  // read the composer's draft without re-registering on every keystroke.
  const inputValueRef = useRef(input);
  useEffect(() => {
    inputValueRef.current = input;
  }, [input]);
  // Set when a handed-off prompt was just placed in the composer, so the effect
  // after it can focus the composer once React has rendered the new text.
  const revealDraftRef = useRef(false);

  // Take a prompt drafted elsewhere (the SQL Workspace's Fix and Explain
  // buttons): consume a parked prompt on mount (the panel was closed when it was
  // requested) and apply later requests while mounted via the event. The prompt
  // becomes the composer's draft and is not sent — a run spends the user's
  // provider credits, so sending stays their call. With no provider configured
  // the composer is not rendered yet; the draft waits in state and is there once
  // the setup card gives way to it.
  useEffect(() => {
    const applyPending = () => {
      const pending = consumePendingAssistantPrompt();
      if (pending === null) return;
      // The prompt replaces the composer's content, so park a draft in progress
      // in the prompt history first: Arrow Up brings it back. While Arrow Up is
      // showing a recalled entry, the typed draft is held in promptDraftRef and
      // the composer may hold an edited copy of the entry; park both.
      const history = promptHistoryRef.current;
      const recallIndex = promptHistoryIndexRef.current;
      const visible = inputValueRef.current.trim();
      const candidates =
        recallIndex === null
          ? [visible]
          : [
              promptDraftRef.current.trim(),
              visible === history[recallIndex]?.trim() ? "" : visible,
            ];
      for (const draft of candidates) {
        if (draft && draft !== pending.trim() && history.at(-1) !== draft) history.push(draft);
      }
      promptHistoryIndexRef.current = null;
      promptDraftRef.current = pending;
      // A repeat request for the text already in the composer changes no state,
      // so the reveal effect would not run and a set flag would fire on the
      // next keystroke instead. Arm it only when the text changes, or while the
      // code-approval dialog holds focus (the effect re-runs when it closes).
      const awaitingApproval = codeQueueRef.current.length > 0;
      revealDraftRef.current = awaitingApproval || pending !== inputValueRef.current;
      setInput(pending);
      if (!awaitingApproval) inputRef.current?.focus();
    };
    applyPending();
    window.addEventListener(ASSISTANT_PROMPT_EVENT, applyPending);
    return () => window.removeEventListener(ASSISTANT_PROMPT_EVENT, applyPending);
  }, []);

  /**
   * Runs one prompt through the agent and streams it into the transcript.
   *
   * @param prompt - The already-trimmed request.
   * @param options.spoken - Whether it was dictated, so the reply is read back.
   */
  const runPrompt = async (prompt: string, options: { spoken?: boolean } = {}) => {
    if (!prompt || runningRef.current || !hasKey) return;
    // New intent supersedes old, typed as much as spoken: a reply still being
    // read aloud answers the previous question, and the run that produced it has
    // already been marked finished, so nothing else would stop it talking over
    // this one.
    voiceRef.current?.silence();
    const history = promptHistoryRef.current;
    if (history.at(-1) !== prompt) history.push(prompt);
    promptHistoryIndexRef.current = null;
    promptDraftRef.current = "";
    runningRef.current = true;
    const myGeneration = (sendGenerationRef.current += 1);
    setRunning(true);
    setInput("");
    // Only a dictated run drives the voice status. Typing while the microphone
    // happens to be open would otherwise flip the strip to "Working on what you
    // said…", claiming it heard something the user only typed.
    if (options.spoken) voiceRef.current?.notifyRunStart();
    // Accumulated separately from the transcript turn so the spoken reply is
    // the whole answer, read once at the end, rather than a stream of fragments.
    let replyText = "";
    // Whether the run ended in a shown error, as opposed to finishing or being
    // stopped by the user.
    let failed = false;
    // Turns are tracked by stable id (not array index), so updaters stay pure —
    // safe under React Strict Mode / concurrent re-invocation — and a stale
    // generator from a stopped/cleared run can no longer corrupt a new one.
    const userId = (turnIdRef.current += 1);
    const assistantId = (turnIdRef.current += 1);
    // Sending is a request to see the answer, wherever the reader had scrolled.
    followOutputRef.current = true;
    if (outputRef.current) {
      lastScrollTopRef.current = outputRef.current.scrollTop;
      lastMaxScrollTopRef.current = maxScrollTop(outputRef.current);
    }
    setTurns((prev) => [
      ...prev,
      { id: userId, role: "user", text: prompt },
      { id: assistantId, role: "assistant", text: "" },
    ]);

    try {
      for await (const event of session.stream(prompt)) {
        if (event.type === "text") {
          replyText += event.text;
          setTurns((prev) =>
            prev.map((turn) =>
              turn.id === assistantId ? { ...turn, text: turn.text + event.text } : turn,
            ),
          );
        } else {
          const label = describeTool(event.name, event.input);
          const detail = event.error ? (label ? `${label} — ${event.error}` : event.error) : label;
          const toolId = (turnIdRef.current += 1);
          setTurns((prev) => {
            const index = prev.findIndex((turn) => turn.id === assistantId);
            // The streaming turn was cleared (Clear/Stop) — drop the late event
            // instead of ghosting it back into an empty transcript.
            if (index < 0) return prev;
            const next = [...prev];
            next.splice(index, 0, {
              id: toolId,
              role: "tool",
              tool: event.name,
              text: detail,
              failed: Boolean(event.error),
              routed: event.routed,
            });
            return next;
          });
        }
      }
    } catch (error) {
      // A user-initiated stop rejects the stream; that isn't an error to show.
      // Compare against myGeneration so a newer send can't unmask this older
      // run's cancellation as a failure.
      if (cancelledGenerationRef.current !== myGeneration) {
        failed = true;
        const message =
          (activeProfile?.provider ?? resolveProviderConfig()?.provider) === "ollama" &&
          isOllamaNetworkFailure(error)
            ? withOllamaOriginHint(t("settings.ai.ollamaNetworkFailure"))
            : error instanceof Error
              ? error.message
              : String(error);
        const errorId = (turnIdRef.current += 1);
        setTurns((prev) => [...prev, { id: errorId, role: "error", text: message }]);
      }
    } finally {
      // Drop the assistant turn if it never produced text (e.g. tool-only run).
      setTurns((prev) =>
        prev.filter(
          (turn) => !(turn.id === assistantId && turn.role === "assistant" && !turn.text),
        ),
      );
      // Only clear the running state if no newer send has superseded this one
      // (e.g. the user stopped and immediately sent again).
      if (sendGenerationRef.current === myGeneration) {
        runningRef.current = false;
        setRunning(false);
        // Speak before ending the run: a push-to-talk session whose microphone
        // has already closed stays alive only for a reply that is under way, so
        // the other order would end the session and swallow the answer.
        //
        // A dictated question gets a spoken answer; a typed one stays silent
        // even while the microphone is open. A run the user stopped says
        // nothing at all — Stop already silenced the session, and an open-mic
        // session stays active, so reading out the half of the answer that had
        // arrived would talk over the cancellation. A run that *failed* does
        // get a word: the whole point of voice mode is not having to watch the
        // screen, so a silent failure leaves the user waiting on an answer that
        // is never coming.
        if (options.spoken && cancelledGenerationRef.current !== myGeneration) {
          // Failure wins over whatever text arrived first: a run that threw
          // part-way leaves a truncated answer, and reading that out as though
          // it were the whole thing is worse than saying it did not go through.
          if (failed) voiceRef.current?.speakReply(t("assistant.voice.failed"));
          else if (replyText) voiceRef.current?.speakReply(replyText);
        }
        if (options.spoken) voiceRef.current?.notifyRunEnd();
      }
    }
  };

  /** Sends the composer's draft. */
  const send = () => runPrompt(input.trim());

  /**
   * Cancels the agent run in flight, leaving voice mode alone.
   *
   * Separate from {@link stop} because a spoken interruption runs through here
   * on its way into the next turn: telling the voice session the run ended
   * would let it conclude the turn is over — a push-to-talk recognizer has
   * already closed by then — and shut the session down a moment before the new
   * turn tries to start on it.
   */
  const cancelRun = () => {
    cancelledGenerationRef.current = sendGenerationRef.current;
    session.cancel();
    // Decline any code awaiting approval so a stopped run doesn't leave the
    // confirmation prompt (and its blocked tool promises) hanging.
    declineAllPendingCode();
    runningRef.current = false;
    setRunning(false);
  };

  const stop = () => {
    cancelRun();
    // Stop is "be quiet now", so it silences a reply already being read aloud —
    // notifyRunEnd alone would let the session talk on to the end of the answer
    // the user just cancelled — and drops the session out of its working state.
    voiceRef.current?.silence();
    voiceRef.current?.notifyRunEnd();
  };

  /** The phrase the microphone is hearing right now, previewed but not sent. */
  const [voiceInterim, setVoiceInterim] = useState("");

  /**
   * Voice command mode. Its callbacks fire from the speech session's own event
   * loop rather than from a render, so they go through the refs that already
   * back the send guards instead of closing over this render's state.
   */
  const voice = useVoiceCommands({
    enabled: hasKey,
    onInterim: setVoiceInterim,
    onTranscript: (text) => {
      setVoiceInterim("");
      const prompt = text.trim();
      if (!prompt) return;
      // New intent supersedes old: a phrase spoken while the assistant is still
      // answering cancels that run instead of queueing behind it. Only the run —
      // the session has to survive into the turn starting on the next line.
      if (runningRef.current) cancelRun();
      void runPrompt(prompt, { spoken: true });
    },
  });
  const voiceRef = useRef(voice);
  voiceRef.current = voice;
  const voiceActive = voice.status !== "idle" && voice.status !== "error";
  // A live phrase takes the status line, but never the live region (see below).
  const showVoiceInterim = Boolean(voiceInterim) && !voice.errorKey;

  // Clear the transcript and the agent's conversation history (so the next
  // message starts fresh), stopping any in-flight run first.
  const clearConversation = () => {
    stop();
    followOutputRef.current = true;
    lastScrollTopRef.current = 0;
    lastMaxScrollTopRef.current = 0;
    setTurns([]);
    session.reset();
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (
      isSendKey(
        {
          key: event.key,
          shiftKey: event.shiftKey,
          altKey: event.altKey,
          isComposing: event.nativeEvent.isComposing,
          keyCode: event.nativeEvent.keyCode,
        },
        Boolean(input.trim()) && !runningRef.current && hasKey,
      )
    ) {
      event.preventDefault();
      void send();
      return;
    }

    if (
      (event.key !== "ArrowUp" && event.key !== "ArrowDown") ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.nativeEvent.isComposing
    ) {
      return;
    }

    const history = promptHistoryRef.current;
    if (history.length === 0) return;

    // The arrows still move the caret inside a draft: recall only from a
    // collapsed caret at the very start (Up) or very end (Down). A textarea
    // soft-wraps long text into several visual lines with no newline of its
    // own, so counting newlines would recall while the caret is still inside
    // the draft; the absolute edges are the only unambiguous test.
    const { selectionStart, selectionEnd, value } = event.currentTarget;
    if (selectionStart !== selectionEnd) return;
    if (event.key === "ArrowUp" && selectionStart !== 0) return;
    if (event.key === "ArrowDown" && selectionEnd !== value.length) return;

    const currentIndex = promptHistoryIndexRef.current;
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (currentIndex === null) {
        promptDraftRef.current = input;
        promptHistoryIndexRef.current = history.length - 1;
      } else {
        promptHistoryIndexRef.current = Math.max(0, currentIndex - 1);
      }
      setInput(history[promptHistoryIndexRef.current]);
      return;
    }

    if (currentIndex === null) return;
    event.preventDefault();
    if (currentIndex < history.length - 1) {
      promptHistoryIndexRef.current = currentIndex + 1;
      setInput(history[currentIndex + 1]);
    } else {
      promptHistoryIndexRef.current = null;
      setInput(promptDraftRef.current);
    }
  };

  const onProfileChange = (profileId: string) => {
    userExplicitlyChoseProfile.current = true;
    setSelectedProfileId(profileId);
    saveStored(PROFILE_STORAGE_KEY, profileId);
  };

  const onModelChange = (modelId: string) => {
    if (!activeProfile) return;
    const current = useDesktopSettingsStore.getState().desktopSettings;
    setDesktopSettings({
      ...current,
      aiProfiles: current.aiProfiles.map((profile) =>
        profile.id === activeProfile.id ? { ...profile, modelId } : profile,
      ),
    });
  };

  // Drag the top edge to resize the panel height. Mirrors the Python Console:
  // writes are throttled to one DOM mutation per frame and committed to state on
  // mouseup, and the panel-resize events let MapCanvas pause pointer handling.
  const startResize = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const startY = event.clientY;
    const startHeight = height;
    let nextHeight = startHeight;
    let frame: number | null = null;
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
    window.dispatchEvent(new Event(PANEL_RESIZE_START_EVENT));

    const onMove = (moveEvent: MouseEvent) => {
      const available = Math.max(MIN_PANEL_HEIGHT, window.innerHeight - 180);
      const maxHeight = Math.min(MAX_PANEL_HEIGHT, available);
      nextHeight = Math.min(
        maxHeight,
        Math.max(MIN_PANEL_HEIGHT, startHeight + startY - moveEvent.clientY),
      );
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        if (sectionRef.current) {
          sectionRef.current.style.height = `${nextHeight}px`;
        }
      });
    };

    const finish = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", finish);
      resizeCleanupRef.current = null;
      if (frame !== null) window.cancelAnimationFrame(frame);
      setHeight(nextHeight);
      window.dispatchEvent(new Event(PANEL_RESIZE_END_EVENT));
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", finish);
    resizeCleanupRef.current = finish;
  };

  // Show the onboarding setup card only when no provider is configured, no run
  // is in flight, and there is no conversation to preserve. Gating on `running`
  // keeps the Stop button reachable if a key is removed mid-run; gating on
  // `turns.length` keeps a finished conversation visible afterwards instead of
  // hiding it behind the setup card (it returns when the user clears the chat).
  const showSetup = !hasKey && !running && turns.length === 0;

  // When the panel leaves the setup card for the chat input (e.g. the user just
  // added their first provider key), focus the input so they can type at once.
  const prevShowSetupRef = useRef(showSetup);
  useEffect(() => {
    if (prevShowSetupRef.current && !showSetup) inputRef.current?.focus();
    prevShowSetupRef.current = showSetup;
  }, [showSetup]);

  // Focus the composer on a handed-off draft and show it from its first line.
  // Re-checked when the setup card gives way to the composer, which is when a
  // draft handed off before a provider was configured first has a textarea.
  // Focusing a textarea scrolls to the caret at the end, which would leave only
  // the closing lines of the quoted query in the two visible rows; the opening
  // instruction is what tells the user what they are about to send.
  // Deferred while the code-approval dialog is open, so focus stays in its
  // trap; re-checked when the queue empties.
  useEffect(() => {
    if (!revealDraftRef.current) return;
    if (codeQueue.length > 0) return;
    const el = inputRef.current;
    if (!el) return;
    revealDraftRef.current = false;
    el.focus();
    el.scrollTop = 0;
  }, [input, showSetup, codeQueue.length]);

  return (
    <section
      ref={sectionRef}
      aria-label={t("assistant.title")}
      className="geolibre-bottom-panel relative flex shrink-0 flex-col border-t bg-card"
      style={{ height }}
    >
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={t("assistant.resize")}
        className="absolute -top-1 left-0 right-0 z-20 h-2 cursor-row-resize select-none border-t border-transparent hover:border-primary"
        onMouseDown={startResize}
      />
      <div className="flex items-center gap-2 border-b px-3 py-1.5">
        <Sparkles className="h-4 w-4 text-muted-foreground" />
        <span className="text-sm font-semibold">{t("assistant.title")}</span>
        {running ? (
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin" />
            {t("assistant.thinking")}
          </span>
        ) : null}
        <div className="ms-auto flex items-center gap-1">
          {hasKey && aiProfiles.length > 0 ? (
            <>
              <Select
                aria-label={t("assistant.profile")}
                className="h-8 w-auto max-w-[160px] text-xs"
                value={activeProfile?.id ?? ""}
                disabled={running}
                onChange={(event) => onProfileChange(event.target.value)}
              >
                {deploymentProxyConfigured ? (
                  <option value="">{t("assistant.deploymentProxy")}</option>
                ) : null}
                {aiProfiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {profile.name}
                  </option>
                ))}
              </Select>
              {activeProfile && PROVIDER_MODELS[activeProfile.provider].length > 0 ? (
                hasModelPicker(activeProfile.provider) ? (
                  <ProviderModelPicker
                    key={activeProfile.id}
                    provider={activeProfile.provider}
                    apiKey={activeProfileConfig?.apiKey}
                    bedrockAuth={bedrockAuthFromConfig(activeProfileConfig)}
                    value={activeProfile.modelId || defaultModelFor(activeProfile.provider)}
                    onChange={onModelChange}
                    disabled={running}
                    compact
                  />
                ) : (
                  <Select
                    aria-label={t("assistant.model")}
                    className="h-8 w-auto max-w-[180px] text-xs"
                    value={activeProfile.modelId || defaultModelFor(activeProfile.provider)}
                    disabled={running}
                    onChange={(event) => onModelChange(event.target.value)}
                  >
                    {[
                      ...new Set(
                        [activeProfile.modelId, ...PROVIDER_MODELS[activeProfile.provider]].filter(
                          Boolean,
                        ),
                      ),
                    ].map((modelId) => (
                      <option key={modelId} value={modelId}>
                        {modelId}
                      </option>
                    ))}
                  </Select>
                )
              ) : null}
            </>
          ) : null}
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            title={t("assistant.clear")}
            onClick={clearConversation}
          >
            <Eraser className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            title={t("assistant.close")}
            onClick={() => setAssistantOpen(false)}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      <div
        ref={outputRef}
        onScroll={(event) => {
          const el = event.currentTarget;
          followOutputRef.current = followsAfterScroll(
            followOutputRef.current,
            el,
            lastScrollTopRef.current,
            lastMaxScrollTopRef.current,
          );
          lastScrollTopRef.current = el.scrollTop;
          lastMaxScrollTopRef.current = maxScrollTop(el);
        }}
        className="flex-1 space-y-2 overflow-auto px-3 py-2 text-sm leading-relaxed"
      >
        {showSetup ? (
          // No provider yet: show only the setup card. The capability blurb and
          // input box stay hidden until a provider is configured, so we never
          // invite a prompt the assistant can't run (issue #547). The action
          // button lives in the footer below so it stays visible if the list
          // grows past the panel height.
          <div className="mx-auto flex max-w-md flex-col gap-2.5">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 shrink-0 text-primary" />
              <p className="font-medium text-foreground">{t("assistant.setupTitle")}</p>
            </div>
            <p className="text-muted-foreground">{t("assistant.setupStatus")}</p>
            <div className="rounded-md border bg-muted/40 p-2">
              <p className="mb-1.5 text-xs font-medium text-foreground">
                {t("assistant.setupProviders")}
              </p>
              <ul aria-label={t("assistant.setupProviders")} className="space-y-1">
                {SETUP_PROVIDERS.filter(
                  ({ id }) => id !== "chatgpt" || isChatGptSignInAvailable(),
                ).map(({ id, envs }) => (
                  <li key={id} className="flex items-start justify-between gap-3 text-xs">
                    <span className="shrink-0 text-foreground">{PROVIDER_LABELS[id]}</span>
                    {/* One chip per variable so a multi-credential provider
                        never reads as a single oddly-named env var. */}
                    <span className="flex flex-wrap justify-end gap-x-1 gap-y-0.5 text-end font-mono text-[11px] text-muted-foreground">
                      {envs.length === 0 ? (
                        <span className="font-sans">{t("assistant.setupSignIn")}</span>
                      ) : null}
                      {envs.map((name, index) => (
                        <span key={name} className="whitespace-nowrap">
                          {index > 0 ? (
                            <span className="me-1 text-muted-foreground/60">+</span>
                          ) : null}
                          <code>{name}</code>
                        </span>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        ) : turns.length === 0 ? (
          <p className="text-muted-foreground">{t("assistant.intro")}</p>
        ) : (
          turns.map((turn) => {
            if (turn.role === "tool") {
              return (
                <div
                  key={turn.id}
                  className={cn(
                    "flex items-start gap-1.5 font-mono text-xs",
                    turn.failed ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  <Wrench className="mt-0.5 h-3 w-3 shrink-0" />
                  <span className="break-all">
                    <span className="font-semibold">{turn.tool}</span>
                    {turn.routed ? (
                      <span
                        className="ms-1 rounded-sm border px-1 py-px text-[0.65rem] align-middle"
                        title={t("assistant.fastPath.routedHint")}
                      >
                        {t("assistant.fastPath.routed")}
                      </span>
                    ) : null}
                    {turn.text ? ` · ${turn.text}` : ""}
                  </span>
                </div>
              );
            }
            if (turn.role === "error") {
              return (
                <p key={turn.id} className="flex items-start gap-1.5 text-xs text-destructive">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{turn.text}</span>
                </p>
              );
            }
            if (turn.role === "user") {
              return (
                <div key={turn.id} className="whitespace-pre-wrap font-medium text-foreground">
                  {`❯ ${turn.text}`}
                </div>
              );
            }
            // Assistant replies are markdown — render (and sanitize) them.
            return (
              <div
                key={turn.id}
                className={cn(
                  "text-foreground",
                  "[&_p]:my-1 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0",
                  "[&_ul]:my-1 [&_ul]:list-disc [&_ul]:ps-5",
                  "[&_ol]:my-1 [&_ol]:list-decimal [&_ol]:ps-5",
                  "[&_a]:text-primary [&_a]:underline",
                  "[&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-xs",
                  "[&_pre]:my-1 [&_pre]:overflow-auto [&_pre]:rounded [&_pre]:bg-muted [&_pre]:p-2",
                  "[&_pre_code]:bg-transparent [&_pre_code]:p-0",
                )}
                dangerouslySetInnerHTML={{
                  __html: renderAssistantMarkdown(turn.text),
                }}
              />
            );
          })
        )}
      </div>

      {showSetup ? (
        // Keep the call to action pinned to the bottom so it is reachable even
        // when the provider list scrolls.
        <div className="border-t px-3 py-2">
          <Button size="sm" className="w-full" onClick={() => openSettingsSection("ai")}>
            <Settings className="me-1 h-4 w-4" />
            {t("assistant.setupOpenSettings")}
          </Button>
        </div>
      ) : (
        <div className="border-t">
          {voice.supported && (voiceActive || voice.errorKey) ? (
            <div className="flex items-center gap-2 px-3 pt-2 text-xs">
              {/* Bars are driven per frame straight from the analyser (see
                  useVoiceCommands), which is why they carry no React state. */}
              <div
                ref={voice.visualizerRef}
                aria-hidden="true"
                className="flex h-4 shrink-0 items-end gap-px"
              >
                {Array.from({ length: VOICE_VISUALIZER_BARS }, (_, index) => (
                  <span
                    key={index}
                    className={cn(
                      "w-0.5 rounded-full",
                      "h-[calc(2px_+_var(--voice-level,0)_*_14px)]",
                      voice.errorKey ? "bg-destructive/50" : "bg-primary/70",
                    )}
                  />
                ))}
              </div>
              {/* The live region carries the status only. The interim preview
                  is revised several times a second, and a polite region would
                  queue and read back every revision of a half-heard phrase. */}
              <span
                aria-live="polite"
                className={cn(
                  "truncate",
                  voice.errorKey ? "text-destructive" : "text-muted-foreground",
                  // Yields the line to the preview without leaving the
                  // accessibility tree: the status text itself is unchanged, so
                  // this does not re-announce it.
                  showVoiceInterim && "sr-only",
                )}
              >
                {voice.errorKey ? t(voice.errorKey) : t(voiceStatusKey(voice.status, voice.mode))}
              </span>
              {showVoiceInterim ? (
                <span aria-hidden="true" className="truncate text-muted-foreground">
                  {voiceInterim}
                </span>
              ) : null}
            </div>
          ) : null}
          <div className="flex items-end gap-2 px-3 py-2">
            <Textarea
              ref={inputRef}
              value={input}
              onChange={(event) => {
                setInput(event.target.value);
                if (promptHistoryIndexRef.current === null) {
                  promptDraftRef.current = event.target.value;
                }
              }}
              onKeyDown={onKeyDown}
              placeholder={t("assistant.placeholder")}
              spellCheck
              rows={2}
              // Stays disabled if the key is removed mid-run; the Stop button is a
              // separate control, so it remains reachable until the run ends.
              disabled={!hasKey}
              className="min-h-[2.5rem] flex-1 resize-none text-sm"
            />
            {voice.supported ? (
              <>
                {voice.canSpeak ? (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-9 w-9 shrink-0"
                    aria-pressed={voice.speakReplies}
                    title={t(
                      voice.speakReplies
                        ? "assistant.voice.muteReplies"
                        : "assistant.voice.speakRepliesTitle",
                    )}
                    onClick={() => voice.setSpeakReplies(!voice.speakReplies)}
                  >
                    {voice.speakReplies ? (
                      <Volume2 className="h-4 w-4" />
                    ) : (
                      <VolumeX className="h-4 w-4 text-muted-foreground" />
                    )}
                  </Button>
                ) : null}
                <Button
                  variant={voiceActive ? "default" : "outline"}
                  size="icon"
                  className="h-9 w-9 shrink-0"
                  aria-pressed={voiceActive}
                  disabled={!hasKey}
                  title={t(voiceActive ? "assistant.voice.stop" : "assistant.voice.start")}
                  onClick={(event) => {
                    // Space activates a focused button natively, so a hold that
                    // is claiming push-to-talk must not also toggle this off.
                    // An open mic is the exception: Space never claims there, so
                    // a click must still stop it even with a hand resting on the
                    // spacebar — and a real mouse click is honoured either way.
                    if (
                      shouldIgnoreVoiceButtonClick(
                        voice.spaceHeld && voice.mode !== "open-mic",
                        event.detail,
                      )
                    ) {
                      return;
                    }
                    voice.toggle();
                  }}
                >
                  <Mic className={cn("h-4 w-4", voice.status === "listening" && "animate-pulse")} />
                </Button>
              </>
            ) : null}
            {running ? (
              <Button size="sm" variant="outline" onClick={stop} title={t("assistant.stop")}>
                <Square className="me-1 h-4 w-4" />
                {t("assistant.stop")}
              </Button>
            ) : (
              <Button
                size="sm"
                onClick={() => void send()}
                disabled={!hasKey || !input.trim()}
                title={t("assistant.sendHint")}
              >
                <Send className="me-1 h-4 w-4" />
                {t("assistant.send")}
              </Button>
            )}
          </div>
        </div>
      )}

      {codeQueue.length > 0 ? (
        <CodeApprovalOverlay
          key={codeQueue[0].id}
          tool={codeQueue[0].tool}
          code={codeQueue[0].code}
          onDecide={decideCode}
        />
      ) : null}
    </section>
  );
}

/**
 * Modal shown before the assistant runs a `run_python` / `run_maplibre_js`
 * snippet. Displays the code and requires an explicit decision, with an opt-in
 * to skip the prompt for the rest of the session.
 */
function CodeApprovalOverlay({
  tool,
  code,
  onDecide,
}: {
  tool: "run_python" | "run_maplibre_js";
  code: string;
  onDecide: (approved: boolean, alwaysAllow: boolean) => void;
}) {
  const { t } = useTranslation();
  const [alwaysAllow, setAlwaysAllow] = useState(false);
  const language = tool === "run_python" ? "Python" : "JavaScript";
  // Move focus to the safe default (Decline) when the prompt opens so keyboard
  // users land inside the dialog, and let Escape dismiss it as a decline.
  const dialogRef = useRef<HTMLDivElement>(null);
  const declineRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    declineRef.current?.focus();
  }, []);
  return (
    <div className="absolute inset-0 z-30 flex items-center justify-center bg-background/80 p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("assistant.codeApprovalTitle")}
        // Scrolls when the panel is too short for it (a short window shrinks
        // the panel), so the checkbox and buttons stay reachable. The code
        // shrinks first, but only to a few lines (`min-h-16`) rather than
        // away: it is what the user is approving.
        className="flex max-h-full w-full max-w-md flex-col gap-3 overflow-y-auto rounded-lg border bg-card p-4 shadow-lg"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            onDecide(false, false);
            return;
          }
          // Trap Tab within this security-critical dialog so a keyboard user
          // can't move focus to background controls while the prompt is open.
          if (event.key === "Tab") {
            const focusables = dialogRef.current?.querySelectorAll<HTMLElement>(
              'button, input, [href], [tabindex]:not([tabindex="-1"])',
            );
            if (!focusables || focusables.length === 0) return;
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            const active = document.activeElement;
            if (event.shiftKey && active === first) {
              event.preventDefault();
              last.focus();
            } else if (!event.shiftKey && active === last) {
              event.preventDefault();
              first.focus();
            }
          }
        }}
      >
        <div className="flex items-center gap-2">
          <ShieldAlert className="h-4 w-4 text-amber-500" />
          <span className="text-sm font-semibold">{t("assistant.codeApprovalTitle")}</span>
        </div>
        <p className="text-xs text-muted-foreground">
          {t("assistant.codeApprovalBody", { language })}
        </p>
        <pre className="max-h-48 min-h-16 overflow-auto whitespace-pre-wrap rounded border bg-muted p-2 text-xs [overflow-wrap:anywhere]">
          <code>{code}</code>
        </pre>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={alwaysAllow}
            onChange={(event) => setAlwaysAllow(event.target.checked)}
          />
          {t("assistant.codeApprovalAlways")}
        </label>
        <div className="flex justify-end gap-2">
          <Button
            ref={declineRef}
            size="sm"
            variant="outline"
            onClick={() => onDecide(false, false)}
          >
            {t("assistant.codeApprovalDecline")}
          </Button>
          <Button size="sm" onClick={() => onDecide(true, alwaysAllow)}>
            {t("assistant.codeApprovalRun")}
          </Button>
        </div>
      </div>
    </div>
  );
}
