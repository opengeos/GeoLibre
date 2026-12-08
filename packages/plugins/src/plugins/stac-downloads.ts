/**
 * Downloading one asset from several STAC items into a folder the user picks, a few at a time.
 *
 * The desktop app streams each file natively (`downloadRemoteFile`); a browser with the File
 * System Access API writes into the picked folder itself. Planning and the parallel queue are pure
 * and covered by `tests/stac-downloads.test.ts`.
 */
import type { GeoLibreAppAPI } from "../types";
import type { StacItem } from "./stac-api";

/** Fewest and most files fetched at once. */
export const MIN_PARALLEL_DOWNLOADS = 1;
export const MAX_PARALLEL_DOWNLOADS = 16;

/** Three quarters of the logical cores, within the limits: the default number fetched at once. */
export function defaultParallelDownloads(cores: number | undefined): number {
  return clampParallelDownloads(Math.round((cores || 4) * 0.75));
}

/** A requested number of parallel downloads brought within the limits. */
export function clampParallelDownloads(value: number): number {
  if (!Number.isFinite(value)) return MIN_PARALLEL_DOWNLOADS;
  return Math.min(MAX_PARALLEL_DOWNLOADS, Math.max(MIN_PARALLEL_DOWNLOADS, Math.floor(value)));
}

/** Whether an asset address can be fetched into a folder: plain HTTP(S) only. */
export function isDownloadableHref(href: string | undefined): href is string {
  return Boolean(href) && /^https?:\/\//i.test(href as string);
}

/** One file to fetch. */
export interface DownloadJob {
  item: StacItem;
  /** The address the catalog gave; signed, where needed, just before the fetch. */
  href: string;
  fileName: string;
}

/** The last path segment of an address, without characters a file system refuses. */
function baseName(href: string): string {
  let path = href;
  try {
    path = new URL(href).pathname;
  } catch {
    // Not a URL: the text itself is the path.
  }
  let name = path.split("/").filter(Boolean).pop() ?? "";
  try {
    name = decodeURIComponent(name);
  } catch {
    // A stray percent sign: keep the name as written.
  }
  return safeName(name) || "download";
}

/** Names Windows reserves for devices, with or without an extension. */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;

/** A name with path separators, reserved characters and Windows device names made safe. */
function safeName(name: string): string {
  const safe = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/^\.+/, "");
  return WINDOWS_DEVICE.test(safe) ? `_${safe}` : safe;
}

/**
 * One job per item that has the asset. Catalogs often give every scene's file the same name
 * (`B04.tif`), so names that would collide are prefixed with the item's id.
 *
 * @param items - The chosen items.
 * @param key - The asset to fetch from each.
 * @returns The jobs, and the items that have no such asset to fetch.
 */
export function planDownloads(
  items: readonly StacItem[],
  key: string,
): { jobs: DownloadJob[]; missing: StacItem[] } {
  const jobs: DownloadJob[] = [];
  const missing: StacItem[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const href = item.assets?.[key]?.href;
    if (!isDownloadableHref(href)) {
      missing.push(item);
      continue;
    }
    // Two items pointing at one file need it once.
    if (seen.has(href)) continue;
    seen.add(href);
    jobs.push({ item, href, fileName: baseName(href) });
  }
  const uses = new Map<string, number>();
  for (const job of jobs) {
    const name = job.fileName.toLowerCase();
    uses.set(name, (uses.get(name) ?? 0) + 1);
  }
  for (const job of jobs) {
    if ((uses.get(job.fileName.toLowerCase()) ?? 0) > 1) {
      job.fileName = `${safeName(job.item.id)}_${job.fileName}`;
    }
  }
  return { jobs, missing };
}

/** How far a set of downloads has got. */
export interface DownloadProgress {
  /** Files finished, whether or not they succeeded. */
  done: number;
  total: number;
  /** Whole percent: by bytes once every size is known, otherwise by files. */
  percent: number;
}

/** What became of a set of downloads. */
export interface DownloadOutcome {
  completed: DownloadJob[];
  failed: { job: DownloadJob; error: string }[];
  cancelled: boolean;
}

/** Fetches one file, reporting bytes received and the total when the server says it. */
export type DownloadOne = (
  job: DownloadJob,
  onProgress: (received: number, total: number | null) => void,
  signal: AbortSignal | undefined,
) => Promise<void>;

/**
 * Runs the jobs with at most `parallel` in flight. A failed file does not stop the rest; an abort
 * stops new ones from starting.
 *
 * @param jobs - The files to fetch.
 * @param download - Fetches one of them.
 * @param options - Parallelism, cancellation and progress.
 */
export async function runDownloads(
  jobs: readonly DownloadJob[],
  download: DownloadOne,
  options: {
    parallel: number;
    signal?: AbortSignal;
    onProgress?: (progress: DownloadProgress) => void;
  },
): Promise<DownloadOutcome> {
  const { signal, onProgress } = options;
  const outcome: DownloadOutcome = { completed: [], failed: [], cancelled: false };
  const states = jobs.map(() => ({ received: 0, total: 0, done: false }));
  const report = (): void => {
    const done = states.filter((state) => state.done).length;
    let fraction: number;
    if (states.every((state) => state.total > 0)) {
      const total = states.reduce((sum, state) => sum + state.total, 0);
      const received = states.reduce(
        (sum, state) => sum + (state.done ? state.total : Math.min(state.received, state.total)),
        0,
      );
      fraction = received / total;
    } else {
      const partial = states.reduce(
        (sum, state) =>
          sum + (state.done ? 1 : state.total ? Math.min(1, state.received / state.total) : 0),
        0,
      );
      fraction = states.length ? partial / states.length : 1;
    }
    onProgress?.({ done, total: states.length, percent: Math.floor(fraction * 100) });
  };

  let next = 0;
  /** Takes jobs one after another until none are left or the set is cancelled. */
  const worker = async (): Promise<void> => {
    while (!signal?.aborted && next < jobs.length) {
      const index = next++;
      const job = jobs[index];
      const state = states[index];
      try {
        await download(
          job,
          (received, total) => {
            state.received = received;
            if (total) state.total = total;
            report();
          },
          signal,
        );
        outcome.completed.push(job);
      } catch (error) {
        // A download stopped by the user is not a failure of that file.
        if (signal?.aborted) break;
        outcome.failed.push({ job, error: error instanceof Error ? error.message : String(error) });
      }
      state.done = true;
      report();
    }
  };
  report();
  const workers = Math.min(clampParallelDownloads(options.parallel), jobs.length);
  await Promise.all(Array.from({ length: workers }, worker));
  outcome.cancelled = Boolean(signal?.aborted);
  return outcome;
}

/** The parts of the File System Access API a folder download uses. */
export interface DownloadDirectoryHandle {
  name: string;
  getFileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<{
    createWritable(): Promise<{
      write(data: Uint8Array): Promise<void>;
      close(): Promise<void>;
      abort(): Promise<void>;
    }>;
  }>;
  removeEntry(name: string): Promise<void>;
}

/** A file in a {@link DownloadDirectoryHandle}. */
type FileHandle = Awaited<ReturnType<DownloadDirectoryHandle["getFileHandle"]>>;

/** A folder chosen to download into. */
export interface DownloadFolder {
  /** What to call it in messages. */
  label: string;
  /** Saves the file at `url` into the folder, never over a file already there. */
  save(
    url: string,
    fileName: string,
    onProgress: (received: number, total: number | null) => void,
    signal: AbortSignal | undefined,
  ): Promise<void>;
}

/**
 * A folder handle as a download target. `reserved` holds the names claimed by downloads still
 * running, so two of them never pick the same free name.
 */
export function browserDownloadFolder(
  directory: DownloadDirectoryHandle,
  fetcher: typeof fetch = fetch,
): DownloadFolder {
  const reserved = new Set<string>();
  /** Whether the folder already has a file (or folder) by this name. */
  const exists = async (name: string): Promise<boolean> => {
    try {
      await directory.getFileHandle(name);
      return true;
    } catch (error) {
      if (error instanceof Error && error.name === "NotFoundError") return false;
      // A folder of that name, or a name the system refuses to look up: treat it as taken.
      if (error instanceof Error && error.name === "TypeMismatchError") return true;
      throw error;
    }
  };
  /** Claims `name`, or `name (1)` and so on, whichever is free first. */
  const claim = async (name: string): Promise<string> => {
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const extension = dot > 0 ? name.slice(dot) : "";
    for (let n = 0; n < 10_000; n++) {
      const candidate = n ? `${stem} (${n})${extension}` : name;
      const key = candidate.toLowerCase();
      if (reserved.has(key)) continue;
      // Reserved before the look-up, so a second download cannot claim it while this one waits.
      reserved.add(key);
      if (!(await exists(candidate))) return candidate;
    }
    throw new Error(`No free file name for ${name}.`);
  };
  return {
    label: directory.name,
    async save(url, fileName, onProgress, signal) {
      const response = await fetcher(url, { signal });
      if (!response.ok) {
        // Release the connection rather than leave it held until collected.
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`HTTP ${response.status}`);
      }
      if (!response.body) throw new Error("The server sent no file.");
      const length = Number(response.headers.get("content-length"));
      // A compressed response's length is not the size of what is written out. A cross-origin
      // response hides `Content-Encoding` but not `Content-Length`, so there a decoded body may
      // run past the length; only falling short of it shows a cut-off transfer.
      const total = !response.headers.get("content-encoding") && length > 0 ? length : null;
      const exact = response.type !== "cors" && response.type !== "opaque";
      const name = await claim(fileName);
      const reader = response.body.getReader();
      let writable: Awaited<ReturnType<FileHandle["createWritable"]>> | undefined;
      let received = 0;
      try {
        const handle = await directory.getFileHandle(name, { create: true });
        // The browser writes to a temporary file and swaps it in on close.
        writable = await handle.createWritable();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          signal?.throwIfAborted();
          await writable.write(value);
          received += value.byteLength;
          onProgress(received, total);
        }
        if (total !== null && (exact ? received !== total : received < total)) {
          throw new Error("The download ended early.");
        }
        await writable.close();
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        await writable?.abort().catch(() => undefined);
        // The empty file made for the name must not be left looking like a download.
        await directory.removeEntry(name).catch(() => undefined);
        throw error;
      }
    },
  };
}

/** A window that may offer a folder picker (Chrome and Edge). */
type PickerWindow = {
  showDirectoryPicker?: (options?: { mode?: "readwrite" }) => Promise<DownloadDirectoryHandle>;
};

/** Whether this host can save files into a folder: the desktop app, or Chrome and Edge. */
export function canDownloadToFolder(app: GeoLibreAppAPI | null | undefined): boolean {
  if (app?.pickDownloadFolder && app.downloadRemoteFile) return true;
  return typeof (globalThis as PickerWindow).showDirectoryPicker === "function";
}

/**
 * Asks the user for a folder to download into.
 *
 * @param app - The host API; its native downloader is used when it has one.
 * @returns The folder, or null when the user closes the picker.
 */
export async function pickDownloadTarget(
  app: GeoLibreAppAPI | null | undefined,
): Promise<DownloadFolder | null> {
  const native = app?.downloadRemoteFile;
  if (app?.pickDownloadFolder && native) {
    const folder = await app.pickDownloadFolder();
    if (!folder) return null;
    return {
      label: folder.path,
      async save(url, fileName, onProgress, signal) {
        await native(url, {
          target: "folder",
          folderId: folder.id,
          fileName,
          onProgress,
          signal,
        });
      },
    };
  }
  const picker = (globalThis as PickerWindow).showDirectoryPicker;
  if (!picker) return null;
  try {
    return browserDownloadFolder(await picker.call(globalThis, { mode: "readwrite" }));
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") return null;
    throw error;
  }
}
