// Runs the browser raster tools on a Web Worker (issue #3701).
//
// Every client raster tool is a synchronous pass over typed arrays, and the
// Building shadows day modes scale with cells x sun positions x skyline, so a
// run on the main thread froze the tab (no paint, no input, no Cancel) for as
// long as it took. This follows the Felzenszwalb worker: one worker per run,
// terminated on the result or on Cancel, the input bands transferred rather
// than copied, and an inline fallback where there is no Worker (node, tests).
import {
  runRasterToolClientAsync,
  runRasterToolStripStreamed,
  supportsStripStreamedRaster,
  type ClientToolInputs,
  type ClientToolProgress,
  type ClientToolResult,
  type StripStreamedRasterOptions,
} from "./raster-client";
import {
  requestTransferables,
  type RasterToolWorkerMessage,
  type RasterToolWorkerRequest,
} from "./raster-tool-protocol";

/** Options for {@link runRasterToolInBackground}. */
export interface RasterToolBackgroundOptions {
  /** Aborting it terminates the worker and rejects the run with an `AbortError`. */
  signal?: AbortSignal;
  /** Called as a long run advances (for example Building shadows day modes or strip-streamed runs). */
  onProgress?: (progress: ClientToolProgress) => void;
  /** Optional output strip height (in rows) for strip-streamed raw GeoTIFF runs. */
  stripRows?: number;
}

const aborted = () =>
  new DOMException("The raster tool run was cancelled.", "AbortError");

function spawnWorker(): Worker {
  return new Worker(new URL("./raster-tool.worker.ts", import.meta.url), {
    type: "module",
  });
}

/** Rebuild an error the worker reported, keeping its name. */
function workerError(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

async function runInline(
  toolId: string,
  inputs: ClientToolInputs,
  parameters: Record<string, unknown>,
  options: RasterToolBackgroundOptions
): Promise<ClientToolResult> {
  if (!inputs.raster && inputs.primaryBytes) {
    const hasSecondaries = Boolean(
      inputs.rasters && Object.keys(inputs.rasters).length > 0
    );
    if (supportsStripStreamedRaster(toolId, hasSecondaries)) {
      const result = await runRasterToolStripStreamed(
        toolId,
        inputs.primaryBytes,
        parameters,
        {
          onProgress: options.onProgress,
          signal: options.signal,
          stripRows: options.stripRows,
        }
      );
      if (options.signal?.aborted) throw aborted();
      return result;
    }
  }
  const result = await runRasterToolClientAsync(toolId, inputs, parameters, {
    onProgress: options.onProgress,
    stripRows: options.stripRows,
  });
  if (options.signal?.aborted) throw aborted();
  return result;
}

/**
 * Run a browser raster tool directly from raw GeoTIFF bytes in the background.
 * For strip-streamable tools, the worker (or inline fallback) reads only the
 * required bands strip-by-strip without materializing every input band in memory.
 *
 * When executed on a Web Worker, `bytes` is transferred via `postMessage` and
 * becomes detached on the caller's side; pass a copy (`bytes.slice(0)`) if the
 * caller needs to retain the buffer.
 */
export function runRasterToolFromBytesInBackground(
  toolId: string,
  bytes: ArrayBuffer,
  parameters: Record<string, unknown>,
  options: RasterToolBackgroundOptions &
    Pick<StripStreamedRasterOptions, "stripRows"> = {}
): Promise<ClientToolResult> {
  return runRasterToolInBackground(
    toolId,
    { primaryBytes: bytes },
    parameters,
    options
  );
}

/**
 * Run a browser raster tool on a Web Worker, with progress and cancellation.
 * The result is the one {@link runRasterToolClientAsync} returns for the same
 * inputs.
 *
 * The input rasters' band buffers are transferred to the worker, so they are
 * detached (empty) on the caller's side once the run starts: pass rasters
 * decoded for this run. Where Workers are unavailable (node, tests), the
 * worker module fails to load, or the request cannot be posted, the tool runs
 * inline on the calling thread instead.
 * That compute is synchronous, so an abort cannot interrupt it: the signal is
 * checked before and after, and an aborted run still rejects with an
 * `AbortError` (its result discarded) once the compute returns.
 *
 * @param toolId - The raster tool id.
 * @param inputs - The decoded rasters and parsed GeoJSON inputs.
 * @param parameters - The tool parameters.
 * @param options - Cancellation and progress.
 * @returns The raster or vector result.
 */
export function runRasterToolInBackground(
  toolId: string,
  inputs: ClientToolInputs,
  parameters: Record<string, unknown>,
  options: RasterToolBackgroundOptions = {}
): Promise<ClientToolResult> {
  const { signal, onProgress } = options;
  if (signal?.aborted) return Promise.reject(aborted());
  if (typeof Worker === "undefined")
    return runInline(toolId, inputs, parameters, options);
  let worker: Worker;
  try {
    worker = spawnWorker();
  } catch {
    return runInline(toolId, inputs, parameters, options);
  }
  return new Promise<ClientToolResult>((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      worker.terminate();
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => settle(() => reject(aborted()));
    signal?.addEventListener("abort", onAbort, { once: true });
    // Inline instead, with the inputs untouched: the request is only posted
    // (and the bands transferred) once the worker reports it has loaded.
    const fallBackInline = () =>
      settle(() => {
        runInline(toolId, inputs, parameters, options).then(resolve, reject);
      });
    let posted = false;
    worker.addEventListener(
      "message",
      (event: MessageEvent<RasterToolWorkerMessage>) => {
        const data = event.data;
        if (data.type === "ready") {
          if (settled || posted) return;
          posted = true;
          // Omit primaryBytes when a decoded raster is already supplied so a
          // redundant raw buffer is neither detached nor structured-cloned.
          let workerInputs = inputs;
          if (inputs.raster && inputs.primaryBytes) {
            const { primaryBytes: _ignored, ...rest } = inputs;
            workerInputs = rest;
          }
          const request: RasterToolWorkerRequest = {
            toolId,
            inputs: workerInputs,
            parameters,
            ...(options.stripRows !== undefined
              ? { stripRows: options.stripRows }
              : {}),
          };
          try {
            worker.postMessage(request, requestTransferables(request));
          } catch {
            // Something in the inputs cannot be cloned; nothing was transferred.
            fallBackInline();
          }
          return;
        }
        if (data.type === "progress") {
          if (!settled) onProgress?.(data.progress);
          return;
        }
        if (data.type === "result") settle(() => resolve(data.result));
        else settle(() => reject(workerError(data.name, data.message)));
      }
    );
    worker.addEventListener("error", (event) => {
      // Before `ready` the module never loaded (a CSP without worker-src, a
      // host that cannot serve the chunk): run on this thread, as before
      // workers. After it, the run itself failed.
      if (!posted) {
        event.preventDefault?.();
        fallBackInline();
        return;
      }
      settle(() =>
        reject(new Error(event.message || "The raster tool worker failed."))
      );
    });
    worker.addEventListener("messageerror", () =>
      settle(() =>
        reject(
          new Error("The raster tool worker posted an unreadable message.")
        )
      )
    );
  });
}
