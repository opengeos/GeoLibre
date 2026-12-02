/**
 * Lightweight store driving the floating smart-drop summary card and its
 * direct-on-canvas styling handles after a user drops a file or URL.
 */

import { create } from "zustand";
import type { LayerStyle } from "@geolibre/core";
import type { SmartCartographyPlan } from "./smart-auto-cartography";

export interface SmartDropCardEntry {
  plan: SmartCartographyPlan;
  /** Snapshot of the layer's pre-auto-cartography style for one-click reset. */
  previousStyle: Partial<LayerStyle>;
}

interface SmartDropCardState {
  activeCard: SmartDropCardEntry | null;
  showCard: (plan: SmartCartographyPlan, previousStyle: Partial<LayerStyle>) => void;
  dismissCard: () => void;
}

export const useSmartDropCardStore = create<SmartDropCardState>((set) => ({
  activeCard: null,
  showCard: (plan, previousStyle) => set({ activeCard: { plan, previousStyle } }),
  dismissCard: () => set({ activeCard: null }),
}));
