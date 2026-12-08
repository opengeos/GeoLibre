// The app side of "Export as lightweight HTML": the legend and marker sprites
// the page needs, from the app's own legend and a canvas. Shared by the Project
// menu and the scripting API (Python's `Map.to_html(mode="maplibre")`), so both
// export the same page.

import {
  applyGroupEffects,
  DEFAULT_LEGEND_CONFIG,
  useAppStore,
  type GeoLibreLayer,
  type GeoLibreProject,
} from "@geolibre/core";
import { colormapColors } from "@geolibre/plugins/colormap-colors";
import i18n from "../i18n";
import { buildAutoLegend } from "./auto-legend";
import {
  buildLightweightHtml,
  lightweightExportCandidates,
  withExportFeatures,
  type LightweightHtmlExportResult,
} from "./lightweight-html-export";
import { bakeStoryMarkerImages } from "./storymap-marker-images";

/**
 * Build the lightweight HTML page for a project, with the app's legend (in the
 * interface language) and baked marker sprites.
 *
 * @param snapshot The project to export, with its vector data embedded.
 * @param title The page title.
 * @param liveLayers The store layers the snapshot was built from, for the
 *   features a save leaves out (see {@link withExportFeatures}).
 * @returns The page and the names of the layers it leaves out.
 */
export async function buildProjectLightweightHtml(
  snapshot: GeoLibreProject,
  title: string,
  liveLayers: readonly GeoLibreLayer[] = useAppStore.getState().layers,
): Promise<LightweightHtmlExportResult> {
  const project = withExportFeatures(snapshot, liveLayers);
  const groups = project.layerGroups ?? [];
  // The legend reads the group-folded layers, so its opacities match the page;
  // the export keeps only the entries of the layers it draws.
  const legend = buildAutoLegend(
    applyGroupEffects(project.layers, groups),
    project.legend ?? DEFAULT_LEGEND_CONFIG,
    { locale: i18n.language, resolveColormapColors: colormapColors },
  );
  return buildLightweightHtml({
    project,
    title,
    lang: i18n.language,
    // Marker sprites need a canvas, so they are baked here, as the story map
    // export does.
    markerImages: await bakeStoryMarkerImages(lightweightExportCandidates(project.layers, groups)),
    legend: {
      title: project.legend?.title || DEFAULT_LEGEND_CONFIG.title,
      entries: legend,
      low: i18n.t("legendPanel.low"),
      high: i18n.t("legendPanel.high"),
    },
  });
}
