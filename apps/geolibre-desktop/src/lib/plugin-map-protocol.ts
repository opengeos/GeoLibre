import { addProtocol, config, removeProtocol, type AddProtocolAction } from "maplibre-gl";

const RESERVED_SCHEMES = new Set(["http", "https", "file", "blob", "data", "ws", "wss"]);

export function registerPluginMapProtocol(scheme: string, load: AddProtocolAction): () => void {
  if (!/^[a-z][a-z0-9+.-]*$/.test(scheme) || RESERVED_SCHEMES.has(scheme)) {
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
