import { shouldZoomToNewLayers, useAppStore } from "@geolibre/core";
import type { MapEngine, MapExtent } from "@geolibre/map";
import { Button } from "@geolibre/ui";
import {
  Camera,
  Loader2,
  MousePointerClick,
  Plus,
  SquareDashed,
  Trash2,
} from "lucide-react";
import type { FeatureCollection, Polygon } from "geojson";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { markLayerAsProcessingOutput } from "../../lib/processing-output";
import {
  fetchSegmentModel,
  SLIMSAM_DECODER_URL,
  SLIMSAM_ENCODER_URL,
} from "../../lib/segment-models";
import { uniqueLayerName } from "../../lib/unique-layer-name";
import {
  decodeBlobToRgba,
  extentToPatchBox,
  InteractiveViewportSamEngine,
  lngLatToPatchPixel,
  type CapturedViewportPatch,
  type InteractiveSamPromptPoint,
} from "../../lib/viewport-sam-controller";
import type { SamBoxPrompt } from "../../lib/webgpu-sam";

type PromptToolMode = "fg" | "bg" | "box";

interface InteractiveViewportSamSectionProps {
  active: boolean;
  ortAvailable: boolean;
  mapControllerRef: React.RefObject<MapEngine | null>;
  onProviderChange: (provider: "webgpu" | "wasm") => void;
  onError: (message: string | null) => void;
  onResultMessage: (message: string | null) => void;
}

/**
 * Interactive viewport click-to-segment UI backed by WebGPU / WASM SAM.
 * Captures the visible map viewport once, caches SlimSAM's image embeddings,
 * and decodes foreground/background clicks or drawn boxes into vector polygons.
 */
export function InteractiveViewportSamSection({
  active,
  ortAvailable,
  mapControllerRef,
  onProviderChange,
  onError,
  onResultMessage,
}: InteractiveViewportSamSectionProps): ReactElement {
  const { t } = useTranslation();
  const addGeoJsonLayer = useAppStore((s) => s.addGeoJsonLayer);

  const engineRef = useRef<InteractiveViewportSamEngine | null>(null);
  const drawExtentDisposeRef = useRef<(() => void) | null>(null);
  const decodeSeqRef = useRef(0);
  const promptPointsRef = useRef<InteractiveSamPromptPoint[]>([]);
  const [capturedPatch, setCapturedPatch] = useState<CapturedViewportPatch | null>(null);
  const [promptTool, setPromptTool] = useState<PromptToolMode>("fg");
  const [promptPoints, setPromptPoints] = useState<InteractiveSamPromptPoint[]>([]);
  const [promptBox, setPromptBox] = useState<SamBoxPrompt | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{
    geojson: FeatureCollection<Polygon>;
    score: number;
    provider: "webgpu" | "wasm";
  } | null>(null);

  useEffect(
    () => () => {
      decodeSeqRef.current += 1;
      drawExtentDisposeRef.current?.();
      void engineRef.current?.dispose();
    },
    [],
  );

  useEffect(() => {
    if (!active) {
      drawExtentDisposeRef.current?.();
      drawExtentDisposeRef.current = null;
    }
  }, [active]);

  const decodePrompts = useCallback(
    async (
      patch: CapturedViewportPatch,
      points: readonly InteractiveSamPromptPoint[],
      box: SamBoxPrompt | null,
    ) => {
      const engine = engineRef.current;
      if (!engine || !engine.hasEncodedViewport()) return;
      const pixelPoints = points
        .map((pt) => {
          const px = lngLatToPatchPixel(pt.lngLat, patch.bounds, patch.width, patch.height);
          return px ? { x: px.x, y: px.y, label: pt.label } : null;
        })
        .filter((item): item is { x: number; y: number; label: 0 | 1 } => item !== null);
      if (pixelPoints.length === 0 && !box) {
        decodeSeqRef.current += 1;
        setPreview(null);
        return;
      }
      const requestId = ++decodeSeqRef.current;
      setBusy(true);
      onError(null);
      try {
        const res = await engine.decodePrompts({ points: pixelPoints, box });
        if (requestId !== decodeSeqRef.current) return;
        setPreview({
          geojson: res.geojson,
          score: res.score,
          provider: res.executionProvider,
        });
      } catch (err) {
        if (requestId !== decodeSeqRef.current) return;
        onError(err instanceof Error ? err.message : t("segmentEverything.error.failed"));
      } finally {
        if (requestId === decodeSeqRef.current) {
          setBusy(false);
        }
      }
    },
    [onError, t],
  );

  const handleCaptureViewport = useCallback(async () => {
    const mapEngine = mapControllerRef.current;
    if (!mapEngine) {
      onError(t("segmentEverything.interactive.noMap"));
      return;
    }
    decodeSeqRef.current += 1;
    onError(null);
    onResultMessage(null);
    setBusy(true);
    promptPointsRef.current = [];
    setPromptPoints([]);
    setPromptBox(null);
    setPreview(null);
    try {
      setDownloading(true);
      let encoderBytes: ArrayBuffer;
      let decoderBytes: ArrayBuffer;
      try {
        [encoderBytes, decoderBytes] = await Promise.all([
          fetchSegmentModel(SLIMSAM_ENCODER_URL),
          fetchSegmentModel(SLIMSAM_DECODER_URL),
        ]);
      } catch {
        onError(t("segmentEverything.error.downloadModel"));
        return;
      } finally {
        setDownloading(false);
      }

      if (!engineRef.current) {
        engineRef.current = new InteractiveViewportSamEngine();
      }
      const activeProvider = await engineRef.current.initialize(encoderBytes, decoderBytes);
      onProviderChange(activeProvider);

      const liveEngine = mapControllerRef.current;
      if (!liveEngine) {
        onError(t("segmentEverything.interactive.noMap"));
        return;
      }
      // Read view bounds synchronously in the same turn as captureImage() so
      // panning or zooming while models download never produces stale bounds.
      const bounds = liveEngine.getViewBounds();
      if (!bounds) {
        onError(t("segmentEverything.interactive.noBounds"));
        return;
      }
      const blob = await liveEngine.captureImage();
      const { rgba, width, height } = await decodeBlobToRgba(blob);
      const [west, south, east, north] = bounds;
      const patch: CapturedViewportPatch = {
        rgba,
        width,
        height,
        bounds: { west, south, east, north },
      };
      await engineRef.current.encodeViewport(patch);
      setCapturedPatch(patch);
      onResultMessage(t("segmentEverything.interactive.encodedReady"));
    } catch (err) {
      onError(err instanceof Error ? err.message : t("segmentEverything.error.failed"));
    } finally {
      setBusy(false);
    }
  }, [mapControllerRef, onError, onProviderChange, onResultMessage, t]);

  useEffect(() => {
    if (!active || !capturedPatch || promptTool === "box") return;
    const mapEngine = mapControllerRef.current;
    if (!mapEngine) return;

    return mapEngine.onMapClick((lngLat) => {
      const px = lngLatToPatchPixel(
        lngLat,
        capturedPatch.bounds,
        capturedPatch.width,
        capturedPatch.height,
      );
      if (!px) {
        onError(t("segmentEverything.interactive.outsideViewport"));
        return;
      }
      const nextPoint: InteractiveSamPromptPoint = {
        id: `pt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        lngLat,
        label: promptTool === "fg" ? 1 : 0,
      };
      const next = [...promptPointsRef.current, nextPoint];
      promptPointsRef.current = next;
      setPromptPoints(next);
      void decodePrompts(capturedPatch, next, promptBox);
    });
  }, [active, capturedPatch, promptTool, promptBox, mapControllerRef, decodePrompts, onError, t]);

  const handleDrawBoxPrompt = useCallback(() => {
    const mapEngine = mapControllerRef.current;
    if (!mapEngine || !capturedPatch) return;
    drawExtentDisposeRef.current?.();
    setPromptTool("box");
    drawExtentDisposeRef.current = mapEngine.drawExtent({
      onChange: () => {},
      onDone: (extent: MapExtent) => {
        drawExtentDisposeRef.current = null;
        const box = extentToPatchBox(
          extent,
          capturedPatch.bounds,
          capturedPatch.width,
          capturedPatch.height,
        );
        if (!box) {
          onError(t("segmentEverything.interactive.outsideViewport"));
          return;
        }
        setPromptBox(box);
        void decodePrompts(capturedPatch, promptPoints, box);
      },
      onCancel: () => {
        drawExtentDisposeRef.current = null;
      },
    });
  }, [mapControllerRef, capturedPatch, promptPoints, decodePrompts, onError, t]);

  const handleClearPrompts = useCallback(() => {
    decodeSeqRef.current += 1;
    drawExtentDisposeRef.current?.();
    drawExtentDisposeRef.current = null;
    promptPointsRef.current = [];
    setPromptPoints([]);
    setPromptBox(null);
    setPreview(null);
    onError(null);
  }, [onError]);

  const handleCommitMask = useCallback(() => {
    if (!preview || preview.geojson.features.length === 0) return;
    const layerId = addGeoJsonLayer(
      uniqueLayerName(t("segmentEverything.interactive.layerName"), useAppStore.getState().layers),
      preview.geojson,
    );
    markLayerAsProcessingOutput(layerId);
    const layer = useAppStore.getState().layers.find((item) => item.id === layerId);
    if (layer && shouldZoomToNewLayers()) mapControllerRef.current?.fitLayer(layer);
    onResultMessage(t("segmentEverything.added", { count: preview.geojson.features.length }));
    handleClearPrompts();
  }, [preview, addGeoJsonLayer, mapControllerRef, onResultMessage, t, handleClearPrompts]);

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground">
        {t("segmentEverything.interactive.description")}
      </p>

      <Button
        type="button"
        onClick={() => void handleCaptureViewport()}
        disabled={!ortAvailable || busy}
        className="w-full gap-2"
      >
        {busy && !capturedPatch ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          <Camera className="h-4 w-4" />
        )}
        {capturedPatch
          ? t("segmentEverything.interactive.recaptureViewport")
          : t("segmentEverything.interactive.captureViewport")}
      </Button>

      {capturedPatch && (
        <div className="space-y-2.5 rounded-md border border-border bg-muted/30 p-2.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium">{t("segmentEverything.interactive.promptMode")}</span>
            <span className="font-mono text-[11px] text-muted-foreground">
              {capturedPatch.width}×{capturedPatch.height}
            </span>
          </div>

          <div className="grid grid-cols-3 gap-1.5">
            <Button
              type="button"
              size="sm"
              variant={promptTool === "fg" ? "default" : "outline"}
              className="h-7 gap-1 px-2 text-xs"
              onClick={() => setPromptTool("fg")}
            >
              <MousePointerClick className="h-3.5 w-3.5" />
              {t("segmentEverything.interactive.foreground")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={promptTool === "bg" ? "default" : "outline"}
              className="h-7 gap-1 px-2 text-xs"
              onClick={() => setPromptTool("bg")}
            >
              <MousePointerClick className="h-3.5 w-3.5" />
              {t("segmentEverything.interactive.background")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={promptTool === "box" ? "default" : "outline"}
              className="h-7 gap-1 px-2 text-xs"
              onClick={handleDrawBoxPrompt}
            >
              <SquareDashed className="h-3.5 w-3.5" />
              {t("segmentEverything.interactive.box")}
            </Button>
          </div>

          <div className="flex items-center justify-between text-[11px] text-muted-foreground">
            <span>
              {t("segmentEverything.interactive.promptSummary", {
                points: promptPoints.length,
                box: promptBox ? 1 : 0,
              })}
            </span>
            {(promptPoints.length > 0 || promptBox) && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 gap-1 px-1.5 text-[11px]"
                onClick={handleClearPrompts}
              >
                <Trash2 className="h-3 w-3" />
                {t("common.clear")}
              </Button>
            )}
          </div>

          {preview && (
            <div className="space-y-2 border-t border-border/60 pt-2">
              <div className="flex items-center justify-between text-xs">
                <span>
                  {t("segmentEverything.interactive.previewSummary", {
                    count: preview.geojson.features.length,
                    score: (preview.score * 100).toFixed(0),
                  })}
                </span>
              </div>
              <Button
                type="button"
                size="sm"
                className="w-full gap-1.5"
                disabled={preview.geojson.features.length === 0}
                onClick={handleCommitMask}
              >
                <Plus className="h-3.5 w-3.5" />
                {t("segmentEverything.interactive.addMaskLayer")}
              </Button>
            </div>
          )}
        </div>
      )}

      {downloading && (
        <span className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {t("segmentEverything.downloadingModel")}
        </span>
      )}
    </div>
  );
}
