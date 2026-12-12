import { useAppStore } from "@geolibre/core";
import { Button } from "@geolibre/ui";
import { Bell, ChevronDown, ChevronUp, Eraser, Pause, Play, Radio, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useStreamingRuntimeStore } from "../../lib/streaming-runtime";

/**
 * Compact translucent `map-glass` HUD rendered over the map whenever at least
 * one live `"streaming"` layer is present. Displays connection health, live
 * events/sec throughput, per-layer pause/resume and clear-trails actions, and
 * an expandable geofence enter/exit alert feed.
 */
export function StreamingStatusOverlay() {
  const { t } = useTranslation();
  const layers = useAppStore((s) => s.layers);
  const streamingLayers = layers.filter((layer) => layer.type === "streaming" && layer.streaming);
  const runtimeLayers = useStreamingRuntimeStore((s) => s.layers);
  const alerts = useStreamingRuntimeStore((s) => s.alerts);
  const setLayerPaused = useStreamingRuntimeStore((s) => s.setLayerPaused);
  const requestClearTrails = useStreamingRuntimeStore((s) => s.requestClearTrails);
  const clearAlerts = useStreamingRuntimeStore((s) => s.clearAlerts);

  const [expanded, setExpanded] = useState(false);

  if (streamingLayers.length === 0) return null;

  const connectedCount = streamingLayers.filter(
    (layer) => runtimeLayers[layer.id]?.status === "connected",
  ).length;
  const totalEps = streamingLayers.reduce(
    (sum, layer) => sum + (runtimeLayers[layer.id]?.eventsPerSecond ?? 0),
    0,
  );

  return (
    <div
      className="map-glass pointer-events-auto absolute bottom-10 start-3 z-20 w-72 rounded-lg border border-border/80 text-xs shadow-lg"
      role="region"
      aria-label={t("streaming.overlay.ariaLabel")}
      data-testid="streaming-status-overlay"
    >
      <button
        type="button"
        className="flex w-full items-center justify-between gap-2 px-2.5 py-2 text-start hover:bg-accent/50"
        onClick={() => setExpanded((prev) => !prev)}
      >
        <div className="flex min-w-0 items-center gap-2">
          <Radio
            className={
              connectedCount > 0
                ? "h-3.5 w-3.5 shrink-0 animate-pulse text-emerald-500"
                : "h-3.5 w-3.5 shrink-0 text-muted-foreground"
            }
          />
          <span className="truncate font-medium">
            {t("streaming.overlay.summary", {
              count: streamingLayers.length,
              rate: totalEps.toFixed(1),
            })}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {alerts.length > 0 && (
            <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-600 dark:text-amber-400">
              <Bell className="h-2.5 w-2.5" />
              {alerts.length}
            </span>
          )}
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronUp className="h-3.5 w-3.5" />
          )}
        </div>
      </button>

      {expanded && (
        <div className="space-y-2 border-t border-border/70 p-2.5">
          <ul className="space-y-1.5">
            {streamingLayers.map((layer) => {
              const rt = runtimeLayers[layer.id];
              const paused = rt?.paused === true;
              const status = rt?.status ?? "idle";
              return (
                <li
                  key={layer.id}
                  className="rounded border border-border/60 bg-background/70 px-2 py-1.5"
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="truncate font-medium" title={layer.name}>
                      {layer.name}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-5 w-5"
                        title={
                          paused ? t("streaming.overlay.resume") : t("streaming.overlay.pause")
                        }
                        aria-label={
                          paused ? t("streaming.overlay.resume") : t("streaming.overlay.pause")
                        }
                        onClick={() => setLayerPaused(layer.id, !paused)}
                      >
                        {paused ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-5 w-5"
                        title={t("streaming.overlay.clearTrails")}
                        aria-label={t("streaming.overlay.clearTrails")}
                        onClick={() => requestClearTrails(layer.id)}
                      >
                        <Eraser className="h-3 w-3" />
                      </Button>
                    </div>
                  </div>
                  <div className="mt-0.5 flex items-center justify-between text-[11px] text-muted-foreground">
                    <span>
                      {paused ? t("streaming.status.paused") : t(`streaming.status.${status}`)}
                    </span>
                    <span className="font-mono">
                      {t("streaming.overlay.metrics", {
                        entities: rt?.entityCount ?? 0,
                        rate: (rt?.eventsPerSecond ?? 0).toFixed(1),
                      })}
                    </span>
                  </div>
                  {rt?.error && <p className="mt-1 text-[11px] text-destructive">{rt.error}</p>}
                </li>
              );
            })}
          </ul>

          {alerts.length > 0 && (
            <div className="space-y-1 border-t border-border/60 pt-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-muted-foreground">
                  {t("streaming.overlay.alertsHeading")}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-5 gap-1 px-1.5 text-[10px]"
                  onClick={clearAlerts}
                >
                  <Trash2 className="h-2.5 w-2.5" />
                  {t("common.clear")}
                </Button>
              </div>
              <ul className="max-h-32 space-y-1 overflow-auto">
                {alerts.slice(0, 10).map((alert) => (
                  <li
                    key={alert.id}
                    className="rounded bg-amber-500/10 px-2 py-1 text-[11px] leading-snug"
                  >
                    <span className="font-medium">{alert.entityId}</span>{" "}
                    {alert.transition === "enter"
                      ? t("streaming.overlay.enteredShort", { fence: alert.geofenceName })
                      : t("streaming.overlay.exitedShort", { fence: alert.geofenceName })}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
