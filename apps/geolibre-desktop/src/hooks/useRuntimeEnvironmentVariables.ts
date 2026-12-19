import {
  getBuildEnvironment,
  inheritsGeocoderDefaults,
  normalizeGeocodingProviderId,
  overlayStoredEnvironmentVariables,
  resolveGeocoderConfig,
  selectedGeocodingLocator,
  useAppStore,
} from "@geolibre/core";
import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  mergeRuntimeEnv,
  readBuildTimeAssistantEnv,
  readDeploymentAssistantEnv,
  type RuntimeEnv,
} from "../lib/assistant/provider";
import { BASEMAP_CONTROL_PLUGIN_ID } from "@geolibre/plugins/plugin-ids";
import { loadOsEnvVars, readOsEnv } from "../lib/assistant/os-env";
import { useDesktopSettingsStore } from "./useDesktopSettings";
import { pluginCredentialHost, usePluginCredentialRevision } from "../lib/plugin-credentials";
import { useProjectCredentialStore } from "../lib/project-credentials";

export function useRuntimeEnvironmentVariables() {
  const environmentVariables = useAppStore((s) => s.preferences.environmentVariables);
  const mapLocalOnly = useAppStore((s) => s.preferences.map.localOnly);
  const geocoding = useAppStore((s) => s.preferences.geocoding);
  // Stored values for project credentials (OS keychain on Tauri, localStorage
  // on the web). Subscribed so a Settings edit re-projects the runtime env.
  const storedCredentials = useProjectCredentialStore((s) => s.values);
  // Plugin-owned credentials (e.g. Protomaps / Mapbox keys saved in the
  // Basemaps panel). Subscribed so typing a key in the panel immediately
  // unlocks New Project / Change Basemap presets and the Mapbox renderer.
  const pluginCredentialRevision = usePluginCredentialRevision((s) => s.revision);
  // Device-local Cesium Ion token (Settings → Environment). Projected below so
  // getCesiumIonToken() picks it up as a runtime override without a rebuild.
  const mapboxAccessToken = useDesktopSettingsStore((s) => s.desktopSettings.mapboxAccessToken);
  const arcgisApiKey = useDesktopSettingsStore((s) => s.desktopSettings.arcgisApiKey);
  const cesiumIonToken = useDesktopSettingsStore((s) => s.desktopSettings.cesiumIonToken);
  // Device-local AI Assistant provider credentials (Settings → AI Providers).
  // Projected below so the assistant picks them up after a restart without the
  // keys ever living in the shared project file. See useDesktopSettings.ts.
  // useShallow keeps the reference stable across unrelated setDesktopSettings
  // updates (e.g. dragging the accent-color picker), which normalizeDesktopSettings
  // would otherwise churn into a fresh object every time — needlessly re-running
  // this effect and re-rendering the host.
  const aiProfiles = useDesktopSettingsStore(useShallow((s) => s.desktopSettings.aiProfiles));
  const lastSerializedEnv = useRef<string | null>(null);
  const isFirstRender = useRef(true);

  // AI provider keys sourced from the user's OS environment (desktop only).
  // Loaded once at startup; feeding it through state re-runs the merge below so
  // the runtime env picks up the values once the async read resolves.
  const [osEnv, setOsEnv] = useState<RuntimeEnv>(() => readOsEnv());
  useEffect(() => {
    let cancelled = false;
    void loadOsEnvVars().then((env) => {
      if (!cancelled) setOsEnv(env);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;

    // Derive the VITE_GEOCODER_* vars from the structured geocoding preference
    // so the reverse-geocode plugin (which reads runtime env, not the store)
    // honors the selected provider. Explicit user-defined env vars below win,
    // preserving the documented endpoint override escape hatch.
    const providerId = normalizeGeocodingProviderId(
      inheritsGeocoderDefaults(geocoding)
        ? getBuildEnvironment().VITE_GEOCODER_PROVIDER
        : geocoding.providerId,
    );
    const geocoderEnv: Record<string, string> = {
      VITE_GEOCODER_PROVIDER: providerId,
    };
    const apiKey = resolveGeocoderConfig(geocoding).apiKey;
    if (apiKey) geocoderEnv.VITE_GEOCODER_API_KEY = apiKey;
    if (providerId === "arcgis-locator") {
      // The locator (nonsecret: URL, portal, capabilities) travels as JSON; its
      // endpoints derive from its URL, so the built-in overrides are not sent.
      const locator = selectedGeocodingLocator(geocoding);
      if (locator) geocoderEnv.VITE_GEOCODER_LOCATOR = JSON.stringify(locator);
    } else {
      if (geocoding.baseUrl?.trim()) geocoderEnv.VITE_GEOCODER_BASE_URL = geocoding.baseUrl.trim();
      if (geocoding.forwardEndpoint?.trim())
        geocoderEnv.VITE_GEOCODER_ENDPOINT = geocoding.forwardEndpoint.trim();
      if (geocoding.reverseEndpoint?.trim())
        geocoderEnv.VITE_GEOCODER_REVERSE_ENDPOINT = geocoding.reverseEndpoint.trim();
    }
    if (geocoding.email?.trim()) geocoderEnv.VITE_GEOCODER_EMAIL = geocoding.email.trim();

    const projectEnv = Object.fromEntries(
      overlayStoredEnvironmentVariables(environmentVariables)
        .filter((variable) => variable.enabled && variable.key.trim())
        .map((variable) => [variable.key.trim(), variable.value]),
    );

    // Device-local AI provider credentials, keyed by env var name. Empty values
    // are dropped so a blank entry never blanks out a build-time or OS value.
    // Credentials from all profiles are projected so any profile can be selected
    // at runtime without re-projecting.
    const aiEnv: Record<string, string> = {};
    for (const profile of aiProfiles) {
      for (const [key, value] of Object.entries(profile.fieldValues)) {
        const name = key.trim();
        if (name && value) aiEnv[name] = value;
      }
    }

    // Only inject the Cesium token when set: an empty value would override (and
    // so blank out) a build-time VITE_CESIUM_TOKEN via getRuntimeEnvironment's
    // spread. A free-form env-var row of the same name still wins over this.
    const cesiumEnv: Record<string, string> = cesiumIonToken.trim()
      ? { VITE_CESIUM_TOKEN: cesiumIonToken.trim() }
      : {};

    // Keys saved in the Basemaps panel (OS keychain on Tauri, localStorage on
    // the web): Protomaps unlocks the New Project / Change Basemap pickers.
    // Mapbox stays sourced from Settings → Environment (committed on Save) so
    // typing in the Basemaps panel never destroys and recreates an active
    // Mapbox renderer mid-keystroke.
    const savedProtomapsKey = pluginCredentialHost
      .get("protomaps", BASEMAP_CONTROL_PLUGIN_ID)
      .trim();
    const basemapEnv: Record<string, string> = savedProtomapsKey
      ? { VITE_PROTOMAPS_API_KEY: savedProtomapsKey }
      : {};

    // Precedence (low -> high): OS env < device AI keys < geocoder < cesium <
    // basemap panel keys < mapbox/arcgis settings < explicit project Environment variables.
    const runtimeEnv = mergeRuntimeEnv({
      // Build-time keys are the lowest-precedence defaults. OS, saved profile,
      // and project values can all override them without requiring a rebuild.
      osEnv: {
        ...readBuildTimeAssistantEnv(),
        ...readDeploymentAssistantEnv(),
        ...osEnv,
      },
      aiEnv,
      geocoderEnv,
      cesiumEnv,
      basemapEnv,
      mapboxEnv: mapboxAccessToken.trim()
        ? { VITE_MAPBOX_ACCESS_TOKEN: mapboxAccessToken.trim() }
        : {},
      arcgisEnv: arcgisApiKey.trim() ? { VITE_ARCGIS_API_KEY: arcgisApiKey.trim() } : {},
      projectEnv,
    });

    // Always keep the global env in sync so plugins can read it when they
    // activate, even before the first change event.
    if (geocoding.localOnly || mapLocalOnly) runtimeEnv.VITE_GEOCODER_LOCAL_ONLY = "1";
    if (geocoding.providerId === "none") runtimeEnv.VITE_GEOCODER_PROVIDER = "none";
    window.__GEOLIBRE_RUNTIME_ENV__ = runtimeEnv;

    // Skip the change event on the initial mount: plugins read the global
    // directly when they activate, so dispatching here would only trigger a
    // spurious Street View control remove/re-add on startup.
    const serializedEnv = JSON.stringify(runtimeEnv);
    if (isFirstRender.current) {
      isFirstRender.current = false;
      lastSerializedEnv.current = serializedEnv;
      return;
    }

    // Skip the dispatch when the derived env is unchanged. Saving unrelated
    // settings (e.g. map preferences) recreates the array reference without
    // changing its contents, and a redundant dispatch needlessly reinitializes
    // plugins such as Street View.
    if (serializedEnv === lastSerializedEnv.current) return;
    lastSerializedEnv.current = serializedEnv;

    window.dispatchEvent(new CustomEvent("geolibre:runtime-env-change", { detail: runtimeEnv }));
  }, [
    environmentVariables,
    geocoding,
    mapLocalOnly,
    cesiumIonToken,
    mapboxAccessToken,
    arcgisApiKey,
    aiProfiles,
    osEnv,
    storedCredentials,
    pluginCredentialRevision,
  ]);
}
