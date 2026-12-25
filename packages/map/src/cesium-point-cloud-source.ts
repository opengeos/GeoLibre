// How a point cloud's URL decides the way the globe draws it. Kept apart from the
// decoders, so the layer list can ask before they are loaded.

/** How the globe can draw a point-cloud URL. */
export type PointCloudSourceKind = "tileset" | "copc" | "las" | "ept" | null;

/**
 * Classify a point-cloud layer's URL: a 3D Tiles tileset, a COPC archive, a
 * plain LAS/LAZ file, or an Entwine Point Tile manifest. An EPT manifest is
 * JSON too, but not a tileset, so it is matched by name before the tileset
 * rule rather than failing inside `Cesium3DTileset.fromUrl`.
 */
export function pointCloudSourceKind(url: string | undefined): PointCloudSourceKind {
  if (!url) return null;
  const path = url.split(/[?#]/)[0].toLowerCase();
  if (path.endsWith("/ept.json") || path === "ept.json") return "ept";
  if (path.endsWith(".json")) return "tileset";
  if (path.endsWith(".copc.laz")) return "copc";
  if (path.endsWith(".las") || path.endsWith(".laz")) return "las";
  return null;
}

/** Whether a Gaussian-splat layer's URL is a 3D Tiles tileset the globe can load. */
export function isSplatTilesetUrl(url: string | undefined): boolean {
  return pointCloudSourceKind(url) === "tileset";
}
