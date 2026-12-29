/**
 * Atomic project-file writes on the desktop.
 *
 * Save and Save As used to go through the `fs` plugin's `writeTextFile`, which
 * truncates the target before writing: a crash or a full disk mid-save could
 * leave a torn `.geolibre` file. {@link writeProjectTextFile} prefers the
 * `write_project_file` Tauri command, which writes a sibling temporary file,
 * fsyncs it and renames it over the target (see `src-tauri/src/local_files/
 * project_io.rs`), and falls back to the plain write only where the atomic
 * path cannot apply:
 *
 * - Android `content://` documents and other non-filesystem paths have no
 *   sibling to rename, so they keep the direct write (and its own fallback in
 *   `writeInPlaceWithAndroidFallback`).
 * - A desktop binary built without the command (an older build, or a build
 *   that failed to register it) reports "not found"; the save still succeeds
 *   through the direct write rather than failing outright.
 * - A guard refusal (`Refusing to write …`) falls back as well, with a warning:
 *   the user chose the path in a dialog, so the write is intended, and
 *   refusing to save would be the larger data-loss risk. Real I/O errors
 *   (`Could not save project: …`) propagate so the caller shows them.
 */
import { invoke } from "@tauri-apps/api/core";
import { writeTextFile } from "@tauri-apps/plugin-fs";
import { isAndroidContentUri } from "../android-content-uri";

/** How a project write landed. */
export type ProjectWriteMode = "atomic" | "direct";

export interface ProjectWriteIo {
  invoke: (command: string, args: Record<string, unknown>) => Promise<unknown>;
  writeTextFile: (path: string, content: string) => Promise<void>;
  warn?: (message: string, error: unknown) => void;
}

const defaultIo: ProjectWriteIo = {
  invoke: (command, args) => invoke(command, args),
  writeTextFile: (path, content) => writeTextFile(path, content),
  warn: (message, error) => console.warn(message, error),
};

/** Absolute local filesystem paths only: POSIX (`/…`) or Windows drive (`C:\…`, `C:/…`). */
export function isAtomicProjectWriteCandidate(path: string): boolean {
  if (!path || isAndroidContentUri(path)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) return false;
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : String(error);
}

/** The command is not in this binary (older desktop build or missing registration). */
export function isCommandUnavailableError(error: unknown): boolean {
  return /command .*not found|unknown command|not allowed|not registered/i.test(
    errorMessage(error),
  );
}

/** The Rust guard declined the path or contents; the write itself was never attempted. */
export function isWriteRefusedError(error: unknown): boolean {
  return /^Refusing to write/i.test(errorMessage(error).trim());
}

/**
 * Write a serialized project to a local path, atomically where possible.
 * Returns how the write landed so callers and tests can tell the two apart.
 */
export async function writeProjectTextFile(
  path: string,
  content: string,
  io: ProjectWriteIo = defaultIo,
): Promise<ProjectWriteMode> {
  if (!isAtomicProjectWriteCandidate(path)) {
    await io.writeTextFile(path, content);
    return "direct";
  }
  try {
    await io.invoke("write_project_file", { path, contents: content });
    return "atomic";
  } catch (error) {
    if (isCommandUnavailableError(error)) {
      io.warn?.(
        `[GeoLibre] Atomic project write unavailable for "${path}"; saving with a plain write.`,
        error,
      );
    } else if (isWriteRefusedError(error)) {
      io.warn?.(
        `[GeoLibre] Atomic project write refused "${path}"; saving with a plain write.`,
        error,
      );
    } else {
      throw error;
    }
  }
  await io.writeTextFile(path, content);
  return "direct";
}
