import {
  type PointerEvent as ReactPointerEvent,
  type MouseEvent as ReactMouseEvent,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  IDENTIFY_ALL_LAYERS_ID,
  effectiveLayerRenderState,
  identifyAllIncludes,
  hasActiveLayerFilter,
  isCesiumOnlyLayer,
  isDuckDBQueryLayer,
  layerSavedViewRef,
  pluginOwnsPaint,
  processingOutputStatus,
  rendererAppliesOpacity,
  resolveLayerCapabilities,
  supportsBridgedOpacity,
  useAppStore,
} from "@geolibre/core";
import type { GeoLibreLayer, LayerGroup } from "@geolibre/core";
import {
  isArcGISImageServiceLayer,
  isArcgisSupportedLayer,
  isCesiumSupportedLayerType,
  isMapboxSupportedLayer,
  isPlaceholderLayer,
  placeholderMessage,
} from "@geolibre/map";
import { arcGISLayerHasPendingEdits, isArcGISWritableLayer } from "@geolibre/plugins/arcgis-layer";
import { isNativeZarrRenderer } from "@geolibre/plugins/component-helpers";
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@geolibre/ui";
import {
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  Filter,
  GripVertical,
  Info,
  Lock,
  MoreHorizontal,
  MousePointerClick,
  Palette,
  PencilRuler,
  ShieldCheck,
  Trash2,
  ZoomIn,
} from "lucide-react";
import { layerFilteredHintKey } from "../../../lib/layer-filter-hint";
import { activateLayerPreservingSelection } from "../../../lib/selection-actions";
import { getLayerRefreshConfig } from "../../../lib/layer-refresh";
import { notify } from "../../../lib/notify";
import { getWarehouseLayerLifecycleState } from "../../../lib/warehouse-client";
import { LayerSwatchIcon } from "../LayerSwatchIcon";
import {
  hasNativeIdentifyLayers,
  layerTypeLabel,
  relativeSyncTime,
  type LayerRefreshStatus,
} from "./layer-panel-utils";
import { useTouchUi } from "../../../hooks/useTouchUi";
import { shouldSuppressNativeContextMenu } from "../../../lib/webview-context-guard";
import { LayerActionsMenuItems, type LayerActionsMenuShared } from "./LayerActionsMenu";
import { LayerActionsTouchSheet } from "./LayerActionsTouchSheet";
import { LayerOpacitySlider } from "./LayerOpacitySlider";
import { useCompactLayerList } from "./useCompactLayerList";

function WarehouseStatusBadge({
  layer,
  onOpenDialog,
}: {
  layer: GeoLibreLayer;
  onOpenDialog?: (layerId: string, section?: "inspect" | "token") => void;
}) {
  const { t } = useTranslation();
  const warehouseLifecycle = getWarehouseLayerLifecycleState(layer);
  if (!warehouseLifecycle) return null;
  if (warehouseLifecycle.autoRefreshPendingApproval) {
    return (
      <button
        type="button"
        data-testid="warehouse-reapproval-badge"
        title={t("layers.warehouse.approvalRequiredDescription")}
        className="shrink-0 rounded-sm border border-amber-500/40 bg-amber-500/15 px-1 text-[10px] font-medium text-amber-800 hover:bg-amber-500/25 dark:text-amber-300"
        onClick={(event) => {
          event.stopPropagation();
          onOpenDialog?.(layer.id, "inspect");
        }}
      >
        {t("layers.warehouse.approvalBadge")}
      </button>
    );
  }
  if (warehouseLifecycle.metadata.lastError) {
    return (
      <button
        type="button"
        data-testid="warehouse-error-badge"
        title={warehouseLifecycle.metadata.lastError}
        className="shrink-0 rounded-sm border border-destructive/40 bg-destructive/15 px-1 text-[10px] font-medium text-destructive hover:bg-destructive/25"
        onClick={(event) => {
          event.stopPropagation();
          onOpenDialog?.(layer.id, "inspect");
        }}
      >
        {t("layers.warehouse.errorBadge")}
      </button>
    );
  }
  return null;
}

interface LayerRowProps {
  layer: GeoLibreLayer;
  /** The row's index in panel (top-to-bottom) order. */
  displayIndex: number;
  /** The group the layer belongs to, if any. */
  group: LayerGroup | undefined;
  /** Every group by id, for folding ancestor visibility into the row. */
  groupById: Map<string, LayerGroup>;
  groupDepth: (group: LayerGroup) => number;
  /** Whether the row is part of the panel's multi-selection. */
  selected: boolean;
  /** Whether this row is the one being dragged. */
  dragged: boolean;
  /** Whether a dragged row is hovering this one. */
  dropTarget: boolean;
  /** Panel index of the dragged row, or -1 when nothing is dragged. */
  draggedDisplayIndex: number;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>, layerId: string) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerCancel: () => void;
  onSelect: (event: ReactMouseEvent<HTMLDivElement>, layerId: string) => void;
  /** Select only this layer (used by right-click so macOS Ctrl+click does not toggle multi-selection). */
  onSelectOnly: (layerId: string) => void;
  /** Whether this row's name is open for inline rename. */
  editing: boolean;
  editingName: string;
  setEditingName: (name: string) => void;
  commitRename: () => void;
  cancelRename: () => void;
  /** A transient status note (refresh, export, …) for this layer, if any. */
  transientRefreshStatus: LayerRefreshStatus | undefined;
  /** Session-local ISO timestamp of the latest tile reload request, if any. */
  lastReloadRequestedAt?: string;
  identifyLayerId: string | null;
  geometryEditLayerId: string | null;
  onToggleGeometryEdit: (layerId: string) => void;
  onCancelGeometryEdit: () => void;
  cesiumPrimary: boolean;
  mapboxPrimary: boolean;
  arcgisPrimary: boolean;
  /** Whether the ArcGIS engine is currently running in a 3D SceneView. */
  arcgisScene: boolean;
  /** Whether the ArcGIS engine can host deck.gl overlays. */
  deckOverlay: boolean;
  canEditLayer: (layerId: string) => boolean;
  onOpenMetadata: (layer: GeoLibreLayer) => void;
  onRequestRemove: (layer: GeoLibreLayer) => void;
  /** Panel-wide state and handlers for the row's actions menu. */
  menu: LayerActionsMenuShared;
}

/** One layer card in the layer list: visibility, name, badges, opacity and actions. */
export function LayerRow({
  layer,
  displayIndex,
  group,
  groupById,
  groupDepth,
  selected,
  dragged,
  dropTarget,
  draggedDisplayIndex,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onSelect,
  onSelectOnly,
  editing,
  editingName,
  setEditingName,
  commitRename,
  cancelRename,
  transientRefreshStatus,
  lastReloadRequestedAt,
  identifyLayerId,
  geometryEditLayerId,
  onToggleGeometryEdit,
  onCancelGeometryEdit,
  cesiumPrimary,
  mapboxPrimary,
  arcgisPrimary,
  arcgisScene,
  deckOverlay,
  canEditLayer,
  onOpenMetadata,
  onRequestRemove,
  menu,
}: LayerRowProps) {
  const { i18n, t } = useTranslation();
  const { touchUi } = useTouchUi();
  const [touchActionsOpen, setTouchActionsOpen] = useState(false);
  const setLayerVisibility = useAppStore((s) => s.setLayerVisibility);
  const setLayerOpacity = useAppStore((s) => s.setLayerOpacity);
  const primaryRenderer = useAppStore((s) => s.primaryRenderer);
  const reorderLayer = useAppStore((s) => s.reorderLayer);
  const setIdentifyLayer = useAppStore((s) => s.setIdentifyLayer);
  const { collaboration, mapControllerRef, beginRename, onOpenStylePanel } = menu;
  // When an ancestor group is hidden, a layer whose own visibility
  // toggle is still on is not rendered — a surprising state. Grey its
  // name and eye out as a cue that the group-level setting is what's
  // hiding it (issue #430). If the layer's own toggle is also off,
  // the EyeOff icon already explains it, so skip the group cue then.
  // Folded through effectiveLayerRenderState rather than read off the
  // immediate parent, so a hidden grandparent gets the cue too. Given
  // the memoized `groupById` rather than the array, so folding every
  // row does not rebuild that map once per layer.
  const layerRendered = effectiveLayerRenderState(layer, groupById).visible;
  const groupHidden = layer.visible && !layerRendered;
  const visibilityToggleLabel = groupHidden
    ? `${t("layers.hiddenByGroup")} — ${t("layers.hideLayer")}`
    : layer.visible
      ? t("layers.hideLayer")
      : t("layers.showLayer");
  // Explicit per-layer capabilities (issue #1674) overlaid on the
  // defaults inferred from the layer's source kind. Each flag gates
  // only the actions it names: `query` the read/inspect paths,
  // `create`/`update`/`delete` the feature writes, `export` the
  // paths that copy the layer's data out.
  const layerCaps = resolveLayerCapabilities(layer);
  const savedViewRef = layerSavedViewRef(layer);
  const unsavedOutputStatus = processingOutputStatus(layer);
  const canIdentify =
    layerCaps.query &&
    (layer.type === "geojson" ||
      layer.type === "streaming" ||
      isDuckDBQueryLayer(layer) ||
      (layer.type === "wms" &&
        typeof layer.source.layers === "string" &&
        Boolean(layer.source.layers.trim()) &&
        Boolean(
          (typeof layer.source.url === "string" && layer.source.url.trim()) || layer.sourcePath,
        )) ||
      layer.type === "vector-tiles" ||
      (layer.type === "mbtiles" && layer.metadata.tileType === "vector") ||
      // COG layers identify pixel values via the raster control's pixel
      // inspector (see useRasterIdentify), not the vector feature query.
      layer.type === "cog" ||
      // An ArcGIS ImageServer reports its pixel values through `/identify`.
      isArcGISImageServiceLayer(layer) ||
      // A Zarr cube reads its value through the renderer (useZarrIdentify);
      // the ArcGIS and Cesium renderers draw it natively, with no query path.
      // Its `metadata.identifiable` stays false on purpose: that flag gates the
      // generic native-layer feature query (hasNativeIdentifyLayers), which
      // has no features to return for a cube.
      (layer.type === "zarr" && !isNativeZarrRenderer(primaryRenderer)) ||
      hasNativeIdentifyLayers(layer));
  const identifyActive = identifyLayerId === layer.id;
  // A gesture that takes over map clicks has to turn Identify off, or
  // its toolbar button stays lit over a handler that no longer
  // answers. All-layer Identify counts the same as this layer's own, unless a
  // script or project limited it to a list that leaves this layer out.
  const identifyLayerIds = useAppStore((s) => s.identifyLayerIds);
  const identifyOwnsClicks =
    identifyActive ||
    (identifyLayerId === IDENTIFY_ALL_LAYERS_ID && identifyAllIncludes(layer.id, identifyLayerIds));
  // COGs inspect raw pixel/band values rather than vector features, so
  // the icon's tooltip reflects that distinct action. Time Slider COG
  // and mosaic sources read the same way, at the current timeline
  // date, and mark themselves with `pixelIdentify`.
  const isPixelIdentify =
    layer.type === "cog" ||
    layer.metadata.pixelIdentify === true ||
    isArcGISImageServiceLayer(layer);
  // Shared by the button's title and aria-label so they can't diverge.
  const identifyLabel = canIdentify
    ? identifyActive
      ? isPixelIdentify
        ? t("layers.identifyStopInspectPixels")
        : t("layers.identifyDeactivate")
      : isPixelIdentify
        ? t("layers.identifyInspectPixels")
        : t("layers.identifyFeatures")
    : // A layer whose `query` capability is denied is not the same as
      // one whose type has no identify route, and saying "only
      // available for vector, WMS, and COG layers" on a vector layer
      // reads as a bug.
      layerCaps.query
      ? t("layers.identifyUnavailable")
      : t("layers.identifyCapabilityDisabled");
  const geometryEditActive = geometryEditLayerId === layer.id;
  const geometryEditElsewhere = geometryEditLayerId !== null && !geometryEditActive;
  // Edits to an ArcGIS layer stay local until Save edits to ArcGIS service, so
  // say so once a geometry session or table edit leaves some unsent. Keyed on
  // the features and baseline, which every edit and save replaces.
  const arcgisEditsUnsent = useMemo(
    () =>
      !geometryEditActive &&
      layer.metadata.arcgisSaveUncertain !== true &&
      isArcGISWritableLayer(layer) &&
      arcGISLayerHasPendingEdits(layer.id),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
    [
      geometryEditActive,
      layer.geojson,
      layer.metadata.arcgisEditBaseline,
      layer.metadata.arcgisEditInfo,
      layer.metadata.arcgisSaveUncertain,
    ],
  );
  const isLayerLocked =
    collaboration.isActive && (collaboration.lockedLayerIds ?? []).includes(layer.id);
  // Whether collaboration lets this session touch the layer at all —
  // rename, remove, move between groups. Deliberately *not* anded
  // with `layerCaps.update`: that flag governs the layer's features
  // and attributes, so a read-only reference layer can still be
  // renamed or taken off the map.
  const layerEditable = canEditLayer(layer.id);
  // Why a guest cannot touch this layer: the host locked it, or the session
  // (or the host's override for this guest) is view-only.
  const readOnlyHint = isLayerLocked
    ? t("collaborate.layerLockedHint")
    : t("collaborate.viewOnlyHint");
  const refreshConfig = getLayerRefreshConfig(layer);
  const refreshStatus: LayerRefreshStatus | undefined =
    transientRefreshStatus ??
    (layer.connection?.lastError
      ? {
          type: "error",
          message: t("layers.syncErrorStatus", {
            message: layer.connection.lastError,
          }),
        }
      : layer.connection?.lastSyncedAt
        ? {
            type: "success",
            message: t("layers.lastSynced", {
              time: relativeSyncTime(layer.connection.lastSyncedAt, i18n.language),
            }),
          }
        : lastReloadRequestedAt
          ? {
              type: "info",
              message: t("layers.reloadRequestedAt", {
                time: relativeSyncTime(lastReloadRequestedAt, i18n.language),
              }),
            }
          : undefined);
  const isRefreshing = refreshStatus?.type === "refreshing";
  // Compact rows keep only the header line; the selected row (and any row
  // mid-rename or mid-edit) still shows its slider and actions.
  const [compactLayerList] = useCompactLayerList();
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
  const showDetails = !compactLayerList || selected || editing || geometryEditActive;
  return (
    <div
      data-testid="layer-row"
      data-layer-name={layer.name}
      data-layer-id={layer.id}
      className={`relative min-w-0 max-w-full rounded-md border transition-colors ${
        showDetails ? "p-2" : "px-2 py-0.5"
      } ${
        selected
          ? "border-primary bg-primary/5"
          : "border-border bg-background hover:border-muted-foreground/40 hover:bg-muted/20"
      } ${dragged ? "opacity-50" : ""} ${
        // Nested rows get a calculated inline width below so
        // their indentation cannot overflow the panel.
        group ? "" : "w-full"
      }`}
      style={
        group
          ? {
              marginInlineStart: `${groupDepth(group) + 1}rem`,
              width: `calc(100% - ${groupDepth(group) + 1}rem)`,
            }
          : undefined
      }
      // A listitem, not a button: the card holds a dozen controls of its own,
      // and an interactive element must not nest others (axe
      // `nested-interactive`). Clicking anywhere on the card still selects
      // for the mouse; the keyboard and assistive-technology path is the
      // name button below, which carries the selection state.
      role="listitem"
      aria-level={group ? groupDepth(group) + 2 : 1}
      onClick={(e) => onSelect(e, layer.id)}
      onContextMenu={(e) => {
        if (e.defaultPrevented) return;
        if (!shouldSuppressNativeContextMenu(e.target, window.getSelection())) return;
        e.preventDefault();
        if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
        if (!selected) onSelectOnly(layer.id);
        if (touchUi) setTouchActionsOpen(true);
        else setActionsMenuOpen(true);
      }}
    >
      {dropTarget && draggedDisplayIndex > displayIndex && (
        <div className="pointer-events-none absolute -top-1 left-2 right-2 h-1 rounded-full bg-primary shadow-[0_0_0_2px_hsl(var(--background))]" />
      )}
      {dropTarget && draggedDisplayIndex >= 0 && draggedDisplayIndex < displayIndex && (
        <div className="pointer-events-none absolute -bottom-1 left-2 right-2 h-1 rounded-full bg-primary shadow-[0_0_0_2px_hsl(var(--background))]" />
      )}
      <div className="flex min-w-0 items-center gap-1">
        {/* Dedicated non-scroll drag grip (`touch-none` prevents browser
            vertical pan from cancelling an active reorder drag while the rest
            of the layer row scrolls naturally). */}
        <span
          role="button"
          tabIndex={0}
          title={t("layers.dragToReorder")}
          aria-label={t("layers.dragNamedToReorder", {
            name: layer.name,
          })}
          className={`select-none cursor-grab rounded p-0.5 text-muted-foreground hover:bg-muted active:cursor-grabbing touch-none ${
            touchUi ? "inline-flex min-h-11 min-w-9 items-center justify-center" : ""
          }`}
          onClick={(e: ReactMouseEvent) => e.stopPropagation()}
          onPointerDown={(e) => onPointerDown(e, layer.id)}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onLostPointerCapture={onPointerCancel}
        >
          <GripVertical className="h-3.5 w-3.5" />
        </span>
        <button
          type="button"
          className="rounded p-0.5 hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent"
          // A guest cannot change a host-locked layer, nor anything in a
          // view-only session: the relay would refuse the change (#3477).
          disabled={!layerEditable}
          // The eye stays the layer's *own* switch even while a
          // group hides it — showing EyeOff here would offer a
          // "Show layer" that turns the layer's own toggle off,
          // so revealing it later would take two clicks. The
          // muted icon plus the tooltip say why it is not drawn.
          // Same string for the tooltip and the accessible name,
          // so the group-hidden context reaches a screen reader
          // and not only a sighted hover.
          title={layerEditable ? visibilityToggleLabel : readOnlyHint}
          aria-label={visibilityToggleLabel}
          onClick={(e) => {
            e.stopPropagation();
            if (!layerEditable) return;
            setLayerVisibility(layer.id, !layer.visible);
          }}
        >
          {layer.visible ? (
            <Eye className={`h-3.5 w-3.5 ${groupHidden ? "text-muted-foreground" : ""}`} />
          ) : (
            <EyeOff className="h-3.5 w-3.5 text-muted-foreground" />
          )}
        </button>
        <LayerSwatchIcon layer={layer} />
        {editing ? (
          <input
            autoFocus
            type="text"
            className="flex-1 min-w-0 rounded border border-input bg-background px-1 py-0.5 text-sm font-medium outline-none focus:ring-1 focus:ring-ring"
            value={editingName}
            aria-label={t("layers.renameNamed", {
              name: layer.name,
            })}
            onChange={(e) => setEditingName(e.target.value)}
            onClick={(e: ReactMouseEvent) => e.stopPropagation()}
            onFocus={(e) => e.currentTarget.select()}
            onBlur={commitRename}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                e.preventDefault();
                commitRename();
              } else if (e.key === "Escape") {
                e.preventDefault();
                cancelRename();
              }
            }}
          />
        ) : (
          // The row's selection control. Its click bubbles to the card's
          // handler, so Enter/Space selects the layer and a Shift/Ctrl click
          // still extends or toggles the multi-selection.
          <button
            type="button"
            aria-pressed={selected}
            data-layer-select=""
            className={`min-w-0 flex-1 truncate rounded text-start text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              groupHidden ? "text-muted-foreground" : ""
            }`}
            // Lead with the full name: the visible label truncates.
            title={`${layer.name}\n${
              isLayerLocked
                ? t("collaborate.layerLockedHint")
                : groupHidden
                  ? `${t("layers.hiddenByGroup")} — ${t("layers.doubleClickToRename")}`
                  : t("layers.doubleClickToRename")
            }`}
            onDoubleClick={(e: ReactMouseEvent) => {
              e.stopPropagation();
              if (layerEditable) beginRename(layer);
            }}
            // F2 is the keyboard counterpart of the double-click rename.
            onKeyDown={(e) => {
              if (e.key !== "F2" || !layerEditable) return;
              e.preventDefault();
              beginRename(layer);
            }}
          >
            {layer.name}
          </button>
        )}
        {isLayerLocked && (
          <span title={t("collaborate.layerLockedHint")}>
            <Lock
              className="h-3 w-3 shrink-0 text-amber-500"
              aria-label={t("collaborate.layerLockedHint")}
            />
          </span>
        )}
        {/* A layer filter hides features, so say so on the row:
            without this a filtered layer reads as missing data. */}
        {hasActiveLayerFilter(layer) && (
          <span title={t(layerFilteredHintKey(layer))}>
            <Filter
              className="h-3 w-3 shrink-0 text-primary"
              aria-label={t(layerFilteredHintKey(layer))}
            />
          </span>
        )}
        {/* Server-enforced saved view indicator (issue #1675). Only shown on
            server-backed per-request layers with an active view reference. */}
        {savedViewRef &&
          (() => {
            const matchingSavedView =
              layer.savedView?.name === savedViewRef ? layer.savedView : undefined;
            const displayName = matchingSavedView?.label ?? savedViewRef;
            return (
              <span
                title={
                  matchingSavedView?.filterSummary
                    ? t("layers.savedViewBadgeWithSummary", {
                        name: displayName,
                        summary: matchingSavedView.filterSummary,
                      })
                    : t("layers.savedViewBadge", { name: displayName })
                }
              >
                <ShieldCheck
                  className="h-3 w-3 shrink-0 text-primary"
                  role="img"
                  aria-label={t("layers.savedViewBadge", { name: displayName })}
                />
              </span>
            );
          })()}
        {unsavedOutputStatus && (
          <span
            role="note"
            data-testid="unsaved-processing-output-badge"
            data-output-status={unsavedOutputStatus}
            title={
              unsavedOutputStatus === "unsaved-not-in-project"
                ? t("layers.unsavedProcessingOutputNotInProjectHint")
                : t("layers.unsavedProcessingOutputInMemoryHint")
            }
            aria-label={
              unsavedOutputStatus === "unsaved-not-in-project"
                ? t("layers.unsavedProcessingOutputNotInProjectHint")
                : t("layers.unsavedProcessingOutputInMemoryHint")
            }
            className="shrink-0 rounded-sm border border-amber-500/40 bg-amber-500/15 px-1 text-[10px] font-medium text-amber-800 dark:text-amber-300"
          >
            {t("layers.unsavedProcessingOutputBadge")}
          </span>
        )}
        <WarehouseStatusBadge layer={layer} onOpenDialog={menu.onOpenWarehouseDialog} />
        {/* The 3D globe renders a subset of the layer kinds the
            2D map does (#2217). An unsupported layer stays in the
            project and comes back when MapLibre does, so flag the
            row rather than leaving the layer silently absent. */}
        {cesiumPrimary && !isCesiumSupportedLayerType(layer) && (
          <span
            title={t("renderer.layerUnsupported")}
            className="shrink-0 rounded-sm bg-muted px-1 text-[10px] uppercase text-muted-foreground"
          >
            {t("mapGrid.only2d")}
          </span>
        )}
        {/* The mirror image: a Cesium Ion asset (issue #2290) has
            no 2D rendering, so flag it while MapLibre is primary. */}
        {!cesiumPrimary && isCesiumOnlyLayer(layer) && (
          <span
            title={t("renderer.layerCesiumOnly")}
            className="shrink-0 rounded-sm bg-muted px-1 text-[10px] uppercase text-muted-foreground"
          >
            {t("mapGrid.only3d")}
          </span>
        )}
        {mapboxPrimary && !isCesiumOnlyLayer(layer) && !isMapboxSupportedLayer(layer) && (
          <span
            title={t("renderer.layerMapboxUnsupported")}
            className="shrink-0 rounded-sm bg-muted px-1 text-[10px] uppercase text-muted-foreground"
          >
            {t("mapGrid.noMapbox")}
          </span>
        )}
        {arcgisPrimary &&
          !isCesiumOnlyLayer(layer) &&
          !isArcgisSupportedLayer(layer, deckOverlay, arcgisScene) && (
            <span
              title={t("renderer.layerArcgisUnsupported")}
              className="shrink-0 rounded-sm bg-muted px-1 text-[10px] uppercase text-muted-foreground"
            >
              {t("mapGrid.noArcgis")}
            </span>
          )}
        <span className="shrink-0 text-[10px] uppercase text-muted-foreground">
          {layerTypeLabel(layer, t)}
        </span>
      </div>
      {/* Placeholder detection checks MapLibre source ids, which the
          globe's own layers never create. Suppress it only for the
          kinds Cesium actually draws — a kind it cannot draw (e.g.
          duckdb-query) keeps its message while the globe is primary. */}
      {(!cesiumPrimary || !isCesiumSupportedLayerType(layer)) &&
        (!arcgisPrimary || !isArcgisSupportedLayer(layer, deckOverlay, arcgisScene)) &&
        isPlaceholderLayer(layer) && (
          <p className="mt-1 text-[10px] text-amber-600">{placeholderMessage(layer)}</p>
        )}
      {refreshStatus && (
        <p
          title={
            layer.connection?.lastError ??
            layer.connection?.lastSyncedAt ??
            lastReloadRequestedAt ??
            ""
          }
          className={`mt-1 text-[10px] ${
            refreshStatus.type === "error"
              ? "text-destructive"
              : refreshStatus.type === "success"
                ? "text-emerald-600"
                : refreshStatus.type === "warning"
                  ? "text-amber-600"
                  : "text-muted-foreground"
          }`}
        >
          {refreshStatus.message}
        </p>
      )}
      {!transientRefreshStatus &&
        lastReloadRequestedAt &&
        Boolean(layer.connection?.lastError || layer.connection?.lastSyncedAt) && (
          <p
            data-testid="layer-row-reload-requested"
            title={lastReloadRequestedAt}
            className="mt-0.5 text-[10px] text-muted-foreground"
          >
            {t("layers.reloadRequestedAt", {
              time: relativeSyncTime(lastReloadRequestedAt, i18n.language),
            })}
          </p>
        )}
      {arcgisEditsUnsent && !refreshStatus && (
        <p className="mt-1 text-[10px] text-amber-600">{t("layers.arcgisEditsUnsent")}</p>
      )}
      {geometryEditActive && (
        <div className="mt-1 flex items-center gap-1 rounded-sm bg-primary/10 px-1.5 py-1">
          <PencilRuler className="h-3 w-3 text-primary" />
          <span className="flex-1 text-[10px] font-medium text-primary">
            {t("layers.editingGeometry")}
          </span>
          <Button
            variant="default"
            size="sm"
            className="h-6 px-2 text-[10px]"
            title={t("layers.saveGeometryEdits")}
            onClick={(e) => {
              e.stopPropagation();
              onToggleGeometryEdit(layer.id);
            }}
          >
            {t("common.save")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-[10px]"
            title={t("layers.discardGeometryEdits")}
            onClick={(e) => {
              e.stopPropagation();
              onCancelGeometryEdit();
            }}
          >
            {t("common.cancel")}
          </Button>
        </div>
      )}
      {/* A plugin-painted layer (a MapLibre custom WebGL layer)
          has no paint property for opacity to land on, so the
          slider is only shown when the plugin bridged a setter for
          it — otherwise it would move with no effect (#1445) — or
          when the primary renderer draws the layer itself. */}
      {showDetails &&
        (!pluginOwnsPaint(layer) ||
          supportsBridgedOpacity(layer.id) ||
          rendererAppliesOpacity(layer, primaryRenderer)) && (
          <LayerOpacitySlider
            label={t("layers.opacity")}
            ariaLabel={t("layers.opacityFor", { name: layer.name })}
            value={layer.opacity}
            disabled={!layerEditable}
            disabledHint={readOnlyHint}
            onChange={(v) => setLayerOpacity(layer.id, v)}
          />
        )}
      {showDetails && (
        <div className="mt-2 flex flex-wrap gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            title={t("layers.moveUp")}
            aria-label={t("layers.moveUp")}
            onClick={(e) => {
              e.stopPropagation();
              reorderLayer(layer.id, "up");
            }}
          >
            <ChevronUp className="h-3.5 w-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            title={t("layers.moveDown")}
            aria-label={t("layers.moveDown")}
            onClick={(e) => {
              e.stopPropagation();
              reorderLayer(layer.id, "down");
            }}
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            title={t("layers.zoomToLayer")}
            aria-label={t("layers.zoomToLayer")}
            onClick={(e) => {
              e.stopPropagation();
              const controller = mapControllerRef.current;
              // A layer with no known extent (e.g. a bare `{z}/{x}/{y}` vector
              // tile URL viewed nowhere near its data), or one wholly outside
              // the area a custom map CRS shows, cannot be framed; say so
              // rather than leave the button looking broken.
              if (controller && !controller.fitLayer(layer)) {
                notify.info(
                  controller.isLayerOutsideMapCrs?.(layer)
                    ? t("layers.zoomToLayerOutsideMapCrs", { name: layer.name })
                    : t("layers.zoomToLayerUnknownExtent", { name: layer.name }),
                );
              }
            }}
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className={`h-7 w-7 ${
              identifyActive
                ? "border border-primary bg-primary text-primary-foreground shadow-xs hover:bg-primary/90 hover:text-primary-foreground"
                : ""
            }`}
            title={identifyLabel}
            aria-label={identifyLabel}
            disabled={!canIdentify || geometryEditActive}
            onClick={(e) => {
              e.stopPropagation();
              if (!canIdentify) return;
              activateLayerPreservingSelection(layer.id);
              setIdentifyLayer(identifyActive ? null : layer.id);
            }}
          >
            <MousePointerClick className="h-3.5 w-3.5" />
          </Button>
          {onOpenStylePanel && (
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              title={t("layers.openStylePanel")}
              aria-label={t("layers.openStylePanel")}
              onClick={(e) => {
                e.stopPropagation();
                activateLayerPreservingSelection(layer.id);
                onOpenStylePanel();
              }}
            >
              <Palette className="h-3.5 w-3.5" />
            </Button>
          )}
          {touchUi ? (
            <>
              <Button
                variant="ghost"
                size="icon"
                data-testid="layer-row-touch-actions"
                className={`h-10 w-10 ${
                  refreshConfig.enabled ? "border border-primary text-primary" : ""
                }`}
                title={t("layers.layerActions")}
                aria-label={t("layers.layerActions")}
                onClick={(e: ReactMouseEvent) => {
                  e.stopPropagation();
                  setTouchActionsOpen(true);
                }}
              >
                <MoreHorizontal className="h-4 w-4" />
              </Button>
              <LayerActionsTouchSheet
                open={touchActionsOpen}
                onOpenChange={setTouchActionsOpen}
                shared={menu}
                layer={layer}
                layerCaps={layerCaps}
                layerRendered={layerRendered}
                canIdentify={canIdentify}
                identifyActive={identifyActive}
                identifyOwnsClicks={identifyOwnsClicks}
                identifyLabel={identifyLabel}
                geometryEditActive={geometryEditActive}
                geometryEditElsewhere={geometryEditElsewhere}
                isLayerLocked={isLayerLocked}
                isRefreshing={isRefreshing}
                layerEditable={layerEditable}
                readOnlyHint={readOnlyHint}
                onOpenMetadata={onOpenMetadata}
                onRequestRemove={onRequestRemove}
              />
            </>
          ) : (
            <DropdownMenu open={actionsMenuOpen} onOpenChange={setActionsMenuOpen}>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className={`h-7 w-7 ${
                    refreshConfig.enabled ? "border border-primary text-primary" : ""
                  }`}
                  title={t("layers.layerActions")}
                  aria-label={t("layers.layerActions")}
                  onClick={(e: ReactMouseEvent) => e.stopPropagation()}
                >
                  <MoreHorizontal className="h-3.5 w-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                onClick={(e: ReactMouseEvent) => e.stopPropagation()}
              >
                <LayerActionsMenuItems
                  shared={menu}
                  layer={layer}
                  layerCaps={layerCaps}
                  layerRendered={layerRendered}
                  identifyOwnsClicks={identifyOwnsClicks}
                  geometryEditActive={geometryEditActive}
                  geometryEditElsewhere={geometryEditElsewhere}
                  isLayerLocked={isLayerLocked}
                  layerEditable={layerEditable}
                  refreshConfig={refreshConfig}
                  isRefreshing={isRefreshing}
                />
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            title={t("layers.metadata")}
            aria-label={t("layers.metadata")}
            onClick={(e) => {
              e.stopPropagation();
              onOpenMetadata(layer);
            }}
          >
            <Info className="h-3.5 w-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 text-destructive disabled:opacity-40"
            title={!layerEditable ? readOnlyHint : t("layers.removeLayer")}
            aria-label={t("layers.removeLayer")}
            disabled={!layerEditable}
            onClick={(e) => {
              e.stopPropagation();
              if (!layerEditable) return;
              onRequestRemove(layer);
            }}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}
    </div>
  );
}
