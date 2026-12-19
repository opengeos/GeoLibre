import {
  isInternalPopupField,
  PHOTO_PROPERTY,
  rankFuzzyItems,
  type FuzzyMatchKind,
  type GeoLibreLayer,
  type LayerGroup,
} from "@geolibre/core";

export interface LayerSearchMatch {
  layer: GeoLibreLayer;
  groupName?: string;
  score: number;
  kind: FuzzyMatchKind;
  matchedText: string;
}

export interface LayerSearchOptions {
  limit?: number;
  minScore?: number;
  /** Minimum trimmed query length required before returning matches (default `2`). */
  minQueryLength?: number;
}

function collectLayerGroupNames(
  layer: GeoLibreLayer,
  groupById: ReadonlyMap<string, LayerGroup>,
): string[] {
  const names: string[] = [];
  let groupId = layer.groupId;
  const visited = new Set<string>();
  while (groupId && !visited.has(groupId)) {
    visited.add(groupId);
    const group = groupById.get(groupId);
    if (!group) break;
    if (group.name.trim()) names.push(group.name.trim());
    groupId = group.parentId;
  }
  return names;
}

function collectLayerSearchStrings(
  layer: GeoLibreLayer,
  groupById: ReadonlyMap<string, LayerGroup>,
): string[] {
  const texts: string[] = [layer.name];
  const groupNames = collectLayerGroupNames(layer, groupById);
  if (groupNames.length > 0) {
    texts.push(...groupNames);
  }

  const meta = (layer.metadata ?? {}) as Record<string, unknown>;
  for (const key of ["title", "description", "category", "theme", "sourceName"] as const) {
    const val = meta[key];
    if (typeof val === "string" && val.trim()) {
      texts.push(val.trim());
    }
  }
  for (const listKey of ["tags", "keywords"] as const) {
    const val = meta[listKey];
    if (typeof val === "string" && val.trim()) {
      texts.push(val.trim());
    } else if (Array.isArray(val)) {
      for (const entry of val) {
        if (typeof entry === "string" && entry.trim()) texts.push(entry.trim());
      }
    }
  }

  // Metadata field catalog (used by remote/PMTiles/COG layers).
  if (Array.isArray(meta.fields)) {
    for (const field of meta.fields) {
      if (typeof field === "string" && field.trim()) {
        texts.push(field.trim());
      } else if (field && typeof field === "object") {
        const rec = field as Record<string, unknown>;
        for (const k of ["label", "alias", "name"] as const) {
          if (typeof rec[k] === "string" && rec[k].trim()) texts.push(rec[k].trim());
        }
      }
    }
  }

  // Authored popup, quick-filter, and attribute-form field names/aliases.
  for (const f of layer.popup?.fields ?? []) {
    if (f.label?.trim()) texts.push(f.label.trim());
    if (f.field?.trim()) texts.push(f.field.trim());
  }
  for (const f of layer.quickFilters ?? []) {
    if (f.field?.trim()) texts.push(f.field.trim());
  }
  for (const f of layer.attributeForm?.fields ?? []) {
    if (f.alias?.trim()) texts.push(f.alias.trim());
    if (f.field?.trim()) texts.push(f.field.trim());
  }

  // Sample property keys from inline GeoJSON layers (first few features only).
  const features = layer.geojson?.features;
  if (features && features.length > 0) {
    const seenFields = new Set<string>();
    const sampleCount = Math.min(features.length, 5);
    for (let i = 0; i < sampleCount; i += 1) {
      const props = features[i]?.properties;
      if (!props) continue;
      for (const field of Object.keys(props)) {
        if (field === PHOTO_PROPERTY || isInternalPopupField(field)) continue;
        if (!seenFields.has(field)) {
          seenFields.add(field);
          texts.push(field);
        }
      }
    }
  }

  return texts;
}

/**
 * Fuzzy-search loaded project layers across `layer.name`, parent group names,
 * `metadata.description`/tags, and known field names.
 */
export function searchProjectLayers(
  layers: readonly GeoLibreLayer[],
  groups: readonly LayerGroup[],
  query: string,
  options: LayerSearchOptions = {},
): LayerSearchMatch[] {
  const trimmed = query.trim();
  const minQueryLength = options.minQueryLength ?? 2;
  if (trimmed.length < minQueryLength || layers.length === 0) return [];

  const groupById = new Map(groups.map((group) => [group.id, group] as const));
  // Present top-of-panel layers first on score ties.
  const orderedLayers = [...layers].reverse();

  const ranked = rankFuzzyItems(
    trimmed,
    orderedLayers,
    (layer) => collectLayerSearchStrings(layer, groupById),
    {
      limit: options.limit ?? 6,
      minScore: options.minScore ?? 65,
    },
  );

  return ranked.map(({ item, score, kind, matchedText }) => {
    const groupChain = collectLayerGroupNames(item, groupById);
    return {
      layer: item,
      ...(groupChain.length > 0 ? { groupName: groupChain[0] } : {}),
      score,
      kind,
      matchedText,
    };
  });
}
