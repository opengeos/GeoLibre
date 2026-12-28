import { useAppCapability, useAppStore } from "@geolibre/core";
import { BASEMAP_CONTROL_PLUGIN_ID, GEO_EDITOR_PLUGIN_ID } from "@geolibre/plugins/plugin-ids";
import { BottomSheet } from "@geolibre/ui";
import { useMemo } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useCvdPreviewStore } from "../../../lib/cvd-preview-store";
import { useDiagnosticsErrorCount } from "../../../lib/diagnostics";
import type { ThemeMode } from "../../../hooks/useThemeMode";
import { setTouchUiMode, useDesktopSettingsStore } from "../../../hooks/useDesktopSettings";
import type { ProjectFileActions } from "../../../hooks/useProjectFileActions";
import type { ToolbarDialogs } from "../../../hooks/toolbar/useToolbarDialogs";
import { IS_MAS_BUILD } from "../../../lib/build-flags";
import type { Command } from "../../../lib/commands";
import { entryMenuOffered } from "../../../lib/deployment-gates";
import { useFieldCrosshairStore } from "../../../lib/field-crosshair";
import {
  isDataSourceVisible,
  isMenuItemVisible,
  isMenuVisible,
  isPluginVisible,
} from "../../../lib/ui-profile";
import type { AddDataKind } from "../AddDataDialog";
import { openSettingsSection } from "../settings/settings-sections";
import type { AddLayerHandlers, AppApi } from "../toolbar/constants";
import { buildMobileMoreMenuItems } from "./buildMobileMoreMenuItems";
import type { MobileNavTabId } from "./MobileBottomNav";
import { MobileAddSheetContent, MobileFieldSheetContent } from "./MobileQuickSheets";
import { MobileTopBar } from "./MobileTopBar";
import { TouchMenuSheet } from "./TouchMenuSheet";

export interface MobileToolbarChromeProps {
  title: string;
  viewer: boolean;
  addDataReady: boolean;
  themeMode: ThemeMode;
  shareAvailable: boolean;
  measureVisible: boolean;
  measureSupported: boolean;
  onToggleMeasure: () => void;
  activeMobileTab: MobileNavTabId | null;
  onSelectMobileTab?: (tab: MobileNavTabId | null) => void;
  mobileSheetHostEl: HTMLDivElement | null;
  appApi: AppApi;
  isPluginActive: (id: string) => boolean;
  togglePlugin: (id: string, appApi: AppApi) => void;
  addLayer: AddLayerHandlers;
  openAddDataKind: (kind: AddDataKind) => void;
  dialogs: ToolbarDialogs;
  projectFiles: ProjectFileActions;
  onToggleThemeMode: () => void;
  onOpenBasemapExtract: () => void;
  onOpenOfflineDataPackage?: () => void;
  onAddComment: () => void;
  onOpenDiagnostics: () => void;
  processingCommands: readonly Command[];
  onZoomIn: () => void;
  onZoomOut: () => void;
  onResetNorth: () => void;
  onResetPitch: () => void;
  onResetPitchBearing: () => void;
}

function MobileMoreSheetPortal({
  onClose,
  title,
  searchPlaceholder,
  menuInput,
}: {
  onClose: () => void;
  title: string;
  searchPlaceholder: string;
  menuInput: Omit<Parameters<typeof buildMobileMoreMenuItems>[0], "diagnosticsErrorCount">;
}) {
  const diagnosticsErrorCount = useDiagnosticsErrorCount();
  const items = useMemo(
    () => buildMobileMoreMenuItems({ ...menuInput, diagnosticsErrorCount }),
    [menuInput, diagnosticsErrorCount],
  );
  return (
    <TouchMenuSheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={title}
      items={items}
      defaultDetent="full"
      modal
      searchable
      searchPlaceholder={searchPlaceholder}
      data-testid="mobile-sheet-more"
    />
  );
}

/**
 * Renders the compact {@link MobileTopBar} and portals the Add / Field / More
 * {@link BottomSheet} quick sheets into the workspace container so they sit
 * cleanly above the bottom navigation bar.
 */
export function MobileToolbarChrome({
  title,
  viewer,
  addDataReady,
  themeMode,
  shareAvailable,
  measureVisible,
  measureSupported,
  onToggleMeasure,
  activeMobileTab,
  onSelectMobileTab,
  mobileSheetHostEl,
  appApi,
  isPluginActive,
  togglePlugin,
  addLayer,
  openAddDataKind,
  dialogs,
  projectFiles,
  onToggleThemeMode,
  onOpenBasemapExtract,
  onOpenOfflineDataPackage,
  onAddComment,
  onOpenDiagnostics,
  processingCommands,
  onZoomIn,
  onZoomOut,
  onResetNorth,
  onResetPitch,
  onResetPitchBearing,
}: MobileToolbarChromeProps) {
  const { t } = useTranslation();
  const uiProfile = useDesktopSettingsStore((s) => s.desktopSettings.uiProfile);
  const deploymentCapabilities = useAppStore((s) => s.deploymentCapabilities);
  const exportDataCapability = useAppCapability("export:data");
  const crosshairActive = useFieldCrosshairStore((s) => s.active);

  const canAddData = entryMenuOffered("addData", {
    viewer,
    capabilities: deploymentCapabilities,
    menuVisible: isMenuVisible(uiProfile, "addData"),
  });
  const canOpenPluginsMenu = entryMenuOffered("plugins", {
    viewer,
    capabilities: deploymentCapabilities,
    menuVisible: isMenuVisible(uiProfile, "plugins"),
  });
  const canOpenBasemaps =
    canOpenPluginsMenu && isPluginVisible(uiProfile, BASEMAP_CONTROL_PLUGIN_ID);
  const canUseGeoEditor = canOpenPluginsMenu && isPluginVisible(uiProfile, GEO_EDITOR_PLUGIN_ID);
  const canRunProcessing =
    !viewer &&
    isMenuVisible(uiProfile, "processing") &&
    deploymentCapabilities.has("processing:run");
  const canManageSettings = !viewer && deploymentCapabilities.has("settings:manage");
  const canManagePlugins =
    !IS_MAS_BUILD && !viewer && deploymentCapabilities.has("plugins:install");
  const canOpenOfflineDataPackage =
    !viewer &&
    deploymentCapabilities.has("export:data") &&
    exportDataCapability.granted &&
    isMenuItemVisible(uiProfile, "project.offlineDataPackage");

  const runMobileAction = (action: () => void) => {
    onSelectMobileTab?.(null);
    action();
  };

  const switchToDesktopUi = () => {
    setTouchUiMode("desktop");
  };

  const mobileQuickSheetOpen = activeMobileTab === "add" || activeMobileTab === "field";
  const mobileQuickSheetTitle =
    activeMobileTab === "add" ? t("mobileShell.sheet.addTitle") : t("mobileShell.sheet.fieldTitle");

  const primaryRenderer = useAppStore((s) => s.primaryRenderer);
  const mapLayoutRows = useAppStore((s) => s.mapLayout.rows);
  const mapLayoutCols = useAppStore((s) => s.mapLayout.cols);
  const cvdMode = useCvdPreviewStore((s) => s.mode);

  const gridKey = `${mapLayoutRows}x${mapLayoutCols}`;

  const moreMenuInput = useMemo(
    () => ({
      t,
      uiProfile,
      primaryRenderer,
      gridKey,
      cvdMode,
      canEditProject: !viewer && isMenuVisible(uiProfile, "project"),
      canShare: shareAvailable,
      canShowView: isMenuVisible(uiProfile, "view"),
      canRunProcessing,
      canManagePlugins,
      canManageSettings,
      processingCommands,
      onOpenCommandPalette: viewer ? undefined : () => dialogs.setCommandPaletteOpen(true),
      onNewProject: () => dialogs.setNewProjectDialogOpen(true),
      onOpenFromFile: () => void projectFiles.handleOpenFromFile(),
      onOpenFromUrl: () => projectFiles.setProjectUrlDialogOpen(true),
      onSaveProject: () => void projectFiles.handleSave(),
      onShareProject: () => dialogs.setShareDialogOpen(true),
      onZoomIn,
      onZoomOut,
      onResetNorth,
      onResetPitch,
      onResetPitchBearing,
      onOpenProcessing: () => useAppStore.getState().setProcessingOpen(true),
      onOpenSmallMultiples: () => dialogs.setSmallMultiplesOpen(true),
      onOpenManagePlugins: () => dialogs.setManagePluginsOpen(true),
      onOpenSettings: () => openSettingsSection("layout"),
      onOpenDiagnostics,
      onSwitchToDesktopUi: switchToDesktopUi,
      onOpenAbout: () => dialogs.setAboutOpen(true),
    }),
    [
      t,
      uiProfile,
      primaryRenderer,
      gridKey,
      cvdMode,
      viewer,
      shareAvailable,
      canRunProcessing,
      canManagePlugins,
      canManageSettings,
      processingCommands,
      dialogs,
      projectFiles,
      onZoomIn,
      onZoomOut,
      onResetNorth,
      onResetPitch,
      onResetPitchBearing,
      onOpenDiagnostics,
    ],
  );

  const mobileQuickSheet =
    activeMobileTab === "more" && mobileSheetHostEl
      ? createPortal(
          <MobileMoreSheetPortal
            onClose={() => onSelectMobileTab?.(null)}
            title={t("mobileShell.sheet.moreTitle")}
            searchPlaceholder={t("mobileShell.menu.searchPlaceholder")}
            menuInput={moreMenuInput}
          />,
          mobileSheetHostEl,
        )
      : mobileQuickSheetOpen && mobileSheetHostEl
        ? createPortal(
            <BottomSheet
              key={activeMobileTab}
              open
              onOpenChange={(open) => {
                if (!open) onSelectMobileTab?.(null);
              }}
              defaultDetent="half"
              title={mobileQuickSheetTitle}
              closeLabel={t("common.close")}
              dragHandleLabel={t("mobileShell.resizeSheet")}
              data-testid={`mobile-sheet-${activeMobileTab}`}
            >
              {activeMobileTab === "add" ? (
                <MobileAddSheetContent
                  addDataReady={addDataReady}
                  canAddVector={isDataSourceVisible(uiProfile, "vector")}
                  canAddRaster={isDataSourceVisible(uiProfile, "raster")}
                  canAddDelimited={isDataSourceVisible(uiProfile, "delimited-text")}
                  canAddXyz={isDataSourceVisible(uiProfile, "xyz")}
                  canAddWms={isDataSourceVisible(uiProfile, "wms")}
                  canAddGeoParquet={isDataSourceVisible(uiProfile, "geoparquet")}
                  canOpenBasemaps={canOpenBasemaps}
                  basemapsActive={isPluginActive(BASEMAP_CONTROL_PLUGIN_ID)}
                  onAddVector={() => runMobileAction(addLayer.vector)}
                  onAddRaster={() => runMobileAction(addLayer.raster)}
                  onAddDelimited={() => runMobileAction(() => openAddDataKind("delimited-text"))}
                  onAddXyz={() => runMobileAction(() => openAddDataKind("xyz"))}
                  onAddWms={() => runMobileAction(() => openAddDataKind("wms"))}
                  onAddGeoParquet={() => runMobileAction(addLayer.vector)}
                  onToggleBasemaps={() =>
                    runMobileAction(() => togglePlugin(BASEMAP_CONTROL_PLUGIN_ID, appApi))
                  }
                  onOpenGallery={() => runMobileAction(() => dialogs.setGalleryDialogOpen(true))}
                  onSearchAllSources={() =>
                    runMobileAction(() => dialogs.setCommandPaletteOpen(true))
                  }
                />
              ) : null}
              {activeMobileTab === "field" ? (
                <MobileFieldSheetContent
                  canUseGeoEditor={canUseGeoEditor}
                  crosshairActive={crosshairActive}
                  geoEditorActive={isPluginActive(GEO_EDITOR_PLUGIN_ID)}
                  measureActive={measureVisible}
                  measureDisabled={!measureSupported && !measureVisible}
                  onStartCrosshairCapture={() =>
                    runMobileAction(() => {
                      const store = useFieldCrosshairStore.getState();
                      if (store.active) store.stop();
                      else store.start();
                    })
                  }
                  onOpenFieldCollection={() =>
                    runMobileAction(() => dialogs.setFieldCollectionOpen(true))
                  }
                  onOpenGpsTracking={() => runMobileAction(() => dialogs.setGpsTrackingOpen(true))}
                  onToggleGeoEditor={() =>
                    runMobileAction(() => togglePlugin(GEO_EDITOR_PLUGIN_ID, appApi))
                  }
                  onToggleMeasure={() => runMobileAction(onToggleMeasure)}
                  onOpenOfflineBasemap={() => runMobileAction(onOpenBasemapExtract)}
                  onOpenOfflineDataPackage={
                    onOpenOfflineDataPackage && canOpenOfflineDataPackage
                      ? () => runMobileAction(onOpenOfflineDataPackage)
                      : undefined
                  }
                  onAddComment={() => runMobileAction(onAddComment)}
                />
              ) : null}
            </BottomSheet>,
            mobileSheetHostEl,
          )
        : null;

  return (
    <>
      <MobileTopBar
        title={title}
        canAddData={canAddData}
        addDataReady={addDataReady}
        themeMode={themeMode}
        menuOpen={activeMobileTab === "more"}
        onToggleMenu={() => onSelectMobileTab?.(activeMobileTab === "more" ? null : "more")}
        onOpenSearch={
          viewer ? undefined : () => runMobileAction(() => dialogs.setCommandPaletteOpen(true))
        }
        onOpenAdd={() => onSelectMobileTab?.(activeMobileTab === "add" ? null : "add")}
        onToggleThemeMode={onToggleThemeMode}
      />
      {mobileQuickSheet}
    </>
  );
}
