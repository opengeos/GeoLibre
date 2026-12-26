import { DirectionProvider, TooltipProvider } from "@geolibre/ui";
import { Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useCallback, useState } from "react";
// Plugin panel style shims, geocoding token wiring, and TooltipProvider live
// here rather than in main.tsx so the pre-mount boot graph does not pull
// @geolibre/ui, Radix UI, plugin CSS strings, or ArcGIS OAuth before App loads.
import "./lib/basemap-style";
import "./lib/geoagent-style";
import "./lib/lidar-style";
import "./lib/swipe-style";
import { installGeocodingTokenProvider } from "./lib/geocoding-auth";
import { DesktopShell } from "./components/layout/DesktopShell";
import { NotificationRegion } from "./components/layout/NotificationRegion";
import { PluginRecordingIndicator } from "./components/layout/PluginRecordingIndicator";
import { OnboardingDialog } from "./components/layout/OnboardingDialog";
import { RegionalBasemapPrompt } from "./components/layout/RegionalBasemapPrompt";
import { UpdateNotificationModal } from "./components/layout/UpdateNotificationModal";
import { useDesktopSettingsPersistence } from "./hooks/useDesktopSettings";
import { useEditOutboxRunner } from "./hooks/useEditOutboxRunner";
import "./lib/s3-signer-setup";
import { useLayoutOptions } from "./hooks/useLayoutOptions";
import { useMapCrsUrl } from "./hooks/useMapCrsUrl";
import { useProjectUrlLoader } from "./hooks/useProjectUrlLoader";
import { useDataUrlLoader } from "./hooks/useDataUrlLoader";
import { useStacUrlLoader } from "./hooks/useStacUrlLoader";
import { useBeforeUnloadGuard } from "./hooks/useBeforeUnloadGuard";
import { useDesktopWebviewGuard } from "./hooks/useDesktopWebviewGuard";
import { useRecentProjectsPersistence } from "./hooks/useRecentProjectsPersistence";
import { useLayerLibraryPersistence } from "./hooks/useLayerLibraryPersistence";
import { useDeploymentLayerLibrary } from "./hooks/useDeploymentLayerLibrary";
import { useLastBasemapPersistence } from "./hooks/useLastBasemapPersistence";
import { useLastRendererPersistence } from "./hooks/useLastRendererPersistence";
import { useStyleLibraryPersistence } from "./hooks/useStyleLibraryPersistence";
import { useStartupLayerStyles } from "./hooks/useStartupLayerStyles";
import { useTemplateLibraryPersistence } from "./hooks/useTemplateLibraryPersistence";
import { useRuntimeEnvironmentVariables } from "./hooks/useRuntimeEnvironmentVariables";
import { useStartupUpdateCheck } from "./hooks/useStartupUpdateCheck";
import { useStartupProject } from "./hooks/useStartupProject";
import { useThemeMode } from "./hooks/useThemeMode";
import { useThemeScheme } from "./hooks/useThemeScheme";
import { useGroupDeploymentPolicy } from "./hooks/useGroupDeploymentPolicy";
import { useUiProfileBootstrap } from "./hooks/useUiProfileBootstrap";
import { useUndoRedoShortcuts } from "./hooks/useUndoRedoShortcuts";
import { useWhiteboxToolUrl } from "./hooks/useWhiteboxToolUrl";
import { useWindowTitle } from "./hooks/useWindowTitle";
import { createAppAPI } from "./hooks/usePlugins";
import { languageDirection } from "./i18n/languages";

installGeocodingTokenProvider();

export default function App() {
  useLastBasemapPersistence();
  useLastRendererPersistence();
  // Re-renders on language change, so Radix primitives (menus, sliders, tabs)
  // pick up the right-to-left direction together with the document `dir`.
  const { i18n, t } = useTranslation();
  const layoutOptions = useLayoutOptions();
  const { themeMode, setThemeMode, toggleThemeMode } = useThemeMode();
  // `onMapReady` fires again on every basemap swap (MapCanvas re-emits
  // controller-ready from its `style.load` handler) and hands back a freshly
  // built API object each time. Keep the first one: the identity feeds the
  // `?data=` loader's effect deps, and a changing identity would re-run that
  // one-shot import and duplicate its layers.
  const [mapAppAPI, setMapAppAPI] = useState<ReturnType<typeof createAppAPI> | null>(null);
  const handleMapReady = useCallback((api: ReturnType<typeof createAppAPI>) => {
    setMapAppAPI((current) => current ?? api);
  }, []);
  const projectUrlLoadState = useProjectUrlLoader();
  const dataUrlLoadState = useDataUrlLoader(mapAppAPI);
  useStacUrlLoader(mapAppAPI, layoutOptions.viewer);
  const { showOnboarding, dismissOnboarding } = useUiProfileBootstrap();
  useGroupDeploymentPolicy();
  const { pending: pendingUpdate, remindLater, skipVersion } = useStartupUpdateCheck();
  useDesktopSettingsPersistence();
  useThemeScheme();
  useRecentProjectsPersistence();
  const { restoring: restoringStartupProject, settled: startupProjectSettled } =
    useStartupProject();
  useMapCrsUrl();
  useStyleLibraryPersistence();
  useStartupLayerStyles();
  useLayerLibraryPersistence();
  useDeploymentLayerLibrary();
  useTemplateLibraryPersistence();
  useRuntimeEnvironmentVariables();
  useUndoRedoShortcuts();
  useBeforeUnloadGuard();
  useWindowTitle(startupProjectSettled);
  useDesktopWebviewGuard();
  useWhiteboxToolUrl();
  useEditOutboxRunner();
  return (
    <TooltipProvider delayDuration={200}>
      <DirectionProvider dir={languageDirection(i18n.language)}>
        {restoringStartupProject ? (
          // The shell is deliberately unmounted while the startup project loads
          // (see `useStartupProject`), so say what the window is waiting on rather
          // than leaving it blank. `useStartupProject` bounds this state, so it
          // cannot become a permanent splash screen.
          <div
            role="status"
            className="flex h-screen w-screen items-center justify-center gap-3 bg-background text-sm text-muted-foreground"
          >
            <Loader2 className="h-4 w-4 animate-spin" />
            {t("settings.startup.restoring")}
          </div>
        ) : (
          <>
            <DesktopShell
              layoutOptions={layoutOptions}
              projectUrlLoadState={projectUrlLoadState}
              dataUrlLoadState={dataUrlLoadState}
              startupProjectSettled={startupProjectSettled}
              mapAppAPI={mapAppAPI}
              themeMode={themeMode}
              onSetThemeMode={setThemeMode}
              onToggleThemeMode={toggleThemeMode}
              onMapReady={handleMapReady}
            />
            <OnboardingDialog open={showOnboarding} onClose={dismissOnboarding} />
            {/* Asks before an opened project's regional basemap (tiles from
              mainland China) loads; the default basemap shows meanwhile. */}
            <RegionalBasemapPrompt />
          </>
        )}
        {/* Mounted once, outside the startup-restore branch, so a failure raised
          while the shell is unmounted still reaches the user. */}
        <NotificationRegion />
        <PluginRecordingIndicator />
        <UpdateNotificationModal
          pending={pendingUpdate}
          onRemindLater={remindLater}
          onSkipVersion={skipVersion}
        />
      </DirectionProvider>
    </TooltipProvider>
  );
}
