/**
 * Settings dialog section metadata, deep-link event emitter, and ambient
 * endpoint reconciliation queue extracted from `SettingsDialog.tsx`.
 */

import {
  Bot,
  Braces,
  Cloud,
  DownloadCloud,
  FolderOpen,
  Languages,
  LayoutPanelTop,
  Locate,
  MapPinned,
  Mountain,
  Palette,
  SlidersHorizontal,
  WifiOff,
} from "lucide-react";

export type SettingsSection =
  | "language"
  | "map"
  | "terrainAnalysis"
  | "geoEditor"
  | "layout"
  | "appearance"
  | "interface"
  | "geocoding"
  | "ai"
  | "environment"
  | "cloudStorage"
  | "updates"
  | "network"
  | "startup";

/** A field a deep-link can ask Settings to focus once the section renders. */
export type SettingsFocusTarget =
  | "shareToken"
  | "cesiumToken"
  | "mapboxToken"
  | "arcgisKey"
  | "accentColor";

export interface OpenSettingsRequest {
  section: SettingsSection;
  focus?: SettingsFocusTarget;
}

/** Window event letting any panel open Settings at a given section (no prop-drilling). */
export const OPEN_SETTINGS_EVENT = "geolibre:open-settings";

/**
 * Open the Settings dialog at `section` from anywhere in the app, optionally
 * focusing a specific field once that section renders.
 */
export function openSettingsSection(
  section: SettingsSection,
  options?: { focus?: SettingsFocusTarget },
): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(OPEN_SETTINGS_EVENT, {
      detail: { section, focus: options?.focus },
    }),
  );
}

export const SECTION_ITEMS: Array<{
  id: SettingsSection;
  labelKey: `settings.section.${SettingsSection}`;
  icon: typeof MapPinned;
}> = [
  { id: "language", labelKey: "settings.section.language", icon: Languages },
  { id: "map", labelKey: "settings.section.map", icon: MapPinned },
  { id: "terrainAnalysis", labelKey: "settings.section.terrainAnalysis", icon: Mountain },
  { id: "geoEditor", labelKey: "settings.section.geoEditor", icon: SlidersHorizontal },
  { id: "layout", labelKey: "settings.section.layout", icon: LayoutPanelTop },
  { id: "appearance", labelKey: "settings.section.appearance", icon: Palette },
  { id: "interface", labelKey: "settings.section.interface", icon: SlidersHorizontal },
  { id: "geocoding", labelKey: "settings.section.geocoding", icon: Locate },
  { id: "ai", labelKey: "settings.section.ai", icon: Bot },
  { id: "environment", labelKey: "settings.section.environment", icon: Braces },
  { id: "cloudStorage", labelKey: "settings.section.cloudStorage", icon: Cloud },
  { id: "updates", labelKey: "settings.section.updates", icon: DownloadCloud },
  { id: "network", labelKey: "settings.section.network", icon: WifiOff },
  { id: "startup", labelKey: "settings.section.startup", icon: FolderOpen },
];

/**
 * Menu-item id gating each Settings section, mirroring the toolbar dropdown.
 * Sections without an entry (Layout, Interface) always show so the profile UI
 * stays reachable.
 */
export const SECTION_GATE: Partial<Record<SettingsSection, string>> = {
  map: "settings.mapPreferences",
  terrainAnalysis: "settings.mapPreferences",
  geoEditor: "settings.mapPreferences",
  geocoding: "settings.geocoding",
  environment: "settings.environment",
  cloudStorage: "settings.cloudStorage",
};

// Serialize ambient S3 custom-endpoint allowlist reconciliation across save sessions
// so closing and reopening Settings while an allowlist IPC is in flight never lets a
// stale session interleave mutations or roll back a newer session's grants.
let ambientEndpointReconcileTail: Promise<void> = Promise.resolve();

export function enqueueAmbientEndpointReconcile<T>(op: () => Promise<T>): Promise<T> {
  const run = ambientEndpointReconcileTail.then(op, op);
  ambientEndpointReconcileTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}
