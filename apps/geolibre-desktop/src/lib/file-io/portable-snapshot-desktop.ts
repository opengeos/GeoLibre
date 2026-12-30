/**
 * Desktop adapter for the portable snapshot: every folder operation and copy
 * goes through the `snapshot_*` Tauri commands
 * (`src-tauri/src/local_files/snapshot.rs`). The `fs` plugin cannot do this
 * work: a project's data files are deliberately outside its runtime scope
 * (plain vector files reload through the scope-free `read_local_file`, tile
 * archives through the asset protocol), and a copy over IPC would hold each
 * file in webview memory. The commands validate every path, stream and hash
 * the bytes in Rust, and never replace an existing file or folder.
 */
import { invoke } from "@tauri-apps/api/core";
import {
  PortableSnapshotError,
  type PortableSnapshotIo,
  type PortableSnapshotSourceStat,
  type PortableSnapshotWritten,
} from "./portable-snapshot";

const DESTINATION_EXISTS = /^Destination already exists: /;
const STAGING_LEFTOVER = /^A leftover folder from an earlier attempt is in the way: /;
const UNSUPPORTED_SOURCE = /^Refusing to inspect /;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const desktopPortableSnapshotIo: PortableSnapshotIo = {
  stat: async (path) => {
    try {
      return await invoke<PortableSnapshotSourceStat>("snapshot_stat_source", { path });
    } catch (error) {
      if (UNSUPPORTED_SOURCE.test(errorText(error))) return { kind: "unsupported", bytes: 0 };
      throw error;
    }
  },
  begin: async (destinationDir) => {
    try {
      return await invoke<string>("snapshot_begin", { destinationDir });
    } catch (error) {
      const message = errorText(error);
      if (DESTINATION_EXISTS.test(message)) {
        throw new PortableSnapshotError(message, "destination-exists", { destinationDir });
      }
      if (STAGING_LEFTOVER.test(message)) {
        throw new PortableSnapshotError(message, "destination-exists", {
          destinationDir,
          stagingDir: message.replace(STAGING_LEFTOVER, ""),
        });
      }
      throw error;
    }
  },
  copyFile: (stagingDir, sourcePath, relativeFile) =>
    invoke<PortableSnapshotWritten>("snapshot_copy_file", {
      stagingDir,
      sourcePath,
      relativeFile,
    }),
  writeText: (stagingDir, relativeFile, contents) =>
    invoke<PortableSnapshotWritten>("snapshot_write_text", {
      stagingDir,
      relativeFile,
      contents,
    }),
  finish: (stagingDir) => invoke<string>("snapshot_finish", { stagingDir }),
  discard: (stagingDir) => invoke<void>("snapshot_discard", { stagingDir }),
};
