/**
 * Writing a virtual point cloud (VPC): PDAL's list of the tiles of a dataset, as a STAC
 * FeatureCollection with one feature per COPC or EPT file. maplibre-gl-lidar reads one as a tile
 * set; PDAL and QGIS read the same file. Kept apart from the STAC panel so it can be tested.
 */

/** A WGS84 box: west, south, east, north. */
export type VpcBox = [number, number, number, number];

/** One tile of a virtual point cloud. */
export interface VpcTileEntry {
  /** The tile's address: a COPC file, or an EPT dataset's `ept.json`. */
  href: string;
  /** The tile's footprint in WGS84. */
  bbox: VpcBox;
  /** The tile's name; the address's file name when left out. */
  id?: string;
  /** The tile's STAC item properties, from which the point cloud and projection ones are kept. */
  properties?: Readonly<Record<string, unknown>>;
}

const POINTCLOUD_EXTENSION = "https://stac-extensions.github.io/pointcloud/v1.0.0/schema.json";
const PROJECTION_EXTENSION = "https://stac-extensions.github.io/projection/v1.1.0/schema.json";

/** The properties PDAL's VPC lists for a tile, when the source item carries them. */
const KEPT_PROPERTY = /^(?:pc|proj):/;

/** Query parameters that carry a credential, which a saved file must not keep. */
const CREDENTIAL_PARAMETERS = new Set([
  "sig",
  "signature",
  "policy",
  "key-pair-id",
  "googleaccessid",
  "token",
  "access_token",
  "key",
  "api_key",
  "apikey",
  "subscription-key",
  "code",
]);

/**
 * Whether an address carries a credential: a user name or password, or a query parameter that is
 * a key, token or signature (including any `X-Amz-*` or `X-Goog-*` presign parameter). Such an
 * address must not be written to a file that is shared.
 *
 * @param href - The tile's address.
 * @returns True when the address carries a credential, or cannot be parsed.
 */
export function hasCredential(href: string): boolean {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return true;
  }
  if (url.username || url.password) return true;
  return [...url.searchParams.keys()].some(isCredentialName);
}

/**
 * Whether a parameter name carries a credential: a signature, token or key, or one of the AWS and
 * Google signing parameters.
 *
 * @param name - A query parameter or request member name.
 * @returns True when a value under that name would be a secret.
 */
export function isCredentialName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    CREDENTIAL_PARAMETERS.has(lower) || lower.startsWith("x-amz-") || lower.startsWith("x-goog-")
  );
}

/** A closed rectangle ring, counterclockwise. */
function ring(west: number, south: number, east: number, north: number): number[][] {
  return [
    [west, south],
    [east, south],
    [east, north],
    [west, north],
    [west, south],
  ];
}

/** The last part of an address, without its query, as a name for a tile. */
function tileName(href: string): string {
  const path = href.split(/[?#]/)[0].replace(/\/+$/, "");
  const parts = path.split("/");
  const last = parts.pop() ?? "";
  // An EPT dataset's entry file is always `ept.json`; its folder names it.
  const name = last.toLowerCase() === "ept.json" ? (parts.pop() ?? last) : last;
  return name || href;
}

/**
 * Build the text of a virtual point cloud.
 *
 * Every tile gets its footprint, address and datetime. The point cloud (`pc:`) and projection
 * (`proj:`) properties of the source item come along when it has them: they are what lets PDAL and
 * QGIS place a tile without opening it. A tile without them is still listed, and the viewer reads
 * it from its own header.
 *
 * STAC wants a `datetime` on every feature, and allows `null` only beside a start and an end. A
 * tile whose item has neither gets the time the file was written, which says when it was listed,
 * not when it was flown.
 *
 * @param tiles - The tiles, each with its footprint and the address it is read from.
 * @param writtenAt - The time to give a tile whose item has no date.
 * @returns The file's JSON text.
 * @throws When there are no tiles.
 */
export function buildVpc(tiles: readonly VpcTileEntry[], writtenAt = new Date()): string {
  if (!tiles.length) throw new Error("A virtual point cloud needs at least one tile.");
  // STAC wants ids unique within a collection; two tiles can share a file or item name.
  const used = new Set<string>();
  const uniqueId = (base: string): string => {
    let id = base;
    for (let n = 2; used.has(id); n += 1) id = `${base}-${n}`;
    used.add(id);
    return id;
  };
  const features = tiles.map((tile) => {
    const [west, south, east, north] = tile.bbox;
    const kept = Object.fromEntries(
      Object.entries(tile.properties ?? {}).filter(([key]) => KEPT_PROPERTY.test(key)),
    );
    const { datetime, start_datetime: start, end_datetime: end } = tile.properties ?? {};
    const when =
      typeof datetime === "string"
        ? { datetime }
        : typeof start === "string" && typeof end === "string"
          ? { datetime: null, start_datetime: start, end_datetime: end }
          : { datetime: writtenAt.toISOString() };
    const extensions = [
      ...(Object.keys(kept).some((key) => key.startsWith("pc:")) ? [POINTCLOUD_EXTENSION] : []),
      ...(Object.keys(kept).some((key) => key.startsWith("proj:")) ? [PROJECTION_EXTENSION] : []),
    ];
    return {
      type: "Feature",
      stac_version: "1.0.0",
      ...(extensions.length ? { stac_extensions: extensions } : {}),
      id: uniqueId(tile.id ?? tileName(tile.href)),
      // A box that crosses the antimeridian (west > east) is split there into two rings.
      geometry:
        west > east
          ? {
              type: "MultiPolygon",
              coordinates: [[ring(west, south, 180, north)], [ring(-180, south, east, north)]],
            }
          : { type: "Polygon", coordinates: [ring(west, south, east, north)] },
      bbox: tile.bbox,
      properties: { ...when, ...kept },
      links: [],
      assets: {
        data: {
          href: tile.href,
          type: /\/ept\.json(?:$|[?#])/i.test(tile.href)
            ? "application/json"
            : "application/vnd.laszip+copc",
          roles: ["data"],
        },
      },
    };
  });
  return `${JSON.stringify({ type: "FeatureCollection", features }, null, 2)}\n`;
}
