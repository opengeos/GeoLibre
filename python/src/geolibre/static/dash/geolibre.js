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
    "renderer",
    "basemapVisible",
    "basemapOpacity",
    "blankBackgroundColor",
    "basemapLabelLanguage"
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
  var URL_CREDENTIAL_PARAMS = {
    requestheaders: true,
    headers: true,
    authorization: true,
    apikey: true,
    apikeys: true,
    accesstoken: true,
    token: true,
    password: true,
    clientsecret: true,
    connectionstring: true,
    secret: true,
    bearer: true,
    auth: true,
    authkey: true,
    sastoken: true,
    subscriptionkey: true,
    signature: true,
    pwd: true,
    key: true,
    tk: true,
    sig: true,
    se: true,
    sp: true,
    sv: true,
    sr: true,
    st: true,
    skoid: true
  };

  function isCredentialUrlParam(name) {
    var decoded = String(name).replace(/\+/g, " ");
    try {
      decoded = decodeURIComponent(decoded);
    } catch (_err) {
      // Keep original when percent-encoding is malformed.
    }
    var lowered = decoded.toLowerCase();
    var normalized = lowered.replace(/[-_]/g, "");
    return Boolean(
      Object.prototype.hasOwnProperty.call(URL_CREDENTIAL_PARAMS, normalized) ||
      lowered.indexOf("x-amz-") === 0 ||
      lowered.indexOf("x-goog-") === 0
    );
  }

  function redactParamString(raw) {
    var parts = raw.split("&");
    var kept = [];
    for (var i = 0; i < parts.length; i += 1) {
      var pair = parts[i];
      if (!pair) continue;
      var eqIdx = pair.indexOf("=");
      var key = eqIdx === -1 ? pair : pair.slice(0, eqIdx);
      if (!isCredentialUrlParam(key)) kept.push(pair);
    }
    return kept.join("&");
  }

  function redactUrlCredentials(value) {
    if (typeof value !== "string" || !value) return value;
    var hashIdx = value.indexOf("#");
    var beforeHash = hashIdx === -1 ? value : value.slice(0, hashIdx);
    var fragment = hashIdx === -1 ? null : value.slice(hashIdx + 1);
    var queryIdx = beforeHash.indexOf("?");
    var base = queryIdx === -1 ? beforeHash : beforeHash.slice(0, queryIdx);
    var query = queryIdx === -1 ? null : beforeHash.slice(queryIdx + 1);

    var schemeIdx = base.indexOf("://");
    if (schemeIdx !== -1) {
      var authStart = schemeIdx + 3;
      var authEnd = base.indexOf("/", authStart);
      var authority = authEnd === -1 ? base.slice(authStart) : base.slice(authStart, authEnd);
      var atIdx = authority.lastIndexOf("@");
      if (atIdx !== -1) {
        base = base.slice(0, authStart) + authority.slice(atIdx + 1) + (authEnd === -1 ? "" : base.slice(authEnd));
      }
    }

    var out = base;
    if (query !== null) {
      var cleanQuery = redactParamString(query);
      if (cleanQuery) out += "?" + cleanQuery;
    }
    if (fragment !== null) {
      var cleanFragment = fragment.indexOf("=") !== -1 ? redactParamString(fragment) : fragment;
      if (cleanFragment) out += "#" + cleanFragment;
    }
    return out;
  }

  function isRedactedVersionOfUrl(authoritativeUrl, liveUrl) {
    if (typeof authoritativeUrl !== "string" || typeof liveUrl !== "string") return false;
    return authoritativeUrl === liveUrl || redactUrlCredentials(authoritativeUrl) === liveUrl;
  }

  function mergeLayerSource(baseLayer, liveLayer, updatedLayer) {
    var baseSource = baseLayer.source && typeof baseLayer.source === "object" ? baseLayer.source : null;
    var liveSource = liveLayer.source && typeof liveLayer.source === "object" ? liveLayer.source : null;
    if (!baseSource || !liveSource) return;

    var updatedSource = Object.assign({}, baseSource);
    var hasLiveGeojson = Boolean(
      (liveLayer.geojson && typeof liveLayer.geojson === "object") ||
      (liveLayer.metadata && typeof liveLayer.metadata === "object" && liveLayer.metadata.embeddedGeoJSON)
    );

    if (typeof baseSource.url === "string") {
      if (typeof liveSource.url === "string") {
        if (!isRedactedVersionOfUrl(baseSource.url, liveSource.url)) {
          updatedSource.url = liveSource.url;
        }
      } else if (
        (!Object.prototype.hasOwnProperty.call(liveSource, "url") || liveSource.url === undefined) &&
        hasLiveGeojson
      ) {
        // Source-backed committed edits remove source.url (embedEditedGeometry) so reload
        // keeps edited features instead of re-fetching the original remote dataset.
        delete updatedSource.url;
        if (updatedLayer.metadata && typeof updatedLayer.metadata === "object") {
          var cleanMeta = Object.assign({}, updatedLayer.metadata);
          delete cleanMeta.originalUrl;
          delete cleanMeta.localFileReloadable;
          delete cleanMeta.geometryEdited;
          if (liveLayer.metadata && typeof liveLayer.metadata === "object" && liveLayer.metadata.embeddedGeoJSON) {
            cleanMeta.embeddedGeoJSON = liveLayer.metadata.embeddedGeoJSON;
          }
          updatedLayer.metadata = cleanMeta;
        }
      }
    } else if (typeof liveSource.url === "string") {
      updatedSource.url = liveSource.url;
    }

    if (Array.isArray(liveSource.tiles) && Array.isArray(baseSource.tiles)) {
      var mergedTiles = [];
      for (var t = 0; t < liveSource.tiles.length; t += 1) {
        var liveTile = liveSource.tiles[t];
        var baseTile = baseSource.tiles[t];
        mergedTiles.push(
          isRedactedVersionOfUrl(baseTile, liveTile) ? baseTile : liveTile
        );
      }
      updatedSource.tiles = mergedTiles;
    }

    updatedLayer.source = updatedSource;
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
        var layerId = liveLayer.id !== undefined ? String(liveLayer.id) : null;
        var baseLayer = layerId !== null ? authById[layerId] : null;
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
        // Preserve committed GeoJSON geometry/attribute edits when present in the snapshot.
        if (liveLayer.geojson && typeof liveLayer.geojson === "object") {
          updatedLayer.geojson = liveLayer.geojson;
        }
        mergeLayerSource(baseLayer, liveLayer, updatedLayer);
        // Keep top-level project.styles consistent with live layer restyles so
        // hydrateProjectLayer does not override updatedLayer.style on reload.
        if (
          layerId !== null &&
          merged.styles &&
          typeof merged.styles === "object" &&
          Object.prototype.hasOwnProperty.call(merged.styles, layerId) &&
          Object.prototype.hasOwnProperty.call(liveLayer, "style")
        ) {
          var baseStyleStr = JSON.stringify(baseLayer.style);
          var liveStyleStr = JSON.stringify(liveLayer.style);
          var topStyleStr = JSON.stringify(merged.styles[layerId]);
          if (liveStyleStr !== baseStyleStr && liveStyleStr !== topStyleStr) {
            if (merged.styles === authoritative.styles) {
              merged.styles = Object.assign({}, authoritative.styles);
            }
            delete merged.styles[layerId];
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
