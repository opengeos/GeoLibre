/**
 * Pure persistence, tool-summary, and voice-status helpers extracted from
 * `AssistantPanel.tsx`.
 */

import type { VoiceMode, VoiceStatus } from "../../../lib/assistant/voice-session";

/** One rendered line in the conversation transcript. */
export interface Turn {
  /** Stable, monotonic id — used as the React key and to target updates. */
  id: number;
  role: "user" | "assistant" | "tool" | "warning" | "error";
  text: string;
  /** Tool name for `role === "tool"`. */
  tool?: string;
  /** Whether the fast path routed this call instead of the model. */
  routed?: boolean;
  /** Whether a tool call errored. */
  failed?: boolean;
}

/** Read a persisted string setting, ignoring storage failures. */
export function loadStored(key: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Persist a string setting; ignore quota/privacy-mode failures. */
export function saveStored(key: string, value: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Best-effort persistence only.
  }
}

/** Short human-readable summary of a finished tool call. */
export function describeTool(name: string, input: unknown): string {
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
 */
export function voiceStatusKey(status: VoiceStatus, mode: VoiceMode | null) {
  if (status === "executing") return "assistant.voice.working" as const;
  if (status === "speaking") return "assistant.voice.speaking" as const;
  if (mode === "push-to-talk") return "assistant.voice.releaseToSend" as const;
  return "assistant.voice.listening" as const;
}
