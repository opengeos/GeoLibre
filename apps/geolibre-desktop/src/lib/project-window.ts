import { DEFAULT_PROJECT_NAME } from "@geolibre/core";
import i18next from "i18next";
import { isDesktopRuntime, isMobile } from "./is-mobile";
import { isTauri } from "./is-tauri";
import { notify } from "./notify";

/** True when opening a second workspace window/tab is supported (desktop or web, not mobile Tauri). */
export function canOpenNewProjectWindow(): boolean {
  return !isTauri() || !isMobile();
}

/** True when opening a local project file in another native window is supported (desktop Tauri). */
export function canOpenLocalProjectInNewWindow(): boolean {
  return isDesktopRuntime();
}

/**
 * Query parameter used on the web build to open a clean blank workspace in a
 * new browser tab or window without restoring a previous project URL.
 */
export const NEW_WINDOW_QUERY_PARAM = "windowMode";
export const NEW_WINDOW_QUERY_VALUE = "new";

/** Query parameters that carry an explicit single-project, service, tool, or data payload. */
const LAUNCH_PAYLOAD_QUERY_KEYS = [
  "url",
  "project",
  "projectUrl",
  "project_url",
  "data",
  "service",
  "serviceUrl",
  "add",
  "stac",
  "tool",
  "whitebox",
  "lat",
  "lon",
  "lng",
  "zoom",
  "z",
  "center",
  "crs",
  NEW_WINDOW_QUERY_PARAM,
] as const;

export interface OpenProjectWindowResult {
  label: string;
  focusedExisting: boolean;
}

/** Whether `search` asks the web app to start a fresh blank workspace. */
export function isNewWindowQuery(search: string): boolean {
  try {
    const params = new URLSearchParams(search);
    return params.get(NEW_WINDOW_QUERY_PARAM) === NEW_WINDOW_QUERY_VALUE;
  } catch {
    return false;
  }
}

/**
 * Remove `windowMode=new` from the current URL after startup has consumed it
 * so a subsequent page reload behaves normally.
 */
export function clearNewWindowQueryParam(): void {
  if (typeof window === "undefined") return;
  if (!isNewWindowQuery(window.location.search)) return;
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete(NEW_WINDOW_QUERY_PARAM);
    window.history.replaceState(window.history.state, "", url.toString());
  } catch {
    // Best effort: ignore history restrictions in embedded/opaque origins.
  }
}

/**
 * Build a URL for opening a new workspace tab/window on the web build.
 *
 * Strips any existing project/data payload parameters from `baseHref` (and
 * bare `?https://...` query payloads) so the new window starts either blank
 * (`?windowMode=new`) or loading `projectUrl` (`?url=...`).
 */
export function buildNewWindowUrl(baseHref: string, projectUrl?: string | null): string {
  const url = new URL(baseHref);
  // Bare `?https://...` project links occupy the search string without a key
  // and may themselves contain `?token=x` query parameters, so strip any raw
  // `http(s)://...` segment before parsing named parameters.
  if (url.search.length > 1) {
    const keptSegments = url.search
      .slice(1)
      .split("&")
      .filter((segment) => {
        if (/^https?:\/\//i.test(segment)) return false;
        try {
          if (/^https?:\/\//i.test(decodeURIComponent(segment))) return false;
        } catch {
          // Malformed percent-encoding; leave to standard URLSearchParams handling.
        }
        return true;
      });
    url.search = keptSegments.length > 0 ? `?${keptSegments.join("&")}` : "";
  }
  for (const key of LAUNCH_PAYLOAD_QUERY_KEYS) {
    url.searchParams.delete(key);
  }
  url.hash = "";
  const trimmedProjectUrl = projectUrl?.trim();
  if (trimmedProjectUrl) {
    url.searchParams.set("url", trimmedProjectUrl);
  } else {
    url.searchParams.set(NEW_WINDOW_QUERY_PARAM, NEW_WINDOW_QUERY_VALUE);
  }
  return url.toString();
}

/**
 * Format the window / document title for an open project workspace.
 */
export function formatWorkspaceWindowTitle(
  projectName: string,
  isDirty: boolean,
  appName: string,
  options?: { omitDefaultUntitled?: boolean },
): string {
  const cleanAppName = appName.trim() || "GeoLibre Desktop";
  const cleanProjectName = projectName.trim();
  if (!cleanProjectName) return cleanAppName;
  if (options?.omitDefaultUntitled && !isDirty && cleanProjectName === DEFAULT_PROJECT_NAME) {
    return cleanAppName;
  }
  const dirtySuffix = isDirty ? " *" : "";
  return `${cleanProjectName}${dirtySuffix} - ${cleanAppName}`;
}

/** Return the active Tauri window label, or `null` outside Tauri. */
export async function getCurrentWindowLabel(): Promise<string | null> {
  if (!isTauri()) return null;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    return getCurrentWindow().label;
  } catch {
    return null;
  }
}

/**
 * True on web, in the primary `"main"` Tauri workspace window, or in the first
 * remaining `workspace-*` window when `"main"` has been closed.
 */
export async function isPrimaryWorkspaceWindow(): Promise<boolean> {
  if (!isTauri()) return true;
  const label = await getCurrentWindowLabel();
  if (label === null) return false;
  if (label === "main") return true;
  try {
    const { getAllWindows } = await import("@tauri-apps/api/window");
    const workspaceLabels = (await getAllWindows())
      .map((win) => win.label)
      .filter((winLabel) => winLabel === "main" || winLabel.startsWith("workspace-"))
      .sort();
    return (
      workspaceLabels.length === 0 ||
      (!workspaceLabels.includes("main") && workspaceLabels[0] === label)
    );
  } catch {
    return false;
  }
}

/**
 * Create a per-window FIFO async queue so overlapping `register_window_project_path`
 * calls (e.g. an earlier open canonicalizing while a Save As finishes) cannot
 * commit out of order in Rust's `OpenProjectWindows` registry.
 */
export function createOrderedProjectPathRegistrar(
  send: (path: string | null) => Promise<void>,
): (path: string | null) => Promise<void> {
  let queue: Promise<void> = Promise.resolve();
  return (path: string | null) => {
    const normalizedPath = path?.trim() || null;
    const run = async () => {
      try {
        await send(normalizedPath);
      } catch {
        // Best-effort tracking; never interrupt project load/save.
      }
    };
    queue = queue.then(run, run);
    return queue;
  };
}

const registerProjectPathInOrder = createOrderedProjectPathRegistrar(async (normalizedPath) => {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("register_window_project_path", { path: normalizedPath });
});

/**
 * Tell the desktop shell which local project file this window holds so
 * reopening the same file from another window or the OS focuses this window.
 * Calls are serialized per window in FIFO order while keeping native I/O async.
 */
export function registerCurrentWindowProjectPath(path: string | null): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return registerProjectPathInOrder(path);
}

/**
 * Open a brand-new blank GeoLibre workspace in a separate window (desktop) or
 * browser tab/window (web).
 */
export async function openNewProjectWindow(): Promise<void> {
  if (isDesktopRuntime()) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke<OpenProjectWindowResult>("open_project_window", {
        path: null,
        mode: "new",
      });
    } catch (error) {
      console.error("[GeoLibre] Could not open a new window", error);
      notify.error(i18next.t("notifications.newWindowFailed"), {
        dedupeKey: "open-project-window",
        error,
      });
    }
    return;
  }
  if (isTauri()) return;

  if (typeof window === "undefined") return;
  const targetUrl = buildNewWindowUrl(window.location.href);
  // Do not pass `"noopener"` in windowFeatures: per the HTML spec `window.open`
  // returns `null` whenever `noopener` is set, making a blocked popup
  // indistinguishable from a successful open. Null `opener` manually instead.
  const popup = window.open(targetUrl, "_blank");
  if (popup) {
    popup.opener = null;
  } else {
    notify.warning(i18next.t("notifications.newWindowBlocked"), {
      dedupeKey: "open-project-window-blocked",
    });
  }
}

/**
 * Open a project file or project URL in a separate workspace window without
 * replacing the current project.
 *
 * When `pathOrUrl` is omitted on desktop, prompts with a native project file
 * picker first.
 */
export async function openProjectInNewWindow(pathOrUrl?: string): Promise<void> {
  if (isDesktopRuntime()) {
    try {
      let targetPath = pathOrUrl?.trim() || null;
      if (!targetPath) {
        const { open } = await import("@tauri-apps/plugin-dialog");
        const selected = await open({
          multiple: false,
          title: i18next.t("toolbar.item.openFileInNewWindowEllipsis"),
          filters: [{ name: "GeoLibre Project", extensions: ["geolibre", "json"] }],
        });
        if (typeof selected !== "string" || !selected.trim()) return;
        targetPath = selected.trim();
      }
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke<OpenProjectWindowResult>("open_project_window", {
        path: targetPath,
        mode: "file",
      });
    } catch (error) {
      console.error("[GeoLibre] Could not open project in a new window", error);
      notify.error(i18next.t("notifications.openProjectNewWindowFailed"), {
        dedupeKey: "open-project-window",
        error,
      });
    }
    return;
  }
  if (isTauri()) return;

  if (typeof window === "undefined") return;
  const trimmed = pathOrUrl?.trim() ?? "";
  const projectUrl = /^https?:\/\//i.test(trimmed) ? trimmed : null;
  const targetUrl = buildNewWindowUrl(window.location.href, projectUrl);
  const popup = window.open(targetUrl, "_blank");
  if (popup) {
    popup.opener = null;
  } else {
    notify.warning(i18next.t("notifications.newWindowBlocked"), {
      dedupeKey: "open-project-window-blocked",
    });
  }
}
