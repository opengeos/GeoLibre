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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  Label,
} from "@geolibre/ui";
import { layerBlendModesSupported, subscribeLayerBlendModeSupport } from "@geolibre/map";
import type { ParseKeys } from "i18next";
import { ChevronDown } from "lucide-react";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";

interface BlendModeControlProps {
  layer: GeoLibreLayer;
  isPluginPaintedLayer: boolean;
}

/**
 * The layer blend-mode selector with live hover-to-preview on the map canvas
 * (preview changes bypass undo history and restore cleanly if the menu closes
 * without committing).
 */
export function BlendModeControl({ layer, isPluginPaintedLayer }: BlendModeControlProps) {
  const { t } = useTranslation();
  const setLayerStyle = useAppStore((s) => s.setLayerStyle);
  const { style } = layer;
  const blendModeSelectId = `blend-mode-${layer.id}`;
  const committedMode = (styleValue(style, "blendMode") ?? DEFAULT_BLEND_MODE) as BlendMode;
  const committedRef = useRef<BlendMode>(committedMode);
  const previewingRef = useRef(false);

  useEffect(() => {
    if (!previewingRef.current) {
      committedRef.current = committedMode;
    }
  }, [committedMode]);

  const restoreCommitted = useCallback(() => {
    if (!previewingRef.current) return;
    previewingRef.current = false;
    withoutHistory(() => {
      setLayerStyle(layer.id, { blendMode: committedRef.current });
    });
  }, [layer.id, setLayerStyle]);

  useEffect(() => restoreCommitted, [restoreCommitted]);

  const handlePreview = useCallback(
    (mode: BlendMode) => {
      if (!previewingRef.current) {
        committedRef.current = committedMode;
        previewingRef.current = true;
      }
      withoutHistory(() => {
        setLayerStyle(layer.id, { blendMode: mode });
      });
    },
    [committedMode, layer.id, setLayerStyle],
  );

  const handleCommit = useCallback(
    (next: string) => {
      const mode = next as BlendMode;
      // Restore committed before normal history write so Undo steps back cleanly.
      if (previewingRef.current) {
        previewingRef.current = false;
        withoutHistory(() => {
          setLayerStyle(layer.id, { blendMode: committedRef.current });
        });
      }
      committedRef.current = mode;
      setLayerStyle(layer.id, { blendMode: mode });
    },
    [layer.id, setLayerStyle],
  );

  // Blend-mode support is decided when the map installs its render wrappers,
  // which can happen after this panel first renders, so subscribe rather than
  // read the module state once. Kept above the early returns below so the hook
  // order stays stable.
  const blendModesSupported = useSyncExternalStore(
    subscribeLayerBlendModeSupport,
    layerBlendModesSupported,
    layerBlendModesSupported,
  );
  // How the layer composites onto the map beneath it (opengeos/GeoLibre#1981).
  // Blending is applied while MapLibre draws the layer, so a layer painted by a
  // plugin (`paintMode`) or rendered by a control (`customLayerType`: 3D Tiles,
  // Gaussian splats, LiDAR, the COG raster engine, Add Vector Layer) can never
  // honour it -- offering the menu there would only persist a mode nothing
  // applies. `blendModesSupported` additionally drops it on a `maplibre-gl`
  // build whose render seams moved; see `@geolibre/map`'s `layer-blend-modes`.
  return !isPluginPaintedLayer && !controlRendersLayer(layer) && blendModesSupported ? (
    <div className="space-y-2">
      <Label htmlFor={blendModeSelectId}>{t("style.blendMode")}</Label>
      <DropdownMenu
        onOpenChange={(open) => {
          if (!open) restoreCommitted();
        }}
      >
        <DropdownMenuTrigger
          id={blendModeSelectId}
          aria-label={t("style.blendModeFor", { name: layer.name })}
          className="flex h-9 w-full items-center justify-between gap-2 rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs transition-colors focus-visible:border-2 focus-visible:border-ring focus-visible:outline-none"
        >
          <span className="truncate">
            {t(`style.blendModes.${committedMode}` as ParseKeys)}
          </span>
          <ChevronDown
            className="h-4 w-4 shrink-0 text-muted-foreground opacity-50"
            aria-hidden="true"
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="max-h-64 w-[var(--radix-dropdown-menu-trigger-width)] min-w-44"
          onPointerLeave={restoreCommitted}
        >
          <DropdownMenuRadioGroup value={committedMode} onValueChange={handleCommit}>
            {BLEND_MODES.map((mode) => (
              <DropdownMenuRadioItem
                key={mode}
                value={mode}
                onPointerEnter={() => handlePreview(mode)}
                onFocus={() => handlePreview(mode)}
              >
                {t(`style.blendModes.${mode}` as ParseKeys)}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  ) : null;
}
