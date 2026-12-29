/**
 * Advanced (opt-in) switches, persisted in localStorage.
 *
 * `javascriptExpressions` lets the Field Calculator compile with `new Function`
 * again instead of the sandboxed evaluator. Off by default; the dialog shows
 * the switch under an "Advanced" heading with the warning that a JavaScript
 * expression can reach everything the page can.
 */
import { useSyncExternalStore } from "react";

export interface AdvancedSettings {
  javascriptExpressions: boolean;
}

export const ADVANCED_SETTINGS_KEY = "geolibre.advancedSettings";

const DEFAULTS: AdvancedSettings = { javascriptExpressions: false };
const listeners = new Set<() => void>();
let cache: AdvancedSettings | null = null;
let storageOverride: Pick<Storage, "getItem" | "setItem"> | null | undefined;

function storage(): Pick<Storage, "getItem" | "setItem"> | null {
  if (storageOverride !== undefined) return storageOverride;
  try {
    // `window` guard: Node 22+ exposes an experimental `localStorage` global
    // that warns on access, and tests run there.
    return typeof window === "undefined" || typeof localStorage === "undefined"
      ? null
      : localStorage;
  } catch {
    return null;
  }
}

/** Test hook: use another storage (or none with `null`); `undefined` restores the default. */
export function setAdvancedSettingsStorage(
  next: Pick<Storage, "getItem" | "setItem"> | null | undefined,
): void {
  storageOverride = next;
  cache = null;
}

function read(): AdvancedSettings {
  if (cache) return cache;
  const raw = storage()?.getItem(ADVANCED_SETTINGS_KEY);
  let parsed: Partial<AdvancedSettings> = {};
  if (raw) {
    try {
      const value: unknown = JSON.parse(raw);
      if (value && typeof value === "object") parsed = value as Partial<AdvancedSettings>;
    } catch {
      parsed = {};
    }
  }
  cache = { javascriptExpressions: parsed.javascriptExpressions === true };
  return cache;
}

export function getAdvancedSettings(): AdvancedSettings {
  return read();
}

export function setAdvancedSetting<K extends keyof AdvancedSettings>(
  key: K,
  value: AdvancedSettings[K],
): void {
  cache = { ...read(), [key]: value };
  try {
    storage()?.setItem(ADVANCED_SETTINGS_KEY, JSON.stringify(cache));
  } catch {
    // Private mode or quota: the in-memory value still applies to this session.
  }
  for (const listener of listeners) listener();
}

/** Test hook: forget the cached value so the next read hits storage. */
export function resetAdvancedSettingsCache(): void {
  cache = null;
  for (const listener of listeners) listener();
}

export function subscribeAdvancedSettings(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Whether `new Function` expressions are enabled (advanced toggle). */
export function javascriptExpressionsEnabled(): boolean {
  return read().javascriptExpressions || DEFAULTS.javascriptExpressions;
}

export function useAdvancedSettings(): AdvancedSettings {
  return useSyncExternalStore(subscribeAdvancedSettings, read, () => DEFAULTS);
}
