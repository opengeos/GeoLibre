import i18next from "i18next";
import { lazyChunk } from "./lazy-chunk";
import { notify } from "./notify";

/**
 * Loads code a user's action needs, with the toast an on-demand dialog shows when
 * its chunk cannot be loaded (offline, or deleted by a redeploy).
 *
 * @param load - The loader from {@link lazyChunk}.
 * @returns The module, or `null` once the failure was reported.
 */
export async function loadOrNotify<T>(load: () => Promise<T>): Promise<T | null> {
  try {
    return await load();
  } catch (error) {
    console.error("Failed to load code for a project import", error);
    notify.warning(i18next.t("notifications.dialogLoadFailed"));
    return null;
  }
}

const qgisProjectImport = lazyChunk("QGIS import", () => import("./qgis-project-import"));
const qgisRemoteVector = lazyChunk("QGIS remote layers", () => import("./qgis-remote-vector"));
const arcgisProjectImport = lazyChunk("ArcGIS import", () => import("./arcgis-project-import"));
const arcgisGdbImport = lazyChunk("ArcGIS geodatabase import", () => import("./arcgis-gdb-import"));

/** The part of the ArcGIS import that finds layers whose folder moved. */
export const loadArcgisWorkspaceRepair = lazyChunk(
  "ArcGIS folder repair",
  () => import("./arcgis-workspace-repair"),
);

/** The code that reads a QGIS project. */
export async function loadQgisImporter() {
  const [project, remote] = await Promise.all([qgisProjectImport(), qgisRemoteVector()]);
  return { ...project, ...remote };
}

/** The code that reads an ArcGIS project, with its geodatabases and folders. */
export async function loadArcgisImporter() {
  const [project, geodatabase, repair] = await Promise.all([
    arcgisProjectImport(),
    arcgisGdbImport(),
    loadArcgisWorkspaceRepair(),
  ]);
  return { ...project, ...geodatabase, ...repair };
}
