import { godsEyeViewRuntime } from "../builtin-plugin-panels";
import { GODS_EYE_VIEW_PLUGIN_ID } from "../plugin-ids";
export { GODS_EYE_VIEW_PLUGIN_ID } from "../plugin-ids";
import { builtInPluginProperties } from "../builtin-plugin-metadata";
import { createCzmlLayer, useAppStore } from "@geolibre/core";
import type { CesiumSceneHandle } from "@geolibre/map";
import type { GeoLibreAppAPI, GeoLibrePlugin, GeoLibrePluginCredentials } from "../types";
import {
  czmlPacketsToAttributeGeoJson,
  CELESTRAK_CORE_SAMPLE_STEP_SECONDS,
  fetchCelestrakSatelliteCatalogCzml,
  fetchUsgsEarthquakeCzml,
  type CzmlTimeWindow,
} from "./gods-eye-view-feeds";
import {
  fetchDamsCzml,
  fetchDatacentersCzml,
  fetchOsmInfrastructureCzml,
  fetchRadioBrowserCzml,
  fetchSubmarineCablesCzml,
  RADIO_CATEGORIES,
  type GodsEyeViewFeedPayload,
  type RadioCategory,
} from "./gods-eye-view-catalog-feeds";
import { GodsEyeViewDenseCatalog } from "./gods-eye-view-dense";
import { fetchActiveFiresCzml } from "./gods-eye-view-fire-feeds";
import { fetchBikeShareCzml, fetchSpaceMissionsCzml } from "./gods-eye-view-global-feeds";
import {
  ALPR_MAX_VIEW_SPAN_DEGREES,
  ALPR_QUERY_SNAP_DEGREES,
  clearStreetTrafficRoadCache,
  fetchMappedAlprCzml,
  fetchStreetTrafficCzml,
  type StreetTrafficFlowStatus,
  TRAFFIC_MAX_VIEW_SPAN_DEGREES,
  TRAFFIC_QUERY_SNAP_DEGREES,
  viewportBoundsKey,
  viewportQueryBounds,
} from "./gods-eye-view-viewport-feeds";
import { OVERPASS_REQUEST_TIMEOUT_MS } from "./osm-downloader-api";
import {
  AIRCRAFT_MODEL_ALL_LIMIT,
  AIRCRAFT_MODEL_PROXIMITY_LIMIT,
  type AircraftModelMode,
  fetchMilitaryFlightsCzml,
  fetchOpenSkyCzml,
  selectNearestAircraftIds,
  viewportCenter,
} from "./gods-eye-view-aircraft-feeds";
import {
  CCTV_MAX_VIEW_SPAN_DEGREES,
  CCTV_PREVIEW_MODES,
  CCTV_QUERY_SNAP_DEGREES,
  cctvShowPreviews,
  type CctvPreviewMode,
  fetchCctvCzml,
} from "./gods-eye-view-cctv-feeds";
import { fetchTransitCzml } from "./gods-eye-view-transit-feeds";
import {
  GODS_EYE_VIEW_KEY_PROVIDERS,
  readStoredGodsEyeViewKey,
  resolveGodsEyeViewKey,
  writeStoredGodsEyeViewKey,
  type GodsEyeViewKeyProvider,
} from "./gods-eye-view-keys";
import {
  AIS_MAX_VIEW_SPAN_DEGREES,
  AIS_QUERY_SNAP_DEGREES,
  AisStreamClient,
  vesselsToCzml,
} from "./gods-eye-view-vessel-feeds";
import { withSelectChevron } from "../panel-dom";

export const GODS_EYE_VIEW_EARTHQUAKES_FLAG = "godsEyeViewEarthquakes";
export const GODS_EYE_VIEW_SATELLITES_FLAG = "godsEyeViewSatellites";
export const GODS_EYE_VIEW_DENSE_SATELLITES_FLAG = "godsEyeViewDenseSatellites";
export const GODS_EYE_VIEW_RADIO_FLAG = "godsEyeViewRadio";
export const GODS_EYE_VIEW_DATACENTERS_FLAG = "godsEyeViewDatacenters";
export const GODS_EYE_VIEW_DAMS_FLAG = "godsEyeViewDams";
export const GODS_EYE_VIEW_CABLES_FLAG = "godsEyeViewCables";
export const GODS_EYE_VIEW_OSM_INFRASTRUCTURE_FLAG = "godsEyeViewOsmInfrastructure";
export const GODS_EYE_VIEW_BIKE_SHARE_FLAG = "godsEyeViewBikeShare";
export const GODS_EYE_VIEW_SPACE_MISSIONS_FLAG = "godsEyeViewSpaceMissions";
export const GODS_EYE_VIEW_ACTIVE_FIRES_FLAG = "godsEyeViewActiveFires";
export const GODS_EYE_VIEW_STREET_TRAFFIC_FLAG = "godsEyeViewStreetTraffic";
export const GODS_EYE_VIEW_MAPPED_ALPR_FLAG = "godsEyeViewMappedAlpr";
export const GODS_EYE_VIEW_FLIGHTS_FLAG = "godsEyeViewFlights";
export const GODS_EYE_VIEW_MILITARY_FLIGHTS_FLAG = "godsEyeViewMilitaryFlights";
export const GODS_EYE_VIEW_CCTV_FLAG = "godsEyeViewCctv";
export const GODS_EYE_VIEW_TRANSIT_FLAG = "godsEyeViewTransit";
export const GODS_EYE_VIEW_VESSELS_FLAG = "godsEyeViewVessels";

// The aircraft feeds refresh every 15–30 seconds. Individual descriptors still
// decide whether they are due, so this inexpensive scheduler does not increase
// the cadence of the slower catalogs.
const REFRESH_TICK_MS = 5_000;
const FAILURE_RETRY_COOLDOWN_MS = 60_000;
const VIEWPORT_REFRESH_DEBOUNCE_MS = 400;
const ARC_DURATION_MS = 3 * 60 * 60_000;

const FEED_GROUPS = ["movement", "cameras", "infrastructure", "events", "utilities"] as const;
type FeedGroup = (typeof FEED_GROUPS)[number];

interface FeedFetchContext {
  signal: AbortSignal;
  window: CzmlTimeWindow;
  bounds: [number, number, number, number] | null;
  zoom: number | null;
  /** The feed's option values, every declared option resolved to a choice. */
  options: Readonly<Record<string, string>>;
}

/**
 * A per-feed choice offered under the feed's row, such as the radio category.
 * A project persists only the choices that differ from the default.
 */
interface FeedOptionDescriptor {
  id: string;
  label: readonly [key: string, fallback: string];
  choices: readonly { value: string; label: readonly [key: string, fallback: string] }[];
  defaultValue: string;
}

/** A translatable status line: key, English fallback, interpolation params. */
type StatusMessage = readonly [
  key: string,
  fallback: string,
  params?: Record<string, string | number>,
];

interface FeedDescriptor {
  group: FeedGroup;
  label: readonly [key: string, fallback: string];
  attribution: string;
  /** A function when the cadence depends on runtime state, such as a key. */
  refreshIntervalMs: number | (() => number);
  timeoutMs: number;
  flag: string;
  defaultEnabled: boolean;
  ownsClockWindow?: boolean;
  /** The layer shows nothing without this provider's key, so it is not fetched. */
  requiresKey?: GodsEyeViewKeyProvider;
  /** Keys that change what the layer shows, so saving one refreshes it. */
  usesKeys?: readonly GodsEyeViewKeyProvider[];
  viewportKey?: (bounds: FeedFetchContext["bounds"], zoom: number | null) => string;
  hasQueryableViewport?: (bounds: FeedFetchContext["bounds"]) => boolean;
  /** A feed-specific status line that takes precedence over "Last updated". */
  status?: (enabled: boolean) => StatusMessage | null;
  /** Release what the feed holds outside the layer, such as an open socket. */
  dispose?: () => void;
  /** Choices that change what the feed shows; changing one refreshes it. */
  options?: readonly FeedOptionDescriptor[];
  fetch: (context: FeedFetchContext) => Promise<GodsEyeViewFeedPayload>;
}

/** Why Street Traffic is uncolored although a TomTom key is configured. */
let trafficFlowStatus: StreetTrafficFlowStatus | null = null;

const aisClient = new AisStreamClient({
  onStateChange(state) {
    renderPanel();
    // The first reports arrive within a second or two of the subscription; draw
    // them then rather than on the next scheduled refresh.
    if (state === "live") setTimeout(() => void refreshFeed("vessels"), 2_000);
  },
});

function aisQueryBounds(bounds: FeedFetchContext["bounds"]) {
  return viewportQueryBounds(bounds, AIS_MAX_VIEW_SPAN_DEGREES, AIS_QUERY_SNAP_DEGREES);
}

/** The radio categories' labels, with upstream's panel wording as the fallback. */
const RADIO_CATEGORY_LABELS: Record<RadioCategory, readonly [key: string, fallback: string]> = {
  all: ["panel.godsEyeView.options.radioCategories.all", "All"],
  news: ["panel.godsEyeView.options.radioCategories.news", "News"],
  talk: ["panel.godsEyeView.options.radioCategories.talk", "Talk"],
  weather: ["panel.godsEyeView.options.radioCategories.weather", "Weather / emergency"],
  "public-safety": ["panel.godsEyeView.options.radioCategories.publicSafety", "Public safety"],
  "aviation-marine": [
    "panel.godsEyeView.options.radioCategories.aviationMarine",
    "Aviation / marine",
  ],
  "traffic-transit": [
    "panel.godsEyeView.options.radioCategories.trafficTransit",
    "Traffic / transit",
  ],
  music: ["panel.godsEyeView.options.radioCategories.music", "Music"],
  other: ["panel.godsEyeView.options.radioCategories.other", "Other"],
};

const AIRCRAFT_MODEL_OPTION: FeedOptionDescriptor = {
  id: "models",
  label: ["panel.godsEyeView.options.flightModels", "3D models"],
  choices: [
    {
      value: "off" satisfies AircraftModelMode,
      label: ["panel.godsEyeView.options.flightModelsOff", "Off (markers only)"],
    },
    {
      value: "proximity" satisfies AircraftModelMode,
      label: ["panel.godsEyeView.options.flightModelsProximity", "Nearest"],
    },
    {
      value: "all" satisfies AircraftModelMode,
      label: ["panel.godsEyeView.options.flightModelsAll", "All"],
    },
  ],
  defaultValue: "off" satisfies AircraftModelMode,
};

/**
 * The complete contract for every feed.
 *
 * Keeping registration, presentation, persistence and dispatch together makes
 * adding a feed one typed object instead of edits to parallel records. In
 * particular, there is no catch-all branch that can silently send a new feed
 * through the OSM infrastructure loader.
 */
const FEED_DESCRIPTORS = {
  flights: {
    group: "movement",
    label: ["panel.godsEyeView.flights", "Live flights"],
    attribution: "Live flights: © OpenSky Network; aircraft details: ADSBDB",
    refreshIntervalMs: 30_000,
    timeoutMs: 20_000,
    flag: GODS_EYE_VIEW_FLIGHTS_FLAG,
    defaultEnabled: false,
    options: [AIRCRAFT_MODEL_OPTION],
    viewportKey: (bounds) => aircraftViewportKey("flights", bounds),
    hasQueryableViewport: () => false,
    fetch: ({ signal, window, bounds, options }) =>
      fetchOpenSkyCzml(window, {
        signal,
        bounds,
        modelMode: options.models as AircraftModelMode,
      }),
  },
  militaryFlights: {
    group: "movement",
    label: ["panel.godsEyeView.militaryFlights", "Military flights"],
    attribution: "Military flights: adsb.lol, ODbL; aircraft details: ADSBDB",
    refreshIntervalMs: 15_000,
    timeoutMs: 20_000,
    flag: GODS_EYE_VIEW_MILITARY_FLIGHTS_FLAG,
    defaultEnabled: false,
    options: [AIRCRAFT_MODEL_OPTION],
    viewportKey: (bounds) => aircraftViewportKey("militaryFlights", bounds),
    hasQueryableViewport: () => false,
    fetch: ({ signal, window, bounds, options }) =>
      fetchMilitaryFlightsCzml(window, {
        signal,
        bounds,
        modelMode: options.models as AircraftModelMode,
      }),
  },
  satellites: {
    group: "movement",
    label: ["panel.godsEyeView.satellites", "Satellites"],
    attribution: "Satellites: CelesTrak (celestrak.org), Dr. T.S. Kelso",
    // CelesTrak asks clients not to retrieve the same data more often than every
    // two hours. Six catalog requests every ten minutes would be needlessly rude.
    refreshIntervalMs: 2 * 60 * 60_000,
    timeoutMs: 20_000,
    flag: GODS_EYE_VIEW_SATELLITES_FLAG,
    defaultEnabled: true,
    ownsClockWindow: true,
    async fetch({ signal, window }) {
      const packets = await fetchCelestrakSatelliteCatalogCzml({
        ...window,
        signal,
        // Five-minute samples interpolate smoothly while keeping the core
        // CZML layer below autosave's 10 MiB snapshot limit. A selected orbit
        // still uses the full TLE with SGP4, independent of this.
        stepSeconds: CELESTRAK_CORE_SAMPLE_STEP_SECONDS,
        maxSatellites: 2_000,
      });
      return { packets, attributes: czmlPacketsToAttributeGeoJson(packets) };
    },
  },
  bikeShare: {
    group: "movement",
    label: ["panel.godsEyeView.bikeShare", "Bike share"],
    attribution: "Bike share: GBFS feeds from participating public systems",
    refreshIntervalMs: 5 * 60_000,
    timeoutMs: 60_000,
    flag: GODS_EYE_VIEW_BIKE_SHARE_FLAG,
    defaultEnabled: false,
    fetch: ({ signal }) => fetchBikeShareCzml({ signal }),
  },
  vessels: {
    group: "movement",
    label: ["panel.godsEyeView.vessels", "Live AIS vessels"],
    attribution: "Live vessels: AISStream.io",
    // A snapshot of the open socket, so this costs no request.
    refreshIntervalMs: 10_000,
    timeoutMs: 20_000,
    flag: GODS_EYE_VIEW_VESSELS_FLAG,
    defaultEnabled: false,
    requiresKey: "aisstream",
    usesKeys: ["aisstream"],
    viewportKey: (bounds) =>
      viewportBoundsKey(bounds, AIS_MAX_VIEW_SPAN_DEGREES, AIS_QUERY_SNAP_DEGREES),
    hasQueryableViewport: (bounds) => aisQueryBounds(bounds) !== null,
    status(enabled) {
      if (!resolveGodsEyeViewKey(credentials, "aisstream")) {
        return [
          "panel.godsEyeView.vesselsKeyRequired",
          "Add an AISStream API key under API keys to stream vessels.",
        ];
      }
      if (!enabled) return null;
      if (!aisQueryBounds(appRef?.getViewBounds?.() ?? null)) {
        return [
          "panel.godsEyeView.vesselsZoomIn",
          "Zoom in to a view less than {{span}}° across to stream vessels.",
          { span: AIS_MAX_VIEW_SPAN_DEGREES },
        ];
      }
      const { state } = aisClient.snapshot();
      if (state === "keyRejected") {
        return ["panel.godsEyeView.vesselsKeyRejected", "AISStream rejected the API key."];
      }
      if (state === "connecting" || state === "reconnecting") {
        return ["panel.godsEyeView.vesselsConnecting", "Connecting to AISStream…"];
      }
      return null;
    },
    dispose: () => aisClient.stop(),
    async fetch({ bounds, window }) {
      const key = resolveGodsEyeViewKey(credentials, "aisstream")?.key;
      const queryBounds = aisQueryBounds(bounds);
      if (!key || !queryBounds) {
        aisClient.stop();
        return vesselsToCzml([], window.start);
      }
      aisClient.update(key, queryBounds);
      return vesselsToCzml(aisClient.snapshot().vessels, window.start);
    },
  },
  transit: {
    group: "movement",
    label: ["panel.godsEyeView.transit", "Live transit"],
    attribution:
      "Live transit: MBTA/MassDOT; CapMetro; Metro Transit; HSL; OVapi; Entur; TransLink Queensland",
    refreshIntervalMs: 15_000,
    timeoutMs: 20_000,
    flag: GODS_EYE_VIEW_TRANSIT_FLAG,
    defaultEnabled: false,
    fetch: ({ signal }) => fetchTransitCzml({ signal }),
  },
  streetTraffic: {
    group: "movement",
    label: ["panel.godsEyeView.streetTraffic", "Simulated street traffic"],
    attribution:
      "Simulated vehicle positions on © OpenStreetMap contributors, ODbL 1.0; live flow: © TomTom",
    // Road geometry changes slowly, but live flow is worth re-reading. The roads
    // are cached per viewport, so the faster cadence only re-reads TomTom.
    refreshIntervalMs: () =>
      resolveGodsEyeViewKey(credentials, "tomtom") ? 5 * 60_000 : 2 * 60 * 60_000,
    timeoutMs: OVERPASS_REQUEST_TIMEOUT_MS,
    flag: GODS_EYE_VIEW_STREET_TRAFFIC_FLAG,
    defaultEnabled: false,
    usesKeys: ["tomtom"],
    status(enabled) {
      if (!enabled || !resolveGodsEyeViewKey(credentials, "tomtom")) return null;
      if (trafficFlowStatus === "keyRejected") {
        return [
          "panel.godsEyeView.trafficFlowKeyRejected",
          "TomTom rejected the API key, so traffic is not colored by live flow.",
        ];
      }
      if (trafficFlowStatus === "unavailable") {
        return [
          "panel.godsEyeView.trafficFlowUnavailable",
          "TomTom live flow is unavailable, so traffic is not colored.",
        ];
      }
      return null;
    },
    viewportKey: (bounds) =>
      viewportBoundsKey(bounds, TRAFFIC_MAX_VIEW_SPAN_DEGREES, TRAFFIC_QUERY_SNAP_DEGREES),
    hasQueryableViewport: (bounds) =>
      viewportQueryBounds(bounds, TRAFFIC_MAX_VIEW_SPAN_DEGREES, TRAFFIC_QUERY_SNAP_DEGREES) !==
      null,
    fetch: ({ bounds, signal, window }) => {
      const tomtomKey = resolveGodsEyeViewKey(credentials, "tomtom")?.key;
      if (!tomtomKey) trafficFlowStatus = null;
      return fetchStreetTrafficCzml(bounds, window, {
        signal,
        tomtomKey,
        onFlowStatus: (status) => {
          trafficFlowStatus = status;
        },
      });
    },
  },
  osmInfrastructure: {
    group: "infrastructure",
    label: ["panel.godsEyeView.osmInfrastructure", "OSM infrastructure"],
    attribution: "OSM infrastructure: © OpenStreetMap contributors, ODbL 1.0",
    refreshIntervalMs: 60 * 60_000,
    // Overpass gets the same longer budget as the shared OSM downloader.
    timeoutMs: OVERPASS_REQUEST_TIMEOUT_MS,
    flag: GODS_EYE_VIEW_OSM_INFRASTRUCTURE_FLAG,
    defaultEnabled: false,
    fetch: ({ bounds, signal }) => fetchOsmInfrastructureCzml(bounds, { signal }),
  },
  datacenters: {
    group: "infrastructure",
    label: ["panel.godsEyeView.datacenters", "Datacenters"],
    attribution: "Datacenters: © OpenStreetMap contributors, ODbL 1.0",
    refreshIntervalMs: 24 * 60 * 60_000,
    timeoutMs: 60_000,
    flag: GODS_EYE_VIEW_DATACENTERS_FLAG,
    defaultEnabled: false,
    fetch: ({ signal }) => fetchDatacentersCzml({ signal }),
  },
  cables: {
    group: "infrastructure",
    label: ["panel.godsEyeView.cables", "Submarine cables"],
    attribution: "Submarine cables: © TeleGeography, submarinecablemap.com, CC BY-NC-SA 3.0",
    refreshIntervalMs: 24 * 60 * 60_000,
    timeoutMs: 60_000,
    flag: GODS_EYE_VIEW_CABLES_FLAG,
    defaultEnabled: false,
    fetch: ({ signal }) => fetchSubmarineCablesCzml({ signal }),
  },
  dams: {
    group: "infrastructure",
    label: ["panel.godsEyeView.dams", "Dams"],
    attribution: "Dams: © OpenStreetMap contributors, ODbL 1.0; Open Infrastructure Map",
    refreshIntervalMs: 24 * 60 * 60_000,
    timeoutMs: 60_000,
    flag: GODS_EYE_VIEW_DAMS_FLAG,
    defaultEnabled: false,
    fetch: ({ signal }) => fetchDamsCzml({ signal }),
  },
  earthquakes: {
    group: "events",
    label: ["panel.godsEyeView.earthquakes", "Earthquakes"],
    attribution: "Earthquakes: Data courtesy of the U.S. Geological Survey",
    refreshIntervalMs: 10 * 60_000,
    timeoutMs: 20_000,
    flag: GODS_EYE_VIEW_EARTHQUAKES_FLAG,
    defaultEnabled: true,
    ownsClockWindow: true,
    async fetch({ signal, window }) {
      const packets = await fetchUsgsEarthquakeCzml(window, { signal });
      return { packets, attributes: czmlPacketsToAttributeGeoJson(packets) };
    },
  },
  spaceMissions: {
    group: "events",
    label: ["panel.godsEyeView.spaceMissions", "Space missions (30d)"],
    attribution: "Space missions: Launch Library 2, The Space Devs",
    refreshIntervalMs: 15 * 60_000,
    timeoutMs: 30_000,
    flag: GODS_EYE_VIEW_SPACE_MISSIONS_FLAG,
    defaultEnabled: false,
    fetch: ({ signal }) => fetchSpaceMissionsCzml({ signal }),
  },
  activeFires: {
    group: "events",
    label: ["panel.godsEyeView.activeFires", "Active fires (24h)"],
    attribution: "Active fires: NASA FIRMS, VIIRS NRT (NOAA-20, NOAA-21, Suomi NPP)",
    // The relay caches for 30 minutes; polling faster would only re-read it.
    refreshIntervalMs: 30 * 60_000,
    // Three ~6 MB CSVs, parsed and binned on the main thread.
    timeoutMs: 90_000,
    flag: GODS_EYE_VIEW_ACTIVE_FIRES_FLAG,
    defaultEnabled: false,
    fetch: ({ signal }) => fetchActiveFiresCzml({ signal }),
  },
  mappedAlpr: {
    group: "cameras",
    label: ["panel.godsEyeView.mappedAlpr", "Mapped ALPR cameras"],
    attribution: "Mapped ALPR cameras: © OpenStreetMap contributors, ODbL 1.0",
    refreshIntervalMs: 60 * 60_000,
    timeoutMs: OVERPASS_REQUEST_TIMEOUT_MS,
    flag: GODS_EYE_VIEW_MAPPED_ALPR_FLAG,
    defaultEnabled: false,
    viewportKey: (bounds) =>
      viewportBoundsKey(bounds, ALPR_MAX_VIEW_SPAN_DEGREES, ALPR_QUERY_SNAP_DEGREES),
    hasQueryableViewport: (bounds) =>
      viewportQueryBounds(bounds, ALPR_MAX_VIEW_SPAN_DEGREES, ALPR_QUERY_SNAP_DEGREES) !== null,
    fetch: ({ bounds, signal }) => fetchMappedAlprCzml(bounds, { signal }),
  },
  cctv: {
    group: "cameras",
    label: ["panel.godsEyeView.cctv", "Public CCTV cameras"],
    attribution:
      "Public camera imagery: TfL Open Data; City of Austin; City of Calgary; Fintraffic; Ontario 511; DriveBC; Live Traffic NSW; Caltrans",
    refreshIntervalMs: 60_000,
    timeoutMs: 30_000,
    flag: GODS_EYE_VIEW_CCTV_FLAG,
    defaultEnabled: false,
    options: [
      {
        id: "previews",
        label: ["panel.godsEyeView.options.cctvPreviews", "Snapshots on map"],
        choices: [
          {
            value: "auto" satisfies CctvPreviewMode,
            label: ["panel.godsEyeView.options.cctvPreviewsAuto", "When zoomed in"],
          },
          {
            value: "always" satisfies CctvPreviewMode,
            label: ["panel.godsEyeView.options.cctvPreviewsAlways", "Always"],
          },
          {
            value: "off" satisfies CctvPreviewMode,
            label: ["panel.godsEyeView.options.cctvPreviewsOff", "Off (markers only)"],
          },
        ],
        defaultValue: "auto",
      },
    ],
    viewportKey: (bounds, zoom) =>
      `${viewportBoundsKey(
        bounds,
        CCTV_MAX_VIEW_SPAN_DEGREES,
        CCTV_QUERY_SNAP_DEGREES,
      )}|preview:${cctvShowPreviews(cctvPreviewMode(), zoom)}`,
    hasQueryableViewport: (bounds) =>
      viewportQueryBounds(bounds, CCTV_MAX_VIEW_SPAN_DEGREES, CCTV_QUERY_SNAP_DEGREES) !== null,
    fetch: ({ bounds, signal, zoom, options }) =>
      fetchCctvCzml(bounds, {
        signal,
        showPreviews: cctvShowPreviews(options.previews as CctvPreviewMode, zoom),
      }),
  },
  radio: {
    group: "utilities",
    label: ["panel.godsEyeView.radio", "Radio stations"],
    attribution: "Radio stations: Radio Browser (radio-browser.info), public domain",
    refreshIntervalMs: 60 * 60_000,
    timeoutMs: 20_000,
    flag: GODS_EYE_VIEW_RADIO_FLAG,
    defaultEnabled: false,
    options: [
      {
        id: "category",
        label: ["panel.godsEyeView.options.radioCategory", "Category"],
        choices: RADIO_CATEGORIES.map((value) => ({ value, label: RADIO_CATEGORY_LABELS[value] })),
        defaultValue: "all" satisfies RadioCategory,
      },
    ],
    fetch: ({ signal, options }) =>
      fetchRadioBrowserCzml({ signal, category: options.category as RadioCategory }),
  },
} as const satisfies Record<string, FeedDescriptor>;

type FeedId = keyof typeof FEED_DESCRIPTORS;
const FEED_IDS = Object.keys(FEED_DESCRIPTORS) as FeedId[];

/**
 * Simulated seconds per real second, offered in the panel.
 *
 * The globe runs at real time by default: that is what the orbits and the
 * quake timeline actually do, and a satellite that crosses the pane in seconds
 * reads as an animation rather than as where the thing is right now. The
 * faster steps are for watching a whole orbit without waiting for one.
 */
const SPEED_OPTIONS = [1, 10, 60, 600] as const;
const DEFAULT_SPEED = 1;

/** What a project persists: the feed toggles, their options and the clock speed. */
type GodsEyeViewProjectState = Record<FeedId, boolean> & {
  /** Add the current Starlink shell as lightweight points. */
  dense: boolean;
  /** One of {@link SPEED_OPTIONS}. */
  speed: number;
  /**
   * Each feed's option choices that differ from the default. Defaults are left
   * out, so a project saved before options existed and one that never changed
   * them persist the same blob.
   */
  options?: Partial<Record<FeedId, Record<string, string>>>;
};

interface FeedState {
  enabled: boolean;
  loading: boolean;
  lastUpdated: Date | null;
  failed: boolean;
  retryAfter: number;
  layerId: string | null;
  request: AbortController | null;
  generation: number;
  lastViewportKey: string | null;
  requestedViewportKey: string | null;
  /** The options the layer's current rows were fetched with. */
  lastOptionsKey: string | null;
}

const feeds = Object.fromEntries(
  FEED_IDS.map((feed) => [
    feed,
    {
      enabled: FEED_DESCRIPTORS[feed].defaultEnabled,
      loading: false,
      lastUpdated: null,
      failed: false,
      retryAfter: 0,
      layerId: null,
      request: null,
      generation: 0,
      lastViewportKey: null,
      requestedViewportKey: null,
      lastOptionsKey: null,
    },
  ]),
) as Record<FeedId, FeedState>;

/**
 * The feed toggles as the project holds them, kept separately from
 * `feeds[*].enabled` so `deactivate` (which switches every feed off to stop its
 * refresh) cannot overwrite what a later save should persist.
 */
let savedState: GodsEyeViewProjectState = {
  ...Object.fromEntries(FEED_IDS.map((feed) => [feed, FEED_DESCRIPTORS[feed].defaultEnabled])),
  dense: false,
  speed: DEFAULT_SPEED,
} as GodsEyeViewProjectState;

let appRef: GeoLibreAppAPI | null = null;
let credentials: GeoLibrePluginCredentials | undefined;
let cesiumRef: CesiumSceneHandle | null = null;
let unregisterPanel: (() => void) | null = null;
const CREDENTIAL_STORAGE_MODE_CHANGED_EVENT = "geolibre:credential-storage-mode-changed";
const SESSION_CREDENTIALS_CLEARED_EVENT = "geolibre:session-credentials-cleared";

let unsubscribeLocale: (() => void) | null = null;
let removeCredentialListeners: (() => void) | null = null;
let refreshTimer: ReturnType<typeof setInterval> | null = null;
let viewportRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let removeViewportListener: (() => void) | null = null;
let panelContainer: HTMLElement | null = null;
let savedClockAnimating: boolean | null = null;
let savedClockMultiplier: number | null = null;
const denseCatalog = new GodsEyeViewDenseCatalog(() => {
  // Match upstream: a failed load falls back to core mode, so selecting the
  // error chip means retry rather than first having to switch it off.
  if (denseCatalog.snapshot().status === "failed") {
    savedState = { ...savedState, dense: false };
    removeDenseLayer();
  } else if (denseCatalog.snapshot().status === "ready") {
    syncDenseLayerRows();
  }
  renderPanel();
});

function translate(
  key: string,
  fallback: string,
  params?: Record<string, string | number>,
): string {
  return appRef?.translate?.(key, fallback, params) ?? fallback;
}

function feedFlag(feed: FeedId): string {
  return FEED_DESCRIPTORS[feed].flag;
}

function feedOptionDescriptors(feed: FeedId): readonly FeedOptionDescriptor[] {
  return (FEED_DESCRIPTORS[feed] as FeedDescriptor).options ?? [];
}

/** Every declared option of a feed, resolved to the saved choice or its default. */
function feedOptions(feed: FeedId): Record<string, string> {
  const saved = savedState.options?.[feed];
  return Object.fromEntries(
    feedOptionDescriptors(feed).map((option) => [
      option.id,
      saved?.[option.id] ?? option.defaultValue,
    ]),
  );
}

function cctvPreviewMode(): CctvPreviewMode {
  return feedOptions("cctv").previews as CctvPreviewMode;
}

function aircraftModelMode(feed: "flights" | "militaryFlights"): AircraftModelMode {
  return feedOptions(feed).models as AircraftModelMode;
}

function aircraftViewportKey(
  feed: "flights" | "militaryFlights",
  bounds: FeedFetchContext["bounds"],
): string {
  const mode = aircraftModelMode(feed);
  if (mode === "off" || !bounds) return mode;
  const features = ownedLayer(feed)?.geojson?.features;
  if (!features) {
    const [centerLon, centerLat] = viewportCenter(bounds);
    return `${mode}:${Math.round(centerLon)},${Math.round(centerLat)}`;
  }
  const limit = mode === "proximity" ? AIRCRAFT_MODEL_PROXIMITY_LIMIT : AIRCRAFT_MODEL_ALL_LIMIT;
  // When every aircraft in the snapshot fits within the mode's model cap,
  // panning cannot change which entities receive 3D models.
  if (features.length <= limit) return mode;
  // Key directly on the sorted set of nearest aircraft IDs so sub-degree pans
  // that change the selected 3D-model set always trigger a redraw, while pans
  // that keep the exact same selection skip unnecessary rebuilds.
  const points: Array<{ id: string; longitude: number; latitude: number }> = [];
  for (const feature of features) {
    if (feature.geometry.type !== "Point") continue;
    const id = feature.id === undefined ? null : String(feature.id);
    const [longitude, latitude] = feature.geometry.coordinates;
    if (id && Number.isFinite(longitude) && Number.isFinite(latitude)) {
      points.push({ id, longitude, latitude });
    }
  }
  const selectedIds = selectNearestAircraftIds(points, mode, bounds).sort();
  return `${mode}:${selectedIds.join(",")}`;
}

function feedName(feed: FeedId): string {
  const [key, fallback] = FEED_DESCRIPTORS[feed].label;
  return translate(key, fallback);
}

function timeWindow(): CzmlTimeWindow {
  const start = new Date();
  return {
    start,
    stop: new Date(start.getTime() + ARC_DURATION_MS),
    current: start,
    multiplier: savedState.speed,
  };
}

/**
 * Keep the globe's clock on the window the feeds just fetched.
 *
 * `electCzmlClockOwner` writes a document's clock only when the *owning layer*
 * changes, which is right for a static document but leaves a refreshing feed on
 * the first window it ever fetched: `upsertLayer` reuses the layer id, so no
 * later document is ever read. With `LOOP_STOP` the clock then rewinds to a
 * three-hour-old start and loops there, while each refresh anchors its
 * entities to the real now — at 600x that happens every eighteen seconds. The
 * refresh owns the window, so the refresh moves it.
 */
function applyFeedClockWindow(window: CzmlTimeWindow): void {
  if (!cesiumRef) return;
  const { Cesium: C, clock } = cesiumRef;
  const start = C.JulianDate.fromDate(window.start);
  const stop = C.JulianDate.fromDate(window.stop);
  clock.startTime = start;
  clock.stopTime = stop;
  // Reclaim the instant only when the old one fell outside the new window.
  // Inside it, the user or the Time Slider may have put it there on purpose.
  if (
    C.JulianDate.lessThan(clock.currentTime, start) ||
    C.JulianDate.greaterThan(clock.currentTime, stop)
  ) {
    clock.currentTime = C.JulianDate.fromDate(window.current ?? window.start);
  }
}

function ownedLayer(feed: FeedId) {
  return useAppStore.getState().layers.find((layer) => layer.metadata?.[feedFlag(feed)] === true);
}

function coreSatelliteCatalogNumbers(): Set<string> {
  const layer = ownedLayer("satellites");
  return new Set(
    (layer?.geojson?.features ?? []).flatMap((feature) => {
      const id = String(feature.id ?? "");
      return id.startsWith("celestrak-") ? [id.slice("celestrak-".length)] : [];
    }),
  );
}

function ownedDenseLayer() {
  return useAppStore
    .getState()
    .layers.find((layer) => layer.metadata?.[GODS_EYE_VIEW_DENSE_SATELLITES_FLAG] === true);
}

/** Keep the 10K+ table rows separate from the sampled core-satellite layer. */
function ensureDenseLayer() {
  const existing = ownedDenseLayer();
  if (existing) return existing;
  const layer = createCzmlLayer({
    name: translate("panel.godsEyeView.denseSatellites", "Dense Satellites (Starlink)"),
    data: [{ id: "document", version: "1.0" }],
  });
  layer.geojson = { type: "FeatureCollection", features: [] };
  layer.popup = { ...layer.popup, hover: true };
  layer.metadata = {
    ...layer.metadata,
    [GODS_EYE_VIEW_DENSE_SATELLITES_FLAG]: true,
    godsEyeViewFeed: "dense-satellites",
    // These rows are rebuilt from CelesTrak whenever the plugin starts. They
    // belong in the live table, not in every autosave snapshot.
    transientGeojson: true,
  };
  useAppStore.getState().addLayer(layer);
  return layer;
}

function syncDenseLayerRows(): void {
  const layer = ownedDenseLayer();
  if (!layer) return;
  useAppStore.getState().updateLayer(layer.id, {
    geojson: {
      type: "FeatureCollection",
      features: denseCatalog.attributeFeatures(),
    },
  });
}

function removeDenseLayer(): void {
  const layer = ownedDenseLayer();
  if (layer) useAppStore.getState().removeLayer(layer.id);
}

function disableDenseCatalog(): void {
  denseCatalog.disable();
  removeDenseLayer();
}

function syncDenseCatalog(): void {
  if (!savedState.dense || !feeds.satellites.enabled || !cesiumRef) {
    disableDenseCatalog();
    return;
  }
  // Wait for the core catalog so its entries keep their richer CZML entities
  // and are not duplicated by points from the Starlink group.
  if (!ownedLayer("satellites")) return;
  const layer = ensureDenseLayer();
  void denseCatalog.enable(cesiumRef, coreSatelliteCatalogNumbers(), layer.id);
}

function upsertLayer(feed: FeedId, payload: GodsEyeViewFeedPayload, updatedAt: Date): void {
  const store = useAppStore.getState();
  // Fall through to the flag search when the remembered id misses: a project
  // switch replaces `store.layers` wholesale while the plugin stays active, and
  // adopting the new project's own feed layer beats adding a duplicate beside it.
  const existing =
    (feeds[feed].layerId
      ? store.layers.find((layer) => layer.id === feeds[feed].layerId)
      : undefined) ?? ownedLayer(feed);
  const layer = createCzmlLayer({
    id: existing?.id,
    name: feedName(feed),
    data: payload.packets,
    attribution: FEED_DESCRIPTORS[feed].attribution,
  });
  // The renderer consumes CZML, while the existing Attribute Table consumes a
  // complete GeoJSON row model. Moving entities have no single geometry, but
  // their packet ids and properties still form a useful, queryable table.
  layer.geojson = payload.attributes;
  // Only the ISS carries a standing label, so hovering is how every other
  // satellite (and every quake) says what it is without a click.
  layer.popup =
    feed === "cctv"
      ? {
          hover: true,
          titleField: "name",
          showFeatureId: false,
          fields: [
            {
              field: "snapshot",
              label: translate("panel.godsEyeView.cctvPopup.liveSnapshot", "Live snapshot"),
              kind: "image",
            },
            {
              field: "provider",
              label: translate("panel.godsEyeView.cctvPopup.provider", "Provider"),
            },
            {
              field: "attribution",
              label: translate("panel.godsEyeView.cctvPopup.attribution", "Attribution"),
            },
            {
              field: "privacy",
              label: translate("panel.godsEyeView.cctvPopup.privacy", "Privacy"),
            },
          ],
        }
      : { ...layer.popup, hover: true };
  layer.metadata = {
    ...layer.metadata,
    [feedFlag(feed)]: true,
    godsEyeViewFeed: feed,
    updatedAt: updatedAt.toISOString(),
    // The rows are rebuilt from the feed on activation, as the dense shell's
    // are. Embedding a whole catalogue's worth in every autosave would persist
    // positions that are stale by the next refresh and push the snapshot
    // towards its size ceiling.
    transientGeojson: true,
    transientCzml: true,
  };
  if (existing) {
    // Patch only what the feed owns. `visible`, `opacity` and `style` belong to
    // the user once the layer exists, so a ten-minute refresh must not un-hide a
    // layer they turned off or undo a restyle — same contract as the Esri
    // Wayback plugin's store upsert.
    store.updateLayer(existing.id, {
      name: layer.name,
      source: layer.source,
      metadata: layer.metadata,
      geojson: layer.geojson,
      // A loaded legacy layer may lack the image field, but once a popup exists
      // it belongs to the user just like every other feed's popup.
      ...(feed === "cctv" && !existing.popup ? { popup: layer.popup } : {}),
    });
    feeds[feed].layerId = existing.id;
  } else {
    store.addLayer(layer);
    feeds[feed].layerId = layer.id;
  }
  cesiumRef?.requestRender();
}

async function refreshFeed(feed: FeedId, force = true): Promise<void> {
  const state = feeds[feed];
  if (!state.enabled || !cesiumRef) return;
  // A scheduler tick must not abort and restart a slow in-flight request. User
  // actions still call with `force=true`, so explicit refresh/toggle behavior
  // retains the existing supersession semantics.
  if (!force && state.loading) return;
  if (!force && state.retryAfter > Date.now()) return;
  const descriptor: FeedDescriptor = FEED_DESCRIPTORS[feed];
  // Without its key the layer has nothing to show, and a request would only be
  // refused. A key cleared while the layer was on takes the layer down with it.
  if (descriptor.requiresKey && !resolveGodsEyeViewKey(credentials, descriptor.requiresKey)) {
    if (state.layerId || ownedLayer(feed)) removeFeedLayer(feed);
    else descriptor.dispose?.();
    state.failed = false;
    renderPanel();
    return;
  }
  const bounds = appRef?.getViewBounds?.() ?? null;
  const zoom = cesiumRef?.readView().zoom ?? null;
  const viewportKey = descriptor.viewportKey?.(bounds, zoom) ?? null;
  const options = feedOptions(feed);
  const optionsKey = JSON.stringify(options);
  if (
    !force &&
    state.lastUpdated &&
    Date.now() - state.lastUpdated.getTime() < refreshInterval(descriptor) &&
    // A project load can carry other options than the rows on the map show.
    state.lastOptionsKey === optionsKey &&
    // Recent data the user can no longer see is no reason to skip: a feed
    // toggled off and on has had its layer removed and must rebuild it, and a
    // project load brings the layer back without the rows, which are stripped
    // on save.
    ownedLayer(feed)?.geojson
  ) {
    return;
  }
  state.request?.abort();
  const controller = new AbortController();
  state.request = controller;
  state.requestedViewportKey = viewportKey;
  const generation = (state.generation += 1);
  state.loading = true;
  state.failed = false;
  renderPanel();
  const timeout = setTimeout(() => controller.abort(), descriptor.timeoutMs);
  try {
    const window = timeWindow();
    const payload = await descriptor.fetch({
      signal: controller.signal,
      window,
      bounds,
      zoom,
      options,
    });
    if (generation !== state.generation || !state.enabled) return;
    const snapshotAt = payload.fetchedAt ?? new Date();
    upsertLayer(feed, payload, snapshotAt);
    if (descriptor.ownsClockWindow) applyFeedClockWindow(window);
    state.lastUpdated = snapshotAt;
    state.retryAfter = 0;
    state.lastViewportKey = descriptor.viewportKey?.(bounds, zoom) ?? viewportKey;
    state.lastOptionsKey = optionsKey;
    if (feed === "satellites") syncDenseCatalog();
  } catch (error) {
    // No `signal.aborted` check: the timeout watchdog aborts this very request,
    // so testing it swallowed exactly the failure worth reporting. Every
    // deliberate cancellation — a superseding refresh, `removeFeedLayer`,
    // `deactivate` — bumps the generation instead, which this already excludes.
    if (generation === state.generation) {
      state.failed = true;
      state.retryAfter = Date.now() + FAILURE_RETRY_COOLDOWN_MS;
      console.warn(`[God's Eye View] ${feed} refresh failed`, error);
    }
  } finally {
    clearTimeout(timeout);
    if (generation === state.generation) {
      state.loading = false;
      state.request = null;
      state.requestedViewportKey = null;
      renderPanel();
    }
  }
}

function refreshInterval(descriptor: FeedDescriptor): number {
  const interval = descriptor.refreshIntervalMs;
  return typeof interval === "function" ? interval() : interval;
}

function removeFeedLayer(feed: FeedId): void {
  const state = feeds[feed];
  (FEED_DESCRIPTORS[feed] as FeedDescriptor).dispose?.();
  state.generation += 1;
  state.request?.abort();
  state.request = null;
  state.requestedViewportKey = null;
  state.lastViewportKey = null;
  state.lastOptionsKey = null;
  state.loading = false;
  state.retryAfter = 0;
  const layer = state.layerId
    ? useAppStore.getState().layers.find((candidate) => candidate.id === state.layerId)
    : ownedLayer(feed);
  if (layer) useAppStore.getState().removeLayer(layer.id);
  state.layerId = null;
  cesiumRef?.requestRender();
}

function setFeedEnabled(feed: FeedId, enabled: boolean): void {
  feeds[feed].enabled = enabled;
  feeds[feed].failed = false;
  feeds[feed].retryAfter = 0;
  savedState = { ...savedState, [feed]: enabled };
  if (enabled) void refreshFeed(feed);
  else {
    removeFeedLayer(feed);
    if (feed === "satellites") disableDenseCatalog();
  }
  renderPanel();
}

function refreshViewportFeeds(): void {
  const bounds = appRef?.getViewBounds?.() ?? null;
  const zoom = cesiumRef?.readView().zoom ?? null;
  for (const feed of FEED_IDS) {
    const descriptor: FeedDescriptor = FEED_DESCRIPTORS[feed];
    if (!feeds[feed].enabled || !descriptor.viewportKey) continue;
    const key = descriptor.viewportKey(bounds, zoom);
    const { lastViewportKey, requestedViewportKey } = feeds[feed];
    // A completed result is reusable only when no request for another viewport
    // is in flight. This makes a quick A → B → A move abort B and restore A.
    if (key === requestedViewportKey || (!requestedViewportKey && key === lastViewportKey))
      continue;
    void refreshFeed(feed);
  }
}

function bindViewportRefresh(): void {
  removeViewportListener?.();
  removeViewportListener = null;
  if (viewportRefreshTimer) clearTimeout(viewportRefreshTimer);
  viewportRefreshTimer = null;
  const moveEnd = cesiumRef?.viewer.camera?.moveEnd;
  if (!moveEnd?.addEventListener) return;
  const onMoveEnd = () => {
    if (viewportRefreshTimer) clearTimeout(viewportRefreshTimer);
    viewportRefreshTimer = setTimeout(() => {
      viewportRefreshTimer = null;
      refreshViewportFeeds();
    }, VIEWPORT_REFRESH_DEBOUNCE_MS);
  };
  removeViewportListener = moveEnd.addEventListener(onMoveEnd);
}

function setFeedOption(feed: FeedId, option: FeedOptionDescriptor, value: string): void {
  if (!option.choices.some((choice) => choice.value === value)) return;
  const { [option.id]: _previous, ...others } = savedState.options?.[feed] ?? {};
  const choices = value === option.defaultValue ? others : { ...others, [option.id]: value };
  const { [feed]: _feed, ...otherFeeds } = savedState.options ?? {};
  savedState = {
    ...savedState,
    options: Object.keys(choices).length ? { ...otherFeeds, [feed]: choices } : otherFeeds,
  };
  if (feeds[feed].enabled) {
    feeds[feed].failed = false;
    feeds[feed].retryAfter = 0;
    void refreshFeed(feed);
  }
  renderPanel();
}

function setDenseEnabled(enabled: boolean): void {
  savedState = { ...savedState, dense: enabled };
  if (enabled) {
    if (ownedLayer("satellites")) syncDenseCatalog();
    else if (feeds.satellites.enabled) void refreshFeed("satellites");
  } else disableDenseCatalog();
  renderPanel();
}

/**
 * Re-time the globe.
 *
 * The viewer clock is written directly rather than by reloading the feeds: the
 * CZML documents carry the multiplier only so a fresh load starts at the right
 * speed, and `electCzmlClockOwner` leaves an unchanged owner's clock alone.
 */
function setSpeed(speed: number): void {
  savedState = { ...savedState, speed };
  if (cesiumRef) {
    cesiumRef.clock.multiplier = speed;
    cesiumRef.requestRender();
  }
  renderPanel();
}

/** Coerce an untrusted project settings blob into a full toggle record. */
function normalizeProjectState(value: unknown): GodsEyeViewProjectState {
  const record = (value ?? {}) as Record<string, unknown>;
  const toggles = Object.fromEntries(
    FEED_IDS.map((feed) => [
      feed,
      typeof record[feed] === "boolean" ? record[feed] : FEED_DESCRIPTORS[feed].defaultEnabled,
    ]),
  ) as Record<FeedId, boolean>;
  const savedOptions =
    record.options && typeof record.options === "object"
      ? (record.options as Record<string, unknown>)
      : {};
  const options: Partial<Record<FeedId, Record<string, string>>> = {};
  for (const feed of FEED_IDS) {
    const saved = savedOptions[feed];
    if (!saved || typeof saved !== "object") continue;
    const choices: Record<string, string> = {};
    for (const option of feedOptionDescriptors(feed)) {
      const value = (saved as Record<string, unknown>)[option.id];
      // Only an offered, non-default choice survives: a hand-edited project can
      // carry anything, and the default is what an absent value already means.
      if (
        typeof value === "string" &&
        value !== option.defaultValue &&
        option.choices.some((choice) => choice.value === value)
      ) {
        choices[option.id] = value;
      }
    }
    if (Object.keys(choices).length) options[feed] = choices;
  }
  return {
    ...toggles,
    dense: typeof record.dense === "boolean" ? record.dense : false,
    // A hand-edited project can carry anything; only an offered step is honoured.
    speed: SPEED_OPTIONS.find((option) => option === record.speed) ?? DEFAULT_SPEED,
    ...(Object.keys(options).length ? { options } : {}),
  };
}

function statusText(feed: FeedId): string {
  const state = feeds[feed];
  const descriptor: FeedDescriptor = FEED_DESCRIPTORS[feed];
  if (state.loading) return translate("panel.godsEyeView.loading", "Updating…");
  if (state.failed) return translate("panel.godsEyeView.updateFailed", "Update failed");
  const custom = descriptor.status?.(state.enabled);
  if (custom) return translate(...custom);
  if (state.lastUpdated && descriptor.viewportKey && state.layerId) {
    const layer = useAppStore.getState().layers.find((candidate) => candidate.id === state.layerId);
    const bounds = appRef?.getViewBounds?.() ?? null;
    if (
      layer?.geojson?.features.length === 0 &&
      (descriptor.hasQueryableViewport?.(bounds) ?? true)
    ) {
      return translate(
        "panel.godsEyeView.noneInView",
        "No features found in the current view for this layer.",
      );
    }
  }
  const time = state.lastUpdated
    ? new Intl.DateTimeFormat(appRef?.getLocale?.(), {
        dateStyle: "short",
        timeStyle: "medium",
      }).format(state.lastUpdated)
    : translate("panel.godsEyeView.never", "Never");
  return translate("panel.godsEyeView.lastUpdated", "Last updated: {{time}}", {
    time,
  });
}

/** The clock-speed row: how fast the globe replays the feeds' time window. */
function speedRow(): HTMLElement {
  const row = document.createElement("div");
  row.style.cssText =
    "display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px;border:1px solid hsl(var(--border));border-radius:6px";
  const label = document.createElement("label");
  label.htmlFor = "gods-eye-view-speed";
  label.textContent = translate("panel.godsEyeView.speed", "Speed");
  label.style.cssText = "font-weight:600";
  const select = withSelectChevron(document.createElement("select"));
  select.id = "gods-eye-view-speed";
  select.disabled = !cesiumRef;
  for (const option of SPEED_OPTIONS) {
    const item = document.createElement("option");
    item.value = String(option);
    item.textContent =
      option === 1
        ? translate("panel.godsEyeView.speedRealTime", "Real time (1×)")
        : translate("panel.godsEyeView.speedMultiple", "{{factor}}×", {
            factor: option,
          });
    item.selected = option === savedState.speed;
    select.append(item);
  }
  select.addEventListener("change", () => setSpeed(Number(select.value)));
  row.append(label, select);
  return row;
}

/** One per-feed option as a labelled select under the feed's row. */
function optionRow(feed: FeedId, option: FeedOptionDescriptor): HTMLElement {
  const row = document.createElement("div");
  row.dataset.feedOption = option.id;
  row.style.cssText =
    "display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:2px";
  const id = `gods-eye-view-option-${feed}-${option.id}`;
  const label = document.createElement("label");
  label.htmlFor = id;
  label.textContent = translate(...option.label);
  label.style.cssText = "font-size:11px;color:hsl(var(--muted-foreground))";
  const select = withSelectChevron(document.createElement("select"));
  select.id = id;
  select.disabled = !cesiumRef;
  const current = feedOptions(feed)[option.id];
  for (const choice of option.choices) {
    const item = document.createElement("option");
    item.value = choice.value;
    item.textContent = translate(...choice.label);
    item.selected = choice.value === current;
    select.append(item);
  }
  select.addEventListener("change", () => setFeedOption(feed, option, select.value));
  row.append(label, select);
  return row;
}

/**
 * The panel's long-lived frame. Feed rows are rebuilt on every status change,
 * which is often, so the API-key inputs live outside them: rebuilding an input
 * would discard a half-typed key and steal the focus from it.
 */
let panelFrame: {
  container: HTMLElement;
  feeds: HTMLElement;
  keys: HTMLElement;
} | null = null;

const KEY_PROVIDER_DETAILS: Record<
  GodsEyeViewKeyProvider,
  { label: readonly [key: string, fallback: string]; signupUrl: string }
> = {
  tomtom: {
    label: ["panel.godsEyeView.apiKeys.tomtom", "TomTom (street traffic live flow)"],
    signupUrl: "https://developer.tomtom.com/",
  },
  aisstream: {
    label: ["panel.godsEyeView.apiKeys.aisstream", "AISStream (live AIS vessels)"],
    signupUrl: "https://aisstream.io/",
  },
};

/** Apply a saved or cleared key to every feed whose output depends on it. */
function onKeyChanged(provider: GodsEyeViewKeyProvider, notice?: string): void {
  if (provider === "tomtom") trafficFlowStatus = null;
  for (const feed of FEED_IDS) {
    const descriptor: FeedDescriptor = FEED_DESCRIPTORS[feed];
    if (!descriptor.usesKeys?.includes(provider)) continue;
    feeds[feed].failed = false;
    feeds[feed].retryAfter = 0;
    // Start over even when the key is unchanged: saving it again is how the
    // user retries after a rejection that was really a network failure.
    descriptor.dispose?.();
    if (feeds[feed].enabled) void refreshFeed(feed);
  }
  // Only this provider's row: rebuilding the section would discard unsaved
  // text in the other key field.
  panelFrame?.keys
    .querySelector(`[data-key-provider="${provider}"]`)
    ?.replaceWith(keyRow(provider, notice));
  renderPanel();
}

function keyStatusText(provider: GodsEyeViewKeyProvider): string {
  const resolved = resolveGodsEyeViewKey(credentials, provider);
  if (resolved?.source === "panel") {
    const location = credentials?.location();
    return location === "keychain"
      ? translate("panel.godsEyeView.apiKeys.fromPanelKeychain", "Saved in your system keychain")
      : location === "session"
        ? translate("panel.godsEyeView.apiKeys.fromPanelSession", "Kept in memory for this session")
        : translate("panel.godsEyeView.apiKeys.fromPanel", "Saved in this browser");
  }
  if (resolved?.source === "environment") {
    return translate(
      "panel.godsEyeView.apiKeys.fromEnvironment",
      "Using the key from the environment",
    );
  }
  return translate("panel.godsEyeView.apiKeys.notSet", "Not set");
}

function keyRow(provider: GodsEyeViewKeyProvider, notice?: string): HTMLElement {
  const details = KEY_PROVIDER_DETAILS[provider];
  const row = document.createElement("div");
  row.dataset.keyProvider = provider;
  row.style.cssText = "display:flex;flex-direction:column;gap:4px";
  const inputId = `gods-eye-view-key-${provider}`;
  const label = document.createElement("label");
  label.htmlFor = inputId;
  label.textContent = translate(...details.label);
  label.style.cssText = "font-weight:600";
  const controls = document.createElement("div");
  controls.style.cssText = "display:flex;gap:6px";
  const input = document.createElement("input");
  input.id = inputId;
  input.type = "password";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.placeholder = translate("panel.godsEyeView.apiKeys.placeholder", "Paste API key");
  input.value = readStoredGodsEyeViewKey(credentials, provider);
  input.style.cssText =
    "flex:1;min-width:0;padding:4px 6px;border:1px solid hsl(var(--border));border-radius:4px;background:hsl(var(--background));color:hsl(var(--foreground));font-size:12px";
  const buttonStyle =
    "padding:4px 8px;border:1px solid hsl(var(--border));border-radius:4px;background:transparent;color:hsl(var(--foreground));font-size:11px;cursor:pointer";
  const save = document.createElement("button");
  save.type = "button";
  save.textContent = translate("panel.godsEyeView.apiKeys.save", "Save");
  save.style.cssText = buttonStyle;
  const clear = document.createElement("button");
  clear.type = "button";
  clear.textContent = translate("panel.godsEyeView.apiKeys.clear", "Clear");
  clear.style.cssText = buttonStyle;
  clear.disabled = !readStoredGodsEyeViewKey(credentials, provider);
  const status = document.createElement("div");
  status.className = "geolibre-gods-eye-view-key-status";
  status.style.cssText = "font-size:11px;color:hsl(var(--muted-foreground))";
  status.textContent = notice ?? keyStatusText(provider);
  const signup = document.createElement("a");
  signup.href = details.signupUrl;
  signup.target = "_blank";
  signup.rel = "noopener noreferrer";
  signup.textContent = translate("panel.godsEyeView.apiKeys.getKey", "Get a free key");
  signup.style.cssText = "font-size:11px;color:hsl(var(--primary))";
  const store = (value: string) => {
    const persisted = writeStoredGodsEyeViewKey(credentials, provider, value);
    const location = credentials?.location();
    onKeyChanged(
      provider,
      persisted || location === "session"
        ? undefined
        : location === "keychain"
          ? translate(
              "panel.godsEyeView.apiKeys.saveFailedKeychain",
              "Could not save the key in your system keychain. It works until GeoLibre closes.",
            )
          : translate(
              "panel.godsEyeView.apiKeys.saveFailed",
              "Could not save the key in this browser.",
            ),
    );
  };
  save.addEventListener("click", () => store(input.value));
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") store(input.value);
  });
  clear.addEventListener("click", () => store(""));
  controls.append(input, save, clear);
  row.append(label, controls, status, signup);
  return row;
}

function keysDescriptionText(): string {
  const location = credentials?.location();
  return location === "keychain"
    ? translate(
        "panel.godsEyeView.apiKeys.descriptionKeychain",
        "Keys are kept in your system keychain and are never saved with the project.",
      )
    : location === "session"
      ? translate(
          "panel.godsEyeView.apiKeys.descriptionSession",
          "Keys are kept in memory for this page session only, never in browser storage or the project, and must be re-entered next session.",
        )
      : translate(
          "panel.godsEyeView.apiKeys.description",
          "Keys are kept in this browser only and are never saved with the project.",
        );
}

function refreshKeysStorageCopy(): void {
  const host = panelFrame?.keys;
  if (!host) return;
  const note = host.querySelector<HTMLElement>(".geolibre-gods-eye-view-keys-note");
  if (note) note.textContent = keysDescriptionText();
  for (const provider of GODS_EYE_VIEW_KEY_PROVIDERS) {
    const row = host.querySelector<HTMLElement>(`[data-key-provider="${provider}"]`);
    const status = row?.querySelector<HTMLElement>(".geolibre-gods-eye-view-key-status");
    if (status) status.textContent = keyStatusText(provider);
    const clearButton = row?.querySelector<HTMLButtonElement>("button:last-of-type");
    if (clearButton) clearButton.disabled = !readStoredGodsEyeViewKey(credentials, provider);
  }
}

function renderKeysSection(): void {
  const host = panelFrame?.keys;
  if (!host) return;
  const open = host.querySelector("details")?.open ?? false;
  const section = document.createElement("details");
  section.className = "geolibre-gods-eye-view-api-keys";
  section.open = open;
  section.style.cssText = "padding:10px;border:1px solid hsl(var(--border));border-radius:6px";
  const summary = document.createElement("summary");
  summary.textContent = translate("panel.godsEyeView.apiKeys.title", "API keys");
  summary.style.cssText = "font-weight:600;cursor:pointer";
  const body = document.createElement("div");
  body.style.cssText = "display:flex;flex-direction:column;gap:10px;margin-top:8px";
  const note = document.createElement("p");
  note.className = "geolibre-gods-eye-view-keys-note";
  note.textContent = keysDescriptionText();
  note.style.cssText = "margin:0;color:hsl(var(--muted-foreground))";
  body.append(note, ...GODS_EYE_VIEW_KEY_PROVIDERS.map((provider) => keyRow(provider)));
  section.append(summary, body);
  host.replaceChildren(section);
}

function renderPanel(): void {
  const container = panelContainer;
  if (!container) return;
  if (panelFrame?.container !== container) {
    const root = document.createElement("div");
    // Tag the panel so the host themes its native select; plain plugin DOM does
    // not otherwise follow the app theme (see index.css).
    root.className = "geolibre-gods-eye-view-panel";
    root.style.cssText =
      "display:flex;flex-direction:column;gap:12px;padding:12px;height:100%;box-sizing:border-box;font-size:12px;color:hsl(var(--foreground))";
    const feedsHost = document.createElement("div");
    feedsHost.style.cssText = "display:flex;flex-direction:column;gap:12px";
    const keysHost = document.createElement("div");
    root.append(feedsHost, keysHost);
    container.replaceChildren(root);
    panelFrame = { container, feeds: feedsHost, keys: keysHost };
    renderKeysSection();
  }
  const panel = panelFrame.feeds;
  panel.replaceChildren();
  const description = document.createElement("p");
  description.textContent = translate(
    "panel.godsEyeView.description",
    "Live, time-aware Earth events from public data feeds.",
  );
  description.style.cssText = "margin:0;color:hsl(var(--muted-foreground))";
  panel.append(description);

  if (!cesiumRef) {
    const note = document.createElement("p");
    note.textContent = translate(
      "panel.godsEyeView.globeOnly",
      "Live globe feeds render on the Cesium globe. Switch to the 3D globe to view them.",
    );
    note.style.cssText =
      "margin:0;padding:10px;border:1px solid hsl(var(--border));border-radius:6px;color:hsl(var(--muted-foreground))";
    panel.append(note);
  }

  for (const group of FEED_GROUPS) {
    const groupFeeds = FEED_IDS.filter((feed) => FEED_DESCRIPTORS[feed].group === group);
    if (groupFeeds.length === 0) continue;
    const section = document.createElement("section");
    section.className = "geolibre-gods-eye-view-feed-group";
    section.dataset.feedGroup = group;
    section.style.cssText = "display:flex;flex-direction:column;gap:8px";
    const heading = document.createElement("h3");
    heading.textContent = translate(
      `panel.godsEyeView.groups.${group}`,
      group[0].toUpperCase() + group.slice(1),
    );
    heading.style.cssText =
      "margin:2px 0 0;font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:hsl(var(--muted-foreground))";
    section.append(heading);

    for (const feed of groupFeeds) {
      const descriptor: FeedDescriptor = FEED_DESCRIPTORS[feed];
      const row = document.createElement("div");
      row.dataset.feedId = feed;
      row.style.cssText =
        "display:flex;flex-direction:column;gap:4px;padding:10px;border:1px solid hsl(var(--border));border-radius:6px";
      const label = document.createElement("label");
      label.style.cssText =
        "display:flex;align-items:center;gap:8px;font-weight:600;cursor:pointer";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = feeds[feed].enabled;
      checkbox.disabled = !cesiumRef;
      checkbox.addEventListener("change", () => setFeedEnabled(feed, checkbox.checked));
      const name = document.createElement("span");
      name.textContent = feedName(feed);
      label.append(checkbox, name);
      const status = document.createElement("div");
      status.textContent = statusText(feed);
      status.style.cssText = "font-size:11px;color:hsl(var(--muted-foreground))";
      row.append(label, status);
      for (const option of feedOptionDescriptors(feed)) row.append(optionRow(feed, option));
      if (feed === "satellites") {
        const dense = denseCatalog.snapshot();
        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute("aria-pressed", String(savedState.dense));
        button.setAttribute(
          "aria-label",
          translate("panel.godsEyeView.denseSatellites", "Dense satellite catalog"),
        );
        button.disabled = !cesiumRef || !feeds.satellites.enabled;
        button.textContent =
          dense.status === "loading"
            ? translate("panel.godsEyeView.denseLoading", "DENSE ···")
            : dense.status === "failed"
              ? translate("panel.godsEyeView.denseFailed", "DENSE !")
              : dense.status === "ready"
                ? translate("panel.godsEyeView.denseCount", "DENSE · {{count}}", {
                    count: (coreSatelliteCatalogNumbers().size + dense.count).toLocaleString(
                      appRef?.getLocale?.(),
                    ),
                  })
                : translate("panel.godsEyeView.dense", "DENSE");
        button.title =
          dense.status === "failed"
            ? translate(
                "panel.godsEyeView.denseError",
                "Could not load the Starlink catalog: {{error}}. Select to retry.",
                { error: dense.error ?? "unknown error" },
              )
            : translate(
                "panel.godsEyeView.denseDescription",
                "Show the full Starlink shell as lightweight points (no labels or table rows).",
              );
        button.style.cssText =
          "align-self:flex-start;margin-top:4px;padding:3px 8px;border:1px solid hsl(var(--border));border-radius:999px;background:" +
          (savedState.dense
            ? "hsl(var(--primary));color:hsl(var(--primary-foreground))"
            : "transparent") +
          ";font-size:10px;font-weight:700;letter-spacing:.08em;cursor:pointer";
        button.addEventListener("click", () => setDenseEnabled(!savedState.dense));
        row.append(button);
      }
      section.append(row);
    }
    panel.append(section);
  }
  panel.append(speedRow());
}

function resetRuntime(): void {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  if (viewportRefreshTimer) clearTimeout(viewportRefreshTimer);
  viewportRefreshTimer = null;
  removeViewportListener?.();
  removeViewportListener = null;
  for (const feed of FEED_IDS) feeds[feed].retryAfter = 0;
  unsubscribeLocale?.();
  unsubscribeLocale = null;
  removeCredentialListeners?.();
  removeCredentialListeners = null;
  unregisterPanel?.();
  unregisterPanel = null;
  panelContainer = null;
  panelFrame = null;
}

function activate(app: GeoLibreAppAPI): void {
  appRef = app;
  // The scoped app only: `appRef` can be swapped for the host's unscoped app
  // by `reattachGodsEyeView`, whose `credentials` refuses plugin calls.
  credentials = app.credentials;
  const globe = app.getCesiumScene?.() ?? null;
  cesiumRef = globe?.primary ? globe : null;
  for (const feed of FEED_IDS) {
    const restored = ownedLayer(feed);
    feeds[feed].layerId = restored?.id ?? null;
    // The project's toggles, not an unconditional `true`: activating after a
    // project load (or re-activating in the same session) used to switch a feed
    // the user had unchecked back on.
    feeds[feed].enabled = savedState[feed];
    const updatedAt = restored?.metadata?.updatedAt;
    feeds[feed].lastUpdated =
      typeof updatedAt === "string" && !Number.isNaN(Date.parse(updatedAt))
        ? new Date(updatedAt)
        : null;
  }

  if (cesiumRef) {
    savedClockAnimating = cesiumRef.clock.shouldAnimate;
    savedClockMultiplier = cesiumRef.clock.multiplier;
    cesiumRef.clock.shouldAnimate = true;
    cesiumRef.clock.multiplier = savedState.speed;
  }
  unregisterPanel =
    app.registerRightPanel?.({
      id: GODS_EYE_VIEW_PLUGIN_ID,
      title: () => translate("toolbar.plugin.gods-eye-view", "God's eye view"),
      dock: "replace-style",
      defaultWidth: 320,
      render(container) {
        panelContainer = container;
        renderPanel();
        return () => {
          if (panelContainer === container) panelContainer = null;
          if (panelFrame?.container === container) panelFrame = null;
        };
      },
    }) ?? null;
  unsubscribeLocale =
    app.onLocaleChange?.(() => {
      renderKeysSection();
      renderPanel();
    }) ?? null;
  removeCredentialListeners?.();
  if (typeof window !== "undefined") {
    const handleStorageModeChanged = () => refreshKeysStorageCopy();
    const handleSessionCleared = () => {
      // Stop any live keyed stream (e.g. AISStream WebSocket and reconnect
      // timer) immediately so cleared session credentials are dropped right away.
      trafficFlowStatus = null;
      for (const feed of FEED_IDS) {
        const descriptor: FeedDescriptor = FEED_DESCRIPTORS[feed];
        if (descriptor.requiresKey || descriptor.usesKeys?.length) {
          descriptor.dispose?.();
          feeds[feed].lastUpdated = null;
          feeds[feed].failed = false;
          feeds[feed].retryAfter = 0;
        }
      }
      renderKeysSection();
      renderPanel();
    };
    window.addEventListener(CREDENTIAL_STORAGE_MODE_CHANGED_EVENT, handleStorageModeChanged);
    window.addEventListener(SESSION_CREDENTIALS_CLEARED_EVENT, handleSessionCleared);
    removeCredentialListeners = () => {
      window.removeEventListener(CREDENTIAL_STORAGE_MODE_CHANGED_EVENT, handleStorageModeChanged);
      window.removeEventListener(SESSION_CREDENTIALS_CLEARED_EVENT, handleSessionCleared);
    };
  } else {
    removeCredentialListeners = null;
  }
  app.openRightPanel?.(GODS_EYE_VIEW_PLUGIN_ID);

  if (cesiumRef) startRefreshing();
}

/** Load every enabled feed now and keep them refreshing on the interval. */
function startRefreshing(): void {
  for (const feed of FEED_IDS) {
    // A feed the project left off keeps no layer, including one a hand-edited
    // project carried in; `refreshFeed` itself no-ops while disabled.
    //
    // Not forced: this runs on every project load for a plugin that stays
    // active, and CelesTrak asks not to be re-read every few minutes. A feed
    // with no known `lastUpdated` still fetches at once, so a first activation
    // is unaffected — only a re-entry inside the interval is spared.
    if (feeds[feed].enabled) void refreshFeed(feed, false);
    else removeFeedLayer(feed);
  }
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(() => {
    for (const feed of FEED_IDS) void refreshFeed(feed, false);
  }, REFRESH_TICK_MS);
  bindViewportRefresh();
  syncDenseCatalog();
}

/**
 * Re-bind the panel to the current Cesium handle after a renderer swap or map
 * re-init, the way `reattachFlightSimulator` does. `activate` captures the
 * handle once, so without this the feeds keep pushing at a viewer that is gone
 * and the panel's checkboxes stay disabled. A reattach is not a state change:
 * `enabled` and the per-feed `layerId` are left exactly as they were.
 */
export function reattachGodsEyeView(app: GeoLibreAppAPI): void {
  if (!unregisterPanel) return;
  appRef = app;
  const globe = app.getCesiumScene?.() ?? null;
  const next = globe?.primary ? globe : null;
  // `getCesiumScene()` mints a fresh handle object on every call, so compare the
  // underlying viewer the way `reattachFlightSimulator` does. The host re-runs
  // this on every project load; only an actual engine swap should restart the
  // timer, re-fetch the feeds, and re-take the clock.
  if (next?.viewer === cesiumRef?.viewer) {
    cesiumRef = next;
    return;
  }
  disableDenseCatalog();
  cesiumRef = next;
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  if (viewportRefreshTimer) clearTimeout(viewportRefreshTimer);
  viewportRefreshTimer = null;
  removeViewportListener?.();
  removeViewportListener = null;
  for (const feed of FEED_IDS) feeds[feed].retryAfter = 0;
  if (cesiumRef) {
    savedClockAnimating = cesiumRef.clock.shouldAnimate;
    savedClockMultiplier = cesiumRef.clock.multiplier;
    cesiumRef.clock.shouldAnimate = true;
    cesiumRef.clock.multiplier = savedState.speed;
    startRefreshing();
  }
  renderPanel();
}

function deactivate(): void {
  resetRuntime();
  disableDenseCatalog();
  for (const feed of FEED_IDS) {
    feeds[feed].enabled = false;
    removeFeedLayer(feed);
    feeds[feed].lastUpdated = null;
    feeds[feed].failed = false;
    feeds[feed].retryAfter = 0;
  }
  if (cesiumRef && savedClockAnimating !== null) {
    cesiumRef.clock.shouldAnimate = savedClockAnimating;
  }
  // The speed goes back too: leaving the globe at 600x would keep every other
  // clock-driven plugin — the Sun's day/night cycle, the Time Slider — racing
  // long after this panel is gone.
  if (cesiumRef && savedClockMultiplier !== null) {
    cesiumRef.clock.multiplier = savedClockMultiplier;
  }
  savedClockAnimating = null;
  savedClockMultiplier = null;
  trafficFlowStatus = null;
  clearStreetTrafficRoadCache();
  cesiumRef = null;
  appRef = null;
  credentials = undefined;
}

export const godsEyeViewPlugin: GeoLibrePlugin = {
  ...builtInPluginProperties("gods-eye-view"),

  // Every 2D engine, not just MapLibre: `engines` decides whether the Plugins
  // menu entry can be toggled at all, so leaving Mapbox and ArcGIS out greyed
  // the panel out on those renderers and put the "switch to the 3D globe" note
  // behind the very door it was written to open. The feeds still render only on
  // the globe — `activate` handles having no primary Cesium scene — which is
  // the same split `flight-simulator.ts` declares.

  activate,
  deactivate,
  // The host drops plugin settings that are not strictly JSON-compatible, so
  // round-trip the record the way the Time Slider does before persisting it.
  getProjectState: () => {
    const { options, ...state } = savedState;
    return JSON.parse(
      JSON.stringify(options && Object.keys(options).length ? { ...state, options } : state),
    ) as GodsEyeViewProjectState;
  },
  applyProjectState: (_app: GeoLibreAppAPI, state: unknown) => {
    savedState = normalizeProjectState(state);
    for (const feed of FEED_IDS) {
      feeds[feed].enabled = savedState[feed];
      feeds[feed].failed = false;
    }
    if (!savedState.dense) disableDenseCatalog();
    // Only a live panel acts on it now; otherwise `activate` reads `savedState`.
    if (!unregisterPanel) return true;
    // A loaded document only writes the clock when the owner changes, so a
    // project that carries a different speed has to re-time the globe itself.
    if (cesiumRef) {
      cesiumRef.clock.multiplier = savedState.speed;
      startRefreshing();
    } else for (const feed of FEED_IDS) if (!feeds[feed].enabled) removeFeedLayer(feed);
    renderPanel();
    return true;
  },
};

godsEyeViewRuntime.reattach = reattachGodsEyeView;
