import { Button } from "@geolibre/ui";
import { HardDrive, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  clearOpfsCache,
  formatStorageBytes,
  OPFS_CACHE_BUCKETS,
  pruneOpfsCacheToBudget,
  summarizeOpfsWorkspace,
  type OpfsCacheBucket,
  type OpfsWorkspaceSummary,
} from "../../../lib/opfs-workspace";
import { clearLegacySegmentModelCache } from "../../../lib/segment-models";
import { notify } from "../../../lib/notify";

/**
 * Settings card inspecting and managing the browser Origin Private File System
 * (OPFS) workspace cache for large local datasets, tiles, DuckDB databases, and
 * intermediate processing outputs.
 */
export function WorkspaceCacheCard() {
  const { t } = useTranslation();
  const [summary, setSummary] = useState<OpfsWorkspaceSummary | null>(null);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setSummary(await summarizeOpfsWorkspace());
    } catch {
      setSummary({
        supported: false,
        totalEntries: 0,
        totalBytes: 0,
        buckets: OPFS_CACHE_BUCKETS.map((bucket) => ({ bucket, count: 0, sizeBytes: 0 })),
        quotaBytes: null,
        usageBytes: null,
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleClear = useCallback(
    async (bucket?: OpfsCacheBucket) => {
      setLoading(true);
      try {
        const removed = await clearOpfsCache(bucket ? { bucket } : undefined);
        if (!bucket || bucket === "models") {
          await clearLegacySegmentModelCache();
        }
        setSummary(await summarizeOpfsWorkspace());
        notify.success(t("settings.opfsCache.clearedToast", { count: removed }));
      } catch (err) {
        notify.error(err instanceof Error ? err.message : t("settings.opfsCache.actionFailed"));
      } finally {
        setLoading(false);
      }
    },
    [t],
  );

  const handlePrune = useCallback(async () => {
    setLoading(true);
    try {
      const freshSummary = await summarizeOpfsWorkspace();
      const tilesBytes = freshSummary.buckets.find((b) => b.bucket === "tiles")?.sizeBytes ?? 0;
      const targetBudgetBytes = Math.floor(tilesBytes / 2);
      const evicted = await pruneOpfsCacheToBudget(targetBudgetBytes, { bucket: "tiles" });
      setSummary(await summarizeOpfsWorkspace());
      notify.success(t("settings.opfsCache.prunedToast", { count: evicted }));
    } catch (err) {
      notify.error(err instanceof Error ? err.message : t("settings.opfsCache.actionFailed"));
    } finally {
      setLoading(false);
    }
  }, [t]);

  const tilesEntryCount = summary?.buckets.find((b) => b.bucket === "tiles")?.count ?? 0;

  const usagePercent =
    summary?.quotaBytes && summary.quotaBytes > 0 && summary.usageBytes !== null
      ? Math.min(100, Math.round((summary.usageBytes / summary.quotaBytes) * 100))
      : null;

  return (
    <section className="space-y-3 rounded-lg border border-border/70 bg-muted/20 p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <HardDrive className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
          <div className="space-y-0.5">
            <h3 className="text-sm font-medium">{t("settings.opfsCache.title")}</h3>
            <p className="text-xs text-muted-foreground">{t("settings.opfsCache.description")}</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            disabled={loading}
            aria-label={t("settings.opfsCache.refresh")}
            title={t("settings.opfsCache.refresh")}
            onClick={() => void refresh()}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </Button>
          {summary?.supported && summary.totalEntries > 0 ? (
            <>
              {tilesEntryCount > 0 ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  disabled={loading}
                  title={t("settings.opfsCache.pruneOldestTitle")}
                  onClick={() => void handlePrune()}
                >
                  {t("settings.opfsCache.pruneOldest")}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1 px-2 text-xs"
                disabled={loading}
                onClick={() => void handleClear()}
              >
                <Trash2 className="h-3 w-3" />
                {t("settings.opfsCache.clearAll")}
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {!summary ? (
        <p className="text-xs text-muted-foreground">{t("settings.opfsCache.loading")}</p>
      ) : !summary.supported ? (
        <p className="text-xs text-muted-foreground">{t("settings.opfsCache.unsupported")}</p>
      ) : (
        <div className="space-y-3">
          {usagePercent !== null && summary.quotaBytes !== null && summary.usageBytes !== null ? (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                <span>
                  {t("settings.opfsCache.browserStorage", {
                    used: formatStorageBytes(summary.usageBytes),
                    quota: formatStorageBytes(summary.quotaBytes),
                  })}
                </span>
                <span>{usagePercent}%</span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-primary transition-all"
                  style={{ width: `${usagePercent}%` }}
                />
              </div>
            </div>
          ) : null}

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
            {summary.buckets.map((b) => (
              <div
                key={b.bucket}
                className="flex flex-col justify-between rounded-md border border-border/60 bg-background/70 px-2.5 py-2"
              >
                <span className="text-[11px] font-medium text-muted-foreground">
                  {t(`settings.opfsCache.bucket.${b.bucket}`)}
                </span>
                <div className="mt-1 flex items-baseline justify-between gap-1">
                  <span className="text-xs font-semibold">{formatStorageBytes(b.sizeBytes)}</span>
                  <span className="text-[10px] text-muted-foreground">
                    {t("settings.opfsCache.itemsCount", { count: b.count })}
                  </span>
                </div>
                {b.count > 0 ? (
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => void handleClear(b.bucket)}
                    className="mt-1 self-start text-[10px] text-muted-foreground underline-offset-2 hover:text-destructive hover:underline"
                  >
                    {t("settings.opfsCache.clearBucket")}
                  </button>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
