import { useAppStore } from "@geolibre/core";
import { loadBuiltInPluginModule } from "@geolibre/plugins/builtin-plugins";
import { useEffect } from "react";
import { useMapCapabilities } from "../useMapCapabilities";

/**
 * Keep layers of wind arrows up to date with the map.
 *
 * The Dynamical plugin adds such layers and knows how to read them. They outlast its panel and are
 * saved with the project, so its code is loaded as soon as the project has one. A renderer that
 * draws no arrows needs none read for it.
 */
export function useDynamicalArrows(): void {
  const { geometryGenerators } = useMapCapabilities();
  const hasArrows = useAppStore((s) =>
    s.layers.some((layer) => layer.metadata.dynamicalArrows !== undefined),
  );
  const needed = geometryGenerators && hasArrows;

  useEffect(() => {
    if (!needed) return;
    let stop: (() => void) | null = null;
    let unmounted = false;
    loadBuiltInPluginModule("dynamical")
      .then(({ followDynamicalArrows }) => {
        if (!unmounted) stop = followDynamicalArrows();
      })
      .catch((error: unknown) => {
        console.error("[GeoLibre] Wind arrows cannot follow the map", error);
      });
    return () => {
      unmounted = true;
      stop?.();
    };
  }, [needed]);
}
