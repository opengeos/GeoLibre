/* Dash front end for geolibre.DashMap. It uses GeoLibre's existing iframe
 * embed protocol, keeping the Jupyter and Dash map implementations aligned. */
(function () {
  "use strict";
  var CHROME_TOGGLES = [
    ["toolbar", "toolbar"],
    ["layer_panel", "layerPanel"],
    ["style_panel", "stylePanel"],
    ["status_bar", "statusBar"]
  ];

  function buildQuery(props) {
    var query = "?embed=1&theme=" + encodeURIComponent(props.theme || "light");
    if (props.layout === "maponly") query += "&maponly=1";
    else if (props.layout !== "full") query += "&layout=embed";
    for (var i = 0; i < CHROME_TOGGLES.length; i += 1) {
      var propName = CHROME_TOGGLES[i][0];
      var queryParam = CHROME_TOGGLES[i][1];
      var value = props[propName];
      if (value === undefined) value = props[queryParam];
      if (value === null || value === undefined) continue;
      // The app has no "force visible" toolbar value; it is visible by default.
      if (propName === "toolbar" && value) continue;
      query += "&" + queryParam + "=" + (value ? "visible" : "hidden");
    }
    return query;
  }

  var LIVE_VIEW_FIELDS = [
    "view",
    "mapView",
    "center",
    "zoom",
    "bearing",
    "pitch",
    "bounds",
    "camera",
    "projection",
    "terrain",
    "renderer"
  ];
  var LIVE_LAYER_FIELDS = [
    "visible",
    "opacity",
    "style",
    "name",
    "legend",
    "labels",
    "filter",
    "minZoom",
    "maxZoom",
    "blendMode",
    "order"
  ];

  function isRedactedVersionOfUrl(authoritativeUrl, liveUrl) {
    if (typeof authoritativeUrl !== "string" || typeof liveUrl !== "string") return false;
    if (authoritativeUrl === liveUrl) return true;
    try {
      var auth = new URL(authoritativeUrl);
      var live = new URL(liveUrl);
      if (auth.protocol !== live.protocol || auth.host !== live.host || auth.pathname !== live.pathname) {
        return false;
      }
      var match = true;
      live.searchParams.forEach(function (val, key) {
        if (auth.searchParams.getAll(key).indexOf(val) === -1) match = false;
      });
      return match;
    } catch (_err) {
      return false;
    }
  }

  function buildReloadProject(authoritative, liveSnapshot) {
    if (!liveSnapshot || typeof liveSnapshot !== "object") return authoritative;
    if (!authoritative || typeof authoritative !== "object") return liveSnapshot;
    var merged = Object.assign({}, authoritative);
    for (var i = 0; i < LIVE_VIEW_FIELDS.length; i += 1) {
      var field = LIVE_VIEW_FIELDS[i];
      if (Object.prototype.hasOwnProperty.call(liveSnapshot, field)) {
        merged[field] = liveSnapshot[field];
      }
    }
    if (
      typeof liveSnapshot.basemapStyleUrl === "string" &&
      !isRedactedVersionOfUrl(authoritative.basemapStyleUrl, liveSnapshot.basemapStyleUrl)
    ) {
      merged.basemapStyleUrl = liveSnapshot.basemapStyleUrl;
    }
    if (Array.isArray(liveSnapshot.layers)) {
      var authById = {};
      if (Array.isArray(authoritative.layers)) {
        for (var j = 0; j < authoritative.layers.length; j += 1) {
          var authLayer = authoritative.layers[j];
          if (authLayer && typeof authLayer === "object" && authLayer.id !== undefined) {
            authById[String(authLayer.id)] = authLayer;
          }
        }
      }
      var mergedLayers = [];
      for (var k = 0; k < liveSnapshot.layers.length; k += 1) {
        var liveLayer = liveSnapshot.layers[k];
        if (!liveLayer || typeof liveLayer !== "object") {
          mergedLayers.push(liveLayer);
          continue;
        }
        var baseLayer = liveLayer.id !== undefined ? authById[String(liveLayer.id)] : null;
        if (!baseLayer) {
          mergedLayers.push(liveLayer);
          continue;
        }
        var updatedLayer = Object.assign({}, baseLayer);
        for (var f = 0; f < LIVE_LAYER_FIELDS.length; f += 1) {
          var lf = LIVE_LAYER_FIELDS[f];
          if (Object.prototype.hasOwnProperty.call(liveLayer, lf)) {
            updatedLayer[lf] = liveLayer[lf];
          }
        }
        mergedLayers.push(updatedLayer);
      }
      merged.layers = mergedLayers;
    }
    return merged;
  }

  function DashMap(props) {
    var React = window.React;
    var dash = window.dash_component_api;
    var iframeRef = React.useRef(null);
    // The app posts "geolibre:ready" once per load, so a project change on an
    // already-mounted iframe (same src) has to push the new project itself.
    // Mirrors the anywidget front end's ready flag + onProjectChange push.
    var readyRef = React.useRef(false);
    var seqRef = React.useRef(0);
    var minAcceptedSeqRef = React.useRef(1);
    // Latest live project snapshot reported by the app via geolibre:state, merged
    // onto the authoritative props.project on chrome-only reloads so credentials
    // stay intact while camera and layer edits survive; explicit Python project
    // updates invalidate cached state and older sequence numbers immediately.
    var liveProjectRef = React.useRef(null);
    var lastPropsProjectRef = React.useRef(props.project);
    if (props.project !== lastPropsProjectRef.current) {
      lastPropsProjectRef.current = props.project;
      liveProjectRef.current = null;
      minAcceptedSeqRef.current = seqRef.current + 1;
    }
    // Latest props for the async message handler; refreshed after every render
    // (this effect is declared first, so the effects below see fresh props).
    var propsRef = React.useRef(props);
    React.useEffect(function () { propsRef.current = props; });
    var sendProject = React.useCallback(function () {
      var iframe = iframeRef.current;
      if (!iframe || !iframe.contentWindow) return;
      seqRef.current += 1;
      minAcceptedSeqRef.current = seqRef.current;
      iframe.contentWindow.postMessage({
        type: "geolibre:load-project",
        project: buildReloadProject(propsRef.current.project, liveProjectRef.current),
        trustedWidget: false,
        seq: seqRef.current
      }, new URL(propsRef.current.appUrl).origin);
    }, []);
    var iframeSrc = props.appUrl + "index.html" + buildQuery(props);
    React.useEffect(function () {
      var iframe = iframeRef.current;
      if (!iframe) return undefined;
      var origin = new URL(props.appUrl).origin;
      // A changed src (including chrome, layout, or theme changes) reloads the
      // iframe, so readiness starts over and the next ready pushes the project.
      readyRef.current = false;
      var onMessage = function (event) {
        if (event.source !== iframe.contentWindow || event.origin !== origin) return;
        var data = event.data || {};
        if (data.type === "geolibre:ready") {
          readyRef.current = true;
          sendProject();
        } else if (data.type === "geolibre:state") {
          if (
            readyRef.current &&
            data.project &&
            typeof data.seq === "number" &&
            data.seq === seqRef.current &&
            data.seq >= minAcceptedSeqRef.current
          ) {
            liveProjectRef.current = data.project;
          }
        } else if (data.type === "geolibre:event") {
          var payload = data.payload;
          if (data.event === "click" && payload && Array.isArray(payload.lngLat)) {
            payload = Object.assign({}, payload, {
              lngLat: { lng: payload.lngLat[0], lat: payload.lngLat[1] }
            });
          }
          var property = data.event === "click" ? "clickData" :
            data.event === "selection-change" ? "selectionData" :
            data.event === "view-change" ? "viewData" : null;
          var setProps = propsRef.current.setProps ||
            (dash && (dash.set_props || dash.setProps));
          if (property && setProps) setProps({ [property]: payload });
        }
      };
      window.addEventListener("message", onMessage);
      return function () {
        window.removeEventListener("message", onMessage);
        readyRef.current = false;
      };
    }, [props.appUrl, iframeSrc, sendProject]);
    // Push a project that changed after the iframe already signalled ready;
    // before that, the ready handler sends the current project.
    React.useEffect(function () {
      if (readyRef.current) sendProject();
    }, [props.project, sendProject]);
    return React.createElement("iframe", {
      ref: iframeRef, src: iframeSrc, className: props.className,
      title: "GeoLibre map", allow: "fullscreen; geolocation", allowFullScreen: true,
      style: Object.assign({ width: "100%", height: props.height || "800px", border: 0, display: "block" }, props.style || {})
    });
  }
  window.geolibre = window.geolibre || {};
  window.geolibre.DashMap = DashMap;
}());
