import { useEffect, useRef, type RefObject } from "react";
import { localOnlyEnabled, useAppStore } from "@geolibre/core";
import type { MapEngine } from "./map-engine";

/** Apply project DEMs on mount and project changes, leaving manual sources alone. */
export function useProjectTerrain(ref: RefObject<MapEngine | null>, ready = true) {
  const { terrainUrl, terrainEnabled, localOnly } = useAppStore((s) => s.preferences.map);
  const offline = localOnlyEnabled(
    useAppStore((s) => s.preferences.geocoding.localOnly) || localOnly,
  );
  const previous = useRef<string | undefined>(undefined);
  useEffect(() => {
    const engine = ref.current;
    if (!ready || !engine) return;
    if (!terrainUrl && !previous.current && !offline) return;
    const reset = !!previous.current && !terrainUrl;
    previous.current = terrainUrl;
    let stale = false;
    async function apply(engine: MapEngine) {
      engine.setTerrainEnabled(false);
      if (terrainUrl || reset || engine.getTerrainCogSource()) {
        if (!(await engine.setTerrainCogSource(terrainUrl || null))) return;
      }
      if (!stale && terrainEnabled && (terrainUrl || !offline)) engine.setTerrainEnabled(true);
    }
    void apply(engine).catch((error) => {
      if (!stale) console.warn("Project DEM unavailable", error);
    });
    return () => {
      stale = true;
    };
  }, [ref, ready, terrainUrl, terrainEnabled, offline]);
}
