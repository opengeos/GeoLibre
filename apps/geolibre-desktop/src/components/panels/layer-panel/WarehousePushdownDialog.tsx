import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useAppStore, withoutHistory, type GeoLibreLayer } from "@geolibre/core";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Separator,
} from "@geolibre/ui";
import {
  AlertCircle,
  Check,
  Copy,
  Database,
  KeyRound,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import {
  approveWarehouseAutoRefresh,
  clearWarehouseBearerToken,
  getWarehouseLayerLifecycleState,
  getWarehouseSessionStateVersion,
  normalizeWarehouseEndpointOrigin,
  revokeWarehouseAutoRefresh,
  setWarehouseBearerToken,
  subscribeWarehouseSessionState,
} from "../../../lib/warehouse-client";

export type WarehouseDialogSection = "inspect" | "token";

interface WarehousePushdownDialogProps {
  open: boolean;
  layer: GeoLibreLayer | null;
  initialSection?: WarehouseDialogSection;
  refreshing: boolean;
  onClose: () => void;
  onRefresh: (layer: GeoLibreLayer) => Promise<void>;
  onApproveAutoRefresh: (layer: GeoLibreLayer) => void;
}

/**
 * Modal lifecycle dialog for Cloud Warehouse Pushdown layers:
 * - Manual viewport refresh & sync status (`lastRowCount`, `lastElapsedMs`, `lastSyncedAt`)
 * - Auto-refresh session re-approval after reopening a saved project
 * - In-memory session-only bearer token entry (never persisted to project JSON)
 * - `lastSql` & `lastError` inspection with one-click copy
 */
export function WarehousePushdownDialog({
  open,
  layer,
  initialSection = "inspect",
  refreshing,
  onClose,
  onRefresh,
  onApproveAutoRefresh,
}: WarehousePushdownDialogProps) {
  const { t } = useTranslation();
  const updateLayer = useAppStore((s) => s.updateLayer);
  const [tokenDraftState, setTokenDraftState] = useState<{
    value: string;
    layerId: string;
    endpointOrigin: string;
  }>({ value: "", layerId: "", endpointOrigin: "" });
  const [copiedSql, setCopiedSql] = useState(false);
  const tokenInputRef = useRef<HTMLInputElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Keep the dialog reactive to session-token and approval updates even when
  // rendered standalone outside LayerPanel.
  useSyncExternalStore(
    subscribeWarehouseSessionState,
    getWarehouseSessionStateVersion,
    getWarehouseSessionStateVersion,
  );

  const lifecycle = layer ? getWarehouseLayerLifecycleState(layer) : null;
  const currentEndpointUrl = lifecycle?.metadata.config.endpointUrl ?? "";
  const currentEndpointOrigin = normalizeWarehouseEndpointOrigin(currentEndpointUrl);

  // Clear the token draft whenever the dialog closes, switches layers, or the
  // layer's endpoint changes (e.g. a collaboration snapshot replacing the host),
  // so a token typed for endpoint A can never be saved against endpoint B.
  useEffect(() => {
    setTokenDraftState({
      value: "",
      layerId: layer?.id ?? "",
      endpointOrigin: currentEndpointOrigin,
    });
    if (!open) {
      setCopiedSql(false);
      return undefined;
    }
    if (initialSection === "token") {
      // Focus the token field once the dialog portal mounts.
      const id = window.setTimeout(() => tokenInputRef.current?.focus(), 0);
      return () => window.clearTimeout(id);
    }
    return undefined;
  }, [open, initialSection, layer?.id, currentEndpointOrigin]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  if (!layer || !lifecycle) return null;

  const { metadata } = lifecycle;
  const draftMatchesTarget =
    tokenDraftState.layerId === layer.id &&
    tokenDraftState.endpointOrigin === currentEndpointOrigin;
  const tokenDraft = draftMatchesTarget ? tokenDraftState.value : "";

  const handleSaveToken = () => {
    if (!draftMatchesTarget) return;
    const trimmed = tokenDraft.trim();
    if (!trimmed || !lifecycle.tokenEndpointSecure || !currentEndpointOrigin) return;
    setWarehouseBearerToken(layer.id, trimmed, metadata.config.endpointUrl);
    setTokenDraftState({
      value: "",
      layerId: layer.id,
      endpointOrigin: currentEndpointOrigin,
    });
  };

  const handleClearToken = () => {
    clearWarehouseBearerToken(layer.id);
    setTokenDraftState({
      value: "",
      layerId: layer.id,
      endpointOrigin: currentEndpointOrigin,
    });
  };

  const handleToggleAutoRefresh = (enabled: boolean) => {
    if (enabled && !lifecycle.endpointValid) return;
    const nextMeta = { ...metadata, autoViewportRefresh: enabled };
    withoutHistory(() => {
      updateLayer(layer.id, {
        metadata: {
          ...layer.metadata,
          warehousePushdown: nextMeta,
        },
      });
    });
    if (enabled) {
      approveWarehouseAutoRefresh(layer.id, nextMeta);
    } else {
      revokeWarehouseAutoRefresh(layer.id);
    }
  };

  const handleCopySql = async () => {
    if (!metadata.lastSql) return;
    try {
      await navigator.clipboard.writeText(metadata.lastSql);
      setCopiedSql(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedSql(false);
        copyTimerRef.current = null;
      }, 2000);
    } catch {
      // Clipboard write may be unavailable in non-secure test contexts.
    }
  };

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => (!nextOpen ? onClose() : undefined)}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Database className="h-4 w-4 text-primary" />
            <span className="truncate">
              {t("layers.warehouse.dialogTitle", { name: layer.name })}
            </span>
          </DialogTitle>
          <DialogDescription>
            {t("layers.warehouse.dialogDescription", {
              dialect: metadata.config.dialect,
              table: metadata.config.table,
            })}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {/* Auto-refresh re-approval banner after reopening a saved project */}
          {lifecycle.autoRefreshPendingApproval && (
            <div
              data-testid="warehouse-approval-banner"
              className="flex flex-wrap items-start justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs"
            >
              <div className="flex min-w-0 flex-1 items-start gap-2">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                <div className="space-y-0.5">
                  <p className="font-medium text-foreground">
                    {t("layers.warehouse.approvalRequiredTitle")}
                  </p>
                  <p className="text-muted-foreground">
                    {t("layers.warehouse.approvalRequiredDescription")}
                  </p>
                </div>
              </div>
              <Button
                size="sm"
                variant="secondary"
                disabled={!lifecycle.endpointValid}
                onClick={() => onApproveAutoRefresh(layer)}
              >
                <ShieldCheck className="me-1.5 h-3.5 w-3.5" />
                {t("layers.warehouse.approveAutoRefresh")}
              </Button>
            </div>
          )}

          {/* Sync status & metrics */}
          <div className="grid grid-cols-2 gap-2 rounded-md border bg-muted/30 p-3 text-xs sm:grid-cols-4">
            <div className="min-w-0">
              <div className="text-muted-foreground">{t("layers.warehouse.modeLabel")}</div>
              <div className="truncate font-medium text-foreground">
                {t(`addData.warehouse.modeOption.${metadata.mode}`)}
              </div>
            </div>
            <div className="min-w-0">
              <div className="text-muted-foreground">{t("layers.warehouse.rowCountLabel")}</div>
              <div className="truncate font-mono font-medium text-foreground">
                {metadata.lastRowCount !== undefined ? metadata.lastRowCount : "—"}
                {metadata.truncated ? ` (${t("layers.warehouse.truncatedBadge")})` : ""}
              </div>
            </div>
            <div className="min-w-0">
              <div className="text-muted-foreground">{t("layers.warehouse.elapsedLabel")}</div>
              <div className="truncate font-mono font-medium text-foreground">
                {metadata.lastElapsedMs !== undefined
                  ? `${Math.round(metadata.lastElapsedMs)} ms`
                  : "—"}
              </div>
            </div>
            <div className="min-w-0">
              <div className="text-muted-foreground">{t("layers.warehouse.lastSyncedLabel")}</div>
              <div className="truncate font-mono font-medium text-foreground">
                {metadata.lastSyncedAt ? new Date(metadata.lastSyncedAt).toLocaleTimeString() : "—"}
              </div>
            </div>
          </div>

          {/* Auto-refresh toggle */}
          <label className="flex cursor-pointer items-center gap-2 text-xs">
            <input
              type="checkbox"
              className="h-4 w-4 accent-primary"
              checked={metadata.autoViewportRefresh}
              disabled={!metadata.autoViewportRefresh && !lifecycle.endpointValid}
              onChange={(event) => handleToggleAutoRefresh(event.target.checked)}
            />
            <span>{t("addData.warehouse.autoViewportRefresh")}</span>
          </label>

          {/* Last error callout */}
          {metadata.lastError && (
            <div
              data-testid="warehouse-last-error"
              role="alert"
              className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="min-w-0 space-y-0.5">
                <p className="font-medium">{t("layers.warehouse.lastErrorLabel")}</p>
                <p className="break-words font-mono text-[11px]">{metadata.lastError}</p>
              </div>
            </div>
          )}

          <Separator />

          {/* In-memory bearer token entry */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <Label
                htmlFor="warehouse-session-token"
                className="flex items-center gap-1.5 text-xs"
              >
                <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
                {t("addData.warehouse.authToken")}
              </Label>
              <span
                data-testid="warehouse-token-status"
                className={`rounded-sm px-1.5 py-0.5 text-[10px] font-medium ${
                  lifecycle.hasSessionToken
                    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                    : "bg-muted text-muted-foreground"
                }`}
              >
                {lifecycle.hasSessionToken
                  ? t("layers.warehouse.tokenActive")
                  : t("layers.warehouse.tokenNotSet")}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <Input
                ref={tokenInputRef}
                id="warehouse-session-token"
                type="password"
                autoComplete="off"
                value={tokenDraft}
                disabled={!lifecycle.tokenEndpointSecure}
                placeholder={t("addData.warehouse.authTokenPlaceholder")}
                onChange={(event) =>
                  setTokenDraftState({
                    value: event.target.value,
                    layerId: layer.id,
                    endpointOrigin: currentEndpointOrigin,
                  })
                }
                onKeyDown={(event) => {
                  if (event.key === "Enter" && tokenDraft.trim()) {
                    event.preventDefault();
                    handleSaveToken();
                  }
                }}
              />
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={!tokenDraft.trim() || !lifecycle.tokenEndpointSecure}
                onClick={handleSaveToken}
              >
                {t("layers.warehouse.saveToken")}
              </Button>
              {lifecycle.hasSessionToken && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={handleClearToken}
                  title={t("layers.warehouse.clearToken")}
                >
                  <Trash2 className="me-1 h-3.5 w-3.5" />
                  {t("layers.warehouse.clearToken")}
                </Button>
              )}
            </div>
            <p className="text-[11px] text-muted-foreground">
              {lifecycle.tokenEndpointSecure
                ? t("layers.warehouse.tokenSessionHint")
                : t("addData.warehouse.errorInsecureTokenEndpoint")}
            </p>
          </div>

          <Separator />

          {/* Executed SQL inspection */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label className="text-xs">{t("layers.warehouse.lastSqlLabel")}</Label>
              {metadata.lastSql && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs"
                  onClick={() => void handleCopySql()}
                >
                  {copiedSql ? (
                    <>
                      <Check className="me-1 h-3.5 w-3.5" />
                      {t("layers.warehouse.sqlCopied")}
                    </>
                  ) : (
                    <>
                      <Copy className="me-1 h-3.5 w-3.5" />
                      {t("layers.warehouse.copySql")}
                    </>
                  )}
                </Button>
              )}
            </div>
            <pre
              data-testid="warehouse-last-sql"
              className="max-h-40 overflow-auto rounded-md border bg-muted/40 p-2.5 font-mono text-[11px] leading-relaxed text-foreground whitespace-pre-wrap break-words"
            >
              {metadata.lastSql || t("layers.warehouse.noSqlYet")}
            </pre>
          </div>
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <Button
            type="button"
            variant="outline"
            disabled={refreshing || !lifecycle.endpointValid}
            onClick={() => void onRefresh(layer)}
          >
            <RefreshCw className={`me-1.5 h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
            {t("layers.warehouse.refreshNow")}
          </Button>
          <Button type="button" onClick={onClose}>
            {t("common.close")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
