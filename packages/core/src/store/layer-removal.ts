/**
 * Reference scrubbing shared by the actions that delete layers (`removeLayer`
 * and `removeLayerGroup` with `removeChildren`), so a deleted layer never
 * leaves a dangling id in a story map, a secondary pane, or a join.
 */
import { cascadeLayerJoinRefresh } from "../joins";
import { removedLayerIdSet } from "../layer-ref-scrub";
import type {
  GeoLibreLayer,
  OverviewMapConfig,
  SecondaryLayerStyleOverride,
  SecondaryMapView,
  StoryMap,
} from "../types";

/**
 * Strip storymap chapter enter/exit opacity rows that reference any of the
 * removed layer ids. Returns the same reference when nothing changes so
 * callers can avoid unnecessary storymap churn.
 */
export function scrubStorymapLayerRefs(
  storymap: StoryMap | null,
  layerIds: string | Iterable<string>,
): StoryMap | null {
  if (!storymap) return null;
  const removed = removedLayerIdSet(layerIds);
  if (removed.size === 0) return storymap;
  let changed = false;
  const chapters = storymap.chapters.map((chapter) => {
    const onChapterEnter = chapter.onChapterEnter.filter((change) => !removed.has(change.layerId));
    const onChapterExit = chapter.onChapterExit.filter((change) => !removed.has(change.layerId));
    if (
      onChapterEnter.length === chapter.onChapterEnter.length &&
      onChapterExit.length === chapter.onChapterExit.length
    ) {
      return chapter;
    }
    changed = true;
    return { ...chapter, onChapterEnter, onChapterExit };
  });
  return changed ? { ...storymap, chapters } : storymap;
}

/**
 * Drop per-pane visibility, style overrides and filters for removed layer ids so
 * stale keys do not accumulate (or serialize) in secondary panes after deletion.
 */
export function scrubSecondaryPaneLayerVisibility(
  panes: SecondaryMapView[],
  layerIds: string | Iterable<string>,
): SecondaryMapView[] {
  const removed = removedLayerIdSet(layerIds);
  if (removed.size === 0) return panes;
  let anyChanged = false;
  const next = panes.map((pane) => {
    let changed = false;
    const visEntries: Array<[string, boolean]> = [];
    for (const [id, visible] of Object.entries(pane.layerVisibility)) {
      if (removed.has(id)) {
        changed = true;
        continue;
      }
      visEntries.push([id, visible]);
    }
    let layerStyles = pane.layerStyles;
    if (pane.layerStyles) {
      let stylesChanged = false;
      const styleEntries: Array<[string, SecondaryLayerStyleOverride]> = [];
      for (const [id, style] of Object.entries(pane.layerStyles)) {
        if (removed.has(id)) {
          stylesChanged = true;
          continue;
        }
        styleEntries.push([id, style]);
      }
      if (stylesChanged) {
        changed = true;
        layerStyles = styleEntries.length > 0 ? Object.fromEntries(styleEntries) : undefined;
      }
    }
    const keptFilters = Object.entries(pane.layerFilters ?? {}).filter(([id]) => !removed.has(id));
    if (keptFilters.length < Object.keys(pane.layerFilters ?? {}).length) changed = true;
    if (!changed) return pane;
    anyChanged = true;
    const { layerStyles: _styles, layerFilters: _filters, ...rest } = pane;
    return {
      ...rest,
      layerVisibility: Object.fromEntries(visEntries),
      ...(layerStyles ? { layerStyles } : {}),
      ...(keptFilters.length > 0 ? { layerFilters: Object.fromEntries(keptFilters) } : {}),
    };
  });
  return anyChanged ? next : panes;
}

/**
 * Drop removed layer ids from the overview map's custom layer list.
 */
export function scrubOverviewMapLayerRefs(
  overviewMap: OverviewMapConfig,
  layerIds: string | Iterable<string>,
): OverviewMapConfig {
  const removed = removedLayerIdSet(layerIds);
  if (removed.size === 0 || overviewMap.layerIds.length === 0) return overviewMap;
  const nextLayerIds = overviewMap.layerIds.filter((id) => !removed.has(id));
  if (nextLayerIds.length === overviewMap.layerIds.length) return overviewMap;
  return { ...overviewMap, layerIds: nextLayerIds };
}

/** Re-derive layers whose joins consumed any of the removed sources. */
export function cascadeJoinRefreshForRemoved(
  layers: GeoLibreLayer[],
  layerIds: string | Iterable<string>,
): GeoLibreLayer[] {
  let current = layers;
  for (const id of removedLayerIdSet(layerIds)) {
    current = cascadeLayerJoinRefresh(current, id);
  }
  return current;
}

/**
 * Drop the attribute table drafts of removed layers. Returns the same
 * reference when nothing changes.
 */
export function scrubAttributeTableDrafts<T>(
  drafts: Record<string, T>,
  layerIds: string | Iterable<string>,
): Record<string, T> {
  const removed = removedLayerIdSet(layerIds);
  if (!Object.keys(drafts).some((id) => removed.has(id))) return drafts;
  return Object.fromEntries(Object.entries(drafts).filter(([id]) => !removed.has(id)));
}
