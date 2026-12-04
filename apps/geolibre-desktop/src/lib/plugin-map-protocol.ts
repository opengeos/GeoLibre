import { addProtocol, config, removeProtocol, type AddProtocolAction } from "maplibre-gl";

// Browser schemes, then the ones GeoLibre and its built-in plugins register on
// first use. Until that first use the registry cannot show they are taken.
const RESERVED_SCHEMES = new Set([
  "http",
  "https",
  "file",
  "blob",
  "data",
  "ws",
  "wss",
  "pmtiles",
  "cog",
  "cog-dem",
  "tilepackage",
  "usgs-wms",
  "jaxa-earth",
  "s2composite",
  "stacrender",
]);

export function registerPluginMapProtocol(scheme: string, load: AddProtocolAction): () => void {
  if (
    !/^[a-z][a-z0-9+.-]*$/.test(scheme) ||
    RESERVED_SCHEMES.has(scheme) ||
    scheme.startsWith("geolibre-")
  ) {
    throw new Error(`Invalid custom MapLibre protocol "${scheme}".`);
  }
  if (scheme in config.REGISTERED_PROTOCOLS) {
    throw new Error(`MapLibre protocol "${scheme}" is already registered.`);
  }
  // Give each registration its own identity even when a plugin reuses its
  // loader. An old disposer must never remove a newer registration.
  const handler: AddProtocolAction = (request, abort) => load(request, abort);
  addProtocol(scheme, handler);
  return () => {
    if (config.REGISTERED_PROTOCOLS[scheme] === handler) removeProtocol(scheme);
  };
}
