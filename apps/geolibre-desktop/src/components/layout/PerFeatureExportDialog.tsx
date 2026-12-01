import type { MapEngine } from "@geolibre/map";
import {
  Button,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Select,
} from "@geolibre/ui";
import { AlertTriangle, Download } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  CHIP_SIZE_PRESETS,
  DEFAULT_CHIP_SIZE,
  LARGE_EXPORT_WARNING_THRESHOLD,
  MAX_CHIP_SIZE,
  MAX_PADDING_PCT,
  MIN_CHIP_SIZE,
  type FeatureMaskMode,
} from "../../lib/per-feature-export";
import {
  DEFAULT_PER_FEATURE_EXPORT_SERVICES,
  usePerFeatureExport,
  type PerFeatureExportDialogServices,
} from "./usePerFeatureExport";

export type { PerFeatureExportDialogServices } from "./usePerFeatureExport";

export interface PerFeatureExportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mapControllerRef: React.RefObject<MapEngine | null>;
  /** Optional layer id preselected when opened from a layer context menu. */
  initialLayerId?: string | null;
  /** Test seam for map capture and file saving. */
  services?: PerFeatureExportDialogServices;
}

/**
 * Dialog for exporting per-feature cropped map images, optional geometry masks,
 * and WGS 84 bounding box metadata as a single ZIP archive (GH #3456).
 */
export function PerFeatureExportDialog({
  open,
  onOpenChange,
  mapControllerRef,
  initialLayerId = null,
  services = DEFAULT_PER_FEATURE_EXPORT_SERVICES,
}: PerFeatureExportDialogProps) {
  const { t } = useTranslation();
  const {
    eligibleLayers,
    selectedLayer,
    form,
    patchForm,
    setStatus,
    hasSelection,
    effectiveScope,
    attributeFields,
    parsed,
    allCounts,
    selectedCounts,
    activeCounts,
    canExportData,
    mapSupportsFlatCapture,
    exporting,
    progress,
    status,
    handleOpenChange,
    handleCancelExport,
    handleExport,
  } = usePerFeatureExport({ open, onOpenChange, mapControllerRef, initialLayerId, services });

  const progressPct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.current / progress.total) * 100))
      : 0;
  const progressLabel = progress
    ? progress.phase === "packaging"
      ? t("perFeatureExport.packaging")
      : t("perFeatureExport.progress", { current: progress.current, total: progress.total })
    : "";
  const exportCount = activeCounts.exportCount;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("perFeatureExport.title")}</DialogTitle>
          <DialogDescription>{t("perFeatureExport.description")}</DialogDescription>
        </DialogHeader>

        <form className="space-y-4" noValidate onSubmit={(e) => void handleExport(e)}>
          {!mapSupportsFlatCapture && (
            <p
              role="alert"
              className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-foreground"
            >
              {t("perFeatureExport.errors.mapNotReady")}
            </p>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="per-feature-layer">{t("perFeatureExport.layerLabel")}</Label>
            <Select
              id="per-feature-layer"
              value={form.layerId}
              disabled={exporting || eligibleLayers.length === 0}
              onChange={(e) => {
                patchForm({ layerId: e.target.value });
                setStatus(null);
              }}
            >
              {eligibleLayers.length === 0 ? (
                <option value="">{t("perFeatureExport.layerPlaceholder")}</option>
              ) : (
                eligibleLayers.map((layer) => (
                  <option key={layer.id} value={layer.id}>
                    {layer.name}
                  </option>
                ))
              )}
            </Select>
            {eligibleLayers.length === 0 && (
              <p className="text-xs text-muted-foreground">{t("perFeatureExport.noLayers")}</p>
            )}
          </div>

          <fieldset className="space-y-1.5" disabled={exporting || !selectedLayer}>
            <legend className="text-sm font-medium leading-none">
              {t("perFeatureExport.scopeLabel")}
            </legend>
            <div className="grid grid-cols-2 gap-2 pt-1">
              {(
                [
                  ["all", t("perFeatureExport.scopeAll", { count: allCounts.totalInScope }), false],
                  [
                    "selected",
                    t("perFeatureExport.scopeSelected", { count: selectedCounts.totalInScope }),
                    !hasSelection,
                  ],
                ] as const
              ).map(([value, label, disabled]) => (
                <label
                  key={value}
                  className={cn(
                    "flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-sm",
                    effectiveScope === value
                      ? "border-primary bg-primary/5 font-medium"
                      : "border-input text-muted-foreground",
                    disabled && "cursor-not-allowed opacity-50",
                  )}
                >
                  <input
                    type="radio"
                    name="per-feature-scope"
                    value={value}
                    checked={effectiveScope === value}
                    disabled={disabled || exporting}
                    onChange={() => patchForm({ scope: value })}
                  />
                  <span className="truncate">{label}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <div className="space-y-1.5">
            <Label htmlFor="per-feature-name-field">
              {t("perFeatureExport.filenameFieldLabel")}
            </Label>
            <Select
              id="per-feature-name-field"
              value={form.nameField}
              disabled={exporting || !selectedLayer}
              onChange={(e) => patchForm({ nameField: e.target.value })}
            >
              <option value="">{t("perFeatureExport.filenameFieldDefault")}</option>
              {attributeFields.map((field) => (
                <option key={field} value={field}>
                  {field}
                </option>
              ))}
            </Select>
          </div>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-medium leading-none">
                {t("perFeatureExport.imageSizeLabel")}
              </span>
              <div className="flex items-center gap-1">
                {CHIP_SIZE_PRESETS.map((preset) => (
                  <Button
                    key={preset}
                    type="button"
                    size="sm"
                    variant={
                      form.widthInput === String(preset) && form.heightInput === String(preset)
                        ? "default"
                        : "outline"
                    }
                    className="h-7 px-2 text-xs"
                    disabled={exporting}
                    onClick={() =>
                      patchForm({ widthInput: String(preset), heightInput: String(preset) })
                    }
                  >
                    {preset} × {preset}
                  </Button>
                ))}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label htmlFor="per-feature-width" className="text-xs text-muted-foreground">
                  {t("perFeatureExport.widthLabel")}
                </Label>
                <Input
                  id="per-feature-width"
                  type="number"
                  min={MIN_CHIP_SIZE}
                  max={MAX_CHIP_SIZE}
                  step={1}
                  disabled={exporting}
                  value={form.widthInput}
                  onChange={(e) => patchForm({ widthInput: e.target.value })}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="per-feature-height" className="text-xs text-muted-foreground">
                  {t("perFeatureExport.heightLabel")}
                </Label>
                <Input
                  id="per-feature-height"
                  type="number"
                  min={MIN_CHIP_SIZE}
                  max={MAX_CHIP_SIZE}
                  step={1}
                  disabled={exporting}
                  value={form.heightInput}
                  onChange={(e) => patchForm({ heightInput: e.target.value })}
                />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="per-feature-padding">{t("perFeatureExport.paddingLabel")}</Label>
              <Input
                id="per-feature-padding"
                type="number"
                min={0}
                max={MAX_PADDING_PCT}
                step={5}
                disabled={exporting}
                value={form.paddingInput}
                onChange={(e) => patchForm({ paddingInput: e.target.value })}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="per-feature-max">{t("perFeatureExport.maxFeaturesLabel")}</Label>
              <Input
                id="per-feature-max"
                type="number"
                min={1}
                step={1}
                placeholder={t("perFeatureExport.maxFeaturesPlaceholder")}
                disabled={exporting}
                value={form.maxFeaturesInput}
                onChange={(e) => patchForm({ maxFeaturesInput: e.target.value })}
              />
            </div>
          </div>

          <div className="space-y-2 rounded-md border bg-muted/20 p-3">
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={form.includeMask}
                disabled={exporting}
                onChange={(e) => patchForm({ includeMask: e.target.checked })}
              />
              <span>{t("perFeatureExport.includeMask")}</span>
            </label>
            {form.includeMask && (
              <div className="ps-6">
                <Label
                  htmlFor="per-feature-mask-mode"
                  className="mb-1 block text-xs text-muted-foreground"
                >
                  {t("perFeatureExport.maskModeLabel")}
                </Label>
                <Select
                  id="per-feature-mask-mode"
                  value={form.maskMode}
                  disabled={exporting}
                  onChange={(e) => patchForm({ maskMode: e.target.value as FeatureMaskMode })}
                >
                  <option value="binary">{t("perFeatureExport.maskModeBinary")}</option>
                  <option value="cutout">{t("perFeatureExport.maskModeCutout")}</option>
                </Select>
              </div>
            )}
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={form.includeBboxJson}
                disabled={exporting}
                onChange={(e) => patchForm({ includeBboxJson: e.target.checked })}
              />
              <span>{t("perFeatureExport.includeBboxJson")}</span>
            </label>
          </div>

          {selectedLayer && exportCount > 0 && (
            <div className="space-y-1 text-xs text-muted-foreground">
              <p>
                {t("perFeatureExport.summary", {
                  count: exportCount,
                  width: Number.isFinite(parsed.width) ? parsed.width : DEFAULT_CHIP_SIZE,
                  height: Number.isFinite(parsed.height) ? parsed.height : DEFAULT_CHIP_SIZE,
                })}
              </p>
              {activeCounts.skippedInvalid > 0 && (
                <p>{t("perFeatureExport.skippedNote", { count: activeCounts.skippedInvalid })}</p>
              )}
            </div>
          )}

          {exportCount > LARGE_EXPORT_WARNING_THRESHOLD && (
            <div
              role="status"
              className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <span>{t("perFeatureExport.largeWarning", { count: exportCount })}</span>
            </div>
          )}

          {progress && (
            <div className="space-y-1.5" role="status" aria-live="polite">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>{progressLabel}</span>
                <span>{progressPct}%</span>
              </div>
              <div
                role="progressbar"
                aria-label={progressLabel}
                aria-valuemin={0}
                aria-valuemax={progress.total}
                aria-valuenow={progress.current}
                className="h-2 w-full overflow-hidden rounded-full bg-muted"
              >
                <div
                  className="h-full bg-primary transition-all"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
            </div>
          )}

          {status && (
            <p
              aria-live="polite"
              className={cn(
                "text-sm",
                status.kind === "error"
                  ? "text-destructive"
                  : status.kind === "success"
                    ? "text-emerald-600 dark:text-emerald-400"
                    : "text-muted-foreground",
              )}
            >
              {status.message}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
            {exporting ? (
              <Button type="button" variant="outline" onClick={handleCancelExport}>
                {t("common.cancel")}
              </Button>
            ) : (
              <Button type="button" variant="ghost" onClick={() => handleOpenChange(false)}>
                {t("common.close")}
              </Button>
            )}
            <Button
              type="submit"
              disabled={
                exporting ||
                !canExportData ||
                !selectedLayer ||
                exportCount === 0 ||
                !mapSupportsFlatCapture
              }
            >
              <Download className="me-2 h-4 w-4" aria-hidden="true" />
              {t("perFeatureExport.exportButton")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
