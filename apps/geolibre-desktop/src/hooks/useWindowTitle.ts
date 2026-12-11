import { useAppStore } from "@geolibre/core";
import { useEffect } from "react";
import { readConfiguredAppName } from "../lib/app-name";
import { isDesktopRuntime } from "../lib/is-mobile";
import {
  formatWorkspaceWindowTitle,
  registerCurrentWindowProjectPath,
} from "../lib/project-window";
import { useDeploymentPolicyRevision } from "./useDeploymentPolicy";

const DEFAULT_DESKTOP_APP_NAME = "GeoLibre Desktop";
const DEFAULT_WEB_APP_NAME = "GeoLibre";

/**
 * Keep the window title bar (desktop) and document title (web) synchronized
 * with the currently open project name and unsaved-changes marker, and keep
 * the desktop multi-window registry updated with this window's open file path
 * (GeoLibre#3983).
 */
export function useWindowTitle(startupSettled = true): void {
  const projectName = useAppStore((s) => s.projectName);
  const projectPath = useAppStore((s) => s.projectPath);
  const isDirty = useAppStore((s) => s.isDirty);
  const deploymentPolicyRevision = useDeploymentPolicyRevision();

  useEffect(() => {
    const desktop = isDesktopRuntime();
    const appName =
      readConfiguredAppName() ?? (desktop ? DEFAULT_DESKTOP_APP_NAME : DEFAULT_WEB_APP_NAME);
    const title = formatWorkspaceWindowTitle(projectName, isDirty, appName, {
      // Preserve plain branded tab titles (e.g. deployment `branding.appName`) on
      // a fresh untouched web workspace until the project is named, opened, or edited.
      omitDefaultUntitled: !desktop && projectPath === null,
    });
    if (typeof document !== "undefined") {
      document.title = title;
    }
    if (!desktop) return;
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
  }, [projectName, projectPath, isDirty, deploymentPolicyRevision]);

  useEffect(() => {
    // Do not clear Rust's launch-path reservation before startup finishes loading
    // the file, or reopening the same file during load would spawn a duplicate window.
    if (!startupSettled && projectPath === null) return;
    void registerCurrentWindowProjectPath(projectPath);
  }, [projectPath, startupSettled]);
}
