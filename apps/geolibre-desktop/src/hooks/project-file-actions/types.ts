import type { GeoLibreProject } from "@geolibre/core";
import type { ArcgisProjectMapChoice } from "../../lib/arcgis-project-import";

/** Credential changes a save made early, undone unless the project is written. */
export interface SaveCredentials {
  rollback: Record<string, string> | null;
  writtenSecrets: Record<string, string> | null;
  written: boolean;
  /** Every credential reached local storage/keychain and was left out of the file. */
  stripped: boolean;
  /** The user chose to keep the remaining credentials in the file. */
  keptPlaintext: boolean;
}

/** A pending "strip credentials before saving?" prompt. */
export interface CredentialStripPrompt {
  count: number;
  /** Project generation that opened the prompt. */
  projectGeneration: number;
  resolve: (choice: "strip" | "keep" | "cancel") => void;
}

export interface DroppedProjectPrompt {
  project: GeoLibreProject;
  path: string | null;
  text: string;
  /** Project generation that opened the prompt. */
  projectGeneration: number;
  /** Serialized workspace state covered by the open/discard decision. */
  projectFingerprint: string | null;
  /** Monotonic token ensuring the newest accepted drop wins. */
  operationId: number;
}

/**
 * Embedded-data size above which the save prompt warns that the project will be
 * slow (or impossible) to reopen and points at PMTiles/FlatGeobuf instead.
 *
 * Embedded GeoJSON is parsed and held in memory in full when the project is
 * reopened, so a browser tab can run out of memory and drop the layers with no
 * error (GeoLibre#1829). 50 MB is well under that cliff while leaving ordinary
 * projects unbothered.
 */
export const LARGE_EMBED_WARNING_BYTES = 50 * 1024 * 1024;

export type EmbedVectorDataPromptChoice =
  | "embed"
  | "noembed"
  | "overwrite-sources"
  | "save-copies"
  | "cancel";

/**
 * A pending "embed local data?" prompt, shown on the web when saving a project
 * that has local-file Add Vector Layer layers or local GeoTIFFs whose data would
 * otherwise be lost on reopen (the browser exposes no path to re-read them).
 */
export interface EmbedVectorDataPrompt {
  /** Whether saving references would lose committed geometry edits. */
  hasGeometryEdits: boolean;
  /** Number of local-file vector layers that can be embedded. */
  count: number;
  /** Number of edited layers whose source files can be overwritten directly. */
  writableEditedCount: number;
  /** Number of edited layers that can be exported as external GeoJSON copies. */
  exportableEditedCount: number;
  /** Ids of edited exportable layers (for web "Export copies (ZIP)" without dismissing). */
  editedExportableLayerIds: string[];
  /** Total embedded size in bytes, for the size warning. */
  bytes: number;
  /** Number of local GeoTIFF layers that can be embedded. */
  rasterCount: number;
  /** Size embedding those GeoTIFFs adds to the file, in bytes. */
  rasterBytes: number;
  /**
   * Non-sandboxed desktop hosts can save layers as file references (reloaded
   * from disk on reopen) instead of embedding. Mac App Store builds are desktop
   * hosts too, but must embed because their file access expires after relaunch.
   */
  desktop: boolean;
  /** Whether the host can persist a path-only project that survives relaunch. */
  allowFileReferences: boolean;
  /** Whether the deployment and session role permit exporting layer data. */
  allowExportData: boolean;
  /** Project generation that opened the prompt. */
  projectGeneration: number;
  resolve: (choice: EmbedVectorDataPromptChoice) => void;
}

/**
 * A pending "name this file" prompt, shown when a save runs in a browser that
 * can only download under a fixed name. Used by Save As (or a first Save) and by
 * Export as Interactive HTML; the dialog copy is carried on the prompt so the
 * same component serves both.
 */
export interface SaveNamePrompt {
  /** Project generation that opened the prompt. */
  projectGeneration: number;
  resolve: (name: string | null) => void;
  /** Dialog title. */
  title: string;
  /** Dialog description, explaining the browser-download behaviour. */
  description: string;
  /** Label for the file-name input. */
  label: string;
  /** Placeholder for the file-name input. */
  placeholder: string;
}

/**
 * A pending "which map?" prompt, shown when an ArcGIS Pro project holds more
 * than one 2D map. Resolves with the chosen map's index, or null if cancelled.
 */
export interface ArcgisMapPrompt {
  /** Project generation that opened the prompt. */
  projectGeneration: number;
  /** The project file's name, for the dialog description. */
  fileName: string;
  maps: ArcgisProjectMapChoice[];
  resolve: (index: number | null) => void;
}

export interface RemoteSignInPrompt {
  projectGeneration: number;
  shareHost: string;
  oauthSupported: boolean;
  resolve: (signedIn: boolean) => void;
}

export interface RemoteSharedProjectTarget {
  id: string;
  versionCount: number;
  canEdit: boolean;
  token: string;
  baseUrl: string;
  oauthSessionRevision?: number;
}

/** What Import Layer Styles did, shown in its summary dialog. */
export interface LayerStyleImportResult {
  /** The imported file's name. */
  fileName: string;
  /** Names of the layers that were restyled. */
  restyled: string[];
  /** Layer names in the file that no layer in the project took. */
  unused: string[];
}
