import { isStyleLibraryTargetLayer, useAppStore } from "@geolibre/core";
import type { GeoLibreImportLayerStyleResult } from "@geolibre/plugins";

type StyleReader = typeof import("@geolibre/map/style-import");

let importStyleText: StyleReader["importStyleText"] | null = null;

/**
 * Loads the style readers `importLayerStyle` needs, which only an external
 * plugin uses. A failure is left for that call to report: the plugin may never
 * import a style, so it is no reason to refuse the plugin.
 */
export async function loadPluginStyleReader(): Promise<void> {
  try {
    importStyleText ??= (await import("@geolibre/map/style-import")).importStyleText;
  } catch (error) {
    console.error("Failed to load the layer style readers", error);
  }
}

/**
 * The layer-style half of the external plugin API: dress a layer with a style
 * written elsewhere (an OGC SLD, a QGIS QML, a Mapbox GL style), the way the
 * Layers panel's "Import style" does.
 *
 * Extracted from `usePlugins.ts` for the same reason as
 * `plugin-layer-queries.ts` and `plugin-layer-groups.ts`: that module imports
 * the entire built-in plugin registry, so a unit test reaching this through
 * `createAppAPI` would have to stub `maplibre-gl`, `window`, and
 * `localStorage`. This needs only the store and the pure style readers of
 * `@geolibre/map/style-import`, once {@link loadPluginStyleReader} has loaded them.
 */
export function createPluginLayerStyleActions() {
  return {
    importLayerStyle: (layerId: string, text: string): GeoLibreImportLayerStyleResult => {
      const layer = useAppStore.getState().layers.find((item) => item.id === layerId);
      if (!layer) throw new Error(`No layer with id "${layerId}"`);
      // The same gate as every other style-import entry point (Layers panel,
      // Style Manager, Style panel): a raster or tile layer would take the
      // vector fields into its saved style without drawing them.
      if (!isStyleLibraryTargetLayer(layer.type)) {
        return { ok: false, reason: "unsupported-layer", warnings: [] };
      }
      if (!importStyleText) throw new Error("The layer style readers could not be loaded");
      const imported = importStyleText(text);
      if (!imported.ok) return { ok: false, reason: imported.reason, warnings: imported.warnings };
      // Merged onto the layer's current style, as the Layers panel import does,
      // so fields the style does not describe keep their values.
      useAppStore.getState().updateLayer(layerId, { style: imported.apply(layer.style) });
      return { ok: true, warnings: imported.warnings };
    },
  };
}
