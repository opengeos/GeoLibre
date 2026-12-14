import {
  BLEND_MODES,
  DEFAULT_BLEND_MODE,
  controlRendersLayer,
  styleValue,
  useAppStore,
  withoutHistory,
  type BlendMode,
  type GeoLibreLayer,
} from "@geolibre/core";
import { Label, Select } from "@geolibre/ui";
import { layerBlendModesSupported, subscribeLayerBlendModeSupport } from "@geolibre/map";
import type { ParseKeys } from "i18next";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { registerActiveStylePreviewCleanup } from "../../../lib/style-preview-registry";

interface BlendModeControlProps {
  layer: GeoLibreLayer;
  isPluginPaintedLayer: boolean;
}

const QUICK_PREVIEW_BLEND_MODES: readonly BlendMode[] = BLEND_MODES;

/**
 * The layer blend-mode selector (`<Select>` for full native accessibility and
 * E2E compatibility) paired with quick hover-to-preview chips for common
 * cartographic blend modes. Previews bypass undo history, preserve `isDirty`,
 * and restore cleanly if the pointer leaves without clicking.
 */
export function BlendModeControl({ layer, isPluginPaintedLayer }: BlendModeControlProps) {
  const { t } = useTranslation();
  const setLayerStyle = useAppStore((s) => s.setLayerStyle);
  const { style } = layer;
  const blendModeSelectId = `blend-mode-${layer.id}`;
  const committedMode = (styleValue(style, "blendMode") ?? DEFAULT_BLEND_MODE) as BlendMode;
  const previewSessionRef = useRef<{
    committed: BlendMode;
    lastPreviewed: BlendMode;
    wasDirty: boolean;
  } | null>(null);

  const restoreCommitted = useCallback(() => {
    const session = previewSessionRef.current;
    if (!session) return;
    previewSessionRef.current = null;
    const liveLayer = useAppStore.getState().layers.find((item) => item.id === layer.id);
    const liveMode = liveLayer
      ? ((styleValue(liveLayer.style, "blendMode") ?? DEFAULT_BLEND_MODE) as BlendMode)
      : null;
    if (liveMode !== session.lastPreviewed) return;
    withoutHistory(() => {
      setLayerStyle(layer.id, { blendMode: session.committed });
    });
    if (!session.wasDirty) {
      useAppStore.setState({ isDirty: false });
    }
  }, [layer.id, setLayerStyle]);

  useEffect(() => {
    const unregister = registerActiveStylePreviewCleanup(restoreCommitted);
    return () => {
      unregister();
      restoreCommitted();
    };
  }, [restoreCommitted]);

  const handlePreview = useCallback(
    (mode: BlendMode) => {
      const existing = previewSessionRef.current;
      if (existing && committedMode !== existing.lastPreviewed) {
        previewSessionRef.current = null;
      }
      if (!previewSessionRef.current) {
        previewSessionRef.current = {
          committed: committedMode,
          lastPreviewed: mode,
          wasDirty: useAppStore.getState().isDirty,
        };
      } else {
        previewSessionRef.current.lastPreviewed = mode;
      }
      withoutHistory(() => {
        setLayerStyle(layer.id, { blendMode: mode });
      });
      if (!previewSessionRef.current.wasDirty) {
        useAppStore.setState({ isDirty: false });
      }
    },
    [committedMode, layer.id, setLayerStyle],
  );

  const handleCommit = useCallback(
    (mode: BlendMode) => {
      const session = previewSessionRef.current;
      previewSessionRef.current = null;
      if (session) {
        withoutHistory(() => {
          setLayerStyle(layer.id, { blendMode: session.committed });
        });
      }
      setLayerStyle(layer.id, { blendMode: mode });
    },
    [layer.id, setLayerStyle],
  );

  const blendModesSupported = useSyncExternalStore(
    subscribeLayerBlendModeSupport,
    layerBlendModesSupported,
    layerBlendModesSupported,
  );
  return !isPluginPaintedLayer && !controlRendersLayer(layer) && blendModesSupported ? (
    <div className="space-y-2">
      <Label htmlFor={blendModeSelectId}>{t("style.blendMode")}</Label>
      <Select
        id={blendModeSelectId}
        aria-label={t("style.blendModeFor", { name: layer.name })}
        value={committedMode}
        onChange={(event) => handleCommit(event.target.value as BlendMode)}
      >
        {BLEND_MODES.map((mode) => (
          <option key={mode} value={mode}>
            {t(`style.blendModes.${mode}` as ParseKeys)}
          </option>
        ))}
      </Select>
      <div className="flex flex-wrap gap-1" onPointerLeave={restoreCommitted}>
        {QUICK_PREVIEW_BLEND_MODES.map((mode) => (
          <button
            key={mode}
            type="button"
            onPointerEnter={() => handlePreview(mode)}
            onFocus={() => handlePreview(mode)}
            onBlur={restoreCommitted}
            onClick={() => handleCommit(mode)}
            className={`rounded border px-1.5 py-0.5 text-[11px] transition-colors ${
              committedMode === mode
                ? // Accent text on its own 10% tint misses WCAG AA 4.5:1 (4.48:1 in the
                  // default light theme); the accent border and tint mark the choice.
                  "border-primary bg-primary/10 font-medium text-foreground"
                : "border-border/70 bg-background text-muted-foreground hover:border-primary/40 hover:text-foreground"
            }`}
          >
            {t(`style.blendModes.${mode}` as ParseKeys)}
          </button>
        ))}
      </div>
    </div>
  ) : null;
}
