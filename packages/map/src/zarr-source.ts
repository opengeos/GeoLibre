import type { AsyncReadable } from "zarrita";
import { assertSecureRequestHeaders } from "./kerchunk-reference-store";
import { openIcechunkStore, parseIcechunkLayerUrl } from "./icechunk-store";
export {
  DEFAULT_ICECHUNK_BRANCH,
  __resetIcechunkRepositoriesForTests,
  icechunkLayerUrl,
  openIcechunkStore,
  parseIcechunkLayerUrl,
  repositoryKey,
  shareRepositoryOpen,
  type ZarrKeyReader,
} from "./icechunk-store";

// Store objects stay out of project JSON. Local folders and kerchunk manifests
// register the same reader used by their importer before adding their record.
const stores = new Map<string, AsyncReadable>();
export function registerZarrStore(id: string, store: AsyncReadable): () => void {
  stores.set(id, store);
  return () => {
    if (stores.get(id) === store) stores.delete(id);
  };
}
export function getZarrStore(id: string): AsyncReadable | undefined {
  return stores.get(id);
}

/** Reconstruct a saved non-HTTP store, or return undefined for a plain Zarr URL. */
export async function resolveZarrStore(
  layer: Pick<import("@geolibre/core").GeoLibreLayer, "id" | "source">,
): Promise<AsyncReadable | undefined> {
  const registered = getZarrStore(layer.id);
  if (registered) return registered;
  const source = layer.source;
  const url = String(source.url).trim();
  if (source.kerchunkRefs) {
    const { KerchunkReferenceStore } = await import("./kerchunk-reference-store");
    return new KerchunkReferenceStore(
      source.kerchunkRefs as import("./kerchunk-reference-store").KerchunkRefs,
      { headers: zarrRequestHeaders(layer), sourceUrl: url },
    );
  }
  const icechunk = parseIcechunkLayerUrl(url);
  return icechunk ? openIcechunkStore(icechunk.url, icechunk.branch) : undefined;
}

// Request headers for authenticated stores (a bearer token, an API key) are
// credentials, so they live here for the session instead of on the layer
// record: anything on `layer.source` reaches saved, autosaved, and shared
// project JSON (opengeos/GeoLibre#2643). Kept for the whole session rather than
// dropped with the layer, so undoing a removal brings back a layer that still
// authenticates.
const sessionHeaders = new Map<string, Record<string, string>>();

/**
 * Remember an authenticated Zarr layer's request headers for this session only.
 *
 * @param id - The layer id the headers belong to.
 * @param headers - The headers, or undefined/empty to forget any stored ones.
 */
export function registerZarrHeaders(id: string, headers: Record<string, string> | undefined): void {
  if (headers && Object.keys(headers).length > 0) sessionHeaders.set(id, { ...headers });
  else sessionHeaders.delete(id);
}

/**
 * The request headers a Zarr layer's reads should send.
 *
 * Prefers the session-only entry from {@link registerZarrHeaders}, and falls
 * back to `source.headers` for a project saved before headers moved out of the
 * layer record, so such a project still opens.
 *
 * @param layer - The Zarr layer.
 * @returns The headers, or undefined when the store is public.
 */
export function zarrRequestHeaders(
  layer: Pick<import("@geolibre/core").GeoLibreLayer, "id" | "source">,
): Record<string, string> | undefined {
  return (
    sessionHeaders.get(layer.id) ?? (layer.source.headers as Record<string, string> | undefined)
  );
}

/**
 * Open a plain Zarr URL, keeping every read below the store's own URL.
 *
 * Array, level and dimension names come from the store's metadata, and zarrita
 * percent-decodes them into the key it resolves against the store URL, so a
 * name like `%2F%2Fother.example%2Fx` or `..%252Fother` would otherwise send the
 * request, with the user's headers, to another host or another store on it.
 *
 * @param zarr - The loaded zarrita module.
 * @param url - The store's URL.
 * @param headers - Request headers for an authenticated store.
 * @returns The store.
 */
export function createZarrFetchStore(
  zarr: Pick<typeof import("zarrita"), "FetchStore">,
  url: string,
  headers: Record<string, string> | undefined,
): AsyncReadable {
  const base = new URL(url);
  const prefix = base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`;
  return new zarr.FetchStore(url, {
    overrides: {
      headers,
      ...(headers && Object.keys(headers).length ? { redirect: "error" } : {}),
    },
    fetch: async (request) => {
      const target = new URL(request.url);
      if (target.origin !== base.origin || !target.pathname.startsWith(prefix))
        throw new Error("The Zarr store's metadata points outside the store");
      return fetch(request);
    },
  });
}

/**
 * The path of the first level a store's `multiscales` attribute lists, in
 * either form zarr-layer reads: ndpyramid's `[{ datasets: [{ path }] }]` or the
 * zarr-conventions `{ layout: [{ asset }] }`.
 *
 * @param multiscales - The root group's `multiscales` attribute.
 * @returns The level's path without slashes at either end, or null when there
 *   is none or it is not a plain path below the root (`..`, percent-encoding).
 */
function firstPyramidLevel(multiscales: unknown): string | null {
  const attribute = multiscales as
    | { layout?: { asset?: unknown }[]; 0?: { datasets?: { path?: unknown }[] } }
    | null
    | undefined;
  const path = attribute?.layout?.[0]?.asset ?? attribute?.[0]?.datasets?.[0]?.path;
  if (typeof path !== "string") return null;
  const segments = path.replace(/^\/+|\/+$/g, "").split("/");
  return segments.every((name) => /^[\w.=+~-]+$/.test(name) && !/^\.+$/.test(name))
    ? segments.join("/")
    : null;
}

/**
 * Coordinate values for the renderer-neutral Time Slider registration.
 *
 * @param layer - The Zarr layer.
 * @param openedStore - A store the renderer already opened for the layer, read
 *   in place of one resolved from the layer record.
 * @param onAttributes - Receives the attributes of each coordinate returned,
 *   from the same node as its values (a pyramid level's, not the root's).
 * @param onlyDimensions - When provided, read only coordinate arrays whose
 *   dimension name is in this set (skipping dimensions already cached).
 * @returns Numeric or string coordinate values keyed by non-spatial dimension name.
 */
export async function readNativeZarrDimensions(
  layer: import("@geolibre/core").GeoLibreLayer,
  openedStore?: AsyncReadable,
  onAttributes?: (dimension: string, attributes: Record<string, unknown>) => void,
  onlyDimensions?: ReadonlySet<string>,
): Promise<Record<string, (number | string)[]> | null> {
  const zarr = await import("zarrita");
  const source = layer.source;
  const headers = zarrRequestHeaders(layer);
  const referenceStore = openedStore ?? (await resolveZarrStore(layer));
  assertSecureRequestHeaders(String(source.url), headers);
  const store = referenceStore ?? createZarrFetchStore(zarr, String(source.url), headers);
  const root = zarr.root(store),
    variable = String(source.variable);
  let parent = variable.includes("/") ? variable.slice(0, variable.lastIndexOf("/") + 1) : "";
  const array = await zarr
    .open(root.resolve(variable), { kind: "array" })
    .catch(async (error: unknown) => {
      if (!(error instanceof zarr.NotFoundError)) throw error;
      // A multiscale pyramid keeps its arrays one level down. Non-spatial
      // coordinates are the same at every level, so the first one listed does.
      const group = await zarr.open(root, { kind: "group" }).catch((groupError: unknown) => {
        throw groupError instanceof zarr.NotFoundError ? error : groupError;
      });
      const level = firstPyramidLevel(group.attrs.multiscales);
      if (!level) throw error;
      parent = `${level}/${parent}`;
      return zarr.open(root.resolve(`${level}/${variable}`), { kind: "array" });
    });
  const result: Record<string, (number | string)[]> = {};
  const spatial = source.spatialDimensions as { lat?: string; lon?: string } | undefined;
  for (const name of array.dimensionNames ?? []) {
    if (
      (spatial?.lat ? name === spatial.lat : /^(lat|latitude|y)$/i.test(name)) ||
      (spatial?.lon ? name === spatial.lon : /^(lon|longitude|x)$/i.test(name))
    )
      continue;
    if (onlyDimensions && !onlyDimensions.has(name)) continue;
    try {
      const coordinate = await zarr.open(root.resolve(parent + name), { kind: "array" });
      // CF time axes are often int64 ("days since ..."), which zarrita reads as
      // BigInt; skipping them left such a cube with no Time Slider binding.
      if (
        !(coordinate.is("number") || coordinate.is("bigint") || coordinate.is("string")) ||
        coordinate.shape.length !== 1 ||
        coordinate.shape[0] > 1_000_000
      )
        continue;
      const values = await zarr.get(coordinate, [null]);
      // String arrays are iterable but not indexable, so iterate either kind.
      const raw = Array.from(values.data as Iterable<number | bigint | string>);
      // Number() rounds a BigInt past 2^53 silently, so an int64 axis in
      // nanoseconds (datetime64[ns], ~1.7e18) would collapse adjacent
      // timestamps. Leave such an axis out rather than bind a wrong one.
      if (
        raw.some(
          (value) =>
            typeof value === "bigint" &&
            (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)),
        )
      )
        continue;
      result[name] = raw.map((value) => (typeof value === "string" ? value : Number(value)));
      onAttributes?.(name, coordinate.attrs);
    } catch (error) {
      if (!(error instanceof zarr.NotFoundError)) throw error;
    }
  }
  return Object.keys(result).length ? result : null;
}
