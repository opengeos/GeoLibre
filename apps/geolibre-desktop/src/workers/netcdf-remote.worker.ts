/// <reference lib="webworker" />
// Imported from the reader module directly, never the package barrel: the
// barrel reaches maplibre-gl, deck.gl and other modules that touch
// window/document while evaluating, which throws in a worker and leaves this
// file never installing its message handler.
import {
  openRemoteNetcdf,
  type LocalNetcdfAxis,
  type LocalNetcdfFile,
  type LocalNetcdfGrid,
  type LocalNetcdfProfile,
  type LocalNetcdfVariable,
  type LocalNetcdfWindow,
} from "@geolibre/plugins/local-netcdf";
import { LocalizedError } from "@geolibre/plugins/localized-error";
import { setH5wasmUrl } from "./h5wasm-url";

/**
 * Hosts {@link openRemoteNetcdf} off the main thread.
 *
 * The lazy filesystem it uses reads by **synchronous** `XMLHttpRequest`, which
 * browsers permit only in a worker, so this file exists to give it somewhere
 * legal to run. That also keeps the long latency-bound reads (a band plane of a
 * 1.1 GB cube is ~20 s of sequential range requests) off the UI thread.
 *
 * A classic NetCDF-3 file is downloaded whole instead and could open anywhere,
 * but it opens here too, so every URL has one reader and its decoding stays off
 * the UI thread as well.
 *
 * One file per worker: the caller creates a worker per remote dataset and
 * terminates it to release the mount.
 */

/** A request from the client, tagged so replies can be matched to it. */
type Request =
  | {
      id: number;
      type: "open";
      url: string;
      /** The main build's h5wasm chunk; null in dev, where h5wasm is imported normally. */
      h5wasmUrl?: string | null;
    }
  | { id: number; type: "listAxes"; variable: string }
  | {
      id: number;
      type: "readGrid";
      variable: string;
      selector: Record<string, number>;
      /** Absent for the whole plane at full resolution. */
      window?: LocalNetcdfWindow;
    }
  | {
      id: number;
      type: "readProfile";
      variable: string;
      axis: string;
      row: number;
      column: number;
      selector: Record<string, number>;
    };

/** A reply, carrying either the result or the failure's message. */
export type NetcdfWorkerResponse =
  | { ready: true }
  /** How much of a classic file has downloaded, while `open` is still running. */
  | { progress: { received: number; total: number | null } }
  | { id: number; ok: true; result: unknown }
  | {
      id: number;
      ok: false;
      /** The message in English: the app's translator is not in this worker. */
      error: string;
      /** Set when the message is in the catalog, for the client to translate. */
      localized?: Pick<LocalizedError, "key" | "englishTemplate" | "params">;
    };

let file: LocalNetcdfFile | null = null;

/** The least time between two progress messages, so a fast download does not flood the client. */
const PROGRESS_INTERVAL_MS = 100;

/**
 * A download progress callback that posts at most one message per interval.
 *
 * A count that arrives too soon after the last post is held and posted when the
 * interval is up, so the latest count always goes out, even for a file of
 * unknown size whose last chunk lands within the interval. `flush` posts a held
 * count at once and stops the timer; `open` calls it before replying, so no
 * progress message can arrive after the file's variables.
 */
function reportProgress(): {
  report: (received: number, total: number | null) => void;
  flush: () => void;
} {
  let last = -Infinity;
  let held: { received: number; total: number | null } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const post = (progress: { received: number; total: number | null }): void => {
    last = Date.now();
    (self as DedicatedWorkerGlobalScope).postMessage({ progress } satisfies NetcdfWorkerResponse);
  };
  const flush = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (held) post(held);
    held = null;
  };
  const report = (received: number, total: number | null): void => {
    const wait = PROGRESS_INTERVAL_MS - (Date.now() - last);
    if (wait <= 0 || received === total) {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      held = null;
      post({ received, total });
      return;
    }
    held = { received, total };
    timer ??= setTimeout(flush, wait);
  };
  return { report, flush };
}

/** The open file, or a thrown explanation when `open` has not run. */
function requireFile(): LocalNetcdfFile {
  if (!file) throw new Error("No remote NetCDF file is open in this worker.");
  return file;
}

async function handle(request: Request): Promise<unknown> {
  switch (request.type) {
    case "open": {
      setH5wasmUrl(request.h5wasmUrl);
      file?.close();
      const progress = reportProgress();
      try {
        file = await openRemoteNetcdf(request.url, undefined, progress.report);
      } finally {
        progress.flush();
      }
      const variables: LocalNetcdfVariable[] = file.listVariables();
      return variables;
    }
    case "listAxes": {
      const axes: LocalNetcdfAxis[] = requireFile().listAxes(request.variable);
      return axes;
    }
    case "readGrid": {
      const grid: LocalNetcdfGrid = requireFile().readGrid(
        request.variable,
        request.selector,
        request.window,
      );
      return grid;
    }
    case "readProfile": {
      const profile: LocalNetcdfProfile = requireFile().readProfile(request.variable, {
        axis: request.axis,
        row: request.row,
        column: request.column,
        selector: request.selector,
      });
      return profile;
    }
  }
}

self.onmessage = async (event: MessageEvent<Request>) => {
  const request = event.data;
  try {
    const result = await handle(request);
    // The typed arrays in a grid are the bulk of the payload; hand their buffers
    // over rather than structured-cloning tens of megabytes.
    const transfer =
      request.type === "readGrid"
        ? [
            (result as LocalNetcdfGrid).values.buffer,
            (result as LocalNetcdfGrid).lat.buffer,
            (result as LocalNetcdfGrid).lon.buffer,
          ].filter((buffer): buffer is ArrayBuffer => buffer instanceof ArrayBuffer)
        : [];
    (self as DedicatedWorkerGlobalScope).postMessage(
      { id: request.id, ok: true, result } satisfies NetcdfWorkerResponse,
      transfer,
    );
  } catch (error) {
    (self as DedicatedWorkerGlobalScope).postMessage({
      id: request.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      localized:
        error instanceof LocalizedError
          ? { key: error.key, englishTemplate: error.englishTemplate, params: error.params }
          : undefined,
    } satisfies NetcdfWorkerResponse);
  }
};

// Announce that the module evaluated and the handler is installed. Without this
// a module that fails to load would leave the client waiting on a reply that can
// never come, which reads as a dialog stuck on "Loading...".
(self as DedicatedWorkerGlobalScope).postMessage({ ready: true } satisfies NetcdfWorkerResponse);
