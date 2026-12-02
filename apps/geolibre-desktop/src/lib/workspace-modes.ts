/**
 * Built-in Workspace Modes (Personas) layered on top of {@link UiProfileSettings}.
 *
 * Each persona curates visible data sources, top-level menus, plugins, and
 * panel layout so users immediately get an uncluttered interface tailored to
 * their workflow without hunting through individual Settings checkboxes.
 */

import type { ParseKeys } from "i18next";
import { applyRightPanelVisibility } from "./persisted-right-panel";

const BROWSER_PANEL_ID = "browser";
const COMMENTS_PANEL_ID = "comments";
import {
  DEFAULT_UI_PROFILE_SETTINGS,
  useDesktopSettingsStore,
  type DesktopLayoutSettings,
  type ExperienceLevel,
  type UiProfileSettings,
  type WorkspaceModeId,
} from "../hooks/useDesktopSettings";
import {
  DATA_SOURCE_CATALOG,
  MENU_ITEM_CATALOG,
  TOP_LEVEL_MENUS,
  presetHiddenSets,
  type DataSourceSection,
} from "./ui-profile";

export interface WorkspaceModeDefinition {
  readonly id: WorkspaceModeId;
  readonly labelKey: ParseKeys;
  readonly descriptionKey: ParseKeys;
  readonly baseExperienceLevel: ExperienceLevel;
  /** If set, only data sources in these sections (plus `extraDataSources`) stay visible. */
  readonly visibleSections?: readonly DataSourceSection[];
  /** Data source ids explicitly revealed for this persona regardless of tier/section. */
  readonly extraDataSources?: readonly string[];
  /** Top-level menus hidden in this persona. */
  readonly hiddenMenus?: readonly string[];
  /** Menu items explicitly hidden in this persona. */
  readonly hiddenMenuItems?: readonly string[];
  /** Menu items explicitly kept visible in this persona even if base level hides them. */
  readonly extraMenuItems?: readonly string[];
  /** Plugin ids explicitly kept visible in this persona. */
  readonly preferredPlugins?: readonly string[];
  /** Recommended panel visibility defaults when switching into this persona. */
  readonly recommendedLayout: Partial<DesktopLayoutSettings>;
}

export const WORKSPACE_MODES: readonly WorkspaceModeDefinition[] = [
  {
    id: "explorer",
    labelKey: "workspaceModes.explorer.label",
    descriptionKey: "workspaceModes.explorer.description",
    baseExperienceLevel: "beginner",
    visibleSections: ["files", "webServices"],
    extraDataSources: ["vector", "raster", "delimited-text", "xyz", "wms", "pmtiles", "mbtiles"],
    hiddenMenus: ["processing"],
    preferredPlugins: ["maplibre-basemap-control"],
    recommendedLayout: {
      browserPanelVisible: false,
      commentsPanelVisible: false,
      layerPanelVisible: true,
      stylePanelVisible: false,
      compactLayerList: false,
    },
  },
  {
    id: "analyst",
    labelKey: "workspaceModes.analyst.label",
    descriptionKey: "workspaceModes.analyst.description",
    baseExperienceLevel: "intermediate",
    visibleSections: ["files", "webServices", "cloud", "databases"],
    extraDataSources: [
      "vector",
      "raster",
      "delimited-text",
      "geoparquet",
      "flatgeobuf",
      "pmtiles",
      "zarr",
      "postgres",
      "duckdb",
      "iceberg",
      "gdb",
    ],
    preferredPlugins: ["maplibre-duckdb", "maplibre-geo-editor", "maplibre-basemap-control"],
    recommendedLayout: {
      browserPanelVisible: true,
      commentsPanelVisible: false,
      layerPanelVisible: true,
      stylePanelVisible: true,
      compactLayerList: false,
    },
  },
  {
    id: "cartographer",
    labelKey: "workspaceModes.cartographer.label",
    descriptionKey: "workspaceModes.cartographer.description",
    baseExperienceLevel: "intermediate",
    visibleSections: ["files", "webServices", "cloud"],
    extraDataSources: ["vector", "raster", "geopdf", "vtpk", "pmtiles", "mbtiles", "xyz", "wmts"],
    hiddenMenus: ["processing"],
    extraMenuItems: ["project.storymap"],
    preferredPlugins: ["maplibre-basemap-control", "maplibre-geo-editor", "maplibre-swipe"],
    recommendedLayout: {
      browserPanelVisible: false,
      commentsPanelVisible: true,
      layerPanelVisible: true,
      stylePanelVisible: true,
      compactLayerList: false,
    },
  },
  {
    id: "3d-remote-sensing",
    labelKey: "workspaceModes.threeDRemoteSensing.label",
    descriptionKey: "workspaceModes.threeDRemoteSensing.description",
    baseExperienceLevel: "advanced",
    visibleSections: ["files", "cloud", "threeD", "webServices"],
    extraDataSources: [
      "raster",
      "geoparquet",
      "zarr",
      "netcdf",
      "lidar",
      "spaceborne-lidar",
      "3d-tiles",
      "splatting",
      "cesium-ion",
      "gltf-model",
    ],
    preferredPlugins: ["maplibre-stac", "maplibre-swipe", "maplibre-basemap-control"],
    recommendedLayout: {
      browserPanelVisible: true,
      commentsPanelVisible: false,
      layerPanelVisible: true,
      stylePanelVisible: true,
      compactLayerList: false,
    },
  },
  {
    id: "field",
    labelKey: "workspaceModes.field.label",
    descriptionKey: "workspaceModes.field.description",
    baseExperienceLevel: "beginner",
    visibleSections: ["files", "webServices"],
    extraDataSources: ["vector", "photos", "gpx", "mbtiles", "pmtiles", "xyz"],
    hiddenMenus: ["processing"],
    preferredPlugins: ["maplibre-geo-editor", "maplibre-basemap-control"],
    recommendedLayout: {
      browserPanelVisible: false,
      commentsPanelVisible: false,
      layerPanelVisible: true,
      stylePanelVisible: false,
      compactLayerList: true,
    },
  },
  {
    id: "developer",
    labelKey: "workspaceModes.developer.label",
    descriptionKey: "workspaceModes.developer.description",
    baseExperienceLevel: "advanced",
    recommendedLayout: {
      browserPanelVisible: true,
      commentsPanelVisible: true,
      layerPanelVisible: true,
      stylePanelVisible: true,
      compactLayerList: false,
    },
  },
];

export function getWorkspaceModeDefinition(id: WorkspaceModeId): WorkspaceModeDefinition {
  return WORKSPACE_MODES.find((mode) => mode.id === id) ?? WORKSPACE_MODES[0];
}

/** Return the active workspace persona from stored UI profile settings, or null. */
export function activeWorkspaceMode(profile: UiProfileSettings): WorkspaceModeId | null {
  if (!profile.enabled) {
    return profile.workspaceMode === "developer" ? "developer" : null;
  }
  return profile.workspaceMode ?? null;
}

/**
 * Compute a concrete {@link UiProfileSettings} object for the requested
 * workspace persona, preserving `onboarded` and `locked` flags from the
 * existing profile when provided.
 */
export function buildWorkspaceModeProfile(
  modeId: WorkspaceModeId,
  pluginIds: readonly string[],
  currentProfile: UiProfileSettings = DEFAULT_UI_PROFILE_SETTINGS,
): UiProfileSettings {
  const def = getWorkspaceModeDefinition(modeId);

  // Developer persona exposes every data source, menu, item, and plugin.
  if (modeId === "developer") {
    return {
      ...currentProfile,
      enabled: false,
      level: "advanced",
      workspaceMode: "developer",
      hiddenDataSources: [],
      hiddenPlugins: [],
      hiddenMenus: [],
      hiddenMenuItems: [],
    };
  }

  const base = presetHiddenSets(def.baseExperienceLevel, pluginIds);
  const extraSet = new Set(def.extraDataSources ?? []);
  const sectionSet = def.visibleSections ? new Set(def.visibleSections) : null;

  const hiddenDataSources = DATA_SOURCE_CATALOG.filter((entry) => {
    if (extraSet.has(entry.id)) return false;
    if (sectionSet && !sectionSet.has(entry.section)) return true;
    return base.hiddenDataSources.includes(entry.id);
  }).map((entry) => entry.id);

  const preferredPluginSet = new Set(def.preferredPlugins ?? []);
  const hiddenPlugins = base.hiddenPlugins.filter((id) => !preferredPluginSet.has(id));

  const hiddenMenuSet = new Set([...base.hiddenMenus, ...(def.hiddenMenus ?? [])]);
  const hiddenMenus = TOP_LEVEL_MENUS.filter((menu) => hiddenMenuSet.has(menu.id)).map(
    (menu) => menu.id,
  );

  const extraItemSet = new Set(def.extraMenuItems ?? []);
  const hiddenItemSet = new Set([...base.hiddenMenuItems, ...(def.hiddenMenuItems ?? [])]);
  const hiddenMenuItems = MENU_ITEM_CATALOG.filter(
    (item) => hiddenItemSet.has(item.id) && !extraItemSet.has(item.id),
  ).map((item) => item.id);

  return {
    ...currentProfile,
    enabled: true,
    level: def.baseExperienceLevel,
    workspaceMode: modeId,
    hiddenDataSources,
    hiddenPlugins,
    hiddenMenus,
    hiddenMenuItems,
  };
}

/** Return the recommended panel layout patch for a workspace persona. */
export function buildWorkspaceModeLayoutPatch(
  modeId: WorkspaceModeId,
): Partial<DesktopLayoutSettings> {
  return { ...getWorkspaceModeDefinition(modeId).recommendedLayout };
}

/**
 * Apply a workspace persona to the desktop settings store (updating both
 * `uiProfile` and optional layout panel defaults). Returns `false` when the
 * UI profile is centrally locked by an admin policy.
 */
export function applyWorkspaceMode(
  modeId: WorkspaceModeId,
  pluginIds: readonly string[],
  options: { applyLayout?: boolean } = {},
): boolean {
  const store = useDesktopSettingsStore.getState();
  const current = store.desktopSettings;
  if (current.uiProfile.locked) return false;

  const nextProfile = buildWorkspaceModeProfile(modeId, pluginIds, current.uiProfile);
  const applyLayout = options.applyLayout !== false;
  const nextLayout = applyLayout
    ? { ...current.layout, ...buildWorkspaceModeLayoutPatch(modeId) }
    : current.layout;

  store.setDesktopSettings({
    ...current,
    uiProfile: nextProfile,
    layout: nextLayout,
  });

  if (applyLayout) {
    applyRightPanelVisibility(BROWSER_PANEL_ID, nextLayout.browserPanelVisible);
    applyRightPanelVisibility(COMMENTS_PANEL_ID, nextLayout.commentsPanelVisible);
  }
  return true;
}
