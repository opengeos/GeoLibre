/**
 * How a `pmtiles` store layer is shaped, kept apart from `layer-sync` so the plugins package can
 * import it (`@geolibre/map/pmtiles-layer`) without pulling in MapLibre and its stylesheet.
 */
import {
  DEFAULT_LAYER_STYLE,
  isCredentialedS3Url,
  isS3Uri,
  resolveReadableUrl,
  type GeoLibreLayer,
  type LayerStyle,
} from "@geolibre/core";
import {
  FetchSource,
  FileSource,
  type Entry,
  type Header,
  PMTiles,
  type RangeResponse,
  SharedPromiseCache,
  type Source,
  TileType,
} from "pmtiles";
import {
  getByteRangeCache,
  isAnonymousCacheableRequest,
  isResponseCacheable,
  MAX_CACHED_BYTE_RANGE_BYTES,
} from "./range-cache";
import { tileRequestHeadersFor } from "./tile-request-headers";
import { encodeVectorTileLayerPart } from "./vector-tile-layer-ids";

export const PMTILES_PROTOCOL = "pmtiles";

/** The archive URL behind a `pmtiles://` one; any other URL comes back as it is. */
export function stripPMTilesProtocol(url: string): string {
  return url.startsWith(`${PMTILES_PROTOCOL}://`)
    ? url.slice(`${PMTILES_PROTOCOL}://`.length)
    : url;
}

export function normalizePMTilesUrl(url: string): string {
  return url.startsWith(`${PMTILES_PROTOCOL}://`) ? url : `${PMTILES_PROTOCOL}://${url}`;
}

/**
 * Collisions already reported, keyed by archive URL — an id is not unique over a session. Never
 * cleared, so a test asserting one of these warnings needs a URL no other test has warned for.
 */
const reportedCollisions = new Set<string>();

/** The MapLibre layers one source layer is drawn with. */
export const pmtilesLayerKinds = ["fill", "line", "circle"] as const;

/** The id one of an archive's style layers draws under. See {@link pmtilesControlLayerId}. */
export function pmtilesVectorLayerId(sourceId: string, sourceLayer: string, kind: string): string {
  return `${sourceId}-${encodeVectorTileLayerPart(sourceLayer)}-${kind}`;
}

/**
 * The id `maplibre-gl-components`' PMTiles control draws one of an archive's style layers under:
 * the same shape as {@link pmtilesVectorLayerId}, but spelling the source layer's name **raw**
 * where that encodes it. The two agree except for a name holding `/`, a space or non-ASCII, and
 * anything recognising the control's layers must match both or it draws a second set over them.
 *
 * A mirror of an unexported template, so a bump that renames it is one line here.
 * `tests/pmtiles-control-contract.test.ts` drives the real control and fails if they diverge.
 */
export function pmtilesControlLayerId(sourceId: string, sourceLayer: string, kind: string): string {
  return `${sourceId}-${sourceLayer}-${kind}`;
}

/**
 * The GeoLibre-owned symbol layer that repeats the line-decoration icon (flow
 * arrows and the like) along one source layer of a PMTiles archive. Keyed on
 * the store layer id, not the archive's source id, so two store layers split
 * from one archive never share a decoration layer.
 *
 * @param layerId - The store layer id.
 * @param sourceLayer - The archive source layer the decorations follow.
 * @returns The decoration style layer id.
 */
export function pmtilesLineDecorationLayerId(layerId: string, sourceLayer: string): string {
  // Plain percent-encoding, not encodeVectorTileLayerPart: that maps `%` to `_`, so `a b` and
  // `a_20b` would share one decoration layer and the second would never be drawn.
  return `layer-${layerId}-line-decoration-${encodeURIComponent(sourceLayer)}`;
}

/**
 * Every line-decoration layer id a PMTiles store layer can have, one per source layer it names.
 * The ids exist on the map only while decorations are on; callers check with `getLayer`.
 *
 * @param layer - The store layer.
 * @returns The candidate decoration layer ids.
 */
export function pmtilesLineDecorationLayerIds(layer: GeoLibreLayer): string[] {
  if (layer.type !== "pmtiles") return [];
  const names = layer.source.sourceLayers ?? layer.metadata.sourceLayers;
  return Array.isArray(names)
    ? names
        .filter((name): name is string => typeof name === "string" && name.length > 0)
        .map((name) => pmtilesLineDecorationLayerId(layer.id, name))
    : [];
}

/**
 * Whether layer sync draws line decorations (flow arrows) for this PMTiles store layer: a vector
 * archive added through the PMTiles control or Add Data, the only PMTiles path GeoLibre styles
 * itself. Shared by the sync and the Style panel so the panel never offers a silent no-op.
 *
 * @param layer - The store layer.
 * @returns Whether decorations apply to the layer.
 */
export function pmtilesLayerDrawsLineDecorations(layer: GeoLibreLayer): boolean {
  return (
    layer.type === "pmtiles" &&
    layer.metadata.sourceKind === "pmtiles-url" &&
    layer.metadata.externalNativeLayer === true &&
    layer.metadata.tileType !== "raster" &&
    layer.source.type !== "raster"
  );
}

/**
 * The MapLibre layer ids `syncLayers` creates for a `pmtiles` store layer, in
 * the exact naming scheme `ensurePMTilesExternalLayer` uses. A layer built
 * outside the PMTiles control (e.g. the offline basemap extract dialog) must
 * put these in `metadata.nativeLayerIds` — a non-empty list is what marks the
 * layer renderable rather than a placeholder.
 */
export function pmtilesNativeLayerIds(
  sourceId: string,
  tileType: "vector" | "raster",
  sourceLayers: readonly string[],
): string[] {
  if (tileType === "raster") {
    return [`${sourceId}-raster`];
  }
  return sourceLayers.flatMap((sourceLayer) =>
    pmtilesLayerKinds.map((kind) => pmtilesVectorLayerId(sourceId, sourceLayer, kind)),
  );
}

/** Which of `nativeLayerIds` are ids these source layers draw under, in either scheme. */
export function pmtilesIdsForSourceLayers(
  nativeLayerIds: readonly string[],
  sourceId: string,
  sourceLayers: readonly string[],
): string[] {
  const drawn = new Set(
    sourceLayers.flatMap((sourceLayer) =>
      pmtilesLayerKinds.flatMap((kind) => [
        pmtilesVectorLayerId(sourceId, sourceLayer, kind),
        pmtilesControlLayerId(sourceId, sourceLayer, kind),
      ]),
    ),
  );
  return nativeLayerIds.filter((nativeLayerId) => drawn.has(nativeLayerId));
}

/** Whether one of `nativeLayerIds` is an id this source layer draws under. */
export function pmtilesIdNamesSourceLayer(
  nativeLayerIds: readonly string[],
  sourceId: string,
  sourceLayer: string,
): boolean {
  return pmtilesIdsForSourceLayers(nativeLayerIds, sourceId, [sourceLayer]).length > 0;
}

/** Everything {@link createPMTilesStoreLayer} needs beyond the archive's own facts. */
export interface PMTilesStoreLayerOptions {
  id: string;
  name: string;
  /** The archive, with or without the `pmtiles://` prefix. */
  url: string;
  tileType: "vector" | "raster";
  /** Passed to MapLibre for a vector source that is not plain MVT. */
  encoding?: "mvt" | "mlt";
  sourceLayers: readonly string[];
  visible?: boolean;
  opacity?: number;
  /** Merged over the defaults, for callers that paint their PMTiles layers their own way. */
  style?: Partial<LayerStyle>;
  /** Attribution string shown in the map's attribution control. */
  attribution?: string;
  pickable?: boolean;
  sourceLayerColors?: Record<string, string>;
  /** The MapLibre ids a control created itself; derived from the naming scheme otherwise. */
  nativeLayerIds?: readonly string[];
  /** The MapLibre source to draw from, when it is not this layer's own — a shared archive. */
  sourceId?: string;
}

/**
 * The one place a `pmtiles` store layer is shaped. `syncLayers` renders an archive only when the
 * layer carries `sourceKind`, `externalNativeLayer`, and a non-empty `nativeLayerIds`; miss one and
 * it is drawn as a placeholder with nothing to say why.
 */
export function createPMTilesStoreLayer(options: PMTilesStoreLayerOptions): GeoLibreLayer {
  const { id, name, tileType } = options;
  const sourceId = options.sourceId ?? id;
  const sourceLayers = [...options.sourceLayers];
  const url = normalizePMTilesUrl(options.url);
  const fillColor =
    (sourceLayers[0] ? options.sourceLayerColors?.[sourceLayers[0]] : undefined) ??
    DEFAULT_LAYER_STYLE.fillColor;

  const attribution =
    typeof options.attribution === "string" ? options.attribution.trim() : undefined;

  return {
    id,
    name,
    type: "pmtiles",
    source: {
      sourceId,
      sourceLayers,
      tileType,
      type: tileType === "raster" ? "raster" : "vector",
      ...(options.encoding ? { encoding: options.encoding } : {}),
      ...(attribution ? { attribution } : {}),
      url,
    },
    sourcePath: url,
    visible: options.visible ?? true,
    opacity: options.opacity ?? 1,
    // The outline follows the fill unless the caller set its own.
    style: {
      ...DEFAULT_LAYER_STYLE,
      fillColor,
      strokeColor: fillColor,
      ...options.style,
      ...(options.style?.fillColor && !options.style.strokeColor
        ? { strokeColor: options.style.fillColor }
        : {}),
    },
    metadata: {
      externalNativeLayer: true,
      nativeLayerIds: [
        ...(options.nativeLayerIds ?? pmtilesNativeLayerIds(sourceId, tileType, sourceLayers)),
      ],
      pickable: options.pickable ?? true,
      sourceId,
      sourceKind: "pmtiles-url",
      sourceLayers,
      tileType,
    },
  };
}

/**
 * One layer per source layer in a vector archive, so the Layers panel can show, reorder, style and
 * hide them with the machinery it already has. Raster, or a single source layer, stays one layer.
 *
 * All of them name the archive's one MapLibre source, so removing one must not remove it —
 * `removeLayerFromMap` refcounts it against the survivors. That id doubles as the refcount key;
 * anything needing the two to differ needs its own field rather than a third reader of this one.
 */
export function createPMTilesArchiveLayers(options: PMTilesStoreLayerOptions): GeoLibreLayer[] {
  // Keyed by the id each source layer would take, not by its name: `encodeVectorTileLayerPart` is
  // not injective (`a/b` and `a_2Fb` both encode to `a_2Fb`), and an archive's metadata can repeat
  // a name outright. Either way a second layer would carry the first one's id.
  if (options.tileType === "raster") {
    // Raster tiles never split, so the id math below means nothing for them.
    return [createPMTilesStoreLayer(options)];
  }
  // The source every part draws from, and so the prefix of every id naming one. A caller that
  // points an archive at someone else's source says so here; nothing does today, and forcing
  // `options.id` would have quietly ignored it.
  const archiveSourceId = options.sourceId ?? options.id;

  const parts = new Map<string, string>();
  for (const sourceLayer of options.sourceLayers) {
    const id = `${options.id}-${encodeVectorTileLayerPart(sourceLayer)}`;
    const taken = parts.get(id);
    if (taken === undefined) {
      parts.set(id, sourceLayer);
      continue;
    }
    if (taken === sourceLayer) continue;
    // Two names, one id (`a/b` and `a_2Fb` both encode to `a_2Fb`): the id goes to whichever owns
    // it outright, or the wrong source layer is drawn under it. Re-`set` keeps the key's position,
    // so the folder is not reordered.
    const dropped = encodeVectorTileLayerPart(sourceLayer) === sourceLayer ? taken : sourceLayer;
    if (dropped === taken) parts.set(id, sourceLayer);
    // Said once per archive and name, rather than on every re-read. Serialised rather than joined:
    // both halves can hold a space.
    const seen = JSON.stringify([options.url, dropped]);
    if (!reportedCollisions.has(seen)) {
      reportedCollisions.add(seen);
      console.warn(
        `PMTiles archive "${options.id}": source layer "${dropped}" collides with "${dropped === taken ? sourceLayer : taken}" and is not the project's.`,
      );
    }
  }
  if (parts.size < 2) {
    // Built from `parts` like the split path, so both arms agree on what is drawn and which ids go
    // with it — a dropped collider's would be styled, hidden and removed on this layer's behalf.
    const drawn = [...parts.values()];
    const own = pmtilesIdsForSourceLayers(options.nativeLayerIds ?? [], archiveSourceId, drawn);
    return [
      createPMTilesStoreLayer({
        ...options,
        sourceLayers: drawn,
        // No source layers means nothing to match against and nothing to derive from, so the
        // caller's ids stand or the layer becomes a placeholder.
        nativeLayerIds:
          drawn.length === 0 ? options.nativeLayerIds : own.length > 0 ? own : undefined,
      }),
    ];
  }
  return [...parts].map(([id, sourceLayer]) => {
    // Whichever of the archive's ids draw this source layer: deriving a fresh set would put a
    // second trio over the control's. Empty means nobody has drawn it, so ids are derived below.
    const own = pmtilesIdsForSourceLayers(options.nativeLayerIds ?? [], archiveSourceId, [
      sourceLayer,
    ]);
    return createPMTilesStoreLayer({
      ...options,
      id,
      name: sourceLayer,
      sourceLayers: [sourceLayer],
      // The archive's source, and so the archive's ids: a layer deriving its own would name ids
      // nothing on the map answers to.
      sourceId: archiveSourceId,
      nativeLayerIds: own.length > 0 ? own : undefined,
    });
  });
}

/** Facts about a PMTiles archive needed to build a GeoLibre layer for it. */
export interface PMTilesArchiveInfo {
  tileType: "vector" | "raster";
  /** How the vector tiles are encoded, when the archive is not plain MVT. */
  encoding?: "mvt" | "mlt";
  /** Vector-tile layer ids from the archive metadata (empty for raster). */
  sourceLayers: string[];
  /** `[minLon, minLat, maxLon, maxLat]` from the archive header. */
  bounds: [number, number, number, number];
  minZoom: number;
  maxZoom: number;
}

/** Add the native renderer's explicit extent and zoom limits to each archive part. */
export function createArcgisPMTilesArchiveLayers(
  options: PMTilesStoreLayerOptions & Pick<PMTilesArchiveInfo, "bounds" | "minZoom" | "maxZoom">,
): GeoLibreLayer[] {
  return createPMTilesArchiveLayers(options).map((layer) =>
    withPMTilesArchiveExtent(layer, options),
  );
}

/**
 * A PMTiles store layer with its archive's extent and zoom limits, which the ArcGIS renderer
 * needs and Zoom to layer reads.
 *
 * @param layer - A layer from {@link createPMTilesStoreLayer}.
 * @param extent - The archive header's bounds and zoom range.
 * @returns A copy of the layer with them.
 */
export function withPMTilesArchiveExtent(
  layer: GeoLibreLayer,
  extent: Pick<PMTilesArchiveInfo, "bounds" | "minZoom" | "maxZoom">,
): GeoLibreLayer {
  return {
    ...layer,
    source: {
      ...layer.source,
      bounds: extent.bounds,
      minzoom: extent.minZoom,
      maxzoom: extent.maxZoom,
    },
    metadata: { ...layer.metadata, bounds: extent.bounds },
  };
}

/**
 * Reads the header (and, for vector archives, the metadata's `vector_layers`) of an in-memory
 * PMTiles archive, so callers can construct a properly-shaped `pmtiles` store layer for it.
 */
export function readPMTilesArchiveInfo(bytes: Uint8Array): Promise<PMTilesArchiveInfo> {
  const file = new File([bytes as BlobPart], "archive.pmtiles", {
    type: "application/octet-stream",
  });
  return readArchive(new PMTiles(new FileSource(file)));
}

/**
 * The same facts for an archive that stays where it is. The header and metadata are range
 * requests, so this costs a few kilobytes rather than the whole file.
 *
 * @param url - The archive's URL.
 * @param signal - Aborts the reads.
 * @param headers - Sent with the reads instead of those registered for `url`, for an archive
 *   read before its layer exists to register them.
 */
export function readRemotePMTilesInfo(
  url: string,
  signal?: AbortSignal,
  headers?: Record<string, string>,
): Promise<PMTilesArchiveInfo> {
  if (needsS3Resolution(url)) return readArchive(new PMTiles(new S3ResolvedSource(url, signal)));
  return readArchive(new PMTiles(new RemoteSource(url, { signal, headers })));
}

/** Whether an archive URL must be resolved (signed, or mapped to HTTPS) before each read. */
function needsS3Resolution(url: string): boolean {
  return isS3Uri(url) || isCredentialedS3Url(url);
}

/**
 * The archive behind `url`: a plain HTTP source, or for `s3://` and private
 * bucket URLs one that reads through `resolveReadableUrl`, so the archive is
 * keyed by the unsigned URL and a presigned URL that expires mid-session is
 * simply minted again.
 */
export function remotePMTilesArchive(url: string): PMTiles {
  const source = needsS3Resolution(url) ? new S3ResolvedSource(url) : new RemoteSource(url);
  return new PMTiles(source, new RetryingCache());
}

/**
 * The library's cache keeps a failed read for good, so an archive read before its headers or S3
 * credentials were set, or after its token expired, would fail all session. A failure empties the
 * cache so the next read starts again; the library already drops aborted reads.
 */
class RetryingCache extends SharedPromiseCache {
  override getHeader(source: Source): Promise<Header> {
    return this.forgetFailure(super.getHeader(source));
  }

  override getDirectory(
    source: Source,
    offset: number,
    length: number,
    header: Header,
    signal?: AbortSignal,
  ): Promise<Entry[]> {
    return this.forgetFailure(super.getDirectory(source, offset, length, header, signal));
  }

  private forgetFailure<T>(read: Promise<T>): Promise<T> {
    read.catch((error: unknown) => {
      if (error instanceof Error && error.name === "AbortError") return;
      this.cache.clear();
      // A failed `invalidate` stays in here otherwise, and every later one returns early.
      this.invalidations.clear();
    });
    return read;
  }
}

class S3ResolvedSource implements Source {
  private inner: FetchSource | null = null;
  private innerHref = "";

  constructor(
    private readonly url: string,
    private readonly signal?: AbortSignal,
  ) {}

  getKey(): string {
    return this.url;
  }

  async getBytes(
    offset: number,
    length: number,
    signal?: AbortSignal,
    etag?: string,
  ): Promise<RangeResponse> {
    const effectiveSignal = signal ?? this.signal;
    // The app's signer caches signed URLs until they near expiry.
    const href = await resolveReadableUrl(this.url, effectiveSignal);
    if (!this.inner || href !== this.innerHref) {
      this.inner = new FetchSource(href);
      this.innerHref = href;
    }
    return this.inner.getBytes(offset, length, effectiveSignal, etag);
  }
}

/**
 * HTTP range reads carrying the headers registered for the URL at read time, and the caller's
 * `signal`, which header and metadata reads never pass. Wrapping `FetchSource` keeps its ETag, 416
 * and content-length handling.
 * `options.headers`, when given, replaces the lookup.
 */
class RemoteSource implements Source {
  private readonly inner: FetchSource;
  private bypassHeaderCacheOnce = false;
  private confirmedEtag: string | undefined;

  constructor(
    url: string,
    private readonly options: { signal?: AbortSignal; headers?: Record<string, string> } = {},
  ) {
    this.inner = new FetchSource(url);
  }

  getKey(): string {
    return this.inner.getKey();
  }

  async getBytes(
    offset: number,
    length: number,
    signal?: AbortSignal,
    etag?: string,
  ): Promise<RangeResponse> {
    const effectiveSignal = signal ?? this.options.signal;
    const resolvedHeaders =
      this.options.headers ?? tileRequestHeadersFor(this.inner.getKey(), { preferNewest: true });
    const cache = getByteRangeCache();
    const url = this.inner.getKey();
    const cacheEligible =
      cache !== null &&
      length > 0 &&
      length <= MAX_CACHED_BYTE_RANGE_BYTES &&
      isAnonymousCacheableRequest(url, { headers: resolvedHeaders }) &&
      (cache.shouldCache ? cache.shouldCache(url) : true);

    const bypassForRecovery = this.bypassHeaderCacheOnce && offset === 0 && !etag;
    if (bypassForRecovery) {
      this.bypassHeaderCacheOnce = false;
    }

    if (cacheEligible && cache && !bypassForRecovery) {
      if (effectiveSignal?.aborted) {
        throw (
          effectiveSignal.reason ?? new DOMException("The operation was aborted.", "AbortError")
        );
      }
      let hit = null;
      try {
        hit = await cache.get(url, offset, length);
      } catch {
        // Non-fatal: fall back to live network fetch.
        hit = null;
      }
      if (effectiveSignal?.aborted) {
        throw (
          effectiveSignal.reason ?? new DOMException("The operation was aborted.", "AbortError")
        );
      }
      if (hit) {
        // When the archive supplies an ETag, require an exact cached ETag match
        // (rejecting older validator-less tiles from a prior archive generation);
        // for static validator-less hosts, staleness is bounded by the OPFS
        // range cache TTL (1 h) and Settings -> Clear cache.
        const expectedEtag = etag ?? this.confirmedEtag;
        if (!expectedEtag || hit.etag === expectedEtag) {
          return { data: hit.data, etag: hit.etag };
        }
        this.bypassHeaderCacheOnce = true;
        this.confirmedEtag = undefined;
        void cache.delete?.(url, offset, length)?.catch(() => undefined);
      }
    }

    // FetchSource copies its headers before it first awaits, so reads in flight keep their own.
    this.inner.setHeaders(new Headers(resolvedHeaders));
    let response: RangeResponse;
    try {
      response = await this.inner.getBytes(offset, length, effectiveSignal, etag);
    } catch (error) {
      // On ETag mismatch (HTTP 412), force the subsequent header retry to bypass
      // OPFS so PMTiles reloads the fresh archive header from the network.
      if (error instanceof Error && error.name === "EtagMismatch") {
        this.bypassHeaderCacheOnce = true;
        this.confirmedEtag = undefined;
        if (cache) {
          void cache.delete?.(url, offset, length)?.catch(() => undefined);
          void cache.delete?.(url, 0, 16384)?.catch(() => undefined);
        }
      }
      throw error;
    }

    if (response.etag) {
      this.confirmedEtag = response.etag;
    }
    const spanMatches =
      offset === 0 ? response.data.byteLength <= length : response.data.byteLength === length;
    if (
      cacheEligible &&
      cache &&
      spanMatches &&
      isResponseCacheable(response.cacheControl) &&
      response.data.byteLength > 0 &&
      response.data.byteLength <= MAX_CACHED_BYTE_RANGE_BYTES
    ) {
      void cache
        .put(url, offset, length, response.data.slice(0), {
          etag: response.etag,
          mimeType: "application/vnd.pmtiles",
        })
        .catch(() => undefined);
    }
    return response;
  }
}

async function readArchive(archive: PMTiles): Promise<PMTilesArchiveInfo> {
  const header = await archive.getHeader();
  // Mvt and Mlt are vector; every other tile type is an image format.
  const encoding = header.tileType === TileType.Mlt ? "mlt" : "mvt";
  const tileType =
    header.tileType === TileType.Mvt || header.tileType === TileType.Mlt ? "vector" : "raster";
  let sourceLayers: string[] = [];
  if (tileType === "vector") {
    try {
      const metadata = (await archive.getMetadata()) as {
        vector_layers?: Array<{ id?: unknown }>;
      };
      sourceLayers = (metadata.vector_layers ?? [])
        .map((layer) => layer.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0);
    } catch {
      // Metadata is optional; a vector archive without it still renders once the user knows its
      // layer names.
    }
  }
  return {
    tileType,
    ...(encoding === "mlt" ? { encoding } : {}),
    sourceLayers,
    bounds: [header.minLon, header.minLat, header.maxLon, header.maxLat],
    minZoom: header.minZoom,
    maxZoom: header.maxZoom,
  };
}
