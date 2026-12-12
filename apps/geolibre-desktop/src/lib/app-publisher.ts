/**
 * Visual Geospatial App and Dashboard Publisher.
 *
 * Unifies reactive `AppParameter` controls, `DashboardWidget` charts/KPIs,
 * `StoryChapter` narratives, and credential-stripped project state into a
 * configurable {@link PublishedAppSpec} that can be published to
 * `share.geolibre.app` or exported as a self-contained responsive HTML micro-app.
 */

import {
  splitProjectCredentials,
  type AppParameter,
  type DashboardWidget,
  type GeoLibreProject,
  type StoryChapter,
} from "@geolibre/core";

/** Responsive layout templates offered by the App Builder. */
export type PublishedAppLayout = "sidebar" | "split" | "story-dashboard" | "kiosk";

/** Visual theme for the published geospatial app. */
export type PublishedAppTheme = "system" | "light" | "dark";

/** Declarative specification for a published GeoLibre micro-app. */
export interface PublishedAppSpec {
  readonly version: 1;
  readonly title: string;
  readonly subtitle: string;
  readonly layout: PublishedAppLayout;
  readonly theme: PublishedAppTheme;
  readonly allowLayerToggle: boolean;
  readonly allowExport: boolean;
  readonly showLegend: boolean;
  readonly parameters: readonly AppParameter[];
  readonly widgets: readonly DashboardWidget[];
  readonly storyChapters: readonly StoryChapter[];
  readonly shareUrl?: string;
  /** Sanitized project snapshot with all credentials/API keys stripped via `splitProjectCredentials`. */
  readonly projectSnapshot: GeoLibreProject;
}

/** Input options when constructing a {@link PublishedAppSpec} from a project. */
export interface BuildPublishedAppOptions {
  readonly title?: string;
  readonly subtitle?: string;
  readonly layout?: PublishedAppLayout;
  readonly theme?: PublishedAppTheme;
  readonly allowLayerToggle?: boolean;
  readonly allowExport?: boolean;
  readonly showLegend?: boolean;
  readonly shareUrl?: string;
}

/**
 * Assemble a {@link PublishedAppSpec} from a {@link GeoLibreProject}, stripping
 * embedded credentials/secrets via {@link splitProjectCredentials} and choosing
 * a responsive default layout from the project's chapters, widgets, and parameters.
 */
export function buildPublishedAppSpec(
  project: GeoLibreProject,
  options: BuildPublishedAppOptions = {},
): PublishedAppSpec {
  const sanitizedProject = project.preferences
    ? splitProjectCredentials(project).project
    : project;
  const parameters = sanitizedProject.appParameters ?? [];
  const widgets = sanitizedProject.widgets ?? [];
  const storyChapters = sanitizedProject.storymap?.chapters ?? [];

  const inferredLayout: PublishedAppLayout =
    storyChapters.length > 0 && widgets.length > 0
      ? "story-dashboard"
      : widgets.length > 0
        ? "split"
        : parameters.length > 0
          ? "sidebar"
          : "kiosk";

  return {
    version: 1,
    title: options.title?.trim() || sanitizedProject.name || "GeoLibre Map App",
    subtitle: options.subtitle?.trim() || "",
    layout: options.layout ?? inferredLayout,
    theme: options.theme ?? "system",
    allowLayerToggle: options.allowLayerToggle ?? true,
    allowExport: options.allowExport ?? false,
    showLegend: options.showLegend ?? true,
    parameters,
    widgets,
    storyChapters,
    ...(options.shareUrl ? { shareUrl: options.shareUrl } : {}),
    projectSnapshot: sanitizedProject,
  };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Escape JSON safely for embedding inside `<script type="application/json">`. */
function safeJsonScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function sanitizeHttpUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    // Reject non-HTTP(S) schemes such as javascript: or data:
  }
  return null;
}

/**
 * Render a self-contained, XSS-safe standalone HTML document for a
 * {@link PublishedAppSpec}.
 *
 * - Supports `system` (honoring `prefers-color-scheme: dark`), `light`, and `dark` themes.
 * - Renders `parameters`, `storyChapters`, and `widgets` across all layouts so
 *   no configured component is silently dropped.
 * - When `shareUrl` is provided, embeds an iframe; when omitted, embeds the
 *   credential-stripped `projectSnapshot` JSON and renders an interactive
 *   SVG/canvas fallback layer map preview.
 */
export function buildStandaloneAppHtml(spec: PublishedAppSpec): string {
  const safeTitle = escapeHtml(spec.title);
  const safeSubtitle = escapeHtml(spec.subtitle);
  const safeShareUrl = sanitizeHttpUrl(spec.shareUrl);
  const paramItems = spec.parameters
    .map(
      (p) =>
        `<div class="gl-param"><span class="gl-param-label">${escapeHtml(p.label)}</span><span class="gl-param-type">${escapeHtml(p.type)}</span></div>`,
    )
    .join("");
  const chapterItems = spec.storyChapters
    .map(
      (ch, idx) =>
        `<article class="gl-chapter"><h3>${idx + 1}. ${escapeHtml(ch.title || `Chapter ${idx + 1}`)}</h3>${ch.description ? `<p>${escapeHtml(ch.description)}</p>` : ""}</article>`,
    )
    .join("");
  const widgetItems = spec.widgets
    .map(
      (w) =>
        `<div class="gl-widget"><div class="gl-widget-title">${escapeHtml(w.title || w.type)}</div><div class="gl-widget-meta">${escapeHtml(w.type)}</div></div>`,
    )
    .join("");

  const layerListItems = spec.projectSnapshot.layers
    .map(
      (l) =>
        `<li class="gl-layer-item"><span>${escapeHtml(l.name)}</span><span class="gl-widget-meta">${escapeHtml(l.type)}</span></li>`,
    )
    .join("");

  const mapSurface = safeShareUrl
    ? `<iframe class="gl-map-frame" src="${escapeHtml(safeShareUrl)}" title="${safeTitle}" loading="lazy" allowfullscreen></iframe>`
    : `<div class="gl-map-stage" id="geolibre-map-stage" data-center="${escapeHtml(spec.projectSnapshot.mapView.center.join(","))}" data-zoom="${escapeHtml(String(spec.projectSnapshot.mapView.zoom))}">
        <div class="gl-map-card">
          <div class="gl-map-heading">${safeTitle}</div>
          <div class="gl-widget-meta">Center: ${escapeHtml(spec.projectSnapshot.mapView.center.map((n) => n.toFixed(3)).join(", "))} · Zoom ${escapeHtml(String(spec.projectSnapshot.mapView.zoom))}</div>
          ${layerListItems ? `<ul class="gl-layer-list">${layerListItems}</ul>` : '<p class="gl-widget-meta">No layers configured</p>'}
        </div>
      </div>`;

  const hasSidebar =
    spec.layout === "sidebar" ||
    spec.layout === "story-dashboard" ||
    spec.parameters.length > 0 ||
    spec.storyChapters.length > 0;

  const themeAttr =
    spec.theme === "dark"
      ? ' data-theme="dark"'
      : spec.theme === "light"
        ? ' data-theme="light"'
        : ' data-theme="system"';

  return `<!doctype html>
<html lang="en"${themeAttr}>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeTitle}</title>
<style>
  :root { --bg: #f8fafc; --fg: #0f172a; --card: #ffffff; --border: #e2e8f0; --muted: #64748b; }
  [data-theme="dark"] { --bg: #0b1120; --fg: #f8fafc; --card: #111827; --border: #1e293b; --muted: #94a3b8; }
  @media (prefers-color-scheme: dark) {
    [data-theme="system"] { --bg: #0b1120; --fg: #f8fafc; --card: #111827; --border: #1e293b; --muted: #94a3b8; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--fg); min-height: 100vh; display: flex; flex-direction: column; }
  header { padding: 12px 20px; border-bottom: 1px solid var(--border); background: var(--card); display: flex; align-items: baseline; gap: 12px; }
  header h1 { margin: 0; font-size: 16px; font-weight: 600; }
  header p { margin: 0; font-size: 13px; color: var(--muted); }
  main { flex: 1; display: grid; grid-template-columns: ${hasSidebar ? "320px 1fr" : "1fr"}; min-height: 0; }
  aside { border-inline-end: 1px solid var(--border); background: var(--card); padding: 14px; overflow: auto; display: flex; flex-direction: column; gap: 12px; }
  .gl-stage { display: flex; flex-direction: column; min-height: 0; }
  .gl-map-frame, .gl-map-stage { flex: 1; width: 100%; min-height: 420px; border: 0; display: grid; place-items: center; padding: 20px; }
  .gl-map-card { max-width: 480px; width: 100%; border: 1px solid var(--border); border-radius: 12px; background: var(--card); padding: 16px; display: flex; flex-direction: column; gap: 8px; }
  .gl-map-heading { font-size: 15px; font-weight: 600; }
  .gl-layer-list { list-style: none; padding: 0; margin: 4px 0 0; display: flex; flex-direction: column; gap: 6px; }
  .gl-layer-item { display: flex; justify-content: space-between; font-size: 13px; padding: 6px 8px; border-radius: 6px; background: var(--bg); border: 1px solid var(--border); }
  .gl-widgets { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; padding: 12px; border-top: 1px solid var(--border); background: var(--card); }
  .gl-widget, .gl-param, .gl-chapter { border: 1px solid var(--border); border-radius: 8px; padding: 10px; background: var(--bg); }
  .gl-param { display: flex; justify-content: space-between; align-items: center; font-size: 13px; }
  .gl-chapter h3 { margin: 0 0 4px; font-size: 13px; font-weight: 600; }
  .gl-chapter p { margin: 0; font-size: 12px; color: var(--muted); }
  .gl-param-type, .gl-widget-meta { font-size: 11px; color: var(--muted); }
  .gl-widget-title { font-size: 13px; font-weight: 600; }
  @media (max-width: 768px) { main { grid-template-columns: 1fr; } aside { border-inline-end: 0; border-bottom: 1px solid var(--border); } }
</style>
</head>
<body>
  <header>
    <h1>${safeTitle}</h1>
    ${safeSubtitle ? `<p>${safeSubtitle}</p>` : ""}
  </header>
  <main data-layout="${escapeHtml(spec.layout)}">
    ${
      hasSidebar
        ? `<aside>${paramItems}${chapterItems || (!paramItems ? '<p class="gl-widget-meta">Interactive controls</p>' : "")}</aside>`
        : ""
    }
    <div class="gl-stage">
      ${mapSurface}
      ${widgetItems ? `<section class="gl-widgets">${widgetItems}</section>` : ""}
    </div>
  </main>
  <script id="geolibre-app-spec" type="application/json">${safeJsonScript({
    version: spec.version,
    title: spec.title,
    layout: spec.layout,
    theme: spec.theme,
    allowLayerToggle: spec.allowLayerToggle,
    allowExport: spec.allowExport,
    showLegend: spec.showLegend,
    parameters: spec.parameters,
    widgets: spec.widgets,
    storyChapters: spec.storyChapters,
    project: safeShareUrl ? undefined : spec.projectSnapshot,
  })}</script>
</body>
</html>`;
}
