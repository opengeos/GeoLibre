import { useEffect, useState } from "react";
import { getLoadedCrsRegistry, loadCrsRegistry, type CrsRegistry } from "../lib/crs-registry";

/**
 * The CRS registry for a place that names systems it only displays (a table
 * list, say). It is null until the registry has loaded, and loading starts only
 * while `enabled` is true, so a screen with nothing to name never fetches it.
 *
 * @param enabled - Whether the registry is wanted yet.
 * @returns The registry, or null while it is not available.
 */
export function useCrsRegistry(enabled = true): CrsRegistry | null {
  const [registry, setRegistry] = useState<CrsRegistry | null>(() => getLoadedCrsRegistry());
  useEffect(() => {
    if (!enabled || registry) return;
    let cancelled = false;
    loadCrsRegistry()
      .then((loaded) => {
        if (!cancelled) setRegistry(loaded);
      })
      // A name is a nicety: the bare id stays on screen if the registry cannot load.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [enabled, registry]);
  return registry;
}
