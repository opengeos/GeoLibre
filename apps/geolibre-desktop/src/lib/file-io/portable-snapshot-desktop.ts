/**
 * Desktop filesystem adapter for the portable snapshot: plugin-fs
 * reads of the project's already-authorized data files and writes into the
 * folder the user picked (the picker grants it recursively). `writeNewFile`
 * uses `createNew` so an existing file is never truncated.
 */
import { mkdir, readFile, stat, writeFile } from "@tauri-apps/plugin-fs";
import type { PortableSnapshotIo } from "./portable-snapshot";

export const desktopPortableSnapshotIo: PortableSnapshotIo = {
  readFile: (path) => readFile(path),
  writeNewFile: (path, bytes) => writeFile(path, bytes, { createNew: true }),
  mkdir: (path) => mkdir(path, { recursive: true }),
  exists: async (path) => {
    try {
      await stat(path);
      return true;
    } catch {
      return false;
    }
  },
  fileSize: async (path) => {
    try {
      return (await stat(path)).size;
    } catch {
      return undefined;
    }
  },
};
