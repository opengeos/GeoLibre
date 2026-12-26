import type { GeoLibreLayer } from "@geolibre/core";

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Filename stem the `?style=` loader uses to associate style layers with data. */
export function geoLibreStyleSourceName(layer: Pick<GeoLibreLayer, "name" | "sourcePath">): string {
  // A ZIP member is addressed as `archive.zip#folder/parks.geojson`, so that
  // fragment names the data. Any other fragment is an ordinary URL hash
  // (`data.geojson#view`) and must not be mistaken for the filename.
  const source = layer.sourcePath ?? "";
  const fragment = safeDecode(source.includes("#") ? source.slice(source.indexOf("#") + 1) : "");
  const raw =
    (/\.(?:geojson|json)$/i.test(fragment) ? fragment : source.split("#")[0]) || layer.name;
  let pathname = raw;
  try {
    pathname = new URL(raw).pathname;
  } catch {
    pathname = raw.split(/[?#]/)[0] ?? raw;
  }
  // Decode before splitting: an entry written as `folder%2Fparks.geojson` has to
  // read as a path, or the stem would come out as `folder/parks`.
  const basename = safeDecode(pathname).replaceAll("\\", "/").split("/").pop() || layer.name;
  const stem = basename.replace(/\.(?:geojson|json)$/i, "").trim();
  return stem || "layer";
}
