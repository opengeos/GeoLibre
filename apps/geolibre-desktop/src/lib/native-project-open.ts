import i18next from "i18next";
import { afterI18nInit } from "./after-i18n-init";
import { isTauri } from "./is-tauri";
import { notify } from "./notify";
import { isPrimaryWorkspaceWindow } from "./project-window";

/**
 * Tells the user that a project file the operating system handed over (a
 * double-click, "Open with") could not be picked up, so nothing opening is not
 * a mystery.
 */
function notifyProjectPathsUnreadable(error: unknown): void {
  afterI18nInit(() =>
    notify.error(i18next.t("notifications.nativeProjectPathFailed"), {
      dedupeKey: "native-project-paths",
      error,
    }),
  );
}

const OPEN_PROJECT_FILES_EVENT = "open-project-files";

export interface WindowLaunchIntent {
  mode: "new" | "file" | string;
  path?: string | null;
}

let startupPaths: string[] = [];
let deferredPaths: string[] = [];
let blankNewWindowLaunch = false;
let currentWindowIsPrimary = true;

async function takePendingProjectPaths(): Promise<string[]> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string[]>("take_pending_project_paths");
}

async function takeWindowLaunchIntent(): Promise<WindowLaunchIntent | null> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<WindowLaunchIntent | null>("take_window_launch_intent");
}

async function detectPrimaryWindow(): Promise<boolean> {
  try {
    const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
    return getCurrentWebviewWindow().label === "main";
  } catch {
    return true;
  }
}

/** Capture launch-time file paths and per-window launch intent before React chooses the startup workspace. */
export async function initializeNativeProjectOpen(): Promise<void> {
  if (!isTauri()) return;
  blankNewWindowLaunch = false;
  startupPaths = [];
  deferredPaths = [];
  currentWindowIsPrimary = await detectPrimaryWindow();

  try {
    const intent = await takeWindowLaunchIntent();
    if (intent) {
      if (intent.mode === "new") {
        blankNewWindowLaunch = true;
        return;
      }
      if (intent.mode === "file" && typeof intent.path === "string" && intent.path.trim()) {
        startupPaths = [intent.path.trim()];
        return;
      }
    }
  } catch (error) {
    console.warn("[GeoLibre] Could not read window launch intent", error);
  }

  // Only the primary window drains the process-wide argv/fallback queue so
  // secondary workspace windows never race it for OS-delivered files.
  if (!currentWindowIsPrimary) {
    blankNewWindowLaunch = true;
    return;
  }

  try {
    const paths = await takePendingProjectPaths();
    startupPaths = paths.slice(0, 1);
    deferredPaths.push(...paths.slice(1));
  } catch (error) {
    console.error("[GeoLibre] Could not read project paths supplied at launch", error);
    notifyProjectPathsUnreadable(error);
  }
}

/** Return the first OS-opened project selected for this launch. */
export function initialNativeProjectPath(): string | null {
  return startupPaths[0] ?? null;
}

/** True when this desktop window was explicitly opened as a blank new window. */
export function isBlankNewWindowLaunch(): boolean {
  return blankNewWindowLaunch;
}

/** Reset module state for unit tests. */
export function resetNativeProjectOpenStateForTests(options?: {
  startupPath?: string | null;
  blankNewWindow?: boolean;
  isPrimary?: boolean;
}): void {
  startupPaths = options?.startupPath ? [options.startupPath] : [];
  deferredPaths = [];
  blankNewWindowLaunch = options?.blankNewWindow ?? false;
  currentWindowIsPrimary = options?.isPrimary ?? true;
}

/**
 * Listen for project files opened after the desktop shell has mounted.
 *
 * Registering the event listener before draining the native queue closes both
 * startup races: a path delivered just before registration remains queued, and
 * one delivered just after registration triggers another drain.
 */
export async function listenForNativeProjectOpen(
  openPath: (path: string) => Promise<unknown>,
): Promise<() => void> {
  if (!isTauri()) return () => undefined;

  const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  let disposed = false;
  let draining = false;
  let drainRequested = false;

  const drain = async (): Promise<void> => {
    drainRequested = true;
    if (draining) return;
    draining = true;
    try {
      while (drainRequested && !disposed) {
        drainRequested = false;
        const paths = deferredPaths.splice(0);
        try {
          paths.push(...(await takePendingProjectPaths()));
        } catch (error) {
          console.error("[GeoLibre] Could not read an opened project path", error);
          notifyProjectPathsUnreadable(error);
        }
        for (const path of paths) {
          if (disposed) return;
          try {
            await openPath(path);
          } catch (error) {
            console.error(`[GeoLibre] Could not open project "${path}"`, error);
          }
        }
      }
    } finally {
      draining = false;
    }
  };

  // Listen on this webview window specifically so Rust's `EventTarget::webview_window`
  // deliveries reach whichever surviving workspace window Rust selects if `main` closed.
  const unlisten = await getCurrentWebviewWindow().listen<void>(OPEN_PROJECT_FILES_EVENT, () => {
    void drain();
  });
  // Drain if this window is primary now (either `main` or the surviving
  // fallback workspace window promoted after `main` closed).
  if (currentWindowIsPrimary || (await isPrimaryWorkspaceWindow())) {
    await drain();
  }

  return () => {
    disposed = true;
    unlisten();
  };
}
