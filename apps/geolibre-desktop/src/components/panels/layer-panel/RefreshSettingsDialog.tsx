import { useEffect, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useAppStore, type GeoLibreLayer } from "@geolibre/core";
import {
  getGeometryEditTargetLayerId,
  subscribeGeometryEdit,
} from "@geolibre/plugins/geo-editor-state";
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
import { getOutboxSnapshot, subscribeOutbox } from "../../../lib/edit-sync/edit-outbox-store";
import { isLayerRefreshBlockedByLiveEdits } from "../../../lib/layer-refresh-edits";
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
  /** Session-local ISO timestamp of the latest tile reload request, if any. */
  lastReloadRequestedAt?: string;
  /** True when the layer is hidden directly or via an ancestor group. */
  isLayerHidden?: boolean;
  /** True when the layer has unsaved or in-progress edits that block refresh. */
  hasPendingEdits?: boolean;
  /** Triggers an immediate manual refresh for the open layer. */
  onRefreshNow?: (layer: GeoLibreLayer) => Promise<void> | void;
}

interface RefreshSettingsDialogBodyProps {
  layer: GeoLibreLayer;
  settings: ReturnType<typeof useRefreshSettingsDialog>;
  setRefreshInterval: (layer: GeoLibreLayer, intervalMs: number) => void;
  setRefreshFailurePolicy: (layer: GeoLibreLayer, onFailure: "keep-last" | "clear") => void;
  refreshStatus?: LayerRefreshStatus;
  lastReloadRequestedAt?: string;
  isLayerHidden: boolean;
  hasPendingEditsOverride?: boolean;
  onRefreshNow?: (layer: GeoLibreLayer) => Promise<void> | void;
  onClose: () => void;
}

/**
 * Mounted only while the dialog is open so attribute-draft, geometry-edit, and
 * outbox subscriptions never force the parent Layers panel to re-render.
 */
function RefreshSettingsDialogBody({
  layer,
  settings,
  setRefreshInterval,
  setRefreshFailurePolicy,
  refreshStatus,
  lastReloadRequestedAt,
  isLayerHidden,
  hasPendingEditsOverride,
  onRefreshNow,
  onClose,
}: RefreshSettingsDialogBodyProps) {
  const { i18n, t } = useTranslation();
  const attributeTableDrafts = useAppStore((s) => s.ui.attributeTableDrafts);
  const geometryEditLayerId = useSyncExternalStore(
    subscribeGeometryEdit,
    getGeometryEditTargetLayerId,
  );
  const outboxSnapshot = useSyncExternalStore(subscribeOutbox, getOutboxSnapshot);
  const hasPendingEdits =
    hasPendingEditsOverride ??
    isLayerRefreshBlockedByLiveEdits(layer, {
      geometryEditLayerId,
      attributeTableDrafts,
      outboxEntries: outboxSnapshot.entries,
    });
  const {
    refreshIntervalChoice,
    setRefreshIntervalChoice,
    customRefreshSeconds,
    setCustomRefreshSeconds,
    customRefreshIntervalMs,
  } = settings;
  const refreshConfig = getLayerRefreshConfig(layer);
  const isRefreshing = refreshStatus?.type === "refreshing";
  const hasInvalidCustomInput = !customRefreshIntervalMs && customRefreshSeconds.trim().length > 0;
  const numberFormatter = new Intl.NumberFormat(i18n.language);
  const lastSyncedAt = layer.connection?.lastSyncedAt ?? null;
  const lastError = layer.connection?.lastError ?? null;
  const hasHistoricalStatus = Boolean(lastError || lastSyncedAt);
  return (
    <>
      <div className="space-y-3">
        <Label htmlFor="layer-refresh-interval">{t("layers.interval")}</Label>
        <Select
          id="layer-refresh-interval"
          value={refreshIntervalChoice}
          onChange={(event) => {
            const value = event.target.value;
            setRefreshIntervalChoice(value);
            if (value === CUSTOM_REFRESH_INTERVAL_VALUE) {
              const current = getLayerRefreshConfig(layer);
              setCustomRefreshSeconds(customRefreshIntervalSeconds(current.intervalMs));
              return;
            }
            setCustomRefreshSeconds("");
            setRefreshInterval(layer, Number(value));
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
                  if (event.key !== "Enter" || !customRefreshIntervalMs) {
                    return;
                  }
                  setRefreshInterval(layer, customRefreshIntervalMs);
                }}
              />
              <Button
                type="button"
                disabled={!customRefreshIntervalMs}
                onClick={() => {
                  if (!customRefreshIntervalMs) return;
                  setRefreshInterval(layer, customRefreshIntervalMs);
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
        {supportsRefreshFailurePolicy(layer) && (
          <>
            <Label htmlFor="layer-refresh-failure-policy">{t("layers.refreshFailurePolicy")}</Label>
            <Select
              id="layer-refresh-failure-policy"
              value={layer.connection?.onFailure ?? "keep-last"}
              onChange={(event) =>
                setRefreshFailurePolicy(
                  layer,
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
          ) : (
            <>
              {lastError ? (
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
              ) : null}
              {lastReloadRequestedAt && (
                <p className="text-muted-foreground">
                  {t("layers.lastReloadRequestedAt", {
                    relative: relativeSyncTime(lastReloadRequestedAt, i18n.language),
                    timestamp: formatSyncTimestamp(lastReloadRequestedAt, i18n.language),
                  })}
                </p>
              )}
              {!hasHistoricalStatus && !lastReloadRequestedAt && (
                <p className="text-muted-foreground">{t("layers.notRefreshedYet")}</p>
              )}
            </>
          )}
          {refreshConfig.enabled && isLayerHidden && (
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
      <div className="flex justify-end gap-2">
        {onRefreshNow && (
          <Button
            type="button"
            variant="outline"
            disabled={isRefreshing || hasPendingEdits}
            onClick={() => void onRefreshNow(layer)}
          >
            {t("layers.refreshNow")}
          </Button>
        )}
        <Button type="button" variant="ghost" onClick={onClose}>
          {t("common.close")}
        </Button>
      </div>
    </>
  );
}

/** The per-layer auto-refresh dialog: interval presets, custom range, failure policy, and last refresh status. */
export function RefreshSettingsDialog({
  settings,
  setRefreshInterval,
  setRefreshFailurePolicy,
  refreshStatus,
  lastReloadRequestedAt,
  isLayerHidden = false,
  hasPendingEdits,
  onRefreshNow,
}: RefreshSettingsDialogProps) {
  const { t } = useTranslation();
  const { refreshSettingsLayerId, setRefreshSettingsLayerId, refreshSettingsLayer } = settings;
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
          <RefreshSettingsDialogBody
            layer={refreshSettingsLayer}
            settings={settings}
            setRefreshInterval={setRefreshInterval}
            setRefreshFailurePolicy={setRefreshFailurePolicy}
            refreshStatus={refreshStatus}
            lastReloadRequestedAt={lastReloadRequestedAt}
            isLayerHidden={isLayerHidden}
            hasPendingEditsOverride={hasPendingEdits}
            onRefreshNow={onRefreshNow}
            onClose={() => setRefreshSettingsLayerId(null)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
