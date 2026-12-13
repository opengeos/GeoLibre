/**
 * Visual Geospatial App and Dashboard Publisher.
 *
 * Unifies reactive `AppParameter` controls, `DashboardWidget` charts/KPIs,
 * `StoryChapter` narratives, and credential-stripped project state into a
 * configurable {@link PublishedAppSpec} that can be published to
 * `share.geolibre.app` or exported as a self-contained responsive HTML micro-app.
 */

import {
  redactProjectCredentials,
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
  /** Sanitized project snapshot with all credentials/API keys removed via `redactProjectCredentials`. */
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
 * all embedded credentials/secrets for external egress via
 * {@link redactProjectCredentials} and choosing a responsive default layout.
 */
export function buildPublishedAppSpec(
  project: GeoLibreProject,
  options: BuildPublishedAppOptions = {},
): PublishedAppSpec {
  const sanitizedProject = redactProjectCredentials(project).project;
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
    if (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      !parsed.username &&
      !parsed.password
    ) {
      return parsed.toString();
    }
  } catch {
    // Reject non-HTTP(S) schemes such as javascript: or data:
  }
  return null;
}

/**
 * Self-contained client-side interactive map runtime embedded when `shareUrl`
 * is omitted. Uses only DOM/SVG APIs (`createElementNS` + `textContent`) with
 * zero `innerHTML`, zero `eval`, and zero external CDN dependencies.
 */
const INTERACTIVE_VIEWER_RUNTIME_JS = `(function(){
  var specEl = document.getElementById("geolibre-app-spec");
  if (!specEl) return;
  var spec;
  try { spec = JSON.parse(specEl.textContent || "{}"); } catch (e) { return; }
  var project = spec.project;
  var svg = document.getElementById("geolibre-map-svg");
  if (!project || !svg) return;

  var SVG_NS = "http://www.w3.org/2000/svg";
  var layers = Array.isArray(project.layers) ? project.layers : [];
  var layerVisible = Object.create(null);
  for (var i = 0; i < layers.length; i++) {
    layerVisible[layers[i].id || ("layer-" + i)] = layers[i].visible !== false;
  }

  var safeColor = function(c, fallback) {
    if (typeof c === "string" && /^#[0-9a-fA-F]{3,8}$/.test(c.trim())) return c.trim();
    return fallback;
  };

  var mercX = function(lng) { return (Math.max(-180, Math.min(180, lng)) + 180) / 360; };
  var mercY = function(lat) {
    var clamped = Math.max(-85.0511, Math.min(85.0511, lat));
    var rad = clamped * Math.PI / 180;
    return (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2;
  };

  var viewState = {
    centerLng: (project.mapView && Array.isArray(project.mapView.center) && isFinite(project.mapView.center[0])) ? project.mapView.center[0] : 0,
    centerLat: (project.mapView && Array.isArray(project.mapView.center) && isFinite(project.mapView.center[1])) ? project.mapView.center[1] : 20,
    zoom: (project.mapView && isFinite(project.mapView.zoom)) ? project.mapView.zoom : 2,
    filterText: ""
  };

  var computeDataBounds = function() {
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    var visit = function(pos) {
      if (!Array.isArray(pos) || pos.length < 2) return;
      var lng = Number(pos[0]), lat = Number(pos[1]);
      if (!isFinite(lng) || !isFinite(lat)) return;
      var x = mercX(lng), y = mercY(lat);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    };
    var walk = function(geom) {
      if (!geom) return;
      var t = geom.type, c = geom.coordinates;
      if (t === "Point") visit(c);
      else if (t === "MultiPoint" || t === "LineString") (c || []).forEach(visit);
      else if (t === "MultiLineString" || t === "Polygon") (c || []).forEach(function(r){ (r || []).forEach(visit); });
      else if (t === "MultiPolygon") (c || []).forEach(function(p){ (p || []).forEach(function(r){ (r || []).forEach(visit); }); });
      else if (t === "GeometryCollection") (geom.geometries || []).forEach(walk);
    };
    layers.forEach(function(l) {
      var fc = l.geojson;
      if (fc && Array.isArray(fc.features)) fc.features.forEach(function(f){ walk(f && f.geometry); });
    });
    if (!isFinite(minX)) return null;
    return { minX: minX, maxX: maxX, minY: minY, maxY: maxY };
  };

  var initialBounds = computeDataBounds();
  var fitData = function() {
    if (!initialBounds) {
      viewState.centerLng = (project.mapView && project.mapView.center && project.mapView.center[0]) || 0;
      viewState.centerLat = (project.mapView && project.mapView.center && project.mapView.center[1]) || 20;
      viewState.zoom = (project.mapView && project.mapView.zoom) || 2;
      render();
      return;
    }
    var cx = (initialBounds.minX + initialBounds.maxX) / 2;
    var cy = (initialBounds.minY + initialBounds.maxY) / 2;
    viewState.centerLng = cx * 360 - 180;
    var n = Math.PI - 2 * Math.PI * cy;
    viewState.centerLat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
    var span = Math.max(initialBounds.maxX - initialBounds.minX, initialBounds.maxY - initialBounds.minY, 1e-4);
    viewState.zoom = Math.max(1, Math.min(16, Math.log2(0.75 / span)));
    render();
  };

  var popupEl = document.getElementById("geolibre-feature-popup");
  var statusEl = document.getElementById("geolibre-map-status");

  var showFeaturePopup = function(layerName, props) {
    if (!popupEl) return;
    while (popupEl.firstChild) popupEl.removeChild(popupEl.firstChild);
    var head = document.createElement("div");
    head.className = "gl-popup-head";
    var title = document.createElement("strong");
    title.textContent = layerName;
    var closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "gl-btn-icon";
    closeBtn.textContent = "x";
    closeBtn.setAttribute("aria-label", "Close popup");
    closeBtn.addEventListener("click", function(){ popupEl.hidden = true; });
    head.appendChild(title);
    head.appendChild(closeBtn);
    popupEl.appendChild(head);

    var table = document.createElement("dl");
    table.className = "gl-popup-props";
    var keys = props ? Object.keys(props) : [];
    if (keys.length === 0) {
      var empty = document.createElement("p");
      empty.className = "gl-widget-meta";
      empty.textContent = "No attributes";
      popupEl.appendChild(empty);
    } else {
      keys.slice(0, 14).forEach(function(k) {
        var dt = document.createElement("dt");
        dt.textContent = k;
        var dd = document.createElement("dd");
        var v = props[k];
        dd.textContent = (v === null || v === undefined) ? "" : (typeof v === "object" ? JSON.stringify(v) : String(v));
        table.appendChild(dt);
        table.appendChild(dd);
      });
      popupEl.appendChild(table);
    }
    popupEl.hidden = false;
  };

  var paramDefs = Array.isArray(spec.parameters) ? spec.parameters : [];
  var paramValues = Object.create(null);
  for (var pi = 0; pi < paramDefs.length; pi++) {
    if (paramDefs[pi] && paramDefs[pi].id) {
      paramValues[paramDefs[pi].id] = paramDefs[pi].value !== undefined ? paramDefs[pi].value : paramDefs[pi].defaultValue;
    }
  }

  var findMatchingProp = function(props, pid) {
    if (Object.prototype.hasOwnProperty.call(props, pid)) return props[pid];
    var lower = String(pid).toLowerCase();
    var keys = Object.keys(props);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].toLowerCase() === lower) return props[keys[i]];
    }
    return undefined;
  };

  var matchesParams = function(feature) {
    if (paramDefs.length === 0) return true;
    var props = feature && feature.properties;
    if (!props) return true;
    for (var i = 0; i < paramDefs.length; i++) {
      var p = paramDefs[i];
      if (!p || !p.id) continue;
      var propVal = findMatchingProp(props, p.id);
      if (propVal === undefined) continue;
      var activeVal = paramValues[p.id];
      if (p.type === "number") {
        var threshold = Number(activeVal);
        var numericProp = Number(propVal);
        if (isFinite(threshold) && isFinite(numericProp) && numericProp < threshold) return false;
      } else if (p.type === "boolean") {
        if (Boolean(propVal) !== Boolean(activeVal)) return false;
      } else if (activeVal !== null && activeVal !== undefined && String(activeVal).trim() !== "") {
        var target = String(activeVal).trim().toLowerCase();
        var actual = String(propVal).toLowerCase();
        if (p.type === "select" ? actual !== target : actual.indexOf(target) === -1) return false;
      }
    }
    return true;
  };

  var matchesFilter = function(feature, query) {
    if (!matchesParams(feature)) return false;
    if (!query) return true;
    var props = feature && feature.properties;
    if (!props) return false;
    var keys = Object.keys(props);
    for (var i = 0; i < keys.length; i++) {
      var val = props[keys[i]];
      if (val !== null && val !== undefined && String(val).toLowerCase().indexOf(query) !== -1) {
        return true;
      }
    }
    return false;
  };

  var render = function() {
    var rect = svg.getBoundingClientRect();
    var w = Math.max(320, Math.round(rect.width || 800));
    var h = Math.max(240, Math.round(rect.height || 500));
    svg.setAttribute("viewBox", "0 0 " + w + " " + h);
    while (svg.firstChild) svg.removeChild(svg.firstChild);

    var scale = Math.pow(2, viewState.zoom) * Math.min(w, h) * 0.5;
    var cx = mercX(viewState.centerLng);
    var cy = mercY(viewState.centerLat);
    var projectPt = function(pos) {
      var x = (mercX(pos[0]) - cx) * scale + w / 2;
      var y = (mercY(pos[1]) - cy) * scale + h / 2;
      return [x, y];
    };

    // Subtle graticule lines for spatial context
    var gratGroup = document.createElementNS(SVG_NS, "g");
    gratGroup.setAttribute("class", "gl-graticule");
    for (var lon = -180; lon <= 180; lon += 30) {
      var x = projectPt([lon, 0])[0];
      if (x >= -10 && x <= w + 10) {
        var gl = document.createElementNS(SVG_NS, "line");
        gl.setAttribute("x1", x.toFixed(1));
        gl.setAttribute("y1", "0");
        gl.setAttribute("x2", x.toFixed(1));
        gl.setAttribute("y2", String(h));
        gratGroup.appendChild(gl);
      }
    }
    for (var lat = -60; lat <= 60; lat += 30) {
      var y = projectPt([0, lat])[1];
      if (y >= -10 && y <= h + 10) {
        var hl = document.createElementNS(SVG_NS, "line");
        hl.setAttribute("x1", "0");
        hl.setAttribute("y1", y.toFixed(1));
        hl.setAttribute("x2", String(w));
        hl.setAttribute("y2", y.toFixed(1));
        gratGroup.appendChild(hl);
      }
    }
    svg.appendChild(gratGroup);

    var query = viewState.filterText.trim().toLowerCase();
    var renderedFeatures = 0;
    var palette = ["#2563eb", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#06b6d4"];

    layers.forEach(function(layer, idx) {
      var id = layer.id || ("layer-" + idx);
      if (!layerVisible[id]) return;
      var fc = layer.geojson;
      if (!fc || !Array.isArray(fc.features)) return;
      var group = document.createElementNS(SVG_NS, "g");
      group.setAttribute("data-layer-id", id);
      var style = layer.style || {};
      var fill = safeColor(style.fillColor, palette[idx % palette.length]);
      var stroke = safeColor(style.strokeColor, "#0f172a");
      var opacity = isFinite(layer.opacity) ? Math.max(0.05, Math.min(1, layer.opacity)) : 0.85;
      var fillOpacity = isFinite(style.fillOpacity) ? style.fillOpacity * opacity : 0.55 * opacity;

      var ringPath = function(ring) {
        return ring.map(function(p, k) {
          var pt = projectPt(p);
          return (k === 0 ? "M" : "L") + pt[0].toFixed(1) + "," + pt[1].toFixed(1);
        }).join(" ");
      };

      fc.features.forEach(function(feature) {
        if (!feature || !feature.geometry || !matchesFilter(feature, query)) return;
        renderedFeatures++;
        var g = feature.geometry;
        var el = null;
        if (g.type === "Point") {
          var pt = projectPt(g.coordinates);
          el = document.createElementNS(SVG_NS, "circle");
          el.setAttribute("cx", pt[0].toFixed(1));
          el.setAttribute("cy", pt[1].toFixed(1));
          el.setAttribute("r", String(isFinite(style.pointRadius) ? Math.max(3, Math.min(14, style.pointRadius)) : 5));
          el.setAttribute("fill", fill);
          el.setAttribute("fill-opacity", String(opacity));
          el.setAttribute("stroke", "#ffffff");
          el.setAttribute("stroke-width", "1.2");
        } else if (g.type === "MultiPoint") {
          el = document.createElementNS(SVG_NS, "g");
          (g.coordinates || []).forEach(function(coord) {
            var pt = projectPt(coord);
            var c = document.createElementNS(SVG_NS, "circle");
            c.setAttribute("cx", pt[0].toFixed(1));
            c.setAttribute("cy", pt[1].toFixed(1));
            c.setAttribute("r", "4");
            c.setAttribute("fill", fill);
            el.appendChild(c);
          });
        } else if (g.type === "LineString") {
          el = document.createElementNS(SVG_NS, "path");
          el.setAttribute("d", ringPath(g.coordinates || []));
          el.setAttribute("fill", "none");
          el.setAttribute("stroke", fill);
          el.setAttribute("stroke-width", String(isFinite(style.strokeWidth) ? style.strokeWidth : 2));
          el.setAttribute("stroke-opacity", String(opacity));
        } else if (g.type === "MultiLineString") {
          el = document.createElementNS(SVG_NS, "path");
          el.setAttribute("d", (g.coordinates || []).map(ringPath).join(" "));
          el.setAttribute("fill", "none");
          el.setAttribute("stroke", fill);
          el.setAttribute("stroke-width", String(isFinite(style.strokeWidth) ? style.strokeWidth : 2));
        } else if (g.type === "Polygon") {
          el = document.createElementNS(SVG_NS, "path");
          el.setAttribute("d", (g.coordinates || []).map(function(r){ return ringPath(r) + " Z"; }).join(" "));
          el.setAttribute("fill", fill);
          el.setAttribute("fill-opacity", String(fillOpacity));
          el.setAttribute("stroke", stroke);
          el.setAttribute("stroke-width", "1");
        } else if (g.type === "MultiPolygon") {
          el = document.createElementNS(SVG_NS, "path");
          var d = [];
          (g.coordinates || []).forEach(function(poly) {
            (poly || []).forEach(function(r){ d.push(ringPath(r) + " Z"); });
          });
          el.setAttribute("d", d.join(" "));
          el.setAttribute("fill", fill);
          el.setAttribute("fill-opacity", String(fillOpacity));
          el.setAttribute("stroke", stroke);
          el.setAttribute("stroke-width", "1");
        }
        if (el) {
          el.style.cursor = "pointer";
          el.addEventListener("click", function(ev) {
            if (didDrag) return;
            ev.stopPropagation();
            showFeaturePopup(layer.name || "Feature", feature.properties || {});
          });
          group.appendChild(el);
        }
      });
      svg.appendChild(group);
    });

    if (statusEl) {
      statusEl.textContent = "Center: " + viewState.centerLng.toFixed(3) + ", " + viewState.centerLat.toFixed(3) +
        " | Zoom " + viewState.zoom.toFixed(1) + " | Features: " + renderedFeatures;
    }
  };

  var rafPending = false;
  var scheduleRender = function() {
    if (rafPending) return;
    rafPending = true;
    var raf = typeof window.requestAnimationFrame === "function" ? window.requestAnimationFrame : function(cb) { return setTimeout(cb, 16); };
    raf(function() {
      rafPending = false;
      render();
    });
  };

  // Interactive pan & wheel zoom. Capture the pointer only after movement
  // exceeds a small drag threshold so plain clicks on feature paths/circles
  // are never retargeted away from the clicked feature element.
  var pointerDown = false, dragging = false, didDrag = false, downX = 0, downY = 0, lastX = 0, lastY = 0;
  svg.addEventListener("pointerdown", function(e) {
    pointerDown = true;
    dragging = false;
    didDrag = false;
    downX = lastX = e.clientX;
    downY = lastY = e.clientY;
  });
  svg.addEventListener("pointermove", function(e) {
    if (!pointerDown) return;
    if (!dragging) {
      if (Math.hypot(e.clientX - downX, e.clientY - downY) < 4) return;
      dragging = true;
      didDrag = true;
      if (svg.setPointerCapture) svg.setPointerCapture(e.pointerId);
    }
    var rect = svg.getBoundingClientRect();
    var scale = Math.pow(2, viewState.zoom) * Math.min(Math.max(320, rect.width), Math.max(240, rect.height)) * 0.5;
    var dx = (e.clientX - lastX) / scale;
    var dy = (e.clientY - lastY) / scale;
    lastX = e.clientX;
    lastY = e.clientY;
    var nextX = Math.max(0, Math.min(1, mercX(viewState.centerLng) - dx));
    var nextY = Math.max(0.01, Math.min(0.99, mercY(viewState.centerLat) - dy));
    viewState.centerLng = nextX * 360 - 180;
    var n = Math.PI - 2 * Math.PI * nextY;
    viewState.centerLat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
    scheduleRender();
  });
  var endPointer = function(e) {
    if (dragging && svg.releasePointerCapture && e && typeof e.pointerId === "number") {
      try { svg.releasePointerCapture(e.pointerId); } catch (_) {}
    }
    pointerDown = false;
    dragging = false;
  };
  svg.addEventListener("pointerup", endPointer);
  svg.addEventListener("pointercancel", endPointer);
  svg.addEventListener("wheel", function(e) {
    e.preventDefault();
    var step = e.deltaY < 0 ? 0.5 : -0.5;
    viewState.zoom = Math.max(0.5, Math.min(18, viewState.zoom + step));
    scheduleRender();
  }, { passive: false });

  // Live AppParameter controls: keep spec.parameters, project.appParameters,
  // and matchesParams() synchronized so edits filter matching features live.
  var paramInputs = document.querySelectorAll("[data-param-id]");
  paramInputs.forEach(function(input) {
    var syncParam = function() {
      var pid = input.getAttribute("data-param-id");
      if (!pid) return;
      var nextVal = input.type === "checkbox" ? !!input.checked : (input.type === "number" ? Number(input.value) : input.value);
      paramValues[pid] = nextVal;
      var lists = [spec.parameters, project.appParameters];
      lists.forEach(function(list) {
        if (!Array.isArray(list)) return;
        for (var k = 0; k < list.length; k++) {
          if (list[k] && list[k].id === pid) list[k].value = nextVal;
        }
      });
      scheduleRender();
    };
    input.addEventListener("input", syncParam);
    input.addEventListener("change", syncParam);
  });

  var zoomInBtn = document.getElementById("gl-zoom-in");
  var zoomOutBtn = document.getElementById("gl-zoom-out");
  var resetBtn = document.getElementById("gl-zoom-reset");
  if (zoomInBtn) zoomInBtn.addEventListener("click", function(){ viewState.zoom = Math.min(18, viewState.zoom + 1); render(); });
  if (zoomOutBtn) zoomOutBtn.addEventListener("click", function(){ viewState.zoom = Math.max(0.5, viewState.zoom - 1); render(); });
  if (resetBtn) resetBtn.addEventListener("click", fitData);

  // Layer toggles
  var toggles = document.querySelectorAll("[data-gl-layer-toggle]");
  toggles.forEach(function(input) {
    input.addEventListener("change", function() {
      var id = input.getAttribute("data-gl-layer-toggle");
      if (id) {
        layerVisible[id] = !!input.checked;
        render();
      }
    });
  });

  // Quick filter input
  var filterInput = document.getElementById("gl-quick-filter");
  if (filterInput) {
    filterInput.addEventListener("input", function() {
      viewState.filterText = filterInput.value || "";
      scheduleRender();
    });
  }

  // Story chapter camera navigation
  var chapterEls = document.querySelectorAll("[data-gl-chapter-idx]");
  chapterEls.forEach(function(el) {
    el.addEventListener("click", function() {
      var idx = Number(el.getAttribute("data-gl-chapter-idx"));
      var ch = Array.isArray(spec.storyChapters) ? spec.storyChapters[idx] : null;
      if (ch && ch.location && Array.isArray(ch.location.center)) {
        viewState.centerLng = ch.location.center[0];
        viewState.centerLat = ch.location.center[1];
        if (isFinite(ch.location.zoom)) viewState.zoom = ch.location.zoom;
        render();
      }
    });
  });

  // Export sanitized project JSON
  var exportBtn = document.getElementById("gl-export-json");
  if (exportBtn) {
    exportBtn.addEventListener("click", function() {
      var blob = new Blob([JSON.stringify(project, null, 2)], { type: "application/json" });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = (spec.title || "geolibre-app").replace(/[^a-zA-Z0-9_-]+/g, "_") + ".geolibre.json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    });
  }

  window.addEventListener("resize", scheduleRender);
  if (initialBounds) fitData();
  else render();
})();`;

function renderParameterControl(p: AppParameter): string {
  const safeId = escapeHtml(p.id);
  const safeLabel = escapeHtml(p.label);
  const safeType = escapeHtml(p.type);
  if (p.type === "boolean") {
    const checked = p.value ? " checked" : "";
    return `<label class="gl-param"><span class="gl-param-label">${safeLabel}</span><input type="checkbox" data-param-id="${safeId}"${checked} /><span class="gl-param-type">${safeType}</span></label>`;
  }
  if (p.type === "number") {
    const minAttr = typeof p.min === "number" ? ` min="${escapeHtml(String(p.min))}"` : "";
    const maxAttr = typeof p.max === "number" ? ` max="${escapeHtml(String(p.max))}"` : "";
    const numVal = Number.isFinite(p.value) ? p.value : 0;
    const valAttr = ` value="${escapeHtml(String(numVal))}"`;
    return `<div class="gl-param"><span class="gl-param-label">${safeLabel}</span><input class="gl-input-inline" type="number" data-param-id="${safeId}"${minAttr}${maxAttr}${valAttr} /><span class="gl-param-type">${safeType}</span></div>`;
  }
  if (p.type === "select" && Array.isArray(p.options) && p.options.length > 0) {
    const current = p.value || p.defaultValue || "";
    const optsHtml = [
      `<option value="">All</option>`,
      ...p.options.map((opt) => {
        const selected = opt.value === current ? " selected" : "";
        return `<option value="${escapeHtml(opt.value)}"${selected}>${escapeHtml(opt.label ?? opt.value)}</option>`;
      }),
    ].join("");
    return `<div class="gl-param"><span class="gl-param-label">${safeLabel}</span><select class="gl-input-inline" data-param-id="${safeId}">${optsHtml}</select><span class="gl-param-type">${safeType}</span></div>`;
  }
  const strVal = p.value ?? p.defaultValue ?? "";
  const valAttr = ` value="${escapeHtml(String(strVal))}"`;
  return `<div class="gl-param"><span class="gl-param-label">${safeLabel}</span><input class="gl-input-inline" type="text" data-param-id="${safeId}"${valAttr} /><span class="gl-param-type">${safeType}</span></div>`;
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
 *   pan/zoom SVG Web-Mercator map with layer toggles, legend, quick filter,
 *   feature inspection popup, story navigation, and optional project export.
 */
export function buildStandaloneAppHtml(spec: PublishedAppSpec): string {
  const safeTitle = escapeHtml(spec.title);
  const safeSubtitle = escapeHtml(spec.subtitle);
  const safeShareUrl = sanitizeHttpUrl(spec.shareUrl);
  const paramItems = spec.parameters.map(renderParameterControl).join("");
  const chapterItems = spec.storyChapters
    .map(
      (ch, idx) =>
        `<article class="gl-chapter" data-gl-chapter-idx="${idx}" tabindex="0"><h3>${idx + 1}. ${escapeHtml(ch.title || `Chapter ${idx + 1}`)}</h3>${ch.description ? `<p>${escapeHtml(ch.description)}</p>` : ""}</article>`,
    )
    .join("");
  const widgetItems = spec.widgets
    .map(
      (w) =>
        `<div class="gl-widget"><div class="gl-widget-title">${escapeHtml(w.title || w.type)}</div><div class="gl-widget-meta">${escapeHtml(w.type)}</div></div>`,
    )
    .join("");

  const paletteFallback = ["#2563eb", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#06b6d4"];
  const layerControlsHtml = spec.projectSnapshot.layers
    .map((l, idx) => {
      const layerId = escapeHtml(l.id || `layer-${idx}`);
      const layerName = escapeHtml(l.name);
      const layerType = escapeHtml(l.type);
      const rawColor = l.style?.fillColor;
      const swatchColor =
        typeof rawColor === "string" && /^#[0-9a-fA-F]{3,8}$/.test(rawColor.trim())
          ? escapeHtml(rawColor.trim())
          : paletteFallback[idx % paletteFallback.length];
      const checkedAttr = l.visible !== false ? " checked" : "";
      if (spec.allowLayerToggle) {
        return `<li class="gl-layer-item"><label class="gl-layer-toggle"><input type="checkbox" data-gl-layer-toggle="${layerId}"${checkedAttr} /><span class="gl-swatch" style="background:${swatchColor}"></span><span>${layerName}</span></label><span class="gl-widget-meta">${layerType}</span></li>`;
      }
      return `<li class="gl-layer-item"><span class="gl-layer-toggle"><span class="gl-swatch" style="background:${swatchColor}"></span><span>${layerName}</span></span><span class="gl-widget-meta">${layerType}</span></li>`;
    })
    .join("");

  const legendHtml =
    spec.showLegend && spec.projectSnapshot.layers.length > 0
      ? `<div class="gl-legend" aria-label="Map legend"><div class="gl-section-label">Legend</div><ul class="gl-layer-list">${layerControlsHtml}</ul></div>`
      : "";

  const mapSurface = safeShareUrl
    ? `<iframe class="gl-map-frame" src="${escapeHtml(safeShareUrl)}" title="${safeTitle}" loading="lazy" allowfullscreen></iframe>`
    : `<div class="gl-map-stage" id="geolibre-map-stage" data-center="${escapeHtml(spec.projectSnapshot.mapView.center.join(","))}" data-zoom="${escapeHtml(String(spec.projectSnapshot.mapView.zoom))}">
        <div class="gl-map-toolbar">
          <div class="gl-map-controls">
            <button type="button" class="gl-btn" id="gl-zoom-in" aria-label="Zoom in">+</button>
            <button type="button" class="gl-btn" id="gl-zoom-out" aria-label="Zoom out">-</button>
            <button type="button" class="gl-btn" id="gl-zoom-reset">Reset</button>
            ${spec.allowExport ? '<button type="button" class="gl-btn" id="gl-export-json">Export JSON</button>' : ""}
          </div>
          <input type="search" id="gl-quick-filter" class="gl-filter-input" placeholder="Filter features..." aria-label="Filter features" />
        </div>
        <svg id="geolibre-map-svg" class="gl-map-svg" role="img" aria-label="${safeTitle} interactive map"></svg>
        <div id="geolibre-feature-popup" class="gl-popup" hidden></div>
        <div id="geolibre-map-status" class="gl-status-bar">Center: ${escapeHtml(spec.projectSnapshot.mapView.center.map((n) => n.toFixed(3)).join(", "))} | Zoom ${escapeHtml(String(spec.projectSnapshot.mapView.zoom))}</div>
      </div>`;

  const hasSidebar =
    spec.layout === "sidebar" ||
    spec.layout === "story-dashboard" ||
    spec.parameters.length > 0 ||
    spec.storyChapters.length > 0 ||
    (!safeShareUrl &&
      (spec.allowLayerToggle || spec.showLegend) &&
      spec.projectSnapshot.layers.length > 0);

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
  :root { --bg: #f8fafc; --fg: #0f172a; --card: #ffffff; --border: #e2e8f0; --muted: #64748b; --map-bg: #eef2f7; --grid: rgba(100,116,139,0.2); }
  [data-theme="dark"] { --bg: #0b1120; --fg: #f8fafc; --card: #111827; --border: #1e293b; --muted: #94a3b8; --map-bg: #0f172a; --grid: rgba(148,163,184,0.18); }
  @media (prefers-color-scheme: dark) {
    [data-theme="system"] { --bg: #0b1120; --fg: #f8fafc; --card: #111827; --border: #1e293b; --muted: #94a3b8; --map-bg: #0f172a; --grid: rgba(148,163,184,0.18); }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--fg); min-height: 100vh; display: flex; flex-direction: column; }
  header { padding: 12px 20px; border-bottom: 1px solid var(--border); background: var(--card); display: flex; align-items: baseline; gap: 12px; }
  header h1 { margin: 0; font-size: 16px; font-weight: 600; }
  header p { margin: 0; font-size: 13px; color: var(--muted); }
  main { flex: 1; display: grid; grid-template-columns: ${hasSidebar ? "320px 1fr" : "1fr"}; min-height: 0; }
  aside { border-inline-end: 1px solid var(--border); background: var(--card); padding: 14px; overflow: auto; display: flex; flex-direction: column; gap: 12px; }
  .gl-stage { display: flex; flex-direction: column; min-height: 0; }
  .gl-map-frame { flex: 1; width: 100%; min-height: 460px; border: 0; }
  .gl-map-stage { position: relative; flex: 1; display: flex; flex-direction: column; min-height: 460px; background: var(--map-bg); overflow: hidden; }
  .gl-map-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--border); background: var(--card); z-index: 2; }
  .gl-map-controls { display: flex; gap: 6px; }
  .gl-btn { border: 1px solid var(--border); background: var(--bg); color: var(--fg); border-radius: 6px; padding: 4px 10px; font-size: 12px; cursor: pointer; }
  .gl-btn:hover { opacity: 0.85; }
  .gl-btn-icon { border: 0; background: transparent; color: var(--muted); cursor: pointer; font-size: 13px; }
  .gl-filter-input, .gl-input-inline { border: 1px solid var(--border); background: var(--bg); color: var(--fg); border-radius: 6px; padding: 4px 8px; font-size: 12px; }
  .gl-filter-input { min-width: 180px; }
  .gl-input-inline { width: 88px; }
  .gl-map-svg { flex: 1; width: 100%; min-height: 360px; display: block; touch-action: none; cursor: grab; }
  .gl-map-svg:active { cursor: grabbing; }
  .gl-graticule line { stroke: var(--grid); stroke-width: 1; stroke-dasharray: 3 3; }
  .gl-popup { position: absolute; inset-inline-end: 12px; top: 56px; z-index: 5; width: 260px; max-height: 300px; overflow: auto; border: 1px solid var(--border); border-radius: 10px; background: var(--card); padding: 10px; box-shadow: 0 8px 24px rgba(0,0,0,0.16); font-size: 12px; }
  .gl-popup-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; }
  .gl-popup-props { margin: 0; display: grid; grid-template-columns: auto 1fr; gap: 4px 8px; }
  .gl-popup-props dt { color: var(--muted); font-weight: 500; }
  .gl-popup-props dd { margin: 0; word-break: break-word; }
  .gl-status-bar { padding: 6px 12px; border-top: 1px solid var(--border); background: var(--card); font-size: 11px; color: var(--muted); font-family: ui-monospace, SFMono-Regular, monospace; }
  .gl-section-label { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); margin-bottom: 6px; }
  .gl-layer-list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 6px; }
  .gl-layer-item { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 12px; padding: 6px 8px; border-radius: 6px; background: var(--bg); border: 1px solid var(--border); }
  .gl-layer-toggle { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }
  .gl-swatch { width: 10px; height: 10px; border-radius: 3px; display: inline-block; flex-shrink: 0; }
  .gl-widgets { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; padding: 12px; border-top: 1px solid var(--border); background: var(--card); }
  .gl-widget, .gl-param, .gl-chapter { border: 1px solid var(--border); border-radius: 8px; padding: 10px; background: var(--bg); }
  .gl-param { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 13px; }
  .gl-chapter { cursor: pointer; }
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
        ? `<aside>${paramItems}${chapterItems}${!safeShareUrl ? legendHtml : ""}${!paramItems && !chapterItems && !legendHtml ? '<p class="gl-widget-meta">Interactive controls</p>' : ""}</aside>`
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
  ${safeShareUrl ? "" : `<script>${INTERACTIVE_VIEWER_RUNTIME_JS}</script>`}
</body>
</html>`;
}
