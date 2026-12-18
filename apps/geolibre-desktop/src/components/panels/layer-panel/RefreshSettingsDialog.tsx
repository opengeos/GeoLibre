import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { GeoLibreLayer } from "@geolibre/core";
import {
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  Input,
  Label,
  Select,
} from "@geolibre/ui";
import {
  getLayerRefreshConfig,
  MAX_REFRESH_INTERVAL_SECONDS,
  MIN_REFRESH_INTERVAL_SECONDS,
  supportsRefreshFailurePolicy,
} from "../../../lib/layer-refresh";
import {
  CUSTOM_REFRESH_INTERVAL_VALUE,
  REFRESH_INTERVAL_OPTIONS,
  customRefreshIntervalSeconds,
  formatSyncTimestamp,
  parseCustomRefreshIntervalMs,
  refreshIntervalOptionValue,
  relativeSyncTime,
  type LayerRefreshStatus,
} from "./layer-panel-utils";

/**
 * State of the auto-refresh settings dialog: which layer it is open for and the
 * interval picker's draft values, re-synced whenever the layer's configured
 * interval changes.
 *
 * @param layers - The project's layers, used to resolve (and drop) the target.
 * @returns The dialog state and its setters.
 */
export function useRefreshSettingsDialog(layers: GeoLibreLayer[]) {
  const [refreshSettingsLayerId, setRefreshSettingsLayerId] = useState<string | null>(null);
  const [refreshIntervalChoice, setRefreshIntervalChoice] = useState("0");
  const [customRefreshSeconds, setCustomRefreshSeconds] = useState("");
  const refreshSettingsLayer = refreshSettingsLayerId
    ? (layers.find((layer) => layer.id === refreshSettingsLayerId) ?? null)
    : null;
  const refreshSettingsConfig = refreshSettingsLayer
    ? getLayerRefreshConfig(refreshSettingsLayer)
    : null;
  const refreshSettingsIntervalMs = refreshSettingsConfig
    ? refreshSettingsConfig.enabled
      ? refreshSettingsConfig.intervalMs
      : 0
    : null;
  const customRefreshIntervalMs = parseCustomRefreshIntervalMs(customRefreshSeconds);

  // Close the dialog once its layer is removed.
  useEffect(() => {
    if (refreshSettingsLayerId && !layers.some((layer) => layer.id === refreshSettingsLayerId)) {
      setRefreshSettingsLayerId(null);
    }
  }, [layers, refreshSettingsLayerId]);

  useEffect(() => {
    if (refreshSettingsIntervalMs === null) {
      setRefreshIntervalChoice("0");
      setCustomRefreshSeconds("");
      return;
    }

    setRefreshIntervalChoice(refreshIntervalOptionValue(refreshSettingsIntervalMs));
    setCustomRefreshSeconds(
      refreshIntervalOptionValue(refreshSettingsIntervalMs) === CUSTOM_REFRESH_INTERVAL_VALUE
        ? customRefreshIntervalSeconds(refreshSettingsIntervalMs)
        : "",
    );
  }, [refreshSettingsLayerId, refreshSettingsIntervalMs]);

  return {
    refreshSettingsLayerId,
    setRefreshSettingsLayerId,
    refreshSettingsLayer,
    refreshIntervalChoice,
    setRefreshIntervalChoice,
    customRefreshSeconds,
    setCustomRefreshSeconds,
    customRefreshIntervalMs,
  };
}

interface RefreshSettingsDialogProps {
  /** The dialog state from useRefreshSettingsDialog. */
  settings: ReturnType<typeof useRefreshSettingsDialog>;
  setRefreshInterval: (layer: GeoLibreLayer, intervalMs: number) => void;
  setRefreshFailurePolicy: (layer: GeoLibreLayer, onFailure: "keep-last" | "clear") => void;
  /** Transient status for the open layer, if a refresh is in flight or just finished. */
  refreshStatus?: LayerRefreshStatus;
  /** True when the layer is hidden directly or via an ancestor group. */
  isLayerHidden?: boolean;
  /** True when the layer has unsaved or in-progress edits that block refresh. */
  hasPendingEdits?: boolean;
  /** Triggers an immediate manual refresh for the open layer. */
  onRefreshNow?: (layer: GeoLibreLayer) => Promise<void> | void;
}

/** The per-layer auto-refresh dialog: interval presets, custom range, failure policy, and last refresh status. */
export function RefreshSettingsDialog({
  settings,
  setRefreshInterval,
  setRefreshFailurePolicy,
  refreshStatus,
  isLayerHidden = false,
  hasPendingEdits = false,
  onRefreshNow,
}: RefreshSettingsDialogProps) {
  const { i18n, t } = useTranslation();
  const {
    refreshSettingsLayerId,
    setRefreshSettingsLayerId,
    refreshSettingsLayer,
    refreshIntervalChoice,
    setRefreshIntervalChoice,
    customRefreshSeconds,
    setCustomRefreshSeconds,
    customRefreshIntervalMs,
  } = settings;
  const refreshConfig = refreshSettingsLayer ? getLayerRefreshConfig(refreshSettingsLayer) : null;
  const isRefreshing = refreshStatus?.type === "refreshing";
  const hasInvalidCustomInput = !customRefreshIntervalMs && customRefreshSeconds.trim().length > 0;
  const numberFormatter = new Intl.NumberFormat(i18n.language);
  const lastSyncedAt = refreshSettingsLayer?.connection?.lastSyncedAt ?? null;
  const lastError = refreshSettingsLayer?.connection?.lastError ?? null;
  const lastReloadRequestedAt =
    typeof refreshSettingsLayer?.metadata.lastReloadRequestedAt === "string"
      ? refreshSettingsLayer.metadata.lastReloadRequestedAt
      : null;
  return (
    <Dialog
      open={!!refreshSettingsLayerId}
      onOpenChange={(open: boolean) => {
        if (!open) setRefreshSettingsLayerId(null);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t("layers.autoRefreshDialogTitle", {
              name: refreshSettingsLayer?.name ?? t("layers.layerFallback"),
            })}
          </DialogTitle>
          <DialogDescription>{t("layers.autoRefreshDialogDescription")}</DialogDescription>
        </DialogHeader>
        {refreshSettingsLayer && (
          <div className="space-y-3">
            <Label htmlFor="layer-refresh-interval">{t("layers.interval")}</Label>
            <Select
              id="layer-refresh-interval"
              value={refreshIntervalChoice}
              onChange={(event) => {
                const value = event.target.value;
                setRefreshIntervalChoice(value);
                if (value === CUSTOM_REFRESH_INTERVAL_VALUE) {
                  const current = getLayerRefreshConfig(refreshSettingsLayer);
                  setCustomRefreshSeconds(customRefreshIntervalSeconds(current.intervalMs));
                  return;
                }
                setCustomRefreshSeconds("");
                setRefreshInterval(refreshSettingsLayer, Number(value));
              }}
            >
              {REFRESH_INTERVAL_OPTIONS.map((option) => (
                <option key={option.intervalMs} value={option.intervalMs}>
                  {t(option.labelKey)}
                </option>
              ))}
              <option value={CUSTOM_REFRESH_INTERVAL_VALUE}>{t("layers.custom")}</option>
            </Select>
            {refreshIntervalChoice === CUSTOM_REFRESH_INTERVAL_VALUE && (
              <div className="space-y-2">
                <Label htmlFor="layer-refresh-custom-seconds">
                  {t("layers.customIntervalSeconds")}
                </Label>
                <div className="flex gap-2">
                  <Input
                    id="layer-refresh-custom-seconds"
                    type="number"
                    min={MIN_REFRESH_INTERVAL_SECONDS}
                    max={MAX_REFRESH_INTERVAL_SECONDS}
                    step="1"
                    aria-invalid={hasInvalidCustomInput}
                    value={customRefreshSeconds}
                    onChange={(event) => setCustomRefreshSeconds(event.target.value)}
                    onKeyDown={(event) => {
                      if (
                        event.key !== "Enter" ||
                        !refreshSettingsLayer ||
                        !customRefreshIntervalMs
                      ) {
                        return;
                      }
                      setRefreshInterval(refreshSettingsLayer, customRefreshIntervalMs);
                    }}
                  />
                  <Button
                    type="button"
                    disabled={!customRefreshIntervalMs}
                    onClick={() => {
                      if (!customRefreshIntervalMs) return;
                      setRefreshInterval(refreshSettingsLayer, customRefreshIntervalMs);
                    }}
                  >
                    {t("layers.apply")}
                  </Button>
                </div>
                {hasInvalidCustomInput && (
                  <p className="text-xs text-destructive" role="alert">
                    {t("layers.enterIntervalRangeSeconds", {
                      min: numberFormatter.format(MIN_REFRESH_INTERVAL_SECONDS),
                      max: numberFormatter.format(MAX_REFRESH_INTERVAL_SECONDS),
                    })}
                  </p>
                )}
              </div>
            )}
            {/* Vector-control and tile layers do not keep GeoJSON features in
                the store, so "clear the layer" cannot be honored for them and
                the failure policy picker is hidden. */}
            {supportsRefreshFailurePolicy(refreshSettingsLayer) && (
              <>
                <Label htmlFor="layer-refresh-failure-policy">
                  {t("layers.refreshFailurePolicy")}
                </Label>
                <Select
                  id="layer-refresh-failure-policy"
                  value={refreshSettingsLayer.connection?.onFailure ?? "keep-last"}
                  onChange={(event) =>
                    setRefreshFailurePolicy(
                      refreshSettingsLayer,
                      event.target.value === "clear" ? "clear" : "keep-last",
                    )
                  }
                >
                  <option value="keep-last">{t("layers.refreshFailureKeepLast")}</option>
                  <option value="clear">{t("layers.refreshFailureClear")}</option>
                </Select>
              </>
            )}
            <div
              data-testid="layer-refresh-last-result"
              className="space-y-1 rounded-md border border-border bg-muted/30 p-3 text-xs"
            >
              <p className="font-medium text-foreground">{t("layers.lastRefreshStatus")}</p>
              {isRefreshing ? (
                <p className="text-muted-foreground">{refreshStatus.message}</p>
              ) : lastError ? (
                <>
                  <p className="text-destructive">
                    {t("layers.syncErrorStatus", { message: lastError })}
                  </p>
                  {lastSyncedAt && (
                    <p className="text-muted-foreground">
                      {t("layers.lastSuccessfulRefresh", {
                        relative: relativeSyncTime(lastSyncedAt, i18n.language),
                        timestamp: formatSyncTimestamp(lastSyncedAt, i18n.language),
                      })}
                    </p>
                  )}
                </>
              ) : lastSyncedAt ? (
                <p className="text-emerald-600 dark:text-emerald-400">
                  {t("layers.lastRefreshSucceededAt", {
                    relative: relativeSyncTime(lastSyncedAt, i18n.language),
                    timestamp: formatSyncTimestamp(lastSyncedAt, i18n.language),
                  })}
                </p>
              ) : lastReloadRequestedAt ? (
                <p className="text-muted-foreground">
                  {t("layers.lastReloadRequestedAt", {
                    relative: relativeSyncTime(lastReloadRequestedAt, i18n.language),
                    timestamp: formatSyncTimestamp(lastReloadRequestedAt, i18n.language),
                  })}
                </p>
              ) : (
                <p className="text-muted-foreground">{t("layers.notRefreshedYet")}</p>
              )}
              {refreshConfig?.enabled && isLayerHidden && (
                <p className="text-amber-600 dark:text-amber-400">
                  {t("layers.autoRefreshPausedHidden")}
                </p>
              )}
              {hasPendingEdits && (
                <p className="text-amber-600 dark:text-amber-400">
                  {t("layers.refreshPausedPendingEdits")}
                </p>
              )}
            </div>
          </div>
        )}
        <div className="flex justify-end gap-2">
          {refreshSettingsLayer && onRefreshNow && (
            <Button
              type="button"
              variant="outline"
              disabled={isRefreshing || hasPendingEdits}
              onClick={() => void onRefreshNow(refreshSettingsLayer)}
            >
              {t("layers.refreshNow")}
            </Button>
          )}
          <Button type="button" variant="ghost" onClick={() => setRefreshSettingsLayerId(null)}>
            {t("common.close")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
