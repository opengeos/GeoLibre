import type { AddDataKind } from "./types";

/** Window event letting any panel open the Add Data dialog at a given kind. */
export const OPEN_ADD_DATA_EVENT = "geolibre:open-add-data";

/** Window event opening the universal URL-sniffing Add Data Hub dialog. */
export const OPEN_ADD_DATA_HUB_EVENT = "geolibre:open-add-data-hub";

/** Window event opening the Command Palette from floating canvas controls. */
export const OPEN_COMMAND_PALETTE_EVENT = "geolibre:open-command-palette";

/** Window event opening the Project Gallery dialog from canvas launchers. */
export const OPEN_PROJECT_GALLERY_EVENT = "geolibre:open-project-gallery";

/** Window event toggling the built-in map Measure tool from the floating dock. */
export const TOGGLE_MEASURE_EVENT = "geolibre:toggle-measure-tool";

export interface OpenAddDataHubDetail {
  initialQuery?: string;
}

/** Open the universal URL-sniffing Add Data Hub dialog. */
export function openAddDataHub(initialQuery?: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<OpenAddDataHubDetail>(OPEN_ADD_DATA_HUB_EVENT, {
      detail: { initialQuery },
    }),
  );
}

/** Open the Command Palette dialog from anywhere in the app. */
export function openCommandPalette(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_COMMAND_PALETTE_EVENT));
}

/** Open the Project Gallery dialog from anywhere in the app. */
export function openProjectGallery(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_PROJECT_GALLERY_EVENT));
}

/** Toggle the map Measure tool from anywhere in the app. */
export function toggleMeasureTool(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(TOGGLE_MEASURE_EVENT));
}

/**
 * Optional prefill payload for the PostgreSQL source, so the Browser panel can
 * open the dialog on a specific saved connection (and, when a table was clicked,
 * that table) rather than the default first-saved connection.
 */
export interface OpenAddDataPostgres {
  /** libpq connection string to preselect in the PostgreSQL source. */
  connection: string;
  /** Schema of the table to preselect (with {@link table}). */
  schema?: string;
  /** Table to preselect once connected. */
  table?: string;
}

/** Prefill for the SQL Server source, so Browser table nodes can select a connection and table. */
export interface OpenAddDataMssql {
  /** Saved SQL Server profile id to preselect. */
  connectionId: string;
  /** Schema of the table to preselect (with {@link table}). */
  schema?: string;
  /** Table to preselect once connected. */
  table?: string;
}

/** The detail carried by {@link OPEN_ADD_DATA_EVENT}. */
export interface OpenAddDataDetail {
  kind: AddDataKind;
  /** Prefill for the PostgreSQL source (only meaningful when `kind` is "postgres"). */
  postgres?: OpenAddDataPostgres;
  /** Prefill for SQL Server when `kind` is "mssql". */
  mssql?: OpenAddDataMssql;
  /** Layers created before this dialog closes are moved into this group. */
  groupId?: string;
  /** Service URL used to prefill URL-based Add Data forms. */
  url?: string;
  /** Optional WMS layer or WFS feature type advertised by a catalog. */
  layer?: string;
  /** Saved search term for the CSW source (only meaningful when `kind` is "csw"). */
  keyword?: string;
  /**
   * Access token for the ArcGIS source's Authentication field, such as one the
   * Add Data hub took out of a pasted URL (only meaningful when `kind` is
   * "arcgis" and `url` is set).
   */
  token?: string;
}

/**
 * Open the Add Data dialog preselected to `kind` from anywhere in the app,
 * without prop-drilling (mirrors {@link openSettingsSection}). TopToolbar owns
 * the dialog and its kind state and listens for this event. Used by the Browser
 * panel's per-source "New connection" action and its PostGIS/SQL Server table
 * nodes.
 *
 * @param kind - The Add Data source to open (e.g. "wms", "wfs", "xyz").
 * @param options - Optional prefill (see {@link OpenAddDataDetail}): a service
 *   `url`, with an ArcGIS `token`, a `layer` or `keyword`, a `postgres` or
 *   `mssql` connection, and a target `groupId`.
 */
export function openAddData(
  kind: AddDataKind,
  options?: {
    postgres?: OpenAddDataPostgres;
    mssql?: OpenAddDataMssql;
    groupId?: string;
    url?: string;
    layer?: string;
    keyword?: string;
    token?: string;
  },
): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<OpenAddDataDetail>(OPEN_ADD_DATA_EVENT, {
      detail: {
        kind,
        postgres: options?.postgres,
        mssql: options?.mssql,
        groupId: options?.groupId,
        url: options?.url,
        layer: options?.layer,
        keyword: options?.keyword,
        token: options?.token,
      },
    }),
  );
}
