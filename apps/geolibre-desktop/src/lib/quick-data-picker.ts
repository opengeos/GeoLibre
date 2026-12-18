/**
 * Native file picker for registering local/mounted-network datasets as Quick
 * Data entries on desktop (Tauri). Kept separate from `quick-data-sources.ts`
 * so the validation and persistence module remains free of Tauri dependencies.
 */

import i18next from "i18next";
import { IS_MAS_BUILD } from "./build-flags";
import { RASTER_DROP_EXTENSIONS, VECTOR_FILE_DIALOG_EXTENSIONS } from "./file-io/paths";
import { pickNativeDataFiles } from "./file-io/native-data-copy";
import { isTauri } from "./is-tauri";

/**
 * File extensions offered by the Quick Data native picker. Under the Mac App
 * Store sandbox (`masBuild = true`), loose `.shp` files cannot automatically
 * read unpicked `.dbf`/`.shx`/`.prj` siblings and Quick Data stores a single
 * path per entry, so loose `"shp"` is omitted in favor of zipped shapefiles
 * (`.zip`) and other self-contained formats.
 */
export function quickDataPickerExtensions(masBuild: boolean = IS_MAS_BUILD): string[] {
  const vectorExtensions = masBuild
    ? VECTOR_FILE_DIALOG_EXTENSIONS.filter((ext) => ext !== "shp")
    : VECTOR_FILE_DIALOG_EXTENSIONS;
  return [...vectorExtensions, ...RASTER_DROP_EXTENSIONS];
}

/**
 * Open the native file browser to choose one local geospatial file for a Quick
 * Data entry. Returns `null` when cancelled or outside Tauri.
 */
export async function pickQuickDataFilePath(): Promise<string | null> {
  if (!isTauri()) return null;
  const selected = await pickNativeDataFiles({
    multiple: false,
    filters: [
      {
        name: i18next.t("addDataHub.quickData.filePickerFilter"),
        extensions: quickDataPickerExtensions(),
      },
    ],
  });
  if (!selected) return null;
  if (typeof selected === "string") return selected;
  return Array.isArray(selected) && typeof selected[0] === "string" ? selected[0] : null;
}
