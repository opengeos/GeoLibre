import type { MapEngine } from "@geolibre/map";
import { readRasterWindow } from "@geolibre/plugins/maplibre-raster";
import { Button, Input, Label, Select } from "@geolibre/ui";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import {
  stretchSamples,
  viewportRange,
  type ViewportStretchMethod,
} from "../../../lib/viewport-stretch";
import { sameExtent } from "./raster-state";

async function readViewportValues(
  layerId: string,
  band: number,
  bounds: [number, number, number, number],
  signal?: AbortSignal,
): Promise<number[]> {
  const reading = await readRasterWindow(layerId, {
    bounds,
    band,
    width: 32,
    height: 32,
    signal,
  });
  return stretchSamples(reading);
}

export function ViewportStretchControls({
  layerId,
  band,
  mapControllerRef,
  autoUpdateInitial,
  onAutoUpdate,
  methodInitial,
  onMethod,
  onChange,
}: {
  layerId: string;
  band: number;
  mapControllerRef?: RefObject<MapEngine | null>;
  autoUpdateInitial: boolean;
  onAutoUpdate: (enabled: boolean) => void;
  methodInitial: ViewportStretchMethod;
  onMethod: (method: ViewportStretchMethod) => void;
  onChange: (rescale: [number, number][] | null) => void;
}) {
  const { t } = useTranslation();
  const [method, setMethod] = useState<ViewportStretchMethod>(methodInitial);
  const [autoUpdate, setAutoUpdate] = useState(autoUpdateInitial);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  // The parent rebuilds its onChange on every render and applying a range
  // updates the layer, which re-renders the parent. Reading the callback from a
  // ref keeps `apply` stable, so the auto-update effect isn't torn down and
  // re-fired by its own write (a loop that would keep reading the raster
  // without the camera ever moving).
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    setAutoUpdate(autoUpdateInitial);
  }, [autoUpdateInitial]);

  useEffect(() => {
    setMethod(methodInitial);
  }, [methodInitial]);

  const apply = useCallback(
    async (silent = false): Promise<void> => {
      const bounds = mapControllerRef?.current?.getViewBounds?.();
      if (!bounds) {
        if (!silent) setMessage(t("rasterSymbology.viewportStretchNoView"));
        return;
      }
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setBusy(true);
      if (!silent) setMessage("");
      try {
        const values = await readViewportValues(layerId, band, bounds, controller.signal);
        if (controller.signal.aborted) return;
        // Drop stale reads when the camera has moved while the async raster
        // sample was in flight, so an outdated extent never overwrites the
        // current view's stretch.
        if (!sameExtent(mapControllerRef?.current?.getViewBounds?.(), bounds)) {
          if (!silent) setMessage(t("rasterSymbology.viewportStretchMoved"));
          return;
        }
        if (values.length === 0) {
          if (!silent) setMessage(t("rasterSymbology.viewportStretchNoValues"));
          return;
        }
        const range = viewportRange(values, method);
        if (range[0] >= range[1]) {
          if (!silent) setMessage(t("rasterSymbology.viewportStretchNoRange"));
          return;
        }
        onChangeRef.current([range]);
        if (!silent) setMessage(t("rasterSymbology.viewportStretchApplied"));
      } catch (error) {
        if (!controller.signal.aborted && !silent) {
          setMessage(error instanceof Error ? error.message : String(error));
        }
      } finally {
        // Only the latest in-flight request owns the abort slot and busy state;
        // a superseded request finishing late must not clear its successor.
        if (abortRef.current === controller) {
          abortRef.current = null;
          setBusy(false);
        }
      }
    },
    [band, layerId, mapControllerRef, method, t],
  );

  // A read is only meaningful for the layer, band, and method it started under,
  // so drop it when any of those change. Without this, a manual read could land
  // after a band switch and apply the previous band's range.
  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [band, layerId, method],
  );

  return (
    <div className="mt-3 space-y-2 border-t pt-3">
      <Label htmlFor="rasterViewportStretch">{t("rasterSymbology.viewportStretch")}</Label>
      <div className="grid grid-cols-[1fr_auto] gap-2">
        <Select
          id="rasterViewportStretch"
          value={method}
          onChange={(event) => {
            const next = event.target.value as ViewportStretchMethod;
            setMethod(next);
            onMethod(next);
          }}
        >
          <option value="minmax">{t("rasterSymbology.viewportMinMax")}</option>
          <option value="percentile">{t("rasterSymbology.viewportPercentile")}</option>
          <option value="stddev">{t("rasterSymbology.viewportStddev")}</option>
        </Select>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void apply()}
        >
          {busy ? t("rasterSymbology.viewportStretching") : t("rasterSymbology.viewportApply")}
        </Button>
      </div>
      <label className="flex items-center gap-2 text-xs">
        <Input
          type="checkbox"
          className="h-4 w-4"
          checked={autoUpdate}
          onChange={(event) => {
            setAutoUpdate(event.target.checked);
            onAutoUpdate(event.target.checked);
          }}
        />
        {t("rasterSymbology.viewportAuto")}
      </label>
      {message && <p className="text-[10px] text-muted-foreground">{message}</p>}
    </div>
  );
}
