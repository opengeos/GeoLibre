import { useAppStore } from "@geolibre/core";
import i18next from "i18next";
import { lazy, Suspense, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { notify } from "../../../lib/notify";

// The toolbar's on-demand dialogs, split out of the app chunk. Each is fetched
// the first time it opens (see LazyDialogMount). Dialogs that must run while
// closed stay static imports in TopToolbar: Field Collection restores its
// session pill from a device preference on mount. Settings and Processing
// render their own toolbar button, so they load through useDeferredMenu instead.
// The panels and the dialogs that the shell, the layer list and the status bar mount
// live here too, to share loadLazyDialog's chunk-failure handling.

/**
 * Resolves a dialog chunk to the module shape `React.lazy` expects, falling
 * back to a component that renders nothing when the chunk cannot be loaded.
 *
 * Two failure shapes reach this: a rejected import (offline, or a stale chunk
 * deleted by a redeploy), and an import that resolves to `undefined`. The
 * second comes from Vite's preload wrapper, which turns the rejection into
 * `undefined` once a `vite:preloadError` listener calls `preventDefault()`, as
 * the stale-chunk recovery does while it reloads the page. Without the
 * fallback, `React.lazy` reads `.default` off `undefined` during render and
 * the toolbar's error boundary takes the whole toolbar down. A warning toast
 * tells the user the dialog did not open and how to recover, since `React.lazy`
 * caches the empty fallback until the page reloads.
 *
 * @param name - The dialog's name, for the console error.
 * @param load - Imports the chunk and picks the dialog component from it.
 * @param Fallback - What to render instead when the chunk cannot be loaded.
 * @returns The `{ default }` module for `React.lazy`.
 */
export async function loadLazyDialog<T extends ComponentType<never>>(
  name: string,
  load: () => Promise<T | undefined>,
  Fallback: ComponentType = () => null,
): Promise<{ default: T }> {
  try {
    const component = await load();
    if (component) return { default: component };
    console.error(`Failed to load ${name}: its chunk is unavailable.`);
  } catch (error) {
    console.error(`Failed to load ${name}`, error);
  }
  notify.warning(i18next.t("notifications.dialogLoadFailed"));
  // The fallback ignores the dialog's props; the cast only satisfies its prop type.
  return { default: Fallback as unknown as T };
}

export const AboutDialog = lazy(() =>
  loadLazyDialog("AboutDialog", () => import("../AboutDialog").then((m) => m.AboutDialog)),
);
export const AddDataDialog = lazy(() =>
  loadLazyDialog("AddDataDialog", () => import("../AddDataDialog").then((m) => m.AddDataDialog)),
);
export const AddNetcdfDialog = lazy(() =>
  loadLazyDialog("AddNetcdfDialog", () =>
    import("../AddNetcdfDialog").then((m) => m.AddNetcdfDialog),
  ),
);
export const AddSpaceborneLidarDialog = lazy(() =>
  loadLazyDialog("AddSpaceborneLidarDialog", () =>
    import("../AddSpaceborneLidarDialog").then((m) => m.AddSpaceborneLidarDialog),
  ),
);
export const AlongTrackProfileWindow = lazy(() =>
  loadLazyDialog("AlongTrackProfileWindow", () =>
    import("../AlongTrackProfileWindow").then((m) => m.AlongTrackProfileWindow),
  ),
);
export const ArcgisImportReportDialog = lazy(() =>
  loadLazyDialog("ArcgisImportReportDialog", () =>
    import("./ArcgisImportReportDialog").then((m) => m.ArcgisImportReportDialog),
  ),
);
export const AttributeTable = lazy(() =>
  loadLazyDialog("AttributeTable", () =>
    import("../../panels/AttributeTable").then((m) => m.AttributeTable),
  ),
);
export const BasemapExtractPanel = lazy(() =>
  loadLazyDialog("BasemapExtractPanel", () =>
    import("../BasemapExtractPanel").then((m) => m.BasemapExtractPanel),
  ),
);
export const BasemapPickerDialog = lazy(() =>
  loadLazyDialog("BasemapPickerDialog", () =>
    import("../../panels/BasemapPickerDialog").then((m) => m.BasemapPickerDialog),
  ),
);
export const BrowserPanel = lazy(() =>
  loadLazyDialog("BrowserPanel", () =>
    import("../../panels/BrowserPanel").then((m) => m.BrowserPanel),
  ),
);
export const CogoTracePanel = lazy(() =>
  loadLazyDialog("CogoTracePanel", () => import("../CogoTracePanel").then((m) => m.CogoTracePanel)),
);
export const CollaborateDialog = lazy(() =>
  loadLazyDialog("CollaborateDialog", () =>
    import("../CollaborateDialog").then((m) => m.CollaborateDialog),
  ),
);
export const CommandPalette = lazy(() =>
  loadLazyDialog("CommandPalette", () =>
    import("../../command/CommandPalette").then((m) => m.CommandPalette),
  ),
);
export const CommentsPanel = lazy(() =>
  loadLazyDialog("CommentsPanel", () =>
    import("../../comments/CommentsPanel").then((m) => m.CommentsPanel),
  ),
);
export const DiagnosticsDialog = lazy(() =>
  loadLazyDialog("DiagnosticsDialog", () =>
    import("../DiagnosticsDialog").then((m) => m.DiagnosticsDialog),
  ),
);
export const EditOutboxDialog = lazy(() =>
  loadLazyDialog("EditOutboxDialog", () =>
    import("../EditOutboxDialog").then((m) => m.EditOutboxDialog),
  ),
);
export const GeoreferencerDialog = lazy(() =>
  loadLazyDialog("GeoreferencerDialog", () =>
    import("../GeoreferencerDialog").then((m) => m.GeoreferencerDialog),
  ),
);
export const GpsTrackingDialog = lazy(() =>
  loadLazyDialog("GpsTrackingDialog", () =>
    import("../GpsTrackingDialog").then((m) => m.GpsTrackingDialog),
  ),
);
export const KeyboardShortcutsDialog = lazy(() =>
  loadLazyDialog("KeyboardShortcutsDialog", () =>
    import("../../command/KeyboardShortcutsDialog").then((m) => m.KeyboardShortcutsDialog),
  ),
);
export const LineOfSightPanel = lazy(() =>
  loadLazyDialog("LineOfSightPanel", () =>
    import("../LineOfSightPanel").then((m) => m.LineOfSightPanel),
  ),
);
export const LoadFeaturesIntoEditorDialog = lazy(() =>
  loadLazyDialog("LoadFeaturesIntoEditorDialog", () =>
    import("../LoadFeaturesIntoEditorDialog").then((m) => m.LoadFeaturesIntoEditorDialog),
  ),
);
export const ManagePluginsDialog = lazy(() =>
  loadLazyDialog("ManagePluginsDialog", () =>
    import("../ManagePluginsDialog").then((m) => m.ManagePluginsDialog),
  ),
);
export const MapLegendPanel = lazy(() =>
  loadLazyDialog("MapLegendPanel", () =>
    import("../../legend/MapLegendPanel").then((m) => m.MapLegendPanel),
  ),
);
export const NavigationPanel = lazy(() =>
  loadLazyDialog("NavigationPanel", () =>
    import("../../navigation/NavigationPanel").then((m) => m.NavigationPanel),
  ),
);
export const NetcdfCubeWindow = lazy(() =>
  loadLazyDialog("NetcdfCubeWindow", () =>
    import("../NetcdfCubeWindow").then((m) => m.NetcdfCubeWindow),
  ),
);
export const NewProjectDialog = lazy(() =>
  loadLazyDialog("NewProjectDialog", () =>
    import("../NewProjectDialog").then((m) => m.NewProjectDialog),
  ),
);
export const OfflineDataPackagePanel = lazy(() =>
  loadLazyDialog("OfflineDataPackagePanel", () =>
    import("../OfflineDataPackagePanel").then((m) => m.OfflineDataPackagePanel),
  ),
);
export const PerFeatureExportDialog = lazy(() =>
  loadLazyDialog("PerFeatureExportDialog", () =>
    import("../PerFeatureExportDialog").then((m) => m.PerFeatureExportDialog),
  ),
);
export const PixelTimeSeriesControl = lazy(() =>
  loadLazyDialog("PixelTimeSeriesControl", () =>
    import("../PixelTimeSeriesControl").then((m) => m.PixelTimeSeriesControl),
  ),
);
export const PrintLayoutDialog = lazy(() =>
  loadLazyDialog("PrintLayoutDialog", () =>
    import("../PrintLayoutDialog").then((m) => m.PrintLayoutDialog),
  ),
);
export const ProjectGalleryDialog = lazy(() =>
  loadLazyDialog("ProjectGalleryDialog", () =>
    import("../ProjectGalleryDialog").then((m) => m.ProjectGalleryDialog),
  ),
);
export const ProjectHistoryDialog = lazy(() =>
  loadLazyDialog("ProjectHistoryDialog", () =>
    import("../ProjectHistoryDialog").then((m) => m.ProjectHistoryDialog),
  ),
);
export const QgisImportReportDialog = lazy(() =>
  loadLazyDialog("QgisImportReportDialog", () =>
    import("./QgisImportReportDialog").then((m) => m.QgisImportReportDialog),
  ),
);
export const RasterAttributeTable = lazy(() =>
  loadLazyDialog("RasterAttributeTable", () =>
    import("../../panels/RasterAttributeTable").then((m) => m.RasterAttributeTable),
  ),
);
export const RasterSubsetPanel = lazy(() =>
  loadLazyDialog("RasterSubsetPanel", () =>
    import("../RasterSubsetPanel").then((m) => m.RasterSubsetPanel),
  ),
);
export const RecordTourDialog = lazy(() =>
  loadLazyDialog("RecordTourDialog", () =>
    import("../RecordTourDialog").then((m) => m.RecordTourDialog),
  ),
);
export const RecordVideoDialog = lazy(() =>
  loadLazyDialog("RecordVideoDialog", () =>
    import("../RecordVideoDialog").then((m) => m.RecordVideoDialog),
  ),
);
export const SetViewDialog = lazy(() =>
  loadLazyDialog("SetViewDialog", () => import("../SetViewDialog").then((m) => m.SetViewDialog)),
);
export const ShareProjectDialog = lazy(() =>
  loadLazyDialog("ShareProjectDialog", () =>
    import("../ShareProjectDialog").then((m) => m.ShareProjectDialog),
  ),
);
export const SmallMultiplesDialog = lazy(() =>
  loadLazyDialog("SmallMultiplesDialog", () =>
    import("../SmallMultiplesDialog").then((m) => m.SmallMultiplesDialog),
  ),
);
export const StatusReadoutEditor = lazy(() =>
  loadLazyDialog("StatusReadoutEditor", () =>
    import("../StatusReadoutEditor").then((m) => m.StatusReadoutEditor),
  ),
);
export const StoryMapPanel = lazy(() =>
  loadLazyDialog("StoryMapPanel", () =>
    import("../../storymap/StoryMapPanel").then((m) => m.StoryMapPanel),
  ),
);
/**
 * Stands in for a presenter that could not be loaded: it ends the presentation, as
 * the presenter's own exit does, so the panels a presentation hides come back.
 */
export function EndPresentation() {
  const presenting = useAppStore((s) => s.ui.storymapPresenting);
  useEffect(() => {
    if (!presenting) return;
    const { ui, setStorymapPresenting, setStorymapPanelOpen } = useAppStore.getState();
    setStorymapPresenting(false);
    if (ui.storymapReturnToEditor) setStorymapPanelOpen(true);
  }, [presenting]);
  return null;
}
export const StoryMapPresenter = lazy(() =>
  loadLazyDialog(
    "StoryMapPresenter",
    () => import("../../storymap/StoryMapPresenter").then((m) => m.StoryMapPresenter),
    EndPresentation,
  ),
);
export const PasteStyleDialog = lazy(() =>
  loadLazyDialog("PasteStyleDialog", () =>
    import("../../panels/PasteStyleDialog").then((m) => m.PasteStyleDialog),
  ),
);
export const StreamingLayers = lazy(() =>
  loadLazyDialog("StreamingLayers", () =>
    import("../StreamingLayers").then((m) => m.StreamingLayers),
  ),
);
export const WarehousePushdownDialog = lazy(() =>
  loadLazyDialog("WarehousePushdownDialog", () =>
    import("../../panels/layer-panel/WarehousePushdownDialog").then(
      (m) => m.WarehousePushdownDialog,
    ),
  ),
);

/**
 * Mounts a lazily loaded dialog the first time it opens and keeps it mounted
 * afterwards, so closing it keeps its state exactly as a dialog mounted at
 * startup would (a running GPS track, a recording, a half-filled form).
 *
 * @param props.open - Whether the dialog is open now.
 * @param props.children - The lazy dialog element.
 * @returns The dialog inside a null-fallback Suspense once it has opened.
 */
export function LazyDialogMount({ open, children }: { open: boolean; children: ReactNode }) {
  const [opened, setOpened] = useState(open);
  // Adjusting state while rendering (not in an effect) mounts the dialog in
  // the same render that opens it.
  if (open && !opened) setOpened(true);
  if (!opened && !open) return null;
  return <Suspense fallback={null}>{children}</Suspense>;
}
