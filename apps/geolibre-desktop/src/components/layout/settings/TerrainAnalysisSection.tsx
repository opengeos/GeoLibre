import { useAppStore } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { Button, Input, Label, Select } from "@geolibre/ui";
import { FolderOpen, RotateCcw, SlidersHorizontal, X } from "lucide-react";
import { useMemo, useSyncExternalStore, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { fileBaseName, RASTER_DROP_EXTENSIONS } from "../../../lib/file-io/paths";
import { isTauri } from "../../../lib/is-tauri";
import {
  DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS,
  getSessionDemCogFile,
  getTerrainSourceRevision,
  QUICK_ANALYSIS_DEM_ENCODINGS,
  QUICK_ANALYSIS_DEM_MODES,
  QUICK_ANALYSIS_VIEWSHED_OUTPUT_FORMATS,
  quickAnalysisDemLayerOptions,
  subscribeTerrainSourceRevision,
  type QuickAnalysisDemEncoding,
  type QuickAnalysisDemMode,
  type QuickAnalysisDemSettings,
  type QuickAnalysisDemTileSize,
  type QuickAnalysisViewshedOutputFormat,
} from "../../../lib/quick-analysis-dem-settings";
import { useSettingsDraft } from "./SettingsDraftContext";

interface TerrainAnalysisSectionProps {
  mapControllerRef: RefObject<MapEngine | null>;
}

/**
 * Configure the elevation-data source used by terrain-dependent Quick Analysis
 * tools such as Viewshed and Line of Sight (issue #4166).
 */
export function TerrainAnalysisSection({ mapControllerRef }: TerrainAnalysisSectionProps) {
  const { t } = useTranslation();
  const {
    draftDesktopSettings,
    setDraftDesktopSettings,
    setError,
    stagedDemCogFile,
    setStagedDemCogFile,
  } = useSettingsDraft();
  const layers = useAppStore((s) => s.layers);
  const projectTerrainSource = useAppStore((s) => s.preferences.map.terrainSource);
  // Re-read the live engine's 3D terrain status whenever TerrainSettingsDialog updates it.
  useSyncExternalStore(
    subscribeTerrainSourceRevision,
    getTerrainSourceRevision,
    getTerrainSourceRevision,
  );

  const dem = draftDesktopSettings.quickAnalysisDem;
  const layerOptions = useMemo(() => quickAnalysisDemLayerOptions(layers), [layers]);
  const selectedLayerOption = layerOptions.find((option) => option.id === dem.layerId) ?? null;

  const activeSessionCogFile =
    stagedDemCogFile !== undefined ? stagedDemCogFile : getSessionDemCogFile();
  const desktopRuntime = isTauri();

  const updateDem = (patch: Partial<QuickAnalysisDemSettings>) => {
    setDraftDesktopSettings((current) => ({
      ...current,
      quickAnalysisDem: {
        ...current.quickAnalysisDem,
        ...patch,
      },
    }));
    setError(null);
  };

  const resetDem = () => {
    updateDem({ ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS });
    setStagedDemCogFile(null);
  };

  const controller = mapControllerRef.current;
  const activeTerrain3dLabel = controller?.hasCustomTerrainSource()
    ? (controller.getTerrainCogSource() ??
      controller.getTerrainCogSourceName?.() ??
      t("settings.terrainAnalysis.terrain3dLocalActive"))
    : projectTerrainSource?.trim()
      ? projectTerrainSource.trim()
      : null;

  const pickDesktopCogFile = async () => {
    const { pickNativeDataFiles } = await import("../../../lib/file-io/native-data-copy");
    const selected = await pickNativeDataFiles({
      multiple: false,
      filters: [
        {
          name: t("raster.filePickerLabel"),
          extensions: [...RASTER_DROP_EXTENSIONS],
        },
      ],
    });
    const path = Array.isArray(selected) ? selected[0] : selected;
    if (!path) return;
    setStagedDemCogFile(null);
    updateDem({
      cogUrl: "",
      cogLocalPath: path,
      cogLocalName: fileBaseName(path),
    });
  };

  const handleBrowserCogFile = (file: File | undefined) => {
    if (!file) return;
    setStagedDemCogFile(file);
    updateDem({
      cogUrl: "",
      cogLocalPath: "",
      cogLocalName: file.name,
    });
  };

  const clearLocalCog = () => {
    setStagedDemCogFile(null);
    updateDem({ cogLocalPath: "", cogLocalName: "" });
  };

  const localCogDisplay = desktopRuntime
    ? dem.cogLocalPath || dem.cogLocalName
    : activeSessionCogFile
      ? activeSessionCogFile.name
      : "";

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <h3 className="text-sm font-semibold">{t("settings.terrainAnalysis.title")}</h3>
          <p className="text-xs text-muted-foreground">
            {t("settings.terrainAnalysis.description")}
          </p>
        </div>
        <Button type="button" size="sm" variant="outline" onClick={resetDem}>
          <RotateCcw className="h-3.5 w-3.5" />
          {t("common.reset")}
        </Button>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="quick-analysis-dem-mode">{t("settings.terrainAnalysis.sourceLabel")}</Label>
        <Select
          id="quick-analysis-dem-mode"
          value={dem.mode}
          onChange={(event) => updateDem({ mode: event.target.value as QuickAnalysisDemMode })}
        >
          {QUICK_ANALYSIS_DEM_MODES.map((mode) => (
            <option key={mode} value={mode}>
              {t(`settings.terrainAnalysis.modes.${mode}`)}
            </option>
          ))}
        </Select>
        <p className="text-xs text-muted-foreground">
          {t(`settings.terrainAnalysis.modeHints.${dem.mode}`)}
        </p>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="quick-analysis-viewshed-output">
          {t("settings.terrainAnalysis.viewshedOutputLabel")}
        </Label>
        <Select
          id="quick-analysis-viewshed-output"
          value={dem.viewshedOutputFormat}
          onChange={(event) =>
            updateDem({
              viewshedOutputFormat: event.target.value as QuickAnalysisViewshedOutputFormat,
            })
          }
        >
          {QUICK_ANALYSIS_VIEWSHED_OUTPUT_FORMATS.map((format) => (
            <option key={format} value={format}>
              {t(`settings.terrainAnalysis.viewshedOutputFormats.${format}`)}
            </option>
          ))}
        </Select>
        <p className="text-xs text-muted-foreground">
          {t(`settings.terrainAnalysis.viewshedOutputHints.${dem.viewshedOutputFormat}`)}
        </p>
      </div>

      {dem.mode === "terrain3d" && (
        <div className="space-y-2 rounded-md border bg-muted/30 p-3 text-xs">
          <p className="font-medium text-foreground">
            {t("settings.terrainAnalysis.terrain3dStatusLabel")}
          </p>
          <p className="break-all text-muted-foreground">
            {activeTerrain3dLabel
              ? t("settings.terrainAnalysis.terrain3dCustom", { source: activeTerrain3dLabel })
              : t("settings.terrainAnalysis.terrain3dDefault")}
          </p>
          {controller?.capabilities.terrainSource ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                void import("@geolibre/map").then(({ TERRAIN_SETTINGS_EVENT }) => {
                  window.dispatchEvent(new CustomEvent(TERRAIN_SETTINGS_EVENT));
                });
              }}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              {t("settings.terrainAnalysis.openTerrainSettings")}
            </Button>
          ) : null}
        </div>
      )}

      {dem.mode === "layer" && (
        <div className="space-y-4 rounded-md border p-3">
          <div className="space-y-1.5">
            <Label htmlFor="quick-analysis-dem-layer">
              {t("settings.terrainAnalysis.layerLabel")}
            </Label>
            <Select
              id="quick-analysis-dem-layer"
              value={dem.layerId}
              disabled={layerOptions.length === 0}
              onChange={(event) => updateDem({ layerId: event.target.value })}
            >
              <option value="">{t("settings.terrainAnalysis.layerPlaceholder")}</option>
              {layerOptions.map((option) => (
                <option key={option.id} value={option.id}>
                  {t("settings.terrainAnalysis.layerOption", {
                    name: option.name,
                    kind: t(`settings.terrainAnalysis.layerKinds.${option.kind}`),
                  })}
                </option>
              ))}
            </Select>
            <p className="text-xs text-muted-foreground">
              {layerOptions.length > 0
                ? t("settings.terrainAnalysis.layerDescription")
                : t("settings.terrainAnalysis.noLayers")}
            </p>
          </div>

          {selectedLayerOption?.kind === "cog" && (
            <div className="space-y-1.5">
              <Label htmlFor="quick-analysis-layer-band">
                {t("settings.terrainAnalysis.bandLabel")}
              </Label>
              <Input
                id="quick-analysis-layer-band"
                type="number"
                min={1}
                max={64}
                step={1}
                className="w-28"
                value={String(dem.band)}
                onChange={(event) => {
                  const parsed = Number.parseInt(event.target.value, 10);
                  if (Number.isFinite(parsed) && parsed >= 1) {
                    updateDem({ band: Math.min(64, parsed) });
                  }
                }}
              />
            </div>
          )}

          {(selectedLayerOption?.kind === "wmts" || selectedLayerOption?.kind === "xyz") && (
            <div className="space-y-1.5">
              <Label htmlFor="quick-analysis-layer-encoding">
                {t("settings.terrainAnalysis.encodingLabel")}
              </Label>
              <Select
                id="quick-analysis-layer-encoding"
                value={dem.layerEncoding}
                onChange={(event) =>
                  updateDem({ layerEncoding: event.target.value as QuickAnalysisDemEncoding })
                }
              >
                {QUICK_ANALYSIS_DEM_ENCODINGS.map((encoding) => (
                  <option key={encoding} value={encoding}>
                    {t(`settings.terrainAnalysis.encodings.${encoding}`)}
                  </option>
                ))}
              </Select>
            </div>
          )}
        </div>
      )}

      {dem.mode === "cog" && (
        <div className="space-y-4 rounded-md border p-3">
          <div className="space-y-1.5">
            <Label htmlFor="quick-analysis-cog-url">
              {t("settings.terrainAnalysis.cogUrlLabel")}
            </Label>
            <Input
              id="quick-analysis-cog-url"
              type="url"
              inputMode="url"
              placeholder={t("settings.terrainAnalysis.cogUrlPlaceholder")}
              value={dem.cogUrl}
              onChange={(event) => {
                const value = event.target.value;
                if (value.trim()) setStagedDemCogFile(null);
                updateDem({
                  cogUrl: value,
                  ...(value.trim() ? { cogLocalPath: "", cogLocalName: "" } : {}),
                });
              }}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="quick-analysis-cog-file">
              {t("settings.terrainAnalysis.cogLocalLabel")}
            </Label>
            {desktopRuntime ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  id="quick-analysis-cog-file"
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void pickDesktopCogFile()}
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  {t("settings.terrainAnalysis.chooseLocalCog")}
                </Button>
                {localCogDisplay ? (
                  <Button type="button" size="sm" variant="ghost" onClick={clearLocalCog}>
                    <X className="h-3.5 w-3.5" />
                    {t("settings.terrainAnalysis.clearLocalCog")}
                  </Button>
                ) : null}
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  id="quick-analysis-cog-file"
                  type="file"
                  accept=".tif,.tiff,image/tiff"
                  className="max-w-xs"
                  onChange={(event) => {
                    handleBrowserCogFile(event.target.files?.[0]);
                    event.currentTarget.value = "";
                  }}
                />
                {localCogDisplay ? (
                  <Button type="button" size="sm" variant="ghost" onClick={clearLocalCog}>
                    <X className="h-3.5 w-3.5" />
                    {t("settings.terrainAnalysis.clearLocalCog")}
                  </Button>
                ) : null}
              </div>
            )}
            {localCogDisplay ? (
              <p className="break-all text-xs text-foreground">
                {t("settings.terrainAnalysis.cogLocalSelected", { file: localCogDisplay })}
              </p>
            ) : null}
            <p className="text-xs text-muted-foreground">
              {desktopRuntime
                ? t("settings.terrainAnalysis.cogLocalDesktopHint")
                : t("settings.terrainAnalysis.cogLocalBrowserHint")}
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="quick-analysis-cog-band">
              {t("settings.terrainAnalysis.bandLabel")}
            </Label>
            <Input
              id="quick-analysis-cog-band"
              type="number"
              min={1}
              max={64}
              step={1}
              className="w-28"
              value={String(dem.band)}
              onChange={(event) => {
                const parsed = Number.parseInt(event.target.value, 10);
                if (Number.isFinite(parsed) && parsed >= 1) {
                  updateDem({ band: Math.min(64, parsed) });
                }
              }}
            />
          </div>
        </div>
      )}

      {dem.mode === "xyz" && (
        <div className="space-y-4 rounded-md border p-3">
          <div className="space-y-1.5">
            <Label htmlFor="quick-analysis-xyz-url">
              {t("settings.terrainAnalysis.xyzUrlLabel")}
            </Label>
            <Input
              id="quick-analysis-xyz-url"
              type="url"
              inputMode="url"
              placeholder={t("settings.terrainAnalysis.xyzUrlPlaceholder")}
              value={dem.xyzUrlTemplate}
              onChange={(event) => updateDem({ xyzUrlTemplate: event.target.value })}
            />
            <p className="text-xs text-muted-foreground">
              {t("settings.terrainAnalysis.xyzUrlHint")}
            </p>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor="quick-analysis-xyz-encoding">
                {t("settings.terrainAnalysis.encodingLabel")}
              </Label>
              <Select
                id="quick-analysis-xyz-encoding"
                value={dem.xyzEncoding}
                onChange={(event) =>
                  updateDem({ xyzEncoding: event.target.value as QuickAnalysisDemEncoding })
                }
              >
                {QUICK_ANALYSIS_DEM_ENCODINGS.map((encoding) => (
                  <option key={encoding} value={encoding}>
                    {t(`settings.terrainAnalysis.encodings.${encoding}`)}
                  </option>
                ))}
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="quick-analysis-xyz-tile-size">
                {t("settings.terrainAnalysis.tileSizeLabel")}
              </Label>
              <Select
                id="quick-analysis-xyz-tile-size"
                value={String(dem.xyzTileSize)}
                onChange={(event) =>
                  updateDem({
                    xyzTileSize: (Number(event.target.value) === 512
                      ? 512
                      : 256) as QuickAnalysisDemTileSize,
                  })
                }
              >
                <option value="256">256 px</option>
                <option value="512">512 px</option>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="quick-analysis-xyz-max-zoom">
                {t("settings.terrainAnalysis.maxZoomLabel")}
              </Label>
              <Input
                id="quick-analysis-xyz-max-zoom"
                type="number"
                min={0}
                max={22}
                step={1}
                value={String(dem.xyzMaxZoom)}
                onChange={(event) => {
                  const parsed = Number.parseInt(event.target.value, 10);
                  if (Number.isFinite(parsed)) {
                    updateDem({ xyzMaxZoom: Math.min(22, Math.max(0, parsed)) });
                  }
                }}
              />
            </div>
          </div>
        </div>
      )}

      {dem.mode === "wmts" && (
        <div className="space-y-4 rounded-md border p-3">
          <div className="space-y-1.5">
            <Label htmlFor="quick-analysis-wmts-url">
              {t("settings.terrainAnalysis.wmtsUrlLabel")}
            </Label>
            <Input
              id="quick-analysis-wmts-url"
              type="url"
              inputMode="url"
              placeholder={t("settings.terrainAnalysis.wmtsUrlPlaceholder")}
              value={dem.wmtsUrlTemplate}
              onChange={(event) => updateDem({ wmtsUrlTemplate: event.target.value })}
            />
            <p className="text-xs text-muted-foreground">
              {t("settings.terrainAnalysis.wmtsUrlHint")}
            </p>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor="quick-analysis-wmts-encoding">
                {t("settings.terrainAnalysis.encodingLabel")}
              </Label>
              <Select
                id="quick-analysis-wmts-encoding"
                value={dem.wmtsEncoding}
                onChange={(event) =>
                  updateDem({ wmtsEncoding: event.target.value as QuickAnalysisDemEncoding })
                }
              >
                {QUICK_ANALYSIS_DEM_ENCODINGS.map((encoding) => (
                  <option key={encoding} value={encoding}>
                    {t(`settings.terrainAnalysis.encodings.${encoding}`)}
                  </option>
                ))}
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="quick-analysis-wmts-tile-size">
                {t("settings.terrainAnalysis.tileSizeLabel")}
              </Label>
              <Select
                id="quick-analysis-wmts-tile-size"
                value={String(dem.wmtsTileSize)}
                onChange={(event) =>
                  updateDem({
                    wmtsTileSize: (Number(event.target.value) === 512
                      ? 512
                      : 256) as QuickAnalysisDemTileSize,
                  })
                }
              >
                <option value="256">256 px</option>
                <option value="512">512 px</option>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="quick-analysis-wmts-max-zoom">
                {t("settings.terrainAnalysis.maxZoomLabel")}
              </Label>
              <Input
                id="quick-analysis-wmts-max-zoom"
                type="number"
                min={0}
                max={22}
                step={1}
                value={String(dem.wmtsMaxZoom)}
                onChange={(event) => {
                  const parsed = Number.parseInt(event.target.value, 10);
                  if (Number.isFinite(parsed)) {
                    updateDem({ wmtsMaxZoom: Math.min(22, Math.max(0, parsed)) });
                  }
                }}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
