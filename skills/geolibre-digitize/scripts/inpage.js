// Injected into the GeoLibre page by digitize.mjs (evaluated as one expression).
// Everything hangs off window.__digitize; re-injection is a no-op.
(() => {
  const VERSION = 9;
  if (window.__digitize && window.__digitize.v === VERSION) return "ready";
  const D = (window.__digitize = { v: VERSION });
  const ACCENT = "#D97757";

  // -- ?embed=1 postMessage bridge ----------------------------------------
  const roundTrip = (msg, replyType, match, timeout = 8000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        window.removeEventListener("message", onMessage);
        reject(new Error(`no ${replyType} reply (is the page loaded with ?embed=1?)`));
      }, timeout);
      const onMessage = (event) => {
        const d = event.data;
        if (d && d.type === replyType && (!match || match(d))) {
          clearTimeout(timer);
          window.removeEventListener("message", onMessage);
          resolve(d);
        }
      };
      window.addEventListener("message", onMessage);
      window.postMessage(msg, "*");
    });

  D.cmd = async (method, params = {}) => {
    const requestId = "dg" + Math.random().toString(36).slice(2);
    const reply = await roundTrip(
      { type: "geolibre:command", requestId, method, params },
      "geolibre:result",
      (d) => d.requestId === requestId,
    );
    if (!reply.ok) throw new Error(`${method}: ${reply.error}`);
    return reply.value;
  };

  D.project = async () =>
    (await roundTrip({ type: "geolibre:request-state" }, "geolibre:state")).project;

  D.loadProject = (project) => {
    window.postMessage({ type: "geolibre:load-project", project }, "*");
  };

  // -- view + geometry ------------------------------------------------------
  // Everything here comes from the bridge's getView and the map element's
  // box. With north up and no tilt, web mercator is a plain translation, so
  // page pixels and coordinates convert without reaching into the map.
  const mapElement = () => {
    const el = document.querySelector(".maplibregl-map");
    if (!el) throw new Error("no .maplibregl-map element (is the MapLibre renderer active?)");
    return el;
  };

  D.mapRect = () => {
    const r = mapElement().getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  };

  // The part of the map a click can reach: inside the container, clear of the
  // tall control stacks on either side and the scale/attribution row.
  D.safeRect = () => {
    const m = D.mapRect();
    let x0 = m.x + 6;
    let x1 = m.x + m.w - 6;
    const mid = m.x + m.w / 2;
    for (const el of document.querySelectorAll(".maplibregl-ctrl")) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.width > m.w / 3) continue;
      if (r.right < mid) x0 = Math.max(x0, r.right + 8);
      else if (r.left > mid) x1 = Math.min(x1, r.left - 8);
    }
    return {
      x0: Math.ceil(x0),
      y0: Math.ceil(m.y + 6),
      x1: Math.floor(x1),
      y1: Math.floor(m.y + m.h - 44),
    };
  };

  const worldSize = (zoom) => 512 * Math.pow(2, zoom);
  const mercX = (lng, size) => ((lng + 180) / 360) * size;
  const mercY = (lat, size) => {
    const sin = Math.sin((lat * Math.PI) / 180);
    return (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * size;
  };

  // Reads the camera and remembers it for the conversions below.
  D.view = async () => {
    const v = await D.cmd("getView");
    if (!v) throw new Error("the map is not ready");
    D._view = {
      center: v.center,
      zoom: v.zoom,
      bearing: v.bearing || 0,
      pitch: v.pitch || 0,
      metersPerPixel: (40075016.686 * Math.cos((v.center[1] * Math.PI) / 180)) / worldSize(v.zoom),
    };
    return D._view;
  };

  D.tilted = (view = D._view) => Math.abs(view.bearing) > 0.01 || Math.abs(view.pitch) > 0.01;

  D.toPagePx = (lngLat, view = D._view) => {
    const m = D.mapRect();
    const size = worldSize(view.zoom);
    const x = mercX(lngLat[0], size) - mercX(view.center[0], size) + m.x + m.w / 2;
    const y = mercY(lngLat[1], size) - mercY(view.center[1], size) + m.y + m.h / 2;
    return [Math.round(x * 10) / 10, Math.round(y * 10) / 10];
  };

  D.toLngLat = (pagePx, view = D._view) => {
    const m = D.mapRect();
    const size = worldSize(view.zoom);
    const x = mercX(view.center[0], size) + pagePx[0] - m.x - m.w / 2;
    const y = mercY(view.center[1], size) + pagePx[1] - m.y - m.h / 2;
    const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / size))) * 180) / Math.PI;
    return [(x / size) * 360 - 180, lat];
  };

  // Resolves once the camera reads the same on three polls in a row.
  D.atRest = async (timeout = 12000) => {
    const started = Date.now();
    let previous = "";
    let calm = 0;
    while (Date.now() - started < timeout) {
      const v = await D.view();
      const key = JSON.stringify([v.center, v.zoom, v.bearing, v.pitch]);
      calm = key === previous ? calm + 1 : 0;
      previous = key;
      if (calm >= 2) return true;
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    return false;
  };

  // -- Geo Editor, read through its toolbar and the bridge -------------------
  D.editorOpen = () => !!document.querySelector(".geo-editor-tool-button[data-mode]");

  D.activeMode = () => {
    const el = document.querySelector(".geo-editor-tool-button--active[data-mode]");
    return el ? el.dataset.mode : null;
  };

  // The outline a sketch is shown, clicked and redrawn by. The editor draws
  // single parts; of a multi-part geometry only the first part counts here
  // (export writes the whole geometry).
  const ringOf = (geometry) => {
    if (!geometry) return [];
    if (geometry.type === "Point") return [geometry.coordinates];
    if (geometry.type === "LineString") return geometry.coordinates;
    if (geometry.type === "Polygon") return geometry.coordinates[0] || [];
    if (geometry.type === "MultiPolygon") return (geometry.coordinates[0] || [])[0] || [];
    if (geometry.type === "MultiLineString") return geometry.coordinates[0] || [];
    return [];
  };

  const tagsOf = (properties) => {
    const tags = {};
    for (const [k, v] of Object.entries(properties || {})) {
      if (!k.startsWith("__") && v !== null && v !== "" && v !== undefined) tags[k] = v;
    }
    return tags;
  };

  const idOf = (f) => String(f.id ?? (f.properties && f.properties.__gm_id));

  D.drawnIds = async () => (await D.cmd("getDrawnFeatures")).map(idOf);

  // Every sketch with its outline in page pixels of the current view.
  // How many rings or lines a geometry holds; `px` describes only the first.
  const partsOf = (geometry) => {
    const c = (geometry && geometry.coordinates) || [];
    if (geometry.type === "Polygon" || geometry.type === "MultiLineString") return c.length;
    if (geometry.type === "MultiPolygon") return c.reduce((sum, rings) => sum + rings.length, 0);
    return 1;
  };

  D.features = async () => {
    const view = await D.view();
    return (await D.cmd("getDrawnFeatures")).map((f) => ({
      id: idOf(f),
      shape: (f.properties && f.properties.__gm_shape) || f.geometry.type,
      kind: /Polygon/.test(f.geometry.type)
        ? "polygon"
        : /Line/.test(f.geometry.type)
          ? "line"
          : "point",
      tags: tagsOf(f.properties),
      parts: partsOf(f.geometry),
      px: ringOf(f.geometry).map((c) => D.toPagePx(c, view)),
    }));
  };

  const segmentDistance = ([x, y], [ax, ay], [bx, by]) => {
    const len2 = (bx - ax) ** 2 + (by - ay) ** 2 || 1;
    const t = Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / len2));
    return Math.hypot(x - ax - t * (bx - ax), y - ay - t * (by - ay));
  };
  // Distance from a point to a feature's outline; a polygon's ring is closed.
  const outlineDistance = (point, feature) => {
    const px = feature.px;
    if (px.length === 1) return Math.hypot(point[0] - px[0][0], point[1] - px[0][1]);
    let least = Infinity;
    for (let i = 0; i + 1 < px.length; i++) {
      least = Math.min(least, segmentDistance(point, px[i], px[i + 1]));
    }
    if (feature.kind === "polygon") {
      least = Math.min(least, segmentDistance(point, px[px.length - 1], px[0]));
    }
    return least;
  };
  const insideRing = ([x, y], px) => {
    let hit = false;
    for (let i = 0, j = px.length - 1; i < px.length; j = i++) {
      const [xi, yi] = px[i];
      const [xj, yj] = px[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
    }
    return hit;
  };

  // The part of segment a-b inside a rect (Liang-Barsky), or null.
  const clipSegment = ([ax, ay], [bx, by], r) => {
    let t0 = 0;
    let t1 = 1;
    const dx = bx - ax;
    const dy = by - ay;
    for (const [p, q] of [
      [-dx, ax - r.x0],
      [dx, r.x1 - ax],
      [-dy, ay - r.y0],
      [dy, r.y1 - ay],
    ]) {
      if (p === 0) {
        if (q < 0) return null;
      } else {
        const t = q / p;
        if (p < 0) t0 = Math.max(t0, t);
        else t1 = Math.min(t1, t);
        if (t0 > t1) return null;
      }
    }
    return [
      [ax + t0 * dx, ay + t0 * dy],
      [ax + t1 * dx, ay + t1 * dy],
    ];
  };

  // Whether any part of a feature shows inside a rect: a vertex in it, an
  // edge crossing it, or a polygon that swallows it whole.
  D.inRect = (feature, r) => {
    const px = feature.px;
    if (px.some(([x, y]) => x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1)) return true;
    for (let i = 0; i + 1 < px.length; i++) if (clipSegment(px[i], px[i + 1], r)) return true;
    return feature.kind === "polygon" && insideRing([(r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2], px);
  };

  // A page pixel where a click with the Select tool can pick this feature and
  // no other: on it, inside the safe rect, and clear of every other sketch.
  // Null when no such pixel exists.
  D.clickPoint = (feature, others = []) => {
    const s = D.safeRect();
    const CLEAR = 10;
    // `point` is the whole pixel the mouse will be sent to.
    const usable = (point) => {
      const [x, y] = point;
      if (x < s.x0 || x > s.x1 || y < s.y0 || y > s.y1) return false;
      const el = document.elementFromPoint(x, y);
      if (!el || !el.classList.contains("maplibregl-canvas")) return false;
      return others.every(
        (other) =>
          outlineDistance(point, other) > CLEAR &&
          !(other.kind === "polygon" && insideRing(point, other.px)),
      );
    };
    const px = feature.px;
    if (!px.length) return null;
    if (feature.kind === "point") {
      const point = px[0].map(Math.round);
      return usable(point) ? point : null;
    }
    if (feature.kind === "line") {
      // The sample along the line that sits farthest from its ends.
      // Only the stretch inside the safe rect is sampled: a line drawn at a
      // low zoom can run for millions of pixels at this one.
      let best = null;
      for (let i = 0; i + 1 < px.length; i++) {
        const visible = clipSegment(px[i], px[i + 1], s);
        if (!visible) continue;
        const [a, b] = visible;
        const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const steps = Math.max(2, Math.round(length / 12));
        for (let k = 1; k < steps; k++) {
          const t = k / steps;
          const point = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t].map(Math.round);
          // Rank by distance from the line's own ends, which other lines join.
          const margin = Math.min(
            Math.hypot(point[0] - px[i][0], point[1] - px[i][1]),
            Math.hypot(point[0] - px[i + 1][0], point[1] - px[i + 1][1]),
          );
          if (usable(point) && (!best || margin > best.margin)) best = { point, margin };
        }
      }
      return best ? best.point : null;
    }
    // Polygon: the sampled interior point farthest from its own edges.
    const xs = px.map((p) => p[0]);
    const ys = px.map((p) => p[1]);
    const x0 = Math.max(Math.min(...xs), s.x0);
    const x1 = Math.min(Math.max(...xs), s.x1);
    const y0 = Math.max(Math.min(...ys), s.y0);
    const y1 = Math.min(Math.max(...ys), s.y1);
    let best = null;
    const n = 20;
    for (let i = 1; i < n; i++) {
      for (let j = 1; j < n; j++) {
        const point = [x0 + ((x1 - x0) * i) / n, y0 + ((y1 - y0) * j) / n].map(Math.round);
        if (!insideRing(point, px) || !usable(point)) continue;
        const distance = outlineDistance(point, feature);
        if (!best || distance > best.distance) best = { point, distance };
      }
    }
    return best ? best.point : null;
  };

  // Give the Sketches layer its look as soon as the first feature creates it.
  // The layer is found by its role in the project, since any layer can carry
  // the name "Sketches"; the layer list only says when to look again.
  D.styleSketches = async (look) => {
    const listed = (await D.cmd("listLayers")).map((item) => item.id);
    if (D._styled && listed.includes(D._styled)) return D._styled;
    const project = await D.project();
    const sketches = (project.layers || []).find(
      (item) => item.metadata && item.metadata.sourceKind === "geoeditor-sketches",
    );
    if (!sketches) return null;
    await D.cmd("setStyle", { layerId: sketches.id, style: look });
    D._styled = sketches.id;
    return sketches.id;
  };

  // -- demo chrome: cursor, caption, coordinate grid -----------------------
  for (const stale of document.querySelectorAll("#digitize-overlay, #digitize-style"))
    stale.remove();
  const layer = document.createElement("div");
  layer.id = "digitize-overlay";
  layer.style.cssText =
    "position:fixed;inset:0;pointer-events:none;z-index:2147483000;font-family:ui-sans-serif,system-ui,sans-serif;";
  document.body.appendChild(layer);

  const style = document.createElement("style");
  style.id = "digitize-style";
  style.textContent = `
    #digitize-overlay .dg-cursor{position:absolute;left:0;top:0;will-change:transform;transition:opacity .2s;}
    #digitize-overlay .dg-cursor span{position:absolute;left:16px;top:18px;background:${ACCENT};color:#fff;font-size:11px;font-weight:600;line-height:1;padding:4px 7px;border-radius:9px;white-space:nowrap;box-shadow:0 1px 4px rgba(0,0,0,.35);}
    #digitize-overlay .dg-ripple{position:absolute;width:10px;height:10px;margin:-5px 0 0 -5px;border-radius:50%;border:2px solid ${ACCENT};animation:dg-ripple .45s ease-out forwards;}
    @keyframes dg-ripple{to{transform:scale(3.4);opacity:0;}}
    #digitize-overlay .dg-hud{position:absolute;transform:translateX(-50%);background:rgba(17,17,17,.82);color:#fff;font-size:13px;line-height:1.3;padding:7px 14px;border-radius:999px;white-space:nowrap;box-shadow:0 2px 10px rgba(0,0,0,.35);display:flex;gap:8px;align-items:center;}
    #digitize-overlay .dg-hud i{width:8px;height:8px;border-radius:50%;background:${ACCENT};display:inline-block;}
    #digitize-overlay .dg-grid{position:absolute;overflow:hidden;}
    #digitize-overlay .dg-grid .v,#digitize-overlay .dg-grid .h{position:absolute;background:#fff;box-shadow:0 0 0 1px rgba(0,0,0,.7);}
    #digitize-overlay .dg-grid .v{width:1px;}
    #digitize-overlay .dg-grid .h{height:1px;}
    #digitize-overlay .dg-grid b{position:absolute;font:600 10px/1 ui-monospace,monospace;color:#fff;background:rgba(0,0,0,.72);padding:2px 3px;border-radius:2px;}
    #digitize-overlay .dg-grid b.n{font-weight:500;font-size:9px;background:rgba(0,0,0,.55);}
    #digitize-overlay .dg-grid .safe{position:absolute;border:1px dashed rgba(255,221,0,.9);}
    #digitize-overlay .dg-grid .fid{position:absolute;transform:translate(-50%,-50%);font:700 11px/1 ui-monospace,monospace;color:#111;background:rgba(255,221,0,.92);padding:2px 4px;border-radius:3px;}
  `;
  document.head.appendChild(style);

  const cursor = document.createElement("div");
  cursor.className = "dg-cursor";
  cursor.style.opacity = "0";
  cursor.innerHTML =
    '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M3 2l15 7.5-6.4 1.9L9.6 18z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg><span>Claude</span>';
  layer.appendChild(cursor);
  let cursorHidden = false;
  window.addEventListener(
    "mousemove",
    (e) => {
      cursor.style.transform = `translate(${e.clientX}px,${e.clientY}px)`;
      if (!cursorHidden) cursor.style.opacity = "1";
    },
    true,
  );
  window.addEventListener(
    "mousedown",
    (e) => {
      if (cursorHidden) return;
      const ripple = document.createElement("div");
      ripple.className = "dg-ripple";
      ripple.style.left = e.clientX + "px";
      ripple.style.top = e.clientY + "px";
      layer.appendChild(ripple);
      setTimeout(() => ripple.remove(), 500);
    },
    true,
  );

  const hud = document.createElement("div");
  hud.className = "dg-hud";
  hud.style.display = "none";
  layer.appendChild(hud);
  D.hud = (text) => {
    if (!text) {
      hud.style.display = "none";
      return;
    }
    const m = D.mapRect();
    hud.style.left = m.x + m.w / 2 + "px";
    hud.style.top = m.y + m.h - 78 + "px";
    hud.replaceChildren(document.createElement("i"), document.createTextNode(text));
    hud.style.display = "flex";
  };

  // Hide the cursor and caption for a clean capture; returns nothing.
  D.chrome = (visible) => {
    cursorHidden = !visible;
    cursor.style.opacity = visible ? "1" : "0";
    hud.style.visibility = visible ? "visible" : "hidden";
  };

  let grid = null;
  D.grid = (on, opts = {}) => {
    if (grid) {
      grid.remove();
      grid = null;
    }
    if (!on) return;
    const m = D.mapRect();
    const step = Math.max(20, Number(opts.step) || 100);
    grid = document.createElement("div");
    grid.className = "dg-grid";
    grid.style.cssText = `left:${m.x}px;top:${m.y}px;width:${m.w}px;height:${m.h}px;`;
    const add = (cls, css, text) => {
      const el = document.createElement(text === undefined ? "div" : "b");
      if (cls) el.className = cls;
      el.style.cssText = css;
      if (text !== undefined) el.textContent = text;
      grid.appendChild(el);
      return el;
    };
    if (opts.lines !== false) {
      // Edge labels plus a crosshair at every grid node: enough to read a
      // coordinate off, without long lines hiding roof and road edges.
      const xs = [];
      const ys = [];
      for (let x = Math.ceil(m.x / step) * step; x < m.x + m.w; x += step) xs.push(x);
      for (let y = Math.ceil(m.y / step) * step; y < m.y + m.h; y += step) ys.push(y);
      for (const x of xs) {
        add("", `left:${x - m.x + 2}px;top:2px;`, String(x));
        add("", `left:${x - m.x + 2}px;bottom:2px;`, String(x));
        add("v", `left:${x - m.x}px;top:0;height:10px;`);
        add("v", `left:${x - m.x}px;bottom:0;height:10px;top:auto;`);
      }
      for (const y of ys) {
        add("", `top:${y - m.y + 2}px;left:2px;`, String(y));
        add("", `top:${y - m.y + 2}px;right:2px;`, String(y));
        add("h", `top:${y - m.y}px;left:0;width:10px;`);
        add("h", `top:${y - m.y}px;right:0;width:10px;left:auto;`);
      }
      const arm = 7;
      for (const x of xs) {
        for (const y of ys) {
          add("v", `left:${x - m.x}px;top:${y - m.y - arm}px;height:${2 * arm + 1}px;`);
          add("h", `top:${y - m.y}px;left:${x - m.x - arm}px;width:${2 * arm + 1}px;`);
          if (opts.nodeLabels) add("n", `left:${x - m.x + 3}px;top:${y - m.y + 3}px;`, `${x},${y}`);
        }
      }
    }
    const s = D.safeRect();
    add(
      "safe",
      `left:${s.x0 - m.x}px;top:${s.y0 - m.y}px;width:${s.x1 - s.x0}px;height:${s.y1 - s.y0}px;`,
    );
    if (opts.ids !== false) {
      for (const f of opts.features || []) {
        if (!f.px.length) continue;
        const cx = f.px.reduce((a, p) => a + p[0], 0) / f.px.length;
        const cy = f.px.reduce((a, p) => a + p[1], 0) / f.px.length;
        if (cx < m.x || cx > m.x + m.w || cy < m.y || cy > m.y + m.h) continue;
        add("fid", `left:${cx - m.x}px;top:${cy - m.y}px;`, f.id.replace(/^feature-/, "#"));
      }
    }
    layer.appendChild(grid);
  };

  return "installed";
})();
