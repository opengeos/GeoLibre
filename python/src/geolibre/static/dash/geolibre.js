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

  function DashMap(props) {
    var React = window.React;
    var dash = window.dash_component_api;
    var iframeRef = React.useRef(null);
    // The app posts "geolibre:ready" once per load, so a project change on an
    // already-mounted iframe (same src) has to push the new project itself.
    // Mirrors the anywidget front end's ready flag + onProjectChange push.
    var readyRef = React.useRef(false);
    var seqRef = React.useRef(0);
    // Latest live project snapshot reported by the app via geolibre:state, so a
    // chrome-only iframe reload preserves user camera/visibility edits while an
    // explicit Python props.project update stays authoritative.
    var liveProjectRef = React.useRef(null);
    var lastPropsProjectRef = React.useRef(props.project);
    if (props.project !== lastPropsProjectRef.current) {
      lastPropsProjectRef.current = props.project;
      liveProjectRef.current = null;
    }
    // Latest props for the async message handler; refreshed after every render
    // (this effect is declared first, so the effects below see fresh props).
    var propsRef = React.useRef(props);
    React.useEffect(function () { propsRef.current = props; });
    var sendProject = React.useCallback(function () {
      var iframe = iframeRef.current;
      if (!iframe || !iframe.contentWindow) return;
      seqRef.current += 1;
      iframe.contentWindow.postMessage({
        type: "geolibre:load-project",
        project: liveProjectRef.current || propsRef.current.project,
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
          if (readyRef.current && data.project) {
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
