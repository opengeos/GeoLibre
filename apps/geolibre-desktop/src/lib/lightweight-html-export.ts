// "Export as lightweight HTML": a standalone page that draws the project with
// MapLibre GL JS directly, instead of loading the whole GeoLibre app in an
// iframe as "Export as HTML" does (#3813). Vector layers are drawn with the
// layers the Mapbox style export builds from the live map's paint builders;
// sources, rasters, popups and labels come from the story map export.

import type { FeatureCollection } from "geojson";
import { buildMapboxStyle } from "@geolibre/map/style-export";
import {
  applyGroupEffects,
  documentLocale,
  excludeHiddenFieldsFromProject,
  materializeLayerGeoJson,
  normalizeProjectInteraction,
  redactCredentials,
  styleValue,
  type GeoLibreLayer,
  type GeoLibreProject,
  type LayerGroup,
  type MapProjection,
} from "@geolibre/core";
import type { AutoLegendEntry } from "./auto-legend";
import { NO_EXTERNAL_CDN } from "./build-flags";
import type { LayerSwatchShape } from "./layer-swatch";
import {
  BLANK_EXPORT_STYLE,
  buildInlineLayer,
  buildLayerPopups,
  COG_PROTOCOL_SRI,
  escapeHtml,
  EXPORT_LABEL_RUNTIME,
  EXPORT_POPUP_CSS,
  EXPORT_POPUP_RUNTIME,
  jsonForScript,
  markerImageId,
  opacityProperties,
  seedOpacity,
  STORY_LABEL_GLYPHS_URL,
  withoutExcludedFields,
  type ExportFeaturePopup,
  type StoryMarkerImage,
} from "./storymap-export";

/** Suffix of a layer's label layer id in the exported page. */
const LABEL_LAYER_SUFFIX = "::label";

/** One class row of the exported legend. */
export interface LightweightLegendRow {
  label: string;
  color: string;
  shape: LayerSwatchShape;
  /** Circle radius or line width in px, for proportional-size rows. */
  size?: number;
}

/** One entry (a layer or a custom section) of the exported legend. */
export interface LightweightLegendEntry {
  name: string;
  shape: LayerSwatchShape;
  /** Single-symbol swatch next to the name, or null when rows describe it. */
  color: string | null;
  /** Caption above the rows (the classified field), when there is one. */
  caption?: string;
  rows: LightweightLegendRow[];
  gradient: { colors: string[]; min: string; max: string } | null;
  opacity: number;
}

export interface LightweightHtmlExportOptions {
  /** The project to export, with its vector data embedded. */
  project: GeoLibreProject;
  /** Page title. */
  title: string;
  /** Marker sprites baked by the caller, keyed by layer id (see the story map export). */
  markerImages?: Record<string, StoryMarkerImage>;
  /**
   * The app's legend (from `buildAutoLegend` over the group-folded layers).
   * The page keeps only the entries of the layers it draws, so a layer it
   * leaves out never shows in its legend.
   */
  legend?: { title: string; entries: AutoLegendEntry[]; low: string; high: string };
  /** The page's `lang` attribute (the app's interface language). */
  lang?: string;
}

export interface LightweightHtmlExportResult {
  html: string;
  /** Names of visible layers the page cannot draw (and so leaves out). */
  skippedLayers: string[];
  /** Names of clustered point layers the page draws as individual points. */
  unclusteredLayers: string[];
}

/**
 * The layers the lightweight export tries to draw: the visible ones, bottom to
 * top, with their groups' visibility and opacity folded in as the map does.
 */
export function lightweightExportCandidates(
  layers: GeoLibreLayer[],
  groups: LayerGroup[] = [],
): GeoLibreLayer[] {
  return applyGroupEffects(layers, groups).filter((layer) => layer.visible);
}

function isFeatureCollection(value: unknown): value is FeatureCollection {
  return (
    !!value &&
    typeof value === "object" &&
    (value as { type?: unknown }).type === "FeatureCollection" &&
    Array.isArray((value as { features?: unknown }).features)
  );
}

/**
 * Give each GeoJSON layer of a project snapshot the features the page draws.
 *
 * A project snapshot is prepared as a save is, which leaves out features the
 * reopened project reloads from their source: an Add Vector Layer layer keeps
 * them only in `metadata.embeddedGeoJSON`, and an unedited WFS layer only its
 * request URL. The page cannot reload either, so it reads the embedded copy,
 * or the features the live map holds for the same layer. Field exclusion and
 * credential redaction still apply afterwards, in `buildLightweightHtml`.
 *
 * @param project The project snapshot.
 * @param liveLayers The store layers the snapshot was built from.
 * @returns The project, with features restored to the layers that lost them.
 */
export function withExportFeatures(
  project: GeoLibreProject,
  liveLayers: readonly GeoLibreLayer[],
): GeoLibreProject {
  const live = new Map(liveLayers.map((layer) => [layer.id, layer]));
  let changed = false;
  const layers = project.layers.map((layer) => {
    // Cached: the page build converts the same GeoArrow batch again.
    if (layer.type !== "geojson" || materializeLayerGeoJson(layer, { cache: true })) return layer;
    const embedded = layer.metadata?.embeddedGeoJSON;
    const geojson = isFeatureCollection(embedded)
      ? embedded
      : materializeLayerGeoJson(live.get(layer.id));
    if (!geojson) return layer;
    changed = true;
    return { ...layer, geojson };
  });
  return changed ? { ...project, layers } : project;
}

/**
 * The project with an Identify target a scripting caller passed, for the
 * page's click popups.
 *
 * The app keeps a scripted Identify target (`setIdentify`) as session state,
 * which a project snapshot does not carry, so Python's
 * `to_html(mode="maplibre")` sends the target it set along with the command.
 *
 * @param project The project snapshot.
 * @param identify A layer id, a list of layer ids, `"all"` or `null` (off).
 *   `undefined` or an invalid value keeps the project's own target.
 * @returns The project, with its `interaction.identify` replaced when given.
 */
export function withIdentifyTarget(project: GeoLibreProject, identify: unknown): GeoLibreProject {
  const target = normalizeProjectInteraction({ identify })?.identify;
  return target === undefined
    ? project
    : { ...project, interaction: { ...project.interaction, identify: target } };
}

/**
 * The legend the exported page shows, reduced from the app's auto legend to
 * what the page draws: visible entries and rows, for layers in the export
 * (and standalone custom sections), without the geometry generator's shapes.
 *
 * @param entries The app's legend, from `buildAutoLegend`.
 * @param layerIds Ids of the layers the export draws.
 * @param labels Text for an open-ended gradient end.
 */
export function lightweightLegendEntries(
  entries: AutoLegendEntry[],
  layerIds: ReadonlySet<string>,
  labels: { low: string; high: string },
): LightweightLegendEntry[] {
  return entries
    .filter((entry) => !entry.hidden && (entry.standalone || layerIds.has(entry.id)))
    .map((entry) => {
      const drawn = entry.rows.filter((row) => !row.generated);
      return {
        name: entry.name,
        shape: entry.shape,
        color: drawn.length === 0 && !entry.gradient ? (entry.headerSwatch?.color ?? null) : null,
        ...(entry.fieldLabel ? { caption: entry.fieldLabel } : {}),
        rows: drawn
          .filter((row) => !row.hidden)
          .map((row) => ({
            label: row.label,
            color: row.color,
            shape: row.shape,
            ...(row.size !== undefined ? { size: row.size } : {}),
          })),
        gradient: entry.gradient
          ? {
              colors: entry.gradient.colors,
              min: entry.gradient.minLabel ?? labels.low,
              max: entry.gradient.maxLabel ?? labels.high,
            }
          : null,
        opacity: entry.opacity,
      };
    });
}

/**
 * Build a standalone HTML page that draws the project with MapLibre GL JS.
 *
 * Vector layers keep the app's symbology (the same paint builders the live map
 * uses), labels, popups and tooltips; raster tile and remote COG layers load
 * from their URLs. Layers the page cannot draw on its own (PMTiles, MBTiles,
 * deck.gl and plugin layers, local rasters) are left out and named in
 * `skippedLayers`, so the caller can tell the user to keep "Export as HTML"
 * for those maps.
 *
 * @param options The project and page settings.
 * @returns The page and the layers it leaves out.
 */
export function buildLightweightHtml(
  options: LightweightHtmlExportOptions,
): LightweightHtmlExportResult {
  // The page loads maplibre-gl from a CDN, like the story map export.
  if (NO_EXTERNAL_CDN) {
    throw new Error(
      "Lightweight HTML export is unavailable in this build (external CDN resources are disabled).",
    );
  }
  // The page is egress like Share and Export as HTML: drop the fields the
  // author marked "excluded" and redact credentials first.
  const project = redactCredentials(excludeHiddenFieldsFromProject(options.project));
  const markerImages = options.markerImages ?? {};
  const view = project.mapView;
  const popupContext = { zoom: view.zoom, locale: documentLocale() };

  const skippedLayers: string[] = [];
  const unclusteredLayers: string[] = [];
  const popups: Record<string, ExportFeaturePopup[]> = {};
  // A layer drawn as several MapLibre layers (a polygon's fill and outline)
  // keeps its popups under its own id; the others point to it.
  const popupLayers: Record<string, string> = {};
  const usedMarkerImages: Record<string, { url: string; pixelRatio: number }> = {};
  const layerScript: string[] = [];
  let usesCog = false;

  // Store order is bottom to top, and each addLayer goes on top of the last.
  const drawnLayerIds = new Set<string>();
  for (const candidate of lightweightExportCandidates(project.layers, project.layerGroups ?? [])) {
    const layer = withoutExcludedFields(candidate);
    const built = buildInlineLayer(layer, markerImages[layer.id]);
    if (!built) {
      skippedLayers.push(layer.name);
      continue;
    }
    drawnLayerIds.add(layer.id);
    const layerPopups = buildLayerPopups(
      withPagePopup(layer, project.interaction?.identify),
      popupContext,
    );
    if (layerPopups) {
      popups[layer.id] = layerPopups;
      // Popups look features up by index, so let MapLibre number them.
      built.source.generateId = true;
    }
    if (typeof built.source.url === "string" && built.source.url.startsWith("cog://")) {
      usesCog = true;
    }
    const image = markerImages[layer.id];
    if (built.layerSpec.type === "symbol" && image) {
      usedMarkerImages[markerImageId(layer.id)] = {
        url: image.dataUrl,
        pixelRatio: image.pixelRatio,
      };
    }
    const opacity = { layerOpacity: layer.opacity };
    const sourceId = `${layer.id}-source`;
    layerScript.push(
      `            map.addSource(${jsonForScript(sourceId)}, ${jsonForScript(built.source)});`,
    );
    const rendered = renderLayers(layer, built, image);
    if (rendered.unclustered) unclusteredLayers.push(layer.name);
    rendered.specs.forEach((renderSpec, index) => {
      // The first keeps the layer's id, so popups and tests can find it.
      const id = index === 0 ? layer.id : `${layer.id}::${renderSpec.type as string}`;
      if (index > 0 && layerPopups) popupLayers[id] = layer.id;
      const spec = { ...renderSpec, id, source: sourceId };
      layerScript.push(
        // Below the basemap layer the app draws it under, when the style has it.
        `            addProjectLayer(${jsonForScript(spec)}, ${jsonForScript(layer.beforeId ?? null)});`,
      );
    });
    if (built.labelSpec) {
      const labelSpec = {
        ...built.labelSpec,
        id: `${layer.id}${LABEL_LAYER_SUFFIX}`,
        source: sourceId,
        paint: seedOpacity(
          built.labelSpec.paint as Record<string, unknown>,
          ["text-opacity"],
          opacity,
        ),
      };
      layerScript.push(`            addLabelLayer(${jsonForScript(labelSpec)});`);
    }
  }

  const projection: MapProjection = project.preferences?.map?.projection ?? "globe";
  const config = {
    // A hidden basemap, or none (a Basemaps-plugin raster layer is drawn as a
    // layer above), falls back to a blank style so MapLibre still renders.
    style:
      project.basemapVisible !== false && project.basemapStyleUrl
        ? project.basemapStyleUrl
        : BLANK_EXPORT_STYLE,
    projection,
    view: {
      center: view.center,
      zoom: view.zoom,
      bearing: view.bearing,
      pitch: view.pitch,
    },
    labelGlyphs: STORY_LABEL_GLYPHS_URL,
    markerImages: usedMarkerImages,
    popups,
    popupLayers,
    legend: pageLegend(options.legend, drawnLayerIds),
  };

  return {
    html: renderPage(config, layerScript.join("\n"), {
      title: options.title,
      lang: options.lang,
      usesCog,
    }),
    skippedLayers,
    unclusteredLayers,
  };
}

/**
 * The MapLibre layers (without `id` and `source`) that draw a project layer on
 * the page, bottom to top.
 *
 * A vector layer gets the render layers the Mapbox style export builds from the
 * live map's paint builders: a polygon's fill and its outline line, lines, and
 * circles or a heatmap for points, each filtered to its geometry, the layer's
 * filters and zoom window. So a thick or dashed outline, an outline-only
 * boundary, a heatmap and a layer that mixes geometries look as they do in the
 * app. A baked marker sprite replaces the circles. Clustering needs a
 * clustered source, which would renumber the features the popups look up, so a
 * clustered layer is drawn as plain points and reported.
 *
 * A raster layer is drawn with its single raster layer.
 */
function renderLayers(
  layer: GeoLibreLayer,
  built: NonNullable<ReturnType<typeof buildInlineLayer>>,
  markerImage: StoryMarkerImage | undefined,
): { specs: Record<string, unknown>[]; unclustered: boolean } {
  const opacity = { layerOpacity: layer.opacity };
  const data = built.source.type === "geojson" ? (built.source.data as FeatureCollection) : null;
  if (layer.type !== "geojson" || !data) {
    return {
      specs: [
        {
          ...built.layerSpec,
          ...layerZoomRange(layer),
          paint: seedOpacity(
            built.layerSpec.paint as Record<string, unknown>,
            opacityProperties(built.layerSpec.type as string),
            opacity,
          ),
        },
      ],
      unclustered: false,
    };
  }
  // The paint builders take the layer opacity (group opacity folded in).
  const { style } = buildMapboxStyle({ ...layer, visible: true }, data);
  const specs: Record<string, unknown>[] = [];
  for (const styleLayer of style.layers as unknown as Record<string, unknown>[]) {
    const { id: _id, source: _source, layout, ...spec } = styleLayer;
    const { visibility: _visibility, ...restLayout } = (layout ?? {}) as Record<string, unknown>;
    // Labels are added on their own, with a font the basemap serves.
    if (spec.type === "symbol" && restLayout["text-field"] !== undefined) continue;
    if (spec.type === "circle" && built.layerSpec.type === "symbol" && markerImage) {
      specs.push({
        ...built.layerSpec,
        ...(spec.minzoom !== undefined ? { minzoom: spec.minzoom } : {}),
        ...(spec.maxzoom !== undefined ? { maxzoom: spec.maxzoom } : {}),
        ...(spec.filter !== undefined ? { filter: spec.filter } : {}),
        paint: seedOpacity(
          built.layerSpec.paint as Record<string, unknown>,
          opacityProperties("symbol"),
          opacity,
        ),
      });
      continue;
    }
    specs.push(Object.keys(restLayout).length > 0 ? { ...spec, layout: restLayout } : spec);
  }
  const unclustered =
    styleValue(layer.style, "pointRenderer") === "cluster" &&
    specs.length > 0 &&
    specs.every((spec) => spec.type === "circle" || spec.type === "symbol");
  return { specs, unclustered };
}

/**
 * The layer with the popup the page should give it. No popup config means the
 * app's default, a click popup with every field (the story map, by contrast,
 * shows popups only where the author set them up). A layer the project's
 * Identify target leaves out opens no click popup, as in the app; its hover
 * tooltip, a separate setting, stays.
 */
function withPagePopup(
  layer: GeoLibreLayer,
  identify: string | string[] | null | undefined,
): GeoLibreLayer {
  const identifiable =
    identify === undefined ||
    identify === "all" ||
    (Array.isArray(identify) ? identify.includes(layer.id) : identify === layer.id);
  const popup = layer.popup ?? {};
  return { ...layer, popup: identifiable ? popup : { ...popup, click: false } };
}

/** The page's legend: the entries of the drawn layers, or null when none is left. */
function pageLegend(
  legend: LightweightHtmlExportOptions["legend"],
  drawnLayerIds: ReadonlySet<string>,
): { title: string; entries: LightweightLegendEntry[] } | null {
  if (!legend) return null;
  const entries = lightweightLegendEntries(legend.entries, drawnLayerIds, legend);
  return entries.length > 0 ? { title: legend.title, entries } : null;
}

/**
 * A raster layer's zoom window (Style panel "Visible from/to zoom") as MapLibre
 * `minzoom`/`maxzoom`, left out when it spans the whole [0, 24] range. Vector
 * layers get theirs from the style export.
 */
function layerZoomRange(layer: GeoLibreLayer): { minzoom?: number; maxzoom?: number } {
  const clamp = (value: number, fallback: number) =>
    Number.isFinite(value) ? Math.min(24, Math.max(0, value)) : fallback;
  const min = clamp(styleValue(layer.style, "minZoom"), 0);
  const max = clamp(styleValue(layer.style, "maxZoom"), 24);
  const range: { minzoom?: number; maxzoom?: number } = {};
  if (Math.min(min, max) > 0) range.minzoom = Math.min(min, max);
  if (Math.max(min, max) < 24) range.maxzoom = Math.max(min, max);
  return range;
}

/** A BCP-47 tag for the page's `lang` attribute, or "en" when unusable. */
function pageLang(lang: string | undefined): string {
  return lang && /^[a-z]{2,3}(-[a-z0-9]{1,8})*$/i.test(lang) ? lang : "en";
}

function renderPage(
  config: Record<string, unknown>,
  layerScript: string,
  page: { title: string; lang?: string; usesCog: boolean },
): string {
  // Only a page with a COG layer pulls in the COG protocol (it is ~0.6 MB).
  const cogScript = page.usesCog
    ? `
    <script src='https://unpkg.com/@geomatico/maplibre-cog-protocol@0.10.0/dist/index.js' integrity='${COG_PROTOCOL_SRI}' crossorigin='anonymous'></script>`
    : "";
  return `<!DOCTYPE html>
<html lang="${pageLang(page.lang)}">

<head>
    <meta charset='utf-8' />
    <title>${escapeHtml(page.title || "Map")}</title>
    <meta name='viewport' content='width=device-width, initial-scale=1' />
    <meta name='generator' content='GeoLibre' />
    <!-- SRI hashes are pinned to the versions above; update both together. -->
    <script src='https://unpkg.com/maplibre-gl@5.24.0/dist/maplibre-gl.js' integrity='sha384-5+cfbwT0iiub6VsQAdn6yz16nr6sDiQoHx6tm4O8OVYXHYOxcffFmCJBL0dgdvGp' crossorigin='anonymous'></script>
    <link href='https://unpkg.com/maplibre-gl@5.24.0/dist/maplibre-gl.css' rel='stylesheet' integrity='sha384-uTttxo/aOKbdE5RlD/SPzSDoDmNvGlUYPjONi2MN/b7c9HPSvW07OIuyP7uL6jxK' crossorigin='anonymous' />${cogScript}
    <style>
        html, body { margin: 0; padding: 0; height: 100%; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }
        #map { position: absolute; inset: 0; }
${EXPORT_POPUP_CSS}        .gl-legend { position: absolute; left: 10px; bottom: 30px; z-index: 2; max-width: min(280px, calc(100vw - 20px)); max-height: calc(100% - 60px); overflow-y: auto; background: rgba(255,255,255,0.95); color: #222; border-radius: 6px; box-shadow: 0 2px 10px rgba(0,0,0,0.2); font-size: 12px; line-height: 1.35; }
        .gl-legend summary { cursor: pointer; padding: 8px 10px; font-weight: 600; font-size: 13px; }
        .gl-legend-body { padding: 0 10px 8px; }
        .gl-legend-entry { margin-top: 6px; }
        .gl-legend-name, .gl-legend-row { display: flex; align-items: center; gap: 6px; }
        .gl-legend-name { font-weight: 600; }
        .gl-legend-caption { color: #666; margin: 2px 0; }
        .gl-legend-row { padding: 1px 0 1px 4px; }
        .gl-swatch { flex: 0 0 auto; display: inline-block; width: 14px; height: 14px; border-radius: 2px; }
        .gl-swatch.circle { border-radius: 50%; }
        .gl-swatch.line { height: 3px; border-radius: 1px; }
        .gl-gradient { height: 10px; border-radius: 2px; margin-top: 4px; }
        .gl-gradient-ends { display: flex; justify-content: space-between; color: #666; }
    </style>
</head>

<body>
    <div id="map"></div>

    <script>
        var config = ${jsonForScript(config, 4)};
    </script>
    <script>
${EXPORT_LABEL_RUNTIME}
        // Layers keep the app's order: each goes on top of the last, or just
        // below its beforeId basemap layer (e.g. under the place labels).
        function addProjectLayer(spec, beforeId) {
            map.addLayer(spec, beforeId && map.getLayer(beforeId) ? beforeId : undefined);
        }
        // Legend: built with DOM nodes and textContent, never innerHTML, so
        // layer and class names are shown as text.
        function swatch(shape, color, opacity, size) {
            var el = document.createElement('span');
            el.className = 'gl-swatch ' + (shape || 'square');
            el.style.background = color;
            el.style.opacity = opacity;
            if (shape === 'circle' && size) { el.style.width = el.style.height = Math.min(28, Math.max(4, size * 2)) + 'px'; }
            if (shape === 'line' && size) { el.style.height = Math.min(10, Math.max(1, size)) + 'px'; }
            return el;
        }
        function buildLegend(legend) {
            var root = document.createElement('details');
            root.className = 'gl-legend';
            // Open on wide screens; a phone starts with the map uncovered.
            if (window.matchMedia('(min-width: 600px)').matches) root.open = true;
            var summary = document.createElement('summary');
            summary.textContent = legend.title;
            root.appendChild(summary);
            var body = document.createElement('div');
            body.className = 'gl-legend-body';
            legend.entries.forEach(function (entry) {
                var block = document.createElement('div');
                block.className = 'gl-legend-entry';
                var name = document.createElement('div');
                name.className = 'gl-legend-name';
                if (entry.color) name.appendChild(swatch(entry.shape, entry.color, entry.opacity));
                name.appendChild(document.createTextNode(entry.name));
                block.appendChild(name);
                if (entry.caption) {
                    var caption = document.createElement('div');
                    caption.className = 'gl-legend-caption';
                    caption.textContent = entry.caption;
                    block.appendChild(caption);
                }
                entry.rows.forEach(function (row) {
                    var line = document.createElement('div');
                    line.className = 'gl-legend-row';
                    line.appendChild(swatch(row.shape, row.color, entry.opacity, row.size));
                    line.appendChild(document.createTextNode(row.label));
                    block.appendChild(line);
                });
                if (entry.gradient) {
                    var bar = document.createElement('div');
                    bar.className = 'gl-gradient';
                    bar.style.background = 'linear-gradient(to right, ' + entry.gradient.colors.join(', ') + ')';
                    bar.style.opacity = entry.opacity;
                    block.appendChild(bar);
                    var ends = document.createElement('div');
                    ends.className = 'gl-gradient-ends';
                    var min = document.createElement('span'); min.textContent = entry.gradient.min;
                    var max = document.createElement('span'); max.textContent = entry.gradient.max;
                    ends.appendChild(min); ends.appendChild(max);
                    block.appendChild(ends);
                }
                body.appendChild(block);
            });
            root.appendChild(body);
            document.body.appendChild(root);
        }

        // Shape right-to-left scripts in basemap labels; loaded only when needed.
        if (maplibregl.getRTLTextPluginStatus?.() === 'unavailable') {
            maplibregl.setRTLTextPlugin('https://unpkg.com/@mapbox/mapbox-gl-rtl-text@0.4.0/dist/mapbox-gl-rtl-text.js', true).catch(function (e) { console.error('[GeoLibre] RTL plugin failed', e); });
        }
        // Read Cloud Optimized GeoTIFF layers straight from their URL.
        if (typeof MaplibreCOGProtocol !== 'undefined') {
            maplibregl.addProtocol('cog', MaplibreCOGProtocol.cogProtocol);
        }

        var map = new maplibregl.Map({
            container: 'map',
            style: config.style,
            center: config.view.center,
            zoom: config.view.zoom,
            bearing: config.view.bearing,
            pitch: config.view.pitch
        });
        map.addControl(new maplibregl.NavigationControl(), 'top-right');
        map.addControl(new maplibregl.ScaleControl(), 'bottom-right');
${EXPORT_POPUP_RUNTIME}
        map.once('load', function () {
            try {
                map.setProjection({ type: config.projection || 'globe' });
            } catch (e) {
                console.error('[GeoLibre] projection failed', e);
            }
            Object.keys(config.markerImages || {}).forEach(function (id) {
                var entry = config.markerImages[id];
                var img = new Image();
                img.onload = function () {
                    if (!map.hasImage(id)) map.addImage(id, img, { pixelRatio: entry.pixelRatio });
                };
                img.src = entry.url;
            });
${layerScript}
            setupPopups();
        });
        if (config.legend) buildLegend(config.legend);
    </script>
</body>

</html>
`;
}
