import {
  canRedoProjectRestore,
  canUndoProjectRestore,
  hasLayerVectorData,
  redo,
  subscribeProjectRestoreHistory,
  undo,
  useAppStore,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@geolibre/ui";
import {
  FilePlus2,
  Locate,
  Pencil,
  Pin,
  PinOff,
  Redo2,
  Ruler,
  ScanSearch,
  Shuffle,
  SquareDashed,
  SquareFunction,
  Undo2,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { useSyncExternalStore } from "react";
import { useStore } from "zustand";
import { useDesktopSettingsStore } from "../../../hooks/useDesktopSettings";
import { useMapCapabilities } from "../../../hooks/useMapCapabilities";
import {
  clearFeatureSelection,
  exportSelectionAsLayer,
  findSimilarToSelection,
  invertLayerSelection,
  pinSelectedFeature,
  zoomToSelection,
} from "../../../lib/selection-actions";
import { editMenuItemCapability } from "../../../lib/deployment-gates";
import { isMenuItemVisible } from "../../../lib/ui-profile";
import type { ToolbarChrome } from "./constants";

interface EditMenuProps {
  chrome: ToolbarChrome;
  mapControllerRef: React.RefObject<MapEngine | null>;
}

/**
 * The Edit menu: undo/redo backed by the store's temporal middleware, plus
 * the feature-selection tools (#1314) — the two Select dialogs and actions on
 * the live selection, which always belongs to the active layer.
 */
export function EditMenu({ chrome, mapControllerRef }: EditMenuProps) {
  const { t } = useTranslation();
  const temporalCanUndo = useStore(useAppStore.temporal, (s) => s.pastStates.length > 0);
  const temporalCanRedo = useStore(useAppStore.temporal, (s) => s.futureStates.length > 0);
  const canUndoRestore = useSyncExternalStore(
    subscribeProjectRestoreHistory,
    canUndoProjectRestore,
    canUndoProjectRestore,
  );
  const canRedoRestore = useSyncExternalStore(
    subscribeProjectRestoreHistory,
    canRedoProjectRestore,
    canRedoProjectRestore,
  );
  const canUndo = temporalCanUndo || canUndoRestore;
  const canRedo = temporalCanRedo || canRedoRestore;
  const setSelectByExpressionOpen = useAppStore((s) => s.setSelectByExpressionOpen);
  const setSelectByLocationOpen = useAppStore((s) => s.setSelectByLocationOpen);
  // Narrow boolean/number selectors so the menu re-renders only when the
  // relevant facts change, not on every store write.
  const hasSelectableLayer = useAppStore((s) =>
    s.layers.some((layer) => (layer.geojson?.features?.length ?? 0) > 0),
  );
  // Select by Location needs a second layer to compare against, so it stays
  // disabled until two selectable layers exist (its dialog would otherwise
  // open straight to the "needs two vector layers" dead end).
  const hasTwoSelectableLayers = useAppStore(
    (s) => s.layers.filter((layer) => (layer.geojson?.features?.length ?? 0) > 0).length >= 2,
  );
  const activeLayerSelectable = useAppStore((s) => {
    const layer = s.layers.find((l) => l.id === s.selectedLayerId);
    return (layer?.geojson?.features?.length ?? 0) > 0;
  });
  const selectionCount = useAppStore((s) => s.selectedFeatureIds.length);
  const hasSelection = activeLayerSelectable && selectionCount > 0;
  const showEdgeLengths = useAppStore((s) => s.ui.showEdgeLengths);
  const setShowEdgeLengths = useAppStore((s) => s.setShowEdgeLengths);
  const capabilities = useMapCapabilities(mapControllerRef);
  const edgeLengthsSupported = capabilities.edgeLengthLabels;
  const compareSupported = capabilities.featureCompare;
  const comparing = useAppStore((s) => s.comparePin !== null);
  const setComparePin = useAppStore((s) => s.setComparePin);
  // A comparison is with one feature, so pinning needs exactly one selected.
  const canPin = activeLayerSelectable && selectionCount === 1;
  // Find similar features opens without a feature too, and asks for one, so
  // it only needs a layer whose features GeoLibre holds.
  const hasLayerWithFeatures = useAppStore((s) => s.layers.some(hasLayerVectorData));
  const uiProfile = useDesktopSettingsStore((s) => s.desktopSettings.uiProfile);
  const deploymentCapabilities = useAppStore((s) => s.deploymentCapabilities);
  // Same dual gate as ProjectMenu: the deployment's capability first (not on
  // offer at all), then the interface profile (decluttering the user can undo).
  const show = (id: string) => {
    const required = editMenuItemCapability(id);
    if (required && !deploymentCapabilities.has(required)) return false;
    return isMenuItemVisible(uiProfile, id);
  };

  const handleExportSelection = () => {
    const layer = useAppStore
      .getState()
      .layers.find((l) => l.id === useAppStore.getState().selectedLayerId);
    if (!layer) return;
    exportSelectionAsLayer(t("selection.exportedLayerName", { name: layer.name }));
  };

  const iconClass = "me-2 h-3.5 w-3.5 shrink-0";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          className={chrome.buttonClass}
          variant="ghost"
          size={chrome.buttonSize}
          aria-label={t("toolbar.menu.edit")}
        >
          <Pencil className={chrome.iconClassName} />
          {chrome.renderLabel(t("toolbar.menu.edit"))}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-56">
        <DropdownMenuLabel>{t("toolbar.menu.edit")}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {show("edit.undo") && (
          <DropdownMenuItem disabled={!canUndo} onSelect={undo}>
            <Undo2 className={iconClass} />
            <span className="whitespace-nowrap">{t("toolbar.item.undo")}</span>
            <DropdownMenuShortcut>Ctrl/Cmd+Z</DropdownMenuShortcut>
          </DropdownMenuItem>
        )}
        {show("edit.redo") && (
          <DropdownMenuItem disabled={!canRedo} onSelect={redo}>
            <Redo2 className={iconClass} />
            <span className="whitespace-nowrap">{t("toolbar.item.redo")}</span>
            <DropdownMenuShortcut>Ctrl/Cmd+Shift+Z / Ctrl+Y</DropdownMenuShortcut>
          </DropdownMenuItem>
        )}
        {(show("edit.selectByExpression") || show("edit.selectByLocation")) && (
          <DropdownMenuSeparator />
        )}
        {show("edit.selectByExpression") && (
          <DropdownMenuItem
            disabled={!hasSelectableLayer}
            onSelect={() => setSelectByExpressionOpen(true)}
          >
            <SquareFunction className={iconClass} />
            <span className="whitespace-nowrap">
              {t("toolbar.item.selectByExpressionEllipsis")}
            </span>
          </DropdownMenuItem>
        )}
        {show("edit.selectByLocation") && (
          <DropdownMenuItem
            disabled={!hasTwoSelectableLayers}
            onSelect={() => setSelectByLocationOpen(true)}
          >
            <Locate className={iconClass} />
            <span className="whitespace-nowrap">{t("toolbar.item.selectByLocationEllipsis")}</span>
          </DropdownMenuItem>
        )}
        {show("edit.zoomToSelection") && (
          <DropdownMenuItem
            disabled={!hasSelection}
            onSelect={() => zoomToSelection(mapControllerRef.current)}
          >
            <SquareDashed className={iconClass} />
            <span className="whitespace-nowrap">{t("toolbar.item.zoomToSelection")}</span>
          </DropdownMenuItem>
        )}
        {show("edit.invertSelection") && (
          <DropdownMenuItem disabled={!activeLayerSelectable} onSelect={invertLayerSelection}>
            <Shuffle className={iconClass} />
            <span className="whitespace-nowrap">{t("toolbar.item.invertSelection")}</span>
          </DropdownMenuItem>
        )}
        {show("edit.clearSelection") && (
          <DropdownMenuItem disabled={!hasSelection} onSelect={clearFeatureSelection}>
            <X className={iconClass} />
            <span className="whitespace-nowrap">{t("toolbar.item.clearSelection")}</span>
          </DropdownMenuItem>
        )}
        {show("edit.showEdgeLengths") && (
          <DropdownMenuCheckboxItem
            checked={showEdgeLengths && edgeLengthsSupported}
            disabled={!edgeLengthsSupported}
            title={edgeLengthsSupported ? undefined : t("toolbar.item.showEdgeLengthsUnsupported")}
            onCheckedChange={(checked) => setShowEdgeLengths(checked === true)}
          >
            <Ruler className={iconClass} />
            <span className="whitespace-nowrap">{t("toolbar.item.showEdgeLengths")}</span>
          </DropdownMenuCheckboxItem>
        )}
        {/* An active pin can always be cleared, even with the item hidden. */}
        {(comparing || show("edit.pinToCompare")) &&
          (comparing ? (
            <DropdownMenuItem onSelect={() => setComparePin(null)}>
              <PinOff className={iconClass} />
              <span className="whitespace-nowrap">{t("toolbar.item.stopComparing")}</span>
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem
              disabled={!compareSupported || !canPin}
              title={
                compareSupported
                  ? t("toolbar.item.pinToCompareHint")
                  : t("toolbar.item.pinToCompareUnsupported")
              }
              onSelect={pinSelectedFeature}
            >
              <Pin className={iconClass} />
              <span className="whitespace-nowrap">{t("toolbar.item.pinToCompare")}</span>
            </DropdownMenuItem>
          ))}
        {show("edit.findSimilar") && (
          <DropdownMenuItem disabled={!hasLayerWithFeatures} onSelect={findSimilarToSelection}>
            <ScanSearch className={iconClass} />
            <span className="whitespace-nowrap">{t("toolbar.item.findSimilarEllipsis")}</span>
          </DropdownMenuItem>
        )}
        {show("edit.exportSelection") && (
          <DropdownMenuItem disabled={!hasSelection} onSelect={handleExportSelection}>
            <FilePlus2 className={iconClass} />
            <span className="whitespace-nowrap">{t("toolbar.item.exportSelection")}</span>
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
