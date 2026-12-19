import {
  type ReactElement,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  arcgisLocatorRequiresStructuredInput,
  arcgisLocatorStructuredFields,
  destinationPoint,
  type GeocodeBbox,
  type GeocodeMatch,
  type GeocodeSuggestion,
  type GeocoderConfig,
  GeocoderServiceError,
  geocodeForward,
  geocodeSuggest,
  geocoderMinIntervalMs,
  geocoderSupportsSuggest,
  getGeocoderConfig,
  inheritsGeocoderDefaults,
  isShortMapLink,
  normalizeIndianPin,
  normalizeSearchBounds,
  parseDirectionalOffset,
  parseSpatialCodeOrCoords,
  type ParsedSpatialCode,
  resolveGeocoderConfig,
  useAppStore,
  useLayersWhen,
} from "@geolibre/core";
import { focusSearchResult, searchBounds, type MapEngine } from "@geolibre/map";
import { Input } from "@geolibre/ui";
import {
  Eye,
  EyeOff,
  Grid2x2,
  Hexagon,
  Info,
  Layers,
  Loader2,
  LocateFixed,
  MapPin,
  Scan,
  Search,
  SlidersHorizontal,
  Table2,
  X,
} from "lucide-react";
import { useResolvedGeocoderConfig } from "../../hooks/useResolvedGeocoderConfig";
import { formatLatLon, parseLatLon } from "../../lib/coordinates";
import { parseGridReference } from "../../lib/grid-reference";
import { type H3CellMatch, parseH3Cell } from "../../lib/h3-search";
import {
  activeSearchEpsgCode,
  looksLikeProjectedCoordinate,
  parseProjectedCoordinate,
} from "../../lib/projected-coordinate";
import {
  type FeatureSearchGroup,
  type FeatureSearchMatch,
  holdsOwnedSelection,
  MIN_FEATURE_QUERY_LENGTH,
  type OwnedSelection,
  searchLayerFeatures,
} from "../../lib/feature-search";
import { type LayerSearchMatch, searchProjectLayers } from "../../lib/layer-search";
import { flyToGeocodeMatch, selectFeatureMatch } from "../../lib/search-actions";
import { resolveSearchExtent, searchExtentKey } from "../../lib/search-extent";
import { StructuredLocatorSearchPopover } from "./StructuredLocatorSearchPopover";

interface LayerPanelPlaceSearchProps {
  mapControllerRef: RefObject<MapEngine | null>;
}

/** Fast-UI minimum debounce before firing a forward-geocode while typing. */
const DEBOUNCE_MS = 500;
/**
 * Debounce for the local attribute scan. Much shorter than the geocoder's,
 * because the work is local and capped: data results land while the network
 * call is still in flight, which is the point of running the two separately.
 */
const FEATURE_DEBOUNCE_MS = 120;
/** Cap the result list so the dropdown stays compact at the panel foot. */
const MAX_RESULTS = 6;
/**
 * Don't forward-geocode until the query is at least this many characters. The
 * local scan has its own minimum, `MIN_FEATURE_QUERY_LENGTH`, which
 * `searchLayerFeatures` enforces itself.
 */
const MIN_QUERY_LENGTH = 2;

type SearchStatus = "idle" | "loading" | "error" | "auth-error" | "empty";

function searchFailureStatus(error: unknown): "error" | "auth-error" {
  return error instanceof GeocoderServiceError && error.isAuthError ? "auth-error" : "error";
}

/**
 * One selectable row of the dropdown. Place, coordinate, and H3 rows come from
 * the geocoder half; feature rows come from the loaded layers. Keeping them in
 * one flat list is what lets the arrow keys walk the whole dropdown while the
 * two halves still render as visually separate groups.
 */
type SearchRow =
  | { kind: "layer"; match: LayerSearchMatch }
  | { kind: "feature"; match: FeatureSearchMatch }
  | { kind: "place"; match: GeocodeMatch }
  | {
      kind: "suggestion";
      suggestion: GeocodeSuggestion;
      /** The geocoder that suggested it, which must also resolve it. */
      config: GeocoderConfig;
      /** Extent used for `suggest`, kept in sync when resolving `magicKey`. */
      bounds?: GeocodeBbox;
    }
  | { kind: "coordinate"; match: GeocodeMatch }
  | { kind: "h3"; match: GeocodeMatch; cell: H3CellMatch }
  | { kind: "spatial-code"; match: GeocodeMatch; parsed: ParsedSpatialCode };

/**
 * A compact "Search places" geocoder input pinned to the bottom of the Layers
 * panel. It searches two things at once, independently:
 *
 * - **The data on the map.** The typed query is matched against the attributes
 *   of the loaded vector layers (`feature-search.ts`), grouped by layer at the
 *   top of the dropdown. This is local and capped, so it answers immediately,
 *   before the geocoder does. Selecting a feature selects it in the store and
 *   flies to it with the same highlight the attribute table uses.
 * - **Places.** The query is forward-geocoded through the configured provider
 *   and the matches are listed below the data groups; selecting one flies the
 *   map to the place and drops a marker.
 *
 * Three query forms bypass the geocoder entirely and resolve locally: a lat/lon
 * coordinate (see `coordinates.ts`), an MGRS/USNG or UTM grid reference (see
 * `grid-reference.ts`), and an H3 cell index in either spelling (see
 * `h3-search.ts`), the latter fitting the view to the cell and outlining it on
 * the map.
 */
export function LayerPanelPlaceSearch({
  mapControllerRef,
}: LayerPanelPlaceSearchProps): ReactElement {
  const { t } = useTranslation();
  // Per-instance id so multiple mounts never collide on the aria-controls link.
  const resultsId = `${useId()}-results`;
  const geocodingPrefs = useAppStore((s) => s.preferences.geocoding);
  const layerGroups = useAppStore((s) => s.layerGroups);
  const [query, setQuery] = useState("");
  // The layers are only scanned for a query long enough to search features, so
  // subscribe to them only then; an empty box ignores layer edits entirely.
  const layers = useLayersWhen(query.trim().length >= MIN_FEATURE_QUERY_LENGTH);
  const [layerMatches, setLayerMatches] = useState<LayerSearchMatch[]>([]);
  const [placeRows, setPlaceRows] = useState<SearchRow[]>([]);
  const [featureGroups, setFeatureGroups] = useState<FeatureSearchGroup[]>([]);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<SearchStatus>("idle");
  const [activeIndex, setActiveIndex] = useState(-1);
  const [structuredOpen, setStructuredOpen] = useState(false);
  const [limitToMapArea, setLimitToMapArea] = useState(false);
  const [extentRefreshNonce, setExtentRefreshNonce] = useState(0);
  const [lastPlaceFilterApplied, setLastPlaceFilterApplied] = useState(false);
  const [trackedMapBounds, setTrackedMapBounds] = useState<readonly number[] | undefined>(
    undefined,
  );
  const mapLocalOnly = useAppStore((s) => s.preferences.map.localOnly);
  const [runtimeDefaults, setRuntimeDefaults] = useState(() => getGeocoderConfig());
  useEffect(() => {
    const refresh = () => setRuntimeDefaults(getGeocoderConfig());
    window.addEventListener("geolibre:runtime-env-change", refresh);
    return () => window.removeEventListener("geolibre:runtime-env-change", refresh);
  }, []);
  const storeMapView = useAppStore((s) => (limitToMapArea ? s.mapView : undefined));
  const activeRenderer = useAppStore((s) => (limitToMapArea ? s.primaryRenderer : undefined));
  const abortRef = useRef<AbortController | null>(null);
  const searchDisposeRef = useRef<(() => void) | null>(null);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const structuredToggleRef = useRef<HTMLButtonElement>(null);
  const mapAreaToggleRef = useRef<HTMLButtonElement>(null);
  const lastPlaceSearchKeyRef = useRef<string>("");
  const lastFeatureSearchKeyRef = useRef<string>("");
  const lastObservedExtentKeyRef = useRef<string>("");
  // `open` read by the local scan's gate. It is a ref rather than a dependency
  // because the scan is also what opens the dropdown: as a dependency, the
  // first match would re-run the effect and schedule a second, identical scan.
  const openRef = useRef(false);
  // The query text a selection wrote into the input, so neither debounce effect
  // searches for the name it just filled in. It holds the text rather than a
  // "skip once" flag because both effects read it and neither would be the one
  // to clear it: the input's own onChange does that, which keeps the two halves
  // from depending on the order React happens to run them in.
  const settledQuery = useRef<string | null>(null);
  // The feature a search row selected, if one did. Selecting a feature row
  // writes the app-wide selection that the attribute table and the map's own
  // click-select share, so the identity is kept rather than a "this box did it"
  // flag: whatever selection is live by the time the box is cleared may no
  // longer be the one it made.
  const ownedSelection = useRef<OwnedSelection | null>(null);

  const baseGeocoderConfig = useResolvedGeocoderConfig(geocodingPrefs);
  const geocoderConfig = useMemo(() => {
    const defaults = runtimeDefaults;
    const inherit = inheritsGeocoderDefaults(geocodingPrefs);
    const providerId = inherit ? defaults.providerId : baseGeocoderConfig.providerId;
    const runtime = providerId === defaults.providerId ? defaults : undefined;
    const resolved =
      providerId === baseGeocoderConfig.providerId && !runtime?.baseUrl && !geocodingPrefs.baseUrl
        ? baseGeocoderConfig
        : resolveGeocoderConfig({
            ...geocodingPrefs,
            providerId,
            baseUrl: geocodingPrefs.baseUrl || runtime?.baseUrl,
            forwardEndpoint:
              geocodingPrefs.forwardEndpoint ||
              (geocodingPrefs.baseUrl ? undefined : runtime?.forwardEndpoint),
            reverseEndpoint: geocodingPrefs.reverseEndpoint || runtime?.reverseEndpoint,
            email: geocodingPrefs.email || runtime?.email,
          });
    return {
      ...resolved,
      localOnly: mapLocalOnly || geocodingPrefs.localOnly || defaults.localOnly,
      apiKey: resolved.apiKey || baseGeocoderConfig.apiKey || runtime?.apiKey,
    };
  }, [baseGeocoderConfig, geocodingPrefs, mapLocalOnly, runtimeDefaults]);
  const readCurrentRawBounds = useCallback((): readonly number[] | undefined => {
    const engine = mapControllerRef.current;
    // Trust a live map engine even when it reports no 2D bbox (for example a
    // 3D Cesium view) instead of falling back to a stale bbox left in the store
    // by a previous renderer.
    if (engine) return engine.readView().bbox;
    return useAppStore.getState().mapView.bbox;
  }, [mapControllerRef]);

  useEffect(() => {
    if (!limitToMapArea) {
      setTrackedMapBounds(undefined);
      return;
    }
    const syncBounds = () => {
      const next = readCurrentRawBounds();
      setTrackedMapBounds((prev) =>
        searchExtentKey(prev) === searchExtentKey(next) ? prev : next,
      );
    };
    syncBounds();
    const detach = mapControllerRef.current?.onCameraIdle?.(syncBounds);
    return () => {
      detach?.();
    };
  }, [limitToMapArea, storeMapView, activeRenderer, readCurrentRawBounds, mapControllerRef]);

  const resolvedExtent = useMemo(
    () => resolveSearchExtent(limitToMapArea, trackedMapBounds, geocoderConfig),
    [limitToMapArea, trackedMapBounds, geocoderConfig],
  );
  const extentKey = useMemo(
    () => (limitToMapArea ? searchExtentKey(trackedMapBounds) : ""),
    [limitToMapArea, trackedMapBounds],
  );
  const mapAreaNoticeText = useMemo(() => {
    if (!resolvedExtent.notice) return null;
    if (resolvedExtent.notice.kind === "provider-unsupported") {
      return t("layers.searchMapAreaProviderUnsupported", {
        provider: resolvedExtent.notice.providerLabel,
      });
    }
    if (resolvedExtent.notice.kind === "antimeridian") {
      return t("layers.searchMapAreaAntimeridianUnsupported");
    }
    return t("layers.searchMapAreaUnavailable");
  }, [resolvedExtent.notice, t]);
  const activeLocator =
    geocoderConfig.providerId === "arcgis-locator" ? geocoderConfig.locator : undefined;
  const structuredFields = useMemo(
    () => arcgisLocatorStructuredFields(activeLocator),
    [activeLocator],
  );
  const requiresStructured =
    geocoderConfig.providerId === "arcgis-locator" &&
    arcgisLocatorRequiresStructuredInput(activeLocator);
  const structuredFieldsKey = `${activeLocator?.id ?? ""}:${structuredFields.join(",")}`;

  // Honor the provider's request-spacing policy: the public Nominatim host
  // requires >=1.1s between requests, so the debounce never drops below that
  // for throttled endpoints (keyed/self-hosted endpoints keep the fast UI
  // default). resolveGeocoderConfig is cheap and pure, so memoizing on prefs
  // keeps this off the typing hot path.
  const debounceMs = useMemo(
    () => Math.max(DEBOUNCE_MS, geocoderMinIntervalMs(geocoderConfig.forwardEndpoint)),
    [geocoderConfig.forwardEndpoint],
  );

  const clearSearchResult = useCallback(() => {
    searchDisposeRef.current?.();
    searchDisposeRef.current = null;
  }, []);

  useEffect(() => {
    setStructuredOpen(false);
  }, [structuredFieldsKey]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      clearSearchResult();
      if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
    };
  }, [clearSearchResult]);

  const runSearch = useCallback(
    async (text: string) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setStatus("loading");
      setOpen(true);
      try {
        const config = geocoderConfig;
        const offset = parseDirectionalOffset(text);
        const targetText = offset?.target ?? text;
        const normalizedTarget = normalizeIndianPin(targetText) ?? targetText;
        const liveView = mapControllerRef.current?.readView();
        const storeView = useAppStore.getState().mapView;
        const currentRawBounds = limitToMapArea
          ? liveView
            ? liveView.bbox
            : storeView.bbox
          : undefined;
        const extent = resolveSearchExtent(limitToMapArea, currentRawBounds, config);
        lastPlaceSearchKeyRef.current = limitToMapArea ? searchExtentKey(currentRawBounds) : "";
        setLastPlaceFilterApplied(extent.placeFilterApplied);
        const center = liveView?.center ?? storeView.center;
        const zoom = liveView?.zoom ?? storeView.zoom;
        const rawViewBbox = liveView ? liveView.bbox : storeView.bbox;
        const normalizedView = normalizeSearchBounds(rawViewBbox);
        const viewBbox = normalizedView.kind === "valid" ? normalizedView.bounds : undefined;
        // A locator that suggests answers partial text cheaply; a suggestion is
        // resolved to a location only when it is picked (see handleSelect).
        const rows: SearchRow[] = geocoderSupportsSuggest(config)
          ? (
              await geocodeSuggest(normalizedTarget, {
                signal: controller.signal,
                config,
                limit: MAX_RESULTS,
                bounds: extent.placeBounds,
              })
            ).map((suggestion) => ({
              kind: "suggestion",
              suggestion,
              config,
              bounds: extent.placeBounds,
            }))
          : (
              await geocodeForward(normalizedTarget, {
                signal: controller.signal,
                config,
                limit: MAX_RESULTS,
                bounds: extent.placeBounds,
                biasLat: Number.isFinite(center?.[1]) ? center[1] : undefined,
                biasLon: Number.isFinite(center?.[0]) ? center[0] : undefined,
                zoom: Number.isFinite(zoom) ? zoom : undefined,
                viewBbox,
                searchScope: limitToMapArea ? "view" : "auto",
                softScope: true,
              })
            ).map((match) => ({
              kind: "place",
              match: offset
                ? {
                    ...destinationPoint(match, offset),
                    displayName:
                      text.slice(0, text.length - offset.target.length) + match.displayName,
                    score: match.score,
                  }
                : match,
            }));
        if (controller.signal.aborted) return;
        setPlaceRows(rows);
        setStatus(rows.length ? "idle" : "empty");
      } catch (error) {
        if (controller.signal.aborted) return;
        setPlaceRows([]);
        setStatus(searchFailureStatus(error));
      }
    },
    [geocoderConfig, limitToMapArea, mapControllerRef],
  );

  // The local half: match the query against the loaded layers' attributes. It
  // runs on its own short debounce, independent of the geocoder above, so the
  // data groups appear while the network call is still outstanding.
  useEffect(() => {
    openRef.current = open;
  }, [open]);

  useEffect(() => {
    if (settledQuery.current !== null) return;
    // Nothing reads the groups while the box is idle, and a layers change
    // re-runs this effect: without this gate every layer mutation (a refresh, a
    // time filter, a visibility toggle) would pay for a scan nobody sees.
    if (!openRef.current && !containerRef.current?.contains(document.activeElement)) return;
    const trimmed = query.trim();
    if (trimmed.length < MIN_FEATURE_QUERY_LENGTH) {
      setLayerMatches([]);
      setFeatureGroups([]);
      setActiveIndex(-1);
      return;
    }
    const handle = setTimeout(() => {
      // Re-check: a selection whose label matches the text already in the input
      // makes `setQuery` a no-op, so this effect never re-runs and its cleanup
      // never cancels this timer.
      if (settledQuery.current !== null) return;
      const matchedLayers = searchProjectLayers(layers, layerGroups, trimmed, {
        limit: MAX_RESULTS,
      });
      const currentRawBounds = limitToMapArea ? readCurrentRawBounds() : undefined;
      const normalizedBounds = limitToMapArea ? normalizeSearchBounds(currentRawBounds) : null;
      const featureBounds =
        normalizedBounds && normalizedBounds.kind !== "invalid"
          ? normalizedBounds.bounds
          : undefined;
      const liveViewBounds = limitToMapArea ? featureBounds : useAppStore.getState().mapView.bbox;
      lastFeatureSearchKeyRef.current = limitToMapArea ? searchExtentKey(currentRawBounds) : "";
      const groups = searchLayerFeatures(layers, trimmed, {
        groups: layerGroups,
        bounds: featureBounds,
        viewBbox: liveViewBounds,
      });
      setLayerMatches(matchedLayers);
      setFeatureGroups(groups);
      // A layers change re-runs this effect without touching `query`, so the
      // query-change effect below never gets to reset the highlight: rebuilding
      // the rows under a stale index could leave it past the end of the list.
      setActiveIndex(-1);
      // Only pop the dropdown open while the user is actively interacting here:
      // a later layer change re-runs this effect, and reopening then would be a
      // dropdown appearing out of nowhere.
      if (
        (matchedLayers.length > 0 || groups.length > 0) &&
        containerRef.current?.contains(document.activeElement)
      ) {
        setOpen(true);
      }
    }, FEATURE_DEBOUNCE_MS);
    return () => clearTimeout(handle);
  }, [
    query,
    layers,
    layerGroups,
    limitToMapArea,
    extentKey,
    extentRefreshNonce,
    readCurrentRawBounds,
  ]);

  // Panning or zooming while the filter is on only triggers a fresh place
  // search when the user is actively interacting with the box; panning while
  // closed leaves the dropdown shut until the input is focused again.
  useEffect(() => {
    const prevKey = lastObservedExtentKeyRef.current;
    lastObservedExtentKeyRef.current = extentKey;
    if (!limitToMapArea || !prevKey || prevKey === extentKey) return;
    if (settledQuery.current !== null || query.trim().length < MIN_QUERY_LENGTH) return;
    if (!openRef.current && !containerRef.current?.contains(document.activeElement)) return;
    setExtentRefreshNonce((n) => n + 1);
  }, [extentKey, limitToMapArea, query]);

  useEffect(() => {
    if (settledQuery.current !== null) return;
    const trimmed = query.trim();
    if (trimmed.length < MIN_QUERY_LENGTH) {
      abortRef.current?.abort();
      setPlaceRows([]);
      setActiveIndex(-1);
      setStatus("idle");
      setOpen(false);
      return;
    }
    setActiveIndex(-1);
    // H3 short-circuit: a query that parses as an H3 cell index (hexadecimal or
    // unsigned 64-bit integer) resolves locally to that cell's center, so the
    // exact cell is used rather than whatever the geocoder makes of the digits.
    const cell = parseH3Cell(trimmed);
    if (cell) {
      abortRef.current?.abort();
      setPlaceRows([
        {
          kind: "h3",
          cell,
          match: { lat: cell.lat, lon: cell.lon, displayName: cell.cell, score: null },
        },
      ]);
      setStatus("idle");
      setOpen(true);
      return;
    }
    // Grid-reference short-circuit: MGRS/USNG (`18SUJ2337106519`,
    // `18S UJ 23371 06519`) or UTM (`18N 323394 4307395`) resolves locally to
    // the referenced point, like a lat/lon below. Checked first because a UTM
    // zone letter would otherwise read as a hemisphere to the lat/lon parser.
    const grid = parseGridReference(trimmed);
    if (grid) {
      abortRef.current?.abort();
      setPlaceRows([
        {
          kind: "coordinate",
          match: {
            lat: grid.lat,
            lon: grid.lon,
            displayName: `${grid.label} (${formatLatLon({ lat: grid.lat, lon: grid.lon })})`,
            score: null,
          },
        },
      ]);
      setStatus("idle");
      setOpen(true);
      return;
    }
    // Coordinate short-circuit: a query that parses as lat/lon (DD, DMS, or DDM)
    // becomes a direct "go to coordinate" jump, resolved instantly with no
    // geocoder round-trip so the exact point (not the nearest named place) is
    // used. Cancel any in-flight forward-geocode from a previous keystroke.
    const coord = parseLatLon(trimmed);
    if (coord) {
      abortRef.current?.abort();
      setPlaceRows([
        {
          kind: "coordinate",
          match: { lat: coord.lat, lon: coord.lon, displayName: formatLatLon(coord), score: null },
        },
      ]);
      setStatus("idle");
      setOpen(true);
      return;
    }
    // Spatial code short-circuit (full OLC, viewport-relative short OLC, DIGIPIN, CS-* handles)
    const storeCenter = useAppStore.getState().mapView.center;
    const spatialCode = parseSpatialCodeOrCoords(trimmed, {
      referenceLon: Number.isFinite(storeCenter?.[0]) ? storeCenter[0] : undefined,
      referenceLat: Number.isFinite(storeCenter?.[1]) ? storeCenter[1] : undefined,
    });
    if (spatialCode) {
      abortRef.current?.abort();
      setPlaceRows([
        {
          kind: "spatial-code",
          parsed: spatialCode,
          match: {
            lat: spatialCode.lat,
            lon: spatialCode.lon,
            displayName: spatialCode.label,
            score: null,
            bbox: spatialCode.bbox,
          },
        },
      ]);
      setStatus("idle");
      setOpen(true);
      return;
    }
    const storeState = useAppStore.getState();
    const defaultEpsgCode = activeSearchEpsgCode(
      storeState.preferences,
      storeState.primaryRenderer,
    );
    if (looksLikeProjectedCoordinate(trimmed, defaultEpsgCode)) {
      let cancelled = false;
      let handle: ReturnType<typeof setTimeout> | undefined;
      abortRef.current?.abort();
      setPlaceRows([]);
      setStatus("loading");
      void parseProjectedCoordinate(trimmed, { defaultEpsgCode })
        .catch(() => null)
        .then((projected) => {
          if (cancelled || settledQuery.current !== null) return;
          if (projected) {
            setPlaceRows([
              {
                kind: "coordinate",
                match: {
                  lat: projected.lat,
                  lon: projected.lon,
                  displayName: projected.displayName,
                  score: null,
                },
              },
            ]);
            setStatus("idle");
            setOpen(true);
            return;
          }
          if (requiresStructured) {
            setPlaceRows([]);
            setStatus("idle");
            if (document.activeElement === inputRef.current) setOpen(true);
            return;
          }
          handle = setTimeout(() => {
            if (cancelled || settledQuery.current !== null) return;
            void runSearch(trimmed);
          }, debounceMs);
        });
      return () => {
        cancelled = true;
        if (handle !== undefined) clearTimeout(handle);
      };
    }
    // A multi-field-only organization locator has no single-line field to
    // search with a plain string; surface the structured form prompt instead
    // of sending a request to an unpublished SingleLine parameter.
    if (requiresStructured) {
      abortRef.current?.abort();
      setPlaceRows([]);
      setStatus("idle");
      if (document.activeElement === inputRef.current) setOpen(true);
      return;
    }
    // Enter the loading state now rather than when the timer fires. The local
    // scan can open the dropdown within FEATURE_DEBOUNCE_MS, long before the
    // geocoder's own (>=500ms) debounce, and until then the places half would
    // otherwise show a heading over nothing, or over the previous query's rows.
    abortRef.current?.abort();
    setPlaceRows([]);
    if (isShortMapLink(trimmed) || geocoderConfig.providerId === "none") {
      setStatus(isShortMapLink(trimmed) ? "error" : "idle");
      setOpen(true);
      return;
    }
    setStatus("loading");
    const handle = setTimeout(() => {
      // Same re-check as the local scan: a settled input must not be searched,
      // and a no-op `setQuery` leaves this timer for the cleanup to miss.
      if (settledQuery.current !== null) return;
      void runSearch(trimmed);
    }, debounceMs);
    return () => clearTimeout(handle);
  }, [
    query,
    debounceMs,
    runSearch,
    requiresStructured,
    limitToMapArea,
    extentRefreshNonce,
    geocoderConfig.providerId,
  ]);

  // The place half is a plain list only when the geocoder is idle; otherwise it
  // renders its own status line, which never hides the data groups above it.
  const showPlaceRows = status === "idle" && placeRows.length > 0;
  const showStructuredPrompt =
    requiresStructured &&
    query.trim().length >= MIN_QUERY_LENGTH &&
    !showPlaceRows &&
    status === "idle";
  // The heading labels the places half, so it appears only when that half has
  // something under it — a list, a spinner, or a message. Keeping it tied to
  // what renders rather than to the two minimum-length constants agreeing means
  // a query short enough for one half but not the other cannot strand it.
  const hasLocalMatches = layerMatches.length > 0 || featureGroups.length > 0;
  const showPlaceHeading =
    hasLocalMatches && (showPlaceRows || status !== "idle" || showStructuredPrompt);

  /**
   * Every selectable row, data groups first, in the order they render. Place
   * rows join only when they are actually on screen: a row the keyboard can
   * reach but the user cannot see would move the active highlight into nothing
   * and point `aria-activedescendant` at an id with no element.
   */
  const rows = useMemo<SearchRow[]>(
    () => [
      ...layerMatches.map((match): SearchRow => ({ kind: "layer", match })),
      ...featureGroups.flatMap((group) =>
        group.matches.map((match): SearchRow => ({ kind: "feature", match })),
      ),
      ...(showPlaceRows ? placeRows : []),
    ],
    [layerMatches, featureGroups, placeRows, showPlaceRows],
  );

  /** Reset the input and dropdown after a row has been acted on. */
  const settle = useCallback((label: string) => {
    // Abort the outstanding forward-geocode: the local scan answers on a much
    // shorter debounce, so a row can be picked while the network call is still
    // in flight, and letting it resolve would repopulate the dropdown with
    // results for a query the user has already moved on from.
    abortRef.current?.abort();
    settledQuery.current = label;
    setQuery(label);
    setLayerMatches([]);
    setPlaceRows([]);
    setFeatureGroups([]);
    setActiveIndex(-1);
    setStatus("idle");
    setOpen(false);
  }, []);

  const handleSelect = useCallback(
    (row: SearchRow) => {
      if (row.kind === "suggestion") {
        // Resolve the picked suggestion to its location, then show it as a
        // place. The box settles on the suggestion right away; a lookup that
        // fails or finds nothing reopens the dropdown to say so.
        // settle() aborts the search in flight, so it cannot land after this.
        settle(row.suggestion.text);
        const controller = new AbortController();
        abortRef.current = controller;
        geocodeForward(row.suggestion.text, {
          signal: controller.signal,
          config: row.config,
          magicKey: row.suggestion.magicKey,
          bounds: row.bounds,
          limit: 1,
        }).then(
          (matches) => {
            if (controller.signal.aborted) return;
            if (matches[0]) handleSelectRef.current({ kind: "place", match: matches[0] });
            else {
              setStatus("empty");
              setOpen(true);
            }
          },
          (error: unknown) => {
            if (controller.signal.aborted) return;
            setStatus(searchFailureStatus(error));
            setOpen(true);
          },
        );
        return;
      }
      const engine = mapControllerRef.current;
      // Drop the previous marker and cell outline unconditionally so neither is
      // ever orphaned when the map is briefly unavailable (mount/teardown/
      // headless) or when the next result is of a different kind.
      clearSearchResult();

      if (row.kind === "layer") {
        const store = useAppStore.getState();
        const liveLayer = store.layers.find((item) => item.id === row.match.layer.id);
        if (liveLayer) {
          if (!liveLayer.visible) {
            store.setLayerVisibility(liveLayer.id, true);
          }
          store.selectLayer(liveLayer.id);
          engine?.fitLayer(liveLayer);
        }
        settle(row.match.layer.name);
        return;
      }

      // A place, a coordinate, or a cell takes the box's attention off the
      // feature it had selected, so release that selection the way clearing the
      // box does — otherwise the map flies away while the old feature stays
      // selected and its highlight renders off-screen. A feature row replaces
      // the selection instead, so it keeps its own branch below.
      if (row.kind !== "feature") {
        const store = useAppStore.getState();
        if (holdsOwnedSelection(ownedSelection.current, store)) store.selectFeature(null);
        ownedSelection.current = null;
      }

      if (row.kind === "feature") {
        // Reuse the attribute table's path (`selectFeatureMatch`). The row comes
        // from a debounced scan, so its layer can have been removed since; then
        // nothing is selected and the box owns no selection.
        if (selectFeatureMatch(mapControllerRef.current, row.match)) {
          ownedSelection.current = {
            layerId: row.match.layerId,
            featureId: row.match.featureId,
          };
        }
        settle(row.match.value);
        return;
      }

      if (engine) {
        if (row.kind === "h3") {
          searchDisposeRef.current = engine.showSearchResult({
            type: "Polygon",
            coordinates: [row.cell.boundary],
          });
          const longitudes = row.cell.boundary.map((p) => p[0]);
          const latitudes = row.cell.boundary.map((p) => p[1]);
          engine.fitBounds([
            Math.min(...longitudes),
            Math.min(...latitudes),
            Math.max(...longitudes),
            Math.max(...latitudes),
          ]);
        } else if (row.kind === "spatial-code" || row.match.polygon) {
          const { lon, lat, bbox, polygon } = row.match;
          searchDisposeRef.current = focusSearchResult(
            engine,
            [lon, lat],
            searchBounds(bbox),
            row.kind === "spatial-code" ? row.parsed.polygon : polygon,
            undefined,
            row.kind === "spatial-code" ? 14 : 12,
          );
        } else {
          const center: [number, number] = [row.match.lon, row.match.lat];
          searchDisposeRef.current = engine.showSearchResult({
            type: "Point",
            coordinates: center,
          });
          // Frame the place's own extent when the geocoder reports one, so a
          // state or a country is seen whole and an address lands at street
          // level; only a result without one flies to a fixed zoom.
          flyToGeocodeMatch(engine, row.match);
        }
      }
      settle(row.match.displayName);
    },
    [clearSearchResult, mapControllerRef, settle],
  );
  // The resolved suggestion re-enters the latest handler, not the one captured
  // when the lookup started.
  const handleSelectRef = useRef(handleSelect);
  useEffect(() => {
    handleSelectRef.current = handleSelect;
  }, [handleSelect]);

  const handleToggleLayerVisibility = useCallback(
    (match: LayerSearchMatch) => {
      const store = useAppStore.getState();
      const liveLayer = store.layers.find((item) => item.id === match.layer.id);
      if (!liveLayer) return;
      const nextVisible = !liveLayer.visible;
      store.setLayerVisibility(liveLayer.id, nextVisible);
      if (nextVisible) {
        store.selectLayer(liveLayer.id);
        mapControllerRef.current?.fitLayer(liveLayer);
      }
    },
    [mapControllerRef],
  );

  const handleClear = useCallback(() => {
    abortRef.current?.abort();
    clearSearchResult();
    // Clearing the box clears what the box put on the map, and a picked feature
    // row leaves a live selection behind. Dropping it here takes the highlight
    // overlay with it, through the store rather than by touching MapLibre. Only
    // this box's own pick is dropped: Escape runs this handler too, and a
    // selection made in the attribute table or by clicking the map is not the
    // search box's to discard.
    const store = useAppStore.getState();
    if (holdsOwnedSelection(ownedSelection.current, store)) store.selectFeature(null);
    ownedSelection.current = null;
    settledQuery.current = null;
    lastPlaceSearchKeyRef.current = "";
    lastFeatureSearchKeyRef.current = "";
    setLastPlaceFilterApplied(false);
    setQuery("");
    setLayerMatches([]);
    setPlaceRows([]);
    setFeatureGroups([]);
    setActiveIndex(-1);
    setStatus("idle");
    setOpen(false);
  }, [clearSearchResult]);

  const hasRows = rows.length > 0;

  /**
   * Render one selectable row. `index` is the row's position in the flat
   * `rows` list, which is what the keyboard navigation and `aria-activedescendant`
   * address.
   */
  const renderRow = (row: SearchRow, index: number): ReactElement => {
    if (row.kind === "layer") {
      const { layer, groupName } = row.match;
      return (
        <div
          key={`layer-${layer.id}-${index}`}
          role="option"
          aria-selected={index === activeIndex}
          id={`${resultsId}-option-${index}`}
          className={`flex w-full items-center gap-1 px-2 py-1 text-xs hover:bg-muted ${
            index === activeIndex ? "bg-muted" : ""
          }`}
          onMouseEnter={() => setActiveIndex(index)}
        >
          <button
            type="button"
            className="flex min-w-0 flex-1 items-start gap-2 rounded px-1 py-0.5 text-start"
            onMouseDown={(event) => {
              event.preventDefault();
              handleSelect(row);
            }}
          >
            <Layers className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="line-clamp-2 block">{layer.name}</span>
              {groupName ? (
                <span className="block truncate text-[10px] text-muted-foreground">
                  {groupName}
                </span>
              ) : null}
            </span>
          </button>
          <button
            type="button"
            className="shrink-0 rounded p-1 text-muted-foreground hover:bg-background hover:text-foreground"
            aria-label={layer.visible ? t("layers.hideLayer") : t("layers.showLayer")}
            title={layer.visible ? t("layers.hideLayer") : t("layers.showLayer")}
            onMouseDown={(event) => {
              event.preventDefault();
              event.stopPropagation();
              handleToggleLayerVisibility(row.match);
            }}
          >
            {layer.visible ? (
              <Eye className="h-3.5 w-3.5 text-primary" />
            ) : (
              <EyeOff className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
      );
    }

    return (
      <button
        key={`${row.kind}-${index}`}
        type="button"
        role="option"
        aria-selected={index === activeIndex}
        id={`${resultsId}-option-${index}`}
        className={`flex w-full items-start gap-2 px-3 py-1.5 text-start text-xs hover:bg-muted ${
          index === activeIndex ? "bg-muted" : ""
        }`}
        // Use mousedown so the selection runs before the input's blur handler
        // closes the dropdown.
        onMouseDown={(event) => {
          event.preventDefault();
          handleSelect(row);
        }}
        onMouseEnter={() => setActiveIndex(index)}
      >
        {row.kind === "feature" ? (
          <Table2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : row.kind === "h3" ? (
          <Hexagon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : row.kind === "spatial-code" ? (
          <Grid2x2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : row.kind === "coordinate" ? (
          <LocateFixed className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <MapPin className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        )}
        {row.kind === "suggestion" ? (
          <span className="line-clamp-2">{row.suggestion.text}</span>
        ) : row.kind === "feature" ? (
          <span className="min-w-0 flex-1">
            <span className="flex items-center justify-between gap-1">
              <span className="line-clamp-2 block">{row.match.value}</span>
              {row.match.inView ? (
                <span className="shrink-0 rounded bg-emerald-500/15 px-1 py-0.5 text-[9px] font-medium text-emerald-700 dark:text-emerald-300">
                  In view
                </span>
              ) : null}
            </span>
            <span className="block truncate text-[10px] text-muted-foreground">
              {row.match.field}
            </span>
          </span>
        ) : row.kind === "place" &&
          (row.match.entityType ||
            row.match.inView ||
            row.match.locationCodes?.digipin ||
            row.match.locationCodes?.olc) ? (
          <span className="min-w-0 flex-1">
            <span className="flex items-center justify-between gap-1">
              <span className="line-clamp-2 block">{row.match.displayName}</span>
              {row.match.inView ? (
                <span className="shrink-0 rounded bg-emerald-500/15 px-1 py-0.5 text-[9px] font-medium text-emerald-700 dark:text-emerald-300">
                  In view
                </span>
              ) : null}
            </span>
            <span className="block truncate text-[10px] text-muted-foreground">
              {[
                row.match.entityType,
                row.match.locationCodes?.digipin,
                row.match.locationCodes?.olc,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </span>
        ) : (
          <span className="line-clamp-2">
            {row.kind === "h3"
              ? t("layers.searchPlacesGoToH3Cell", {
                  cell: row.cell.cell,
                  resolution: row.cell.resolution,
                })
              : row.kind === "spatial-code"
                ? t("layers.searchPlacesGoToSpatialCode", {
                    label: row.parsed.label,
                  })
                : row.kind === "coordinate"
                  ? t("layers.searchPlacesGoToCoordinate", {
                      coordinate: row.match.displayName,
                    })
                  : row.match.displayName}
          </span>
        )}
      </button>
    );
  };

  // Flat row index each group starts at: the groups render in order and every
  // group's rows are contiguous, so a running total is all it takes to keep the
  // grouped markup addressing the one flat index space the keyboard walks.
  const featureOffset = layerMatches.length;
  const groupOffsets = featureGroups.reduce<number[]>((offsets, _group, index) => {
    offsets.push(
      index === 0 ? featureOffset : offsets[index - 1] + featureGroups[index - 1].matches.length,
    );
    return offsets;
  }, []);
  /** Row index of the first place row: every feature row precedes them. */
  const placeOffset = rows.length - placeRows.length;

  const scheduleClose = useCallback((relatedTarget: EventTarget | null) => {
    if (containerRef.current?.contains(relatedTarget as Node | null)) return;
    if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
    blurTimerRef.current = setTimeout(() => setOpen(false), 150);
  }, []);

  return (
    <div ref={containerRef} className="relative space-y-1.5 p-2">
      {structuredOpen && structuredFields.length > 0 ? (
        <StructuredLocatorSearchPopover
          locatorName={activeLocator?.name || activeLocator?.url || ""}
          fields={structuredFields}
          config={geocoderConfig}
          maxResults={MAX_RESULTS}
          limitToMapArea={limitToMapArea}
          readMapBounds={readCurrentRawBounds}
          toggleRef={structuredToggleRef}
          mapAreaToggleRef={mapAreaToggleRef}
          onSelectMatch={(match) => handleSelect({ kind: "place", match })}
          onClose={() => {
            setStructuredOpen(false);
            structuredToggleRef.current?.focus();
          }}
        />
      ) : open ? (
        <div className="absolute bottom-full start-2 end-2 z-20 mb-1 overflow-hidden rounded-md border bg-popover text-popover-foreground shadow-md">
          <div
            id={resultsId}
            role="listbox"
            aria-label={t("layers.searchPlaces")}
            className="max-h-60 overflow-auto"
          >
            {layerMatches.length > 0 ? (
              <div role="group" aria-label={t("layers.searchLayersGroup")}>
                <div className="border-b bg-muted/50 px-3 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                  {t("layers.searchLayersGroup")}
                </div>
                <div className="py-1">
                  {layerMatches.map((match, offset) => renderRow({ kind: "layer", match }, offset))}
                </div>
              </div>
            ) : null}
            {featureGroups.map((group, groupIndex) => (
              <div key={group.layerId} role="group" aria-label={group.layerName}>
                <div className="flex items-baseline gap-1 border-b bg-muted/50 px-3 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                  <span className="truncate">{group.layerName}</span>
                  {group.truncated ? (
                    <span className="shrink-0 normal-case tracking-normal opacity-80">
                      {t("layers.searchFeaturesPartial")}
                    </span>
                  ) : null}
                </div>
                <div className="py-1">
                  {group.matches.map((match, offset) =>
                    renderRow({ kind: "feature", match }, groupOffsets[groupIndex] + offset),
                  )}
                </div>
              </div>
            ))}
            {/* The places half keeps its own heading only when data groups sit
                above it, so a query with no data match looks exactly as before. */}
            {showPlaceHeading ? (
              <div className="border-b border-t bg-muted/50 px-3 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                {t("layers.searchPlacesGroup")}
              </div>
            ) : null}
            {status === "loading" ? (
              <div className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t("layers.searchPlacesSearching")}
              </div>
            ) : status === "error" || status === "auth-error" ? (
              <div className="px-3 py-2 text-xs text-destructive">
                {status === "auth-error"
                  ? t("geocode.authRequired")
                  : isShortMapLink(query)
                    ? "Short Google Maps link. Paste the full map URL or coordinates."
                    : t("layers.searchPlacesError")}
              </div>
            ) : status === "empty" ? (
              <div className="px-3 py-2 text-xs text-muted-foreground">
                {lastPlaceFilterApplied
                  ? t("layers.searchPlacesNoResultsInArea")
                  : t("layers.searchPlacesNoResults")}
              </div>
            ) : showStructuredPrompt ? (
              <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-muted-foreground">
                <span>{t("layers.searchStructuredNotice")}</span>
                <button
                  type="button"
                  className="shrink-0 font-medium text-primary hover:underline"
                  onFocus={() => {
                    if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
                  }}
                  onBlur={(event) => scheduleClose(event.relatedTarget)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setOpen(false);
                    setStructuredOpen(true);
                  }}
                >
                  {t("layers.searchStructuredOpen")}
                </button>
              </div>
            ) : showPlaceRows ? (
              <div className="py-1">
                {placeRows.map((row, offset) => renderRow(row, placeOffset + offset))}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
      <div className="relative">
        <Search className="pointer-events-none absolute start-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-autocomplete="list"
          aria-controls={hasRows ? resultsId : undefined}
          aria-activedescendant={
            hasRows && activeIndex >= 0 ? `${resultsId}-option-${activeIndex}` : undefined
          }
          value={query}
          placeholder={t("layers.searchPlacesPlaceholder")}
          aria-label={t("layers.searchPlaces")}
          className={`h-8 ps-7 text-xs ${structuredFields.length > 0 && query ? "pe-12" : "pe-7"}`}
          onChange={(event) => {
            // The user editing the text is what ends a selection's hold on the
            // input, wherever the effects happen to run in the commit.
            settledQuery.current = null;
            setQuery(event.target.value);
          }}
          onFocus={() => {
            if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
            if (
              limitToMapArea &&
              settledQuery.current === null &&
              query.trim().length >= MIN_QUERY_LENGTH
            ) {
              const liveBounds = readCurrentRawBounds();
              const currentKey = searchExtentKey(liveBounds);
              setTrackedMapBounds((prev) =>
                searchExtentKey(prev) === currentKey ? prev : liveBounds,
              );
              if (
                currentKey !== lastPlaceSearchKeyRef.current ||
                currentKey !== lastFeatureSearchKeyRef.current
              ) {
                openRef.current = true;
                setOpen(true);
                setExtentRefreshNonce((n) => n + 1);
                return;
              }
            }
            if (hasRows || status !== "idle" || showStructuredPrompt) setOpen(true);
          }}
          onBlur={(event) => scheduleClose(event.relatedTarget)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" && hasRows) {
              event.preventDefault();
              setOpen(true);
              setActiveIndex((i) => Math.min(i + 1, rows.length - 1));
            } else if (event.key === "ArrowUp" && hasRows) {
              event.preventDefault();
              setActiveIndex((i) => Math.max(i - 1, 0));
            } else if (event.key === "Enter" && hasRows) {
              event.preventDefault();
              const row = rows[activeIndex >= 0 ? activeIndex : 0];
              if (row) handleSelect(row);
            } else if (event.key === "Escape") {
              handleClear();
            }
          }}
        />
        <div className="absolute end-1.5 top-1/2 flex -translate-y-1/2 items-center gap-0.5">
          {query ? (
            <button
              type="button"
              className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label={t("layers.searchPlacesClear")}
              title={t("layers.searchPlacesClear")}
              onClick={handleClear}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          ) : null}
          {structuredFields.length > 0 ? (
            <button
              ref={structuredToggleRef}
              type="button"
              className={`rounded p-0.5 hover:bg-muted hover:text-foreground ${
                structuredOpen ? "bg-muted text-foreground" : "text-muted-foreground"
              }`}
              aria-label={t("layers.searchStructuredToggle")}
              aria-expanded={structuredOpen}
              title={t("layers.searchStructuredToggle")}
              onClick={() => {
                setOpen(false);
                setStructuredOpen((prev) => !prev);
              }}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
            </button>
          ) : null}
        </div>
      </div>
      <div className="flex items-center justify-between gap-1.5">
        <button
          ref={mapAreaToggleRef}
          type="button"
          aria-pressed={limitToMapArea}
          title={t("layers.searchCurrentMapAreaTitle")}
          className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] transition-colors ${
            limitToMapArea
              ? "border-primary/40 bg-primary/10 font-medium text-primary"
              : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground"
          }`}
          onMouseDown={(event) => event.preventDefault()}
          onFocus={() => {
            if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
          }}
          onBlur={(event) => scheduleClose(event.relatedTarget)}
          onClick={() => {
            const next = !limitToMapArea;
            setLimitToMapArea(next);
            setTrackedMapBounds(next ? readCurrentRawBounds() : undefined);
            if (
              !structuredOpen &&
              settledQuery.current === null &&
              query.trim().length >= MIN_QUERY_LENGTH
            ) {
              openRef.current = true;
              setOpen(true);
            }
          }}
        >
          <Scan className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{t("layers.searchCurrentMapArea")}</span>
        </button>
      </div>
      {mapAreaNoticeText ? (
        <p
          role="status"
          className="flex items-start gap-1 text-[11px] leading-snug text-amber-600 dark:text-amber-500"
        >
          <Info className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{mapAreaNoticeText}</span>
        </p>
      ) : null}
    </div>
  );
}
