import { type MouseEvent as ReactMouseEvent, useEffect, useRef, useState } from "react";
import type { GeoLibreLayer, LayerGroup } from "@geolibre/core";

export type SelectionModifierEvent = Pick<MouseEvent, "shiftKey" | "ctrlKey" | "metaKey">;

interface UseLayerSelectionOptions {
  /** The project's layers, in store order. */
  layers: GeoLibreLayer[];
  /** The layers in panel (top-to-bottom) order. */
  visibleLayers: GeoLibreLayer[];
  /** Visible group headers in panel (top-to-bottom) order. */
  visibleGroups?: LayerGroup[];
  /** The store's active layer. */
  selectedLayerId: string | null;
  /** Monotonic counter bumped on explicit `selectLayer` calls (including reselecting the active layer). */
  layerSelectionVersion?: number;
  selectLayer: (layerId: string | null) => void;
}

/**
 * The panel's multi-selection of layer rows and layer group headers (click,
 * Shift range, Ctrl/Cmd toggle), kept in step with the store's active layer.
 *
 * @param options - The layers, groups, and the store's active-layer state.
 * @returns The selected layer/group ids and selection handlers.
 */
export function useLayerSelection({
  layers,
  visibleLayers,
  visibleGroups = [],
  selectedLayerId,
  layerSelectionVersion = 0,
  selectLayer,
}: UseLayerSelectionOptions) {
  const [selectedLayerIds, setSelectedLayerIds] = useState<Set<string>>(
    () => new Set(selectedLayerId ? [selectedLayerId] : []),
  );
  const selectionAnchorRef = useRef<string | null>(selectedLayerId);
  const [selectedGroupIds, setSelectedGroupIds] = useState<Set<string>>(() => new Set());
  const groupSelectionAnchorRef = useRef<string | null>(null);

  // `selectLayer` clears the feature selection, so re-clicking the active
  // layer's row must not call it: that would wipe a selection made on it.
  const activateLayer = (layerId: string) => {
    if (layerId !== selectedLayerId) selectLayer(layerId);
  };
  useEffect(() => {
    const existingIds = new Set(layers.map((layer) => layer.id));
    setSelectedLayerIds((current) => {
      const next = new Set([...current].filter((id) => existingIds.has(id)));
      if (next.size === current.size) return current;
      return next;
    });
    if (selectionAnchorRef.current && !existingIds.has(selectionAnchorRef.current)) {
      selectionAnchorRef.current = null;
    }
  }, [layers]);
  useEffect(() => {
    const validGroupIds = new Set(visibleGroups.map((group) => group.id));
    setSelectedGroupIds((current) => {
      if (current.size === 0) return current;
      const next = new Set([...current].filter((id) => validGroupIds.has(id)));
      if (next.size === current.size) return current;
      return next;
    });
    if (groupSelectionAnchorRef.current && !validGroupIds.has(groupSelectionAnchorRef.current)) {
      groupSelectionAnchorRef.current = null;
    }
  }, [visibleGroups]);
  useEffect(() => {
    if (!selectedLayerId) return;
    // Clear any stale group selection when another surface (e.g. command palette
    // or place search) explicitly selects or changes the active layer so Delete
    // targets that layer even when the active ID itself did not change.
    setSelectedGroupIds((current) => (current.size === 0 ? current : new Set()));
    groupSelectionAnchorRef.current = null;
    setSelectedLayerIds((current) =>
      current.has(selectedLayerId) ? current : new Set([selectedLayerId]),
    );
    selectionAnchorRef.current = selectedLayerId;
  }, [selectedLayerId, layerSelectionVersion]);

  const selectedMoveIds = (layerId: string) =>
    selectedLayerIds.has(layerId) && selectedLayerIds.size > 1
      ? layers.filter((layer) => selectedLayerIds.has(layer.id)).map((layer) => layer.id)
      : [layerId];

  const resetGroupSelection = () => {
    setSelectedGroupIds((current) => (current.size === 0 ? current : new Set()));
    groupSelectionAnchorRef.current = null;
  };

  const restoreActiveLayerSelection = () => {
    if (selectedLayerId && layers.some((layer) => layer.id === selectedLayerId)) {
      setSelectedLayerIds(new Set([selectedLayerId]));
      selectionAnchorRef.current = selectedLayerId;
    }
  };

  const clearGroupSelection = () => {
    resetGroupSelection();
    // Hand the highlight and Delete target back to the active layer.
    restoreActiveLayerSelection();
  };

  const clearLayerSelection = () => {
    setSelectedLayerIds((current) => (current.size === 0 ? current : new Set()));
    selectionAnchorRef.current = null;
  };

  const handleLayerSelection = (event: ReactMouseEvent<HTMLDivElement>, layerId: string) => {
    resetGroupSelection();
    if (event.shiftKey && selectionAnchorRef.current) {
      const anchorIndex = visibleLayers.findIndex(
        (layer) => layer.id === selectionAnchorRef.current,
      );
      const layerIndex = visibleLayers.findIndex((layer) => layer.id === layerId);
      if (anchorIndex >= 0 && layerIndex >= 0) {
        const start = Math.min(anchorIndex, layerIndex);
        const end = Math.max(anchorIndex, layerIndex);
        setSelectedLayerIds(new Set(visibleLayers.slice(start, end + 1).map((layer) => layer.id)));
      }
    } else if (event.ctrlKey || event.metaKey) {
      const next = new Set(selectedLayerIds);
      if (next.has(layerId) && next.size > 1) next.delete(layerId);
      else next.add(layerId);
      setSelectedLayerIds(next);
      selectionAnchorRef.current = layerId;
      activateLayer(next.has(layerId) ? layerId : [...next][0]);
      return;
    } else {
      setSelectedLayerIds(new Set([layerId]));
      selectionAnchorRef.current = layerId;
    }
    activateLayer(layerId);
  };

  const handleGroupSelection = (event: SelectionModifierEvent, groupId: string) => {
    clearLayerSelection();
    if (event.shiftKey && groupSelectionAnchorRef.current) {
      const anchorIndex = visibleGroups.findIndex(
        (group) => group.id === groupSelectionAnchorRef.current,
      );
      const groupIndex = visibleGroups.findIndex((group) => group.id === groupId);
      if (anchorIndex >= 0 && groupIndex >= 0) {
        const start = Math.min(anchorIndex, groupIndex);
        const end = Math.max(anchorIndex, groupIndex);
        setSelectedGroupIds(new Set(visibleGroups.slice(start, end + 1).map((group) => group.id)));
        return;
      }
    }
    if (event.ctrlKey || event.metaKey) {
      const next = new Set(selectedGroupIds);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      setSelectedGroupIds(next);
      if (next.size === 0) {
        groupSelectionAnchorRef.current = null;
        restoreActiveLayerSelection();
      } else {
        groupSelectionAnchorRef.current = groupId;
      }
      return;
    }
    setSelectedGroupIds(new Set([groupId]));
    groupSelectionAnchorRef.current = groupId;
  };

  // Make one layer the whole selection and the range anchor.
  const selectOnlyLayer = (layerId: string) => {
    resetGroupSelection();
    setSelectedLayerIds(new Set([layerId]));
    selectionAnchorRef.current = layerId;
    activateLayer(layerId);
  };

  return {
    selectedLayerIds,
    selectedMoveIds,
    handleLayerSelection,
    selectOnlyLayer,
    selectedGroupIds,
    handleGroupSelection,
    clearGroupSelection,
  };
}
