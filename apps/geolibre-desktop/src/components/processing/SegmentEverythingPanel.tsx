import { shouldZoomToNewLayers, useAppStore } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { isOrtAvailable, readRasterData, segmentEverything } from "@geolibre/processing";
import { Button, Input, Label } from "@geolibre/ui";
import {
  AlertCircle,
  CheckCircle2,
  Cpu,
  FolderOpen,
  GripVertical,
  Info,
  Loader2,
  Play,
  Shapes,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from "react";
import { useTranslation } from "react-i18next";
import { clamp } from "../../lib/clamp";
import { markLayerAsProcessingOutput } from "../../lib/processing-output";
import { uniqueLayerName } from "../../lib/unique-layer-name";
import { openLocalDataFileWithFallback } from "../../lib/tauri-io";
import {
  fetchSegmentModel,
  SLIMSAM_DECODER_URL,
  SLIMSAM_ENCODER_URL,
} from "../../lib/segment-models";
import { masksToFeatureCollection } from "../../lib/viewport-sam-controller";
import { WebGpuSamSession } from "../../lib/webgpu-sam";
import { InteractiveViewportSamSection } from "./InteractiveViewportSamSection";

interface SegmentEverythingPanelProps {
  mapControllerRef: React.RefObject<MapEngine | null>;
}

const IMAGE_FILTERS = [{ name: "Imagery", extensions: ["tif", "tiff"] }];
const IMAGE_ACCEPT = ".tif,.tiff";
const PANEL_MARGIN = 12;

type SegmentPanelMode = "interactive" | "geotiff";

interface PanelPos {
  x: number;
  y: number;
}

/**
 * In-browser SAM segmentation panel supporting interactive viewport
 * click/box prompting (WebGPU / WASM) and automatic GeoTIFF grid segmentation.
 */
export function SegmentEverythingPanel({
  mapControllerRef,
}: SegmentEverythingPanelProps): ReactElement | null {
  const { t } = useTranslation();
  const open = useAppStore((s) => s.ui.segmentEverythingOpen);
  const setOpen = useAppStore((s) => s.setSegmentEverythingOpen);
  const addGeoJsonLayer = useAppStore((s) => s.addGeoJsonLayer);

  const ortAvailable = isOrtAvailable();

  const [mode, setMode] = useState<SegmentPanelMode>("interactive");
  const [detectedProvider, setDetectedProvider] = useState<"webgpu" | "wasm">("wasm");

  const [imageBytes, setImageBytes] = useState<ArrayBuffer | null>(null);
  const [imageName, setImageName] = useState("");
  const [pointsPerSide, setPointsPerSide] = useState(16);
  const [quality, setQuality] = useState(0.85);
  const [minSize, setMinSize] = useState(0.08);
  const [running, setRunning] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resultMessage, setResultMessage] = useState<string | null>(null);

  const inferringRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void WebGpuSamSession.preferredExecutionProvider().then((provider) => {
      if (active) setDetectedProvider(provider);
    });
    return () => {
      active = false;
    };
  }, [open]);

  const panelRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<PanelPos | null>(null);

  const handleDragStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if ((event.target as HTMLElement).closest("button")) return;
      event.preventDefault();
      const el = panelRef.current;
      const parent = (el?.offsetParent as HTMLElement | null) ?? el?.parentElement ?? null;
      const pb = parent?.getBoundingClientRect();
      const eb = el?.getBoundingClientRect();
      const start: PanelPos = pos ?? {
        x: (eb?.left ?? 0) - (pb?.left ?? 0),
        y: (eb?.top ?? 0) - (pb?.top ?? 0),
      };
      if (!pos) setPos(start);
      const handle = event.currentTarget;
      handle.setPointerCapture(event.pointerId);
      const startX = event.clientX;
      const startY = event.clientY;
      const w = eb?.width ?? 0;
      const h = eb?.height ?? 0;
      const move = (m: PointerEvent) => {
        if (!panelRef.current) return;
        const bounds = parent?.getBoundingClientRect();
        const maxX = bounds ? bounds.width - w - PANEL_MARGIN : Number.POSITIVE_INFINITY;
        const maxY = bounds ? bounds.height - h - PANEL_MARGIN : Number.POSITIVE_INFINITY;
        setPos({
          x: clamp(start.x + (m.clientX - startX), 0, Math.max(0, maxX)),
          y: clamp(start.y + (m.clientY - startY), 0, Math.max(0, maxY)),
        });
      };
      const end = () => {
        if (handle.hasPointerCapture(event.pointerId))
          handle.releasePointerCapture(event.pointerId);
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", end);
        handle.removeEventListener("pointercancel", end);
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", end);
      handle.addEventListener("pointercancel", end);
    },
    [pos],
  );

  useEffect(() => {
    if (!open) return;
    setError(null);
    setResultMessage(null);
  }, [open]);

  const pickImage = useCallback(async () => {
    const result = await openLocalDataFileWithFallback({
      filters: IMAGE_FILTERS,
      accept: IMAGE_ACCEPT,
      readBinary: true,
    });
    if (result?.data) {
      setImageBytes(result.data);
      const name = (result.path || "image.tif").split(/[/\\]/).pop();
      setImageName(name || "image.tif");
    }
  }, []);

  const handleClose = useCallback(() => {
    abortRef.current?.abort();
    setOpen(false);
  }, [setOpen]);

  const handleRun = useCallback(async () => {
    if (inferringRef.current) return;
    setError(null);
    setResultMessage(null);
    if (!imageBytes) {
      setError(t("segmentEverything.error.chooseImage"));
      return;
    }
    inferringRef.current = true;
    setRunning(true);
    setProgress(null);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      setDownloading(true);
      let encoder: ArrayBuffer;
      let decoder: ArrayBuffer;
      try {
        [encoder, decoder] = await Promise.all([
          fetchSegmentModel(SLIMSAM_ENCODER_URL),
          fetchSegmentModel(SLIMSAM_DECODER_URL),
        ]);
      } catch {
        setError(t("segmentEverything.error.downloadModel"));
        return;
      } finally {
        setDownloading(false);
      }

      const raster = await readRasterData(imageBytes);
      const masks = await segmentEverything(raster, encoder, decoder, {
        pointsPerSide,
        predIouThreshold: quality,
        minAreaFraction: minSize / 100,
        signal: controller.signal,
        onProgress: (done, total) => setProgress({ done, total }),
      });
      if (controller.signal.aborted) return;
      if (!masks.length) {
        setResultMessage(t("segmentEverything.noObjects"));
        return;
      }
      const tagged = masksToFeatureCollection(masks, raster);
      const { reprojectFeatureCollectionToWgs84 } = await import("../../lib/duckdb-vector-loader");
      if (controller.signal.aborted) return;
      const fc = await reprojectFeatureCollectionToWgs84(tagged);
      if (controller.signal.aborted) return;
      const layerId = addGeoJsonLayer(
        uniqueLayerName(t("segmentEverything.layerName"), useAppStore.getState().layers),
        fc,
      );
      markLayerAsProcessingOutput(layerId);
      const layer = useAppStore.getState().layers.find((item) => item.id === layerId);
      if (layer && shouldZoomToNewLayers()) mapControllerRef.current?.fitLayer(layer);
      setResultMessage(t("segmentEverything.added", { count: masks.length }));
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : t("segmentEverything.error.failed"));
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      inferringRef.current = false;
      setRunning(false);
      setProgress(null);
    }
  }, [imageBytes, pointsPerSide, quality, minSize, addGeoJsonLayer, mapControllerRef, t]);

  if (!open) return null;

  return (
    <div
      ref={panelRef}
      className={
        pos
          ? "pointer-events-auto absolute z-20 flex max-h-[calc(100%-2rem)] w-[min(23rem,calc(100vw-1.5rem))] flex-col overflow-hidden rounded-lg border bg-background shadow-xl"
          : // eslint-disable-next-line local/no-physical-tailwind -- default spot of a draggable panel whose drag handler writes physical left/top.
            "pointer-events-auto absolute right-3 top-16 z-20 flex max-h-[calc(100%-6rem)] w-[min(23rem,calc(100vw-1.5rem))] flex-col overflow-hidden rounded-lg border bg-background shadow-xl"
      }
      style={pos ? { left: pos.x, top: pos.y } : undefined}
      role="region"
      aria-label={t("segmentEverything.title")}
      data-testid="segment-everything-panel"
    >
      <div
        className="flex cursor-move touch-none select-none items-center justify-between gap-2 border-b px-3 py-2"
        onPointerDown={handleDragStart}
      >
        <div className="flex min-w-0 items-center gap-2 text-sm font-semibold">
          <GripVertical className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <Shapes className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <span className="truncate">{t("segmentEverything.title")}</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span
            className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 font-mono text-[10px] font-medium text-muted-foreground"
            title={t("segmentEverything.interactive.providerHint")}
          >
            <Cpu className="h-3 w-3" />
            {detectedProvider === "webgpu" ? "WebGPU" : "WASM"}
          </span>
          <button
            type="button"
            className="rounded-sm opacity-70 transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring"
            onClick={handleClose}
            aria-label={t("common.close")}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="flex border-b bg-muted/30 p-1">
        <button
          type="button"
          className={`flex-1 rounded px-2 py-1 text-xs font-medium transition-colors ${
            mode === "interactive"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground"
          }`}
          onClick={() => setMode("interactive")}
        >
          {t("segmentEverything.mode.interactive")}
        </button>
        <button
          type="button"
          className={`flex-1 rounded px-2 py-1 text-xs font-medium transition-colors ${
            mode === "geotiff"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground"
          }`}
          onClick={() => setMode("geotiff")}
        >
          {t("segmentEverything.mode.geotiff")}
        </button>
      </div>

      <div className="flex flex-col overflow-auto p-3">
        {!ortAvailable && (
          <p className="mb-3 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            {t("segmentEverything.unavailableNoExternalCdn")}
          </p>
        )}

        {mode === "interactive" ? (
          <InteractiveViewportSamSection
            active={open && mode === "interactive"}
            ortAvailable={ortAvailable}
            mapControllerRef={mapControllerRef}
            onProviderChange={setDetectedProvider}
            onError={setError}
            onResultMessage={setResultMessage}
          />
        ) : (
          <>
            <p className="mb-2 text-xs text-muted-foreground">
              {t("segmentEverything.description")}
            </p>
            <div className="flex flex-col gap-3">
              <p className="flex items-start gap-2 rounded-md border border-border bg-muted/40 p-3 text-sm text-muted-foreground">
                <Info className="mt-0.5 h-4 w-4 shrink-0" />
                {t("segmentEverything.hint")}
              </p>

              <div className="grid gap-1.5">
                <Label htmlFor="seg-image" className="text-xs">
                  {t("segmentEverything.imageLabel")}
                  <span className="text-destructive"> *</span>
                </Label>
                <div className="grid grid-cols-[minmax(0,1fr)_2.25rem] gap-2">
                  <Input
                    id="seg-image"
                    readOnly
                    value={imageName}
                    placeholder={t("segmentEverything.imagePlaceholder")}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    title={t("segmentEverything.chooseImage")}
                    onClick={() => void pickImage()}
                  >
                    <FolderOpen className="h-4 w-4" />
                  </Button>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <div className="grid gap-1.5">
                  <Label htmlFor="seg-grid" className="text-xs">
                    {t("segmentEverything.gridLabel")}
                  </Label>
                  <Input
                    id="seg-grid"
                    type="number"
                    min={4}
                    max={48}
                    step={4}
                    value={String(pointsPerSide)}
                    onChange={(e) => {
                      const parsed = Number(e.target.value);
                      if (!Number.isFinite(parsed) || parsed < 4) return;
                      setPointsPerSide(Math.min(48, Math.round(parsed / 4) * 4));
                    }}
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="seg-quality" className="text-xs">
                    {t("segmentEverything.qualityLabel")}
                  </Label>
                  <Input
                    id="seg-quality"
                    type="number"
                    min={0}
                    max={1}
                    step={0.05}
                    value={String(quality)}
                    onChange={(e) => {
                      if (e.target.value === "") {
                        setQuality(0.85);
                        return;
                      }
                      const parsed = Number(e.target.value);
                      if (!Number.isFinite(parsed)) return;
                      setQuality(Math.min(1, Math.max(0, parsed)));
                    }}
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="seg-minsize" className="text-xs">
                    {t("segmentEverything.minSizeLabel")}
                  </Label>
                  <Input
                    id="seg-minsize"
                    type="number"
                    min={0}
                    max={100}
                    step={0.05}
                    value={String(minSize)}
                    onChange={(e) => {
                      if (e.target.value === "") {
                        setMinSize(0.08);
                        return;
                      }
                      const parsed = Number(e.target.value);
                      if (!Number.isFinite(parsed)) return;
                      setMinSize(Math.min(100, Math.max(0, parsed)));
                    }}
                  />
                </div>
              </div>

              <div className="flex items-center gap-3">
                <Button
                  onClick={() => void handleRun()}
                  disabled={!ortAvailable || running || !imageBytes}
                  className="gap-2"
                >
                  {running ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Play className="h-4 w-4" />
                  )}
                  {t("segmentEverything.run")}
                </Button>
                {downloading && (
                  <span className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {t("segmentEverything.downloadingModel")}
                  </span>
                )}
                {running && !downloading && progress && (
                  <span className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {t("segmentEverything.progress", {
                      done: progress.done,
                      total: progress.total,
                    })}
                  </span>
                )}
              </div>
            </div>
          </>
        )}

        {error && (
          <p className="mt-3 flex items-center gap-2 text-xs text-destructive">
            <AlertCircle className="h-4 w-4 shrink-0" />
            {error}
          </p>
        )}
        {resultMessage && !error && (
          <p className="mt-3 flex items-center gap-2 text-xs text-emerald-700 dark:text-emerald-400">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            {resultMessage}
          </p>
        )}
      </div>
    </div>
  );
}
