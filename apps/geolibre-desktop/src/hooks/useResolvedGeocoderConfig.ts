import {
  resolveGeocoderConfig,
  type GeocoderConfig,
  type GeocodingPreferenceInput,
} from "@geolibre/core";
import { useMemo } from "react";
import { useProjectCredentialStore } from "../lib/project-credentials";

/**
 * Resolve a {@link GeocoderConfig} from project preferences and re-resolve
 * whenever locally stored project credentials change.
 */
export function useResolvedGeocoderConfig(input: GeocodingPreferenceInput): GeocoderConfig {
  const storedCredentials = useProjectCredentialStore((s) => s.values);
  return useMemo(
    () => resolveGeocoderConfig(input, (account) => storedCredentials[account]),
    [input, storedCredentials],
  );
}
