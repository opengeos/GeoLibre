/**
 * Native file picker for registering local/network datasets as Quick Data
 * entries on desktop (Tauri). Kept separate from `quick-data-sources.ts` so the
 * validation and persistence module remains free of Tauri dependencies.
 */

import i18next from "i18next";
import { RASTER_DROP_EXTENSIONS, VECTOR_FILE_DIALOG_EXTENSIONS } from "./file-io/paths";
import { pickNativeDataFiles } from "./file-io/native-data-copy";
import { isTauri } from "./is-tauri";

const QUICK_DATA_FILE_EXTENSIONS = [...VECTOR_FILE_DIALOG_EXTENSIONS, ...RASTER_DROP_EXTENSIONS];

/**
 * Open the native file browser to choose one local or network geospatial file
 * for a Quick Data entry. Returns `null` when cancelled or outside Tauri.
 */
export async function pickQuickDataFilePath(): Promise<string | null> {
  if (!isTauri()) return null;
  const selected = await pickNativeDataFiles({
    multiple: false,
    filters: [
      {
        name: i18next.t("addDataHub.quickData.filePickerFilter"),
        extensions: QUICK_DATA_FILE_EXTENSIONS,
      },
    ],
  });
  if (!selected) return null;
  if (typeof selected === "string") return selected;
  return Array.isArray(selected) && typeof selected[0] === "string" ? selected[0] : null;
}
