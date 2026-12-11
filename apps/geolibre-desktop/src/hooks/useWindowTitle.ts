import { useAppStore } from "@geolibre/core";
import { useEffect } from "react";
import { readConfiguredAppName } from "../lib/app-name";
import { isDesktopRuntime } from "../lib/is-mobile";
import { isTauri } from "../lib/is-tauri";
import {
  formatWorkspaceWindowTitle,
  registerCurrentWindowProjectPath,
} from "../lib/project-window";

const DEFAULT_DESKTOP_APP_NAME = "GeoLibre Desktop";
const DEFAULT_WEB_APP_NAME = "GeoLibre";

/**
 * Keep the window title bar (desktop) and document title (web) synchronized
 * with the currently open project name and unsaved-changes marker, and keep
 * the desktop multi-window registry updated with this window's open file path
 * (GeoLibre#3983).
 */
export function useWindowTitle(): void {
  const projectName = useAppStore((s) => s.projectName);
  const projectPath = useAppStore((s) => s.projectPath);
  const isDirty = useAppStore((s) => s.isDirty);

  useEffect(() => {
    const appName =
      readConfiguredAppName() ??
      (isDesktopRuntime() ? DEFAULT_DESKTOP_APP_NAME : DEFAULT_WEB_APP_NAME);
    const title = formatWorkspaceWindowTitle(projectName, isDirty, appName);
    if (typeof document !== "undefined") {
      document.title = title;
    }
    if (!isDesktopRuntime()) return;
    let cancelled = false;
    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) => {
        if (cancelled) return;
        return getCurrentWindow().setTitle(title);
      })
      .catch(() => {
        // Best-effort title update; ignore if the window is closing.
      });
    return () => {
      cancelled = true;
    };
  }, [projectName, isDirty]);

  useEffect(() => {
    void registerCurrentWindowProjectPath(projectPath);
  }, [projectPath]);
}
