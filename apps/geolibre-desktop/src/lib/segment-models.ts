/**
 * SlimSAM model files for the in-browser "Segment Everything" panel (issue #902).
 *
 * SlimSAM is a pruned Segment Anything model exported to ONNX by transformers.js.
 * Two files are needed: a ~23 MB image encoder and a ~16 MB prompt/mask decoder,
 * both self-contained single `.onnx` files small enough to run in
 * onnxruntime-web's CPU/WASM backend. The fp32 (not fp16) exports are used so
 * the `pixel_values`/`input_points` tensors we build stay plain Float32Array.
 * They are hosted on HuggingFace, which reflects the request Origin in its CORS
 * headers, so an anonymous cross-origin fetch from the app is allowed. Pinned to
 * an immutable commit SHA so the files can never change under us. Apache-2.0.
 */

import {
  getOpfsCacheEntry,
  putOpfsCacheEntry,
  type OpfsCacheBucket,
  type OpfsDirectoryLike,
} from "./opfs-workspace";

const HF_BASE =
  "https://huggingface.co/Xenova/slimsam-77-uniform/resolve/5850ab45f587c112167512ffef949107115e26a0";

/** SlimSAM image encoder (fp32, single-file ONNX). */
export const SLIMSAM_ENCODER_URL = `${HF_BASE}/onnx/vision_encoder.onnx`;
/** SlimSAM prompt-encoder + mask-decoder (fp32, single-file ONNX). */
export const SLIMSAM_DECODER_URL = `${HF_BASE}/onnx/prompt_encoder_mask_decoder.onnx`;

/** Legacy Cache API bucket kept as a fallback when OPFS is unavailable. */
const MODEL_CACHE = "geolibre-segment-models";
const MODEL_OPFS_BUCKET: OpfsCacheBucket = "models";

/** Stable 64-bit FNV-1a hex digest so distinct URLs never collide after sanitization. */
function hashModelUrlHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/** Build a deterministic, collision-free OPFS cache key for a SlimSAM ONNX model URL. */
export function segmentModelOpfsKey(url: string): string {
  const sanitized = url
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 120);
  return `slimsam_${sanitized || "model.onnx"}_${hashModelUrlHex(url)}`;
}

/** Clear legacy Cache API entries for SlimSAM models when the user clears the model cache. */
export async function clearLegacySegmentModelCache(): Promise<void> {
  if (typeof caches === "undefined") return;
  try {
    await caches.delete(MODEL_CACHE);
  } catch {
    // Non-fatal: Cache API may be unavailable or restricted.
  }
}

export interface FetchSegmentModelOptions {
  /** Optional injected OPFS root handle (primarily for deterministic unit tests). */
  opfsRoot?: OpfsDirectoryLike;
  /** Optional custom `fetch` implementation (primarily for unit tests). */
  fetchImpl?: typeof fetch;
  /** Optional override for the OPFS bucket (defaults to `"models"`). */
  bucket?: OpfsCacheBucket;
}

/**
 * Download a model file's bytes, caching the payload in the OPFS workspace
 * cache (`models` bucket) with Cache API fallback so subsequent runs and
 * offline use are instant and visible in Settings -> Workspace Cache.
 *
 * Cache failures are always swallowed (proceed uncached), while a failed
 * network fetch surfaces and a successful download is never discarded on a
 * cache-write failure.
 *
 * @param url The model URL.
 * @param options Optional OPFS/fetch overrides for testing.
 * @returns The `.onnx` file bytes.
 * @throws If the download fails (non-2xx or network error).
 */
export async function fetchSegmentModel(
  url: string,
  options?: FetchSegmentModelOptions,
): Promise<ArrayBuffer> {
  const bucket = options?.bucket ?? MODEL_OPFS_BUCKET;
  const opfsKey = segmentModelOpfsKey(url);

  // 1. Prefer the OPFS workspace cache so large ONNX weights stay in the
  //    user-visible workspace cache with LRU tracking and explicit clearing.
  try {
    const cachedOpfs = await getOpfsCacheEntry(bucket, opfsKey, {
      root: options?.opfsRoot,
    });
    if (cachedOpfs && cachedOpfs.byteLength > 0) {
      return cachedOpfs.buffer.slice(
        cachedOpfs.byteOffset,
        cachedOpfs.byteOffset + cachedOpfs.byteLength,
      ) as ArrayBuffer;
    }
  } catch (err) {
    console.debug("segment-models: OPFS cache read failed, continuing", err);
  }

  // 2. Fall back to legacy Cache API (and backfill OPFS when available).
  let cache: Cache | null = null;
  try {
    if (typeof caches !== "undefined") {
      cache = await caches.open(MODEL_CACHE);
      const cached = await cache.match(url);
      if (cached) {
        const buffer = await cached.arrayBuffer();
        try {
          const stored = await putOpfsCacheEntry(bucket, opfsKey, new Uint8Array(buffer), {
            mimeType: "application/octet-stream",
            root: options?.opfsRoot,
            copy: false,
          });
          if (stored) {
            // Migrate off legacy Cache API once OPFS holds the weights so clearing OPFS
            // does not silently restore stale bytes from Cache API.
            void cache.delete(url).catch(() => undefined);
          }
        } catch {
          // Non-fatal OPFS backfill error.
        }
        return buffer;
      }
    }
  } catch (err) {
    console.debug("segment-models: Cache API unavailable, fetching directly", err);
    cache = null;
  }

  const fetchFn = options?.fetchImpl ?? fetch;
  const response = await fetchFn(url, { mode: "cors" });
  if (!response.ok) {
    throw new Error(`Failed to download model (HTTP ${response.status}).`);
  }
  const buffer = await response.arrayBuffer();

  let persistedToOpfs = false;
  try {
    const stored = await putOpfsCacheEntry(bucket, opfsKey, new Uint8Array(buffer), {
      mimeType: "application/octet-stream",
      root: options?.opfsRoot,
      copy: false,
    });
    persistedToOpfs = stored !== null;
  } catch (err) {
    console.debug("segment-models: OPFS cache write failed", err);
  }

  if (cache) {
    if (persistedToOpfs) {
      // Remove any legacy Cache API duplicate so clearing OPFS actually deletes the model.
      void cache.delete(url).catch(() => undefined);
    } else {
      try {
        await cache.put(
          url,
          new Response(buffer.slice(0), {
            headers: { "content-type": "application/octet-stream" },
          }),
        );
      } catch (err) {
        console.debug("segment-models: Cache API write failed", err);
      }
    }
  }

  return buffer;
}
