/**
 * Open and save pickers that use the native Tauri dialog on desktop and fall
 * back to the File System Access API, an `<input type="file">` or an anchor
 * download in the browser.
 */

import { open, save } from "@tauri-apps/plugin-dialog";
import { readFile, readTextFile, writeFile, writeTextFile } from "@tauri-apps/plugin-fs";
import i18next from "i18next";
import { nativeFileDialogFilters, type FileDialogFilter } from "../file-dialog-filters";
import { isMobile } from "../is-mobile";
import { isTauri } from "../is-tauri";
import { notify } from "../notify";
import { localFileSizeBytes } from "./local-fs";
import { browserSafeFileName } from "./paths";
import { isAbortError, toArrayBuffer } from "./shared";
import { notifyNativeDataCopies, pickNativeDataFiles } from "./native-data-copy";

interface PickLocalPathOptions {
  accept?: string;
  directory?: boolean;
  filters?: FileDialogFilter[];
}

interface PickSavePathOptions {
  browserTypes?: BrowserFilePickerType[];
  defaultName: string;
  filters?: FileDialogFilter[];
}

interface LocalDataFileOptions {
  filters: FileDialogFilter[];
  androidFilters?: FileDialogFilter[];
  accept: string;
  /** Extensions that should be read as bytes instead of text when readText is set. */
  binaryExtensions?: string[];
  readBinary?: boolean;
  readText?: boolean;
  /** Refuse a larger file before reading it (throws {@link FileTooLargeError}). */
  maxBytes?: number;
}

/** A picked file was over `maxBytes`, so it was not read. */
export class FileTooLargeError extends Error {
  constructor(readonly size: number) {
    super(`The file is ${size} bytes, over the limit.`);
    this.name = "FileTooLargeError";
  }
}

export interface BrowserFilePickerType {
  description: string;
  accept: Record<string, string[]>;
}

interface BrowserOpenFileHandle {
  name: string;
  getFile: () => Promise<File>;
}

interface BrowserWritableFileStream {
  write: (data: string | Blob) => Promise<void>;
  close: () => Promise<void>;
}

interface BrowserSaveFileHandle {
  name: string;
  createWritable: () => Promise<BrowserWritableFileStream>;
}

export interface BrowserFilePickerWindow extends Window {
  showOpenFilePicker?: (options: {
    multiple?: boolean;
    types?: BrowserFilePickerType[];
    excludeAcceptAllOption?: boolean;
  }) => Promise<BrowserOpenFileHandle[]>;
  showSaveFilePicker?: (options: {
    suggestedName?: string;
    types?: BrowserFilePickerType[];
    excludeAcceptAllOption?: boolean;
  }) => Promise<BrowserSaveFileHandle>;
}

interface SaveTextFileOptions {
  defaultName: string;
  filters: FileDialogFilter[];
  browserTypes: BrowserFilePickerType[];
  mimeType: string;
}

interface SaveBinaryFileOptions extends SaveTextFileOptions {}

/** Options for {@link saveTextFileBrowser}; the native dialog filters are not needed. */
export interface BrowserSaveTextFileOptions {
  defaultName: string;
  browserTypes: BrowserFilePickerType[];
  mimeType: string;
  /** Console warning logged when the save picker fails (not when it is cancelled). */
  pickerFailureWarning?: string;
}

/**
 * Whether saving a project in the current environment would silently fall back
 * to an anchor download under a fixed name — i.e. a browser (not Tauri) that
 * lacks the File System Access save picker (`window.showSaveFilePicker`).
 * Chromium browsers expose the picker and let the user name the file; Firefox
 * and Safari do not, so callers prompt for a file name themselves before saving.
 *
 * @returns True only in a browser without the save picker; false under Tauri
 *   (which uses the native save dialog) or when the picker is available.
 */
export function browserSaveFallsBackToDownload(): boolean {
  if (isTauri()) return false;
  if (typeof window === "undefined") return false;
  return typeof (window as BrowserFilePickerWindow).showSaveFilePicker !== "function";
}

/** Result of saving a text file, distinguishing confirmed writes from anchor downloads. */
export interface SaveTextFileOutcome {
  /** Saved path or filename, or null when the user cancelled the dialog. */
  path: string | null;
  /**
   * True when the write completed via a confirmed path (Tauri filesystem write,
   * File System Access save picker, or mobile OS share sheet); false when the
   * browser fell back to an unconfirmed `<a download>` trigger or cancelled.
   */
  confirmed: boolean;
}

/**
 * Browser text save returning both the saved filename and whether the File
 * System Access save picker actually confirmed the write (as opposed to
 * falling back to an unconfirmed anchor download, including after a non-abort
 * picker error).
 */
export async function saveTextFileBrowserWithOutcome(
  content: string,
  options: BrowserSaveTextFileOptions,
): Promise<SaveTextFileOutcome> {
  const fileName = browserSafeFileName(options.defaultName);
  const pickerWindow = window as BrowserFilePickerWindow;

  if (pickerWindow.showSaveFilePicker) {
    try {
      const handle = await pickerWindow.showSaveFilePicker({
        suggestedName: fileName,
        types: options.browserTypes,
        excludeAcceptAllOption: false,
      });
      const writable = await handle.createWritable();
      await writable.write(content);
      await writable.close();
      return { path: handle.name || fileName, confirmed: true };
    } catch (error) {
      if (isAbortError(error)) return { path: null, confirmed: false };
      console.warn(options.pickerFailureWarning ?? "Browser file save picker failed", error);
    }
  }

  const blob = new Blob([content], { type: options.mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  return { path: fileName, confirmed: false };
}

/**
 * Browser text save: the File System Access save picker when available, else
 * an anchor download under the default name (also the fallback when the picker
 * fails for any reason other than the user cancelling).
 *
 * @param content - The text to write.
 * @param options - Suggested name, picker file types, download MIME type and
 *   the warning to log if the picker fails.
 * @returns The saved file name, or null when the picker was cancelled.
 */
export async function saveTextFileBrowser(
  content: string,
  options: BrowserSaveTextFileOptions,
): Promise<string | null> {
  return (await saveTextFileBrowserWithOutcome(content, options)).path;
}

async function saveBinaryFileBrowser(
  content: Uint8Array | Blob,
  options: SaveBinaryFileOptions,
): Promise<string | null> {
  const fileName = browserSafeFileName(options.defaultName);
  const pickerWindow = window as BrowserFilePickerWindow;
  // A Blob (e.g. a recorded video) is written straight through; only raw bytes
  // need wrapping, so large callers can avoid an extra full-size copy.
  // Note: a Blob's own .type is used as-is; options.mimeType applies only when
  // wrapping a Uint8Array, so pass a Blob that already carries the right type.
  const blob =
    content instanceof Blob
      ? content
      : new Blob([toArrayBuffer(content)], { type: options.mimeType });

  if (pickerWindow.showSaveFilePicker) {
    try {
      const handle = await pickerWindow.showSaveFilePicker({
        suggestedName: fileName,
        types: options.browserTypes,
        excludeAcceptAllOption: false,
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return handle.name || fileName;
    } catch (error) {
      if (isAbortError(error)) return null;
      console.warn("Browser binary file save picker failed", error);
    }
  }

  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  return fileName;
}

export async function openLocalDataFileWithFallback(options: LocalDataFileOptions): Promise<{
  data?: ArrayBuffer;
  path: string;
  text?: string;
} | null> {
  const shouldReadBinaryByExtension = (path: string) => {
    const extension = path.split(".").pop()?.toLowerCase();
    return Boolean(
      extension && options.binaryExtensions?.some((item) => item.toLowerCase() === extension),
    );
  };

  if (isTauri()) {
    const selected = await pickNativeDataFiles({
      multiple: false,
      filters: nativeFileDialogFilters(options.filters, options.androidFilters),
    });
    if (!selected || typeof selected !== "string") return null;
    if (options.maxBytes != null) {
      // Checked before reading where the size is known; a failed stat falls
      // back to checking the bytes read.
      const size = await localFileSizeBytes(selected);
      if (size != null && size > options.maxBytes) throw new FileTooLargeError(size);
    }
    const binaryByExtension = shouldReadBinaryByExtension(selected);
    const data =
      options.readBinary || binaryByExtension ? toArrayBuffer(await readFile(selected)) : undefined;
    if (options.maxBytes != null && data && data.byteLength > options.maxBytes) {
      throw new FileTooLargeError(data.byteLength);
    }
    const text = options.readText && !binaryByExtension ? await readTextFile(selected) : undefined;
    notifyNativeDataCopies([selected]);
    return { data, path: selected, text };
  }

  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = options.accept;
    input.onchange = async () => {
      try {
        const file = input.files?.[0];
        if (!file) {
          resolve(null);
          return;
        }
        if (options.maxBytes != null && file.size > options.maxBytes) {
          throw new FileTooLargeError(file.size);
        }
        const binaryByExtension = shouldReadBinaryByExtension(file.name);
        const data = options.readBinary || binaryByExtension ? await file.arrayBuffer() : undefined;
        const text = options.readText && !binaryByExtension ? await file.text() : undefined;
        resolve({ data, path: file.name, text });
      } catch (error) {
        reject(error);
      }
    };
    // Resolve (rather than hang) when the dialog is dismissed without a pick;
    // `change` never fires on cancel, so without this the Promise never settles.
    input.addEventListener("cancel", () => resolve(null));
    input.click();
  });
}

/** Open a multi-file picker and read every selected file as bytes. */
export async function openLocalDataFilesWithFallback(
  options: LocalDataFileOptions,
): Promise<Array<{ data: ArrayBuffer; path: string }>> {
  if (isTauri()) {
    const selected = await pickNativeDataFiles({
      multiple: true,
      filters: nativeFileDialogFilters(options.filters, options.androidFilters),
    });
    const paths = Array.isArray(selected) ? selected : selected ? [selected] : [];
    if (options.maxBytes !== undefined) {
      for (const path of paths) {
        const size = await localFileSizeBytes(path);
        if (size !== undefined && size > options.maxBytes) {
          throw new FileTooLargeError(size);
        }
      }
    }
    const files = await Promise.all(
      paths.map(async (path) => ({
        data: toArrayBuffer(await readFile(path)),
        path,
      })),
    );
    notifyNativeDataCopies(paths);
    return files;
  }

  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = options.accept;
    input.onchange = async () => {
      try {
        const files = Array.from(input.files ?? []);
        if (options.maxBytes !== undefined) {
          for (const file of files) {
            if (file.size > options.maxBytes) {
              throw new FileTooLargeError(file.size);
            }
          }
        }
        resolve(
          await Promise.all(
            files.map(async (file) => ({
              data: await file.arrayBuffer(),
              path: file.name,
            })),
          ),
        );
      } catch (error) {
        reject(error);
      }
    };
    input.addEventListener("cancel", () => resolve([]));
    input.click();
  });
}

export async function pickLocalPathWithFallback(
  options: PickLocalPathOptions = {},
): Promise<string | null> {
  if (isTauri()) {
    const selected = await open({
      directory: options.directory ?? false,
      filters: options.filters,
      multiple: false,
    });
    return typeof selected === "string" ? selected : null;
  }

  // Browsers cannot expose absolute filesystem paths, and Whitebox parameters
  // require a real path. Return null so callers surface the desktop-only
  // message rather than passing a non-resolvable bare file name.
  return null;
}

/** Pick several native filesystem paths (desktop only). */
export async function pickLocalPathsWithFallback(
  options: PickLocalPathOptions = {},
): Promise<string[]> {
  if (!isTauri()) return [];
  const selected = await open({
    directory: options.directory ?? false,
    filters: options.filters,
    multiple: true,
  });
  return Array.isArray(selected) ? selected : selected ? [selected] : [];
}

/**
 * Open the native folder picker and return the chosen directory (desktop only;
 * null off-desktop or on cancel). `recursive: true` extends the granted fs scope
 * to the picked directory's subtree, so the Browser panel can lazily {@link
 * listDirectory} subfolders within it — not just its top level.
 *
 * @returns The picked absolute directory path, or null.
 */
export async function pickLocalDirectory(): Promise<string | null> {
  if (!isTauri()) return null;
  const selected = await open({
    directory: true,
    multiple: false,
    recursive: true,
  });
  return typeof selected === "string" ? selected : null;
}

export async function pickSavePathWithFallback(
  options: PickSavePathOptions,
): Promise<string | null> {
  if (isTauri()) {
    return save({
      defaultPath: options.defaultName,
      filters: options.filters,
    });
  }

  const pickerWindow = window as BrowserFilePickerWindow;
  if (pickerWindow.showSaveFilePicker) {
    try {
      await pickerWindow.showSaveFilePicker({
        suggestedName: options.defaultName,
        types: options.browserTypes,
        excludeAcceptAllOption: false,
      });
    } catch (error) {
      if (isAbortError(error)) return null;
      console.warn("Browser save path picker failed", error);
    }
  }

  // The browser only exposes a leaf file name, never a real filesystem path,
  // so return null (matching pickLocalPathWithFallback) rather than handing a
  // non-resolvable name to a Whitebox path parameter.
  return null;
}

export type ShareSheetOutcome = "shared" | "cancelled" | "unsupported";

interface ShareNavigatorLike {
  canShare?: (data: { files?: File[]; title?: string }) => boolean;
  share?: (data: { files?: File[]; title?: string }) => Promise<void>;
}

/**
 * Hand an exported file to the OS Share Sheet via the Web Share API when
 * supported (iOS, Android, and mobile WebViews). Returns `"cancelled"` when the
 * user dismisses the sheet so callers do not trigger a duplicate download.
 */
export async function shareFileWithOsSheet(
  file: File,
  title?: string,
  nav: ShareNavigatorLike | null = typeof navigator !== "undefined"
    ? (navigator as unknown as ShareNavigatorLike)
    : null,
): Promise<ShareSheetOutcome> {
  if (!nav?.share || !nav?.canShare) return "unsupported";
  const payload = { files: [file], title: title ?? file.name };
  try {
    if (!nav.canShare(payload)) return "unsupported";
    await nav.share(payload);
    return "shared";
  } catch (error) {
    if (isAbortError(error) || (error instanceof Error && error.name === "AbortError")) {
      return "cancelled";
    }
    return "unsupported";
  }
}

function offerDownloadInsteadToast(fileName: string, onDownload: () => void): void {
  notify.info(i18next.t("fileDialogs.shareClosed", { fileName }), {
    description: i18next.t("fileDialogs.shareClosedDescription"),
    dedupeKey: `share-sheet-download-fallback:${fileName}`,
    action: {
      label: i18next.t("fileDialogs.downloadInstead"),
      onClick: onDownload,
    },
  });
}

async function tryMobileShareWithFallback(
  fileName: string,
  createFile: () => File,
  onDownloadFallback: () => void,
): Promise<{ handled: true; result: string | null } | { handled: false }> {
  if (!isMobile()) return { handled: false };
  const outcome = await shareFileWithOsSheet(createFile(), fileName);
  if (outcome === "shared") return { handled: true, result: fileName };
  if (outcome === "cancelled") {
    offerDownloadInsteadToast(fileName, onDownloadFallback);
    return { handled: true, result: null };
  }
  return { handled: false };
}

export async function saveTextFileWithOutcome(
  content: string,
  options: SaveTextFileOptions,
): Promise<SaveTextFileOutcome> {
  const fileName = browserSafeFileName(options.defaultName);
  const shared = await tryMobileShareWithFallback(
    fileName,
    () => new File([content], fileName, { type: options.mimeType }),
    () => {
      void saveTextFileBrowser(content, options);
    },
  );
  if (shared.handled) {
    // OS share sheets cannot confirm whether the receiving app saved the file.
    return { path: shared.result, confirmed: false };
  }

  if (!isTauri()) {
    return saveTextFileBrowserWithOutcome(content, options);
  }

  const path = await save({
    filters: options.filters,
    defaultPath: options.defaultName,
  });
  if (!path) return { path: null, confirmed: false };
  await writeTextFile(path, content);
  return { path, confirmed: true };
}

export async function saveTextFileWithFallback(
  content: string,
  options: SaveTextFileOptions,
): Promise<string | null> {
  return (await saveTextFileWithOutcome(content, options)).path;
}

export async function saveBinaryFileWithFallback(
  content: Uint8Array | Blob,
  options: SaveBinaryFileOptions,
): Promise<string | null> {
  const fileName = browserSafeFileName(options.defaultName);
  const shared = await tryMobileShareWithFallback(
    fileName,
    () => {
      const blob =
        content instanceof Blob
          ? content
          : new Blob([toArrayBuffer(content)], { type: options.mimeType });
      return new File([blob], fileName, { type: blob.type || options.mimeType });
    },
    () => {
      void saveBinaryFileBrowser(content, options);
    },
  );
  if (shared.handled) return shared.result;

  if (!isTauri()) {
    return saveBinaryFileBrowser(content, options);
  }

  const path = await save({
    filters: options.filters,
    defaultPath: options.defaultName,
  });
  if (!path) return null;
  // The Tauri write needs raw bytes, so convert a Blob only here (after the
  // dialog is confirmed), not on every cancelled attempt. arrayBuffer() can
  // reject (e.g. OOM, or an unavailable backing store); that propagates to the
  // caller's catch.
  const bytes = content instanceof Blob ? new Uint8Array(await content.arrayBuffer()) : content;
  await writeFile(path, bytes);
  return path;
}
