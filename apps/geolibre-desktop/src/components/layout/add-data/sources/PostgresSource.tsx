import {
  fetchPostgisStatus,
  listPostgisTables,
  listPostgisViews,
  PostgisRequestError,
  readPostgisTable,
  type PostgisSavedViewSummary,
  type PostgisTableInfo,
} from "@geolibre/processing";
import { Button, Input, Label, Select } from "@geolibre/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ensureMartinBinary,
  fetchMartinCatalog,
  fetchMartinTileJson,
  martinTileJsonUrl,
  startMartinServer,
  stopMartinServer,
} from "../../../../lib/martin";
import { crsDisplayName } from "../../../../lib/crs-registry";
import { useCrsRegistry } from "../../../../hooks/useCrsRegistry";
import { CrsField } from "../../../crs/CrsField";
import { registerPostgisConnection } from "../../../../lib/postgis-connections";
import {
  databaseFeatureKeys,
  databaseTableKey,
  databaseTableLabel,
  uniqueDatabaseTables,
} from "../../../../lib/database-tables";
import {
  EDIT_SYNC_BASELINE_KEY,
  postgisSyncBaseline,
} from "../../../../lib/edit-sync/postgis-edit-sync";
import {
  mapServerSavedViewMetadata,
  mergeSavedViewCapabilities,
} from "../../../../lib/saved-view-metadata";
import { IS_MAS_BUILD } from "../../../../lib/build-flags";
import { ignoreSidecarStartError, startGeoLibreSidecar } from "../../../../lib/sidecar";
import { isDesktopRuntime } from "../../../../lib/is-mobile";
import { isTauri } from "../../../../lib/is-tauri";
import {
  createBaseLayer,
  errorMessage,
  readSavedPostgresConnections,
  rememberPostgresConnection,
  savedPostgresConnectionLabel,
} from "../helpers";
import { AddDataSourceForm, useAddDataSource } from "../shared";
import { martinSourceMatchesTable } from "../martin-source-match";
import type { OpenAddDataPostgres } from "../open-add-data";
import { PostgresConnectionFields } from "./PostgresConnectionFields";
import { PostgresNativeSource } from "./PostgresNativeSource";

type PostgresLoadMode = "tiles" | "editable";

interface PostgresSourceProps {
  /** Prefill from the Browser panel (saved connection / clicked table). */
  initialPostgres?: OpenAddDataPostgres;
}

export function PostgresSource(props: PostgresSourceProps) {
  // The mobile apps are Tauri but cannot spawn Martin or the sidecar; they
  // render tiles in-process instead (GeoLibre#2091). The web build and the
  // desktop shell keep the Martin/sidecar flow below. The user agent is stable
  // for the session, so evaluate once.
  const nativeTiles = useMemo(() => isTauri() && !isDesktopRuntime(), []);
  return nativeTiles ? <PostgresNativeSource {...props} /> : <PostgresMartinSource {...props} />;
}

function PostgresMartinSource({ initialPostgres }: PostgresSourceProps) {
  const { t } = useTranslation();
  const source = useAddDataSource(t("addData.postgres.defaultName"));
  const { martin } = source.shell;
  // Both load modes need a local helper process the desktop shell alone can
  // start: the Martin tile server for vector tiles, the Python sidecar for the
  // editable mode. `isTauri()` is true in the packaged Android/iOS apps too, so
  // gating on it let a tablet run straight into a raw sidecar connection error
  // (GeoLibre#2091). The user agent is stable for the session, so evaluate once.
  const desktopRuntime = useMemo(() => isDesktopRuntime(), []);
  const [postgresConnectionString, setPostgresConnectionString] = useState(
    () => initialPostgres?.connection ?? readSavedPostgresConnections()[0] ?? "",
  );
  // A table clicked in the Browser panel to auto-select once a Connect
  // populates the source/table list (the user still triggers the desktop-only
  // Connect; this just spares them re-picking the table they came in for).
  const desiredTableRef = useRef(
    initialPostgres?.table
      ? { schema: initialPostgres.schema, table: initialPostgres.table }
      : null,
  );
  const [savedPostgresConnections, setSavedPostgresConnections] = useState(() =>
    readSavedPostgresConnections(),
  );
  const [postgresDefaultSrid, setPostgresDefaultSrid] = useState("");
  const [loadMode, setLoadMode] = useState<PostgresLoadMode>("tiles");
  const [postgisTables, setPostgisTables] = useState<PostgisTableInfo[]>([]);
  const [selectedTableKey, setSelectedTableKey] = useState("");
  const [selectedGeometryColumn, setSelectedGeometryColumn] = useState("");
  const [availableViews, setAvailableViews] = useState<PostgisSavedViewSummary[]>([]);
  const [selectedViewName, setSelectedViewName] = useState("");
  const [viewRequiredForSelectedTable, setViewRequiredForSelectedTable] = useState(false);
  const [viewsDiscoveryKey, setViewsDiscoveryKey] = useState<string | null>(null);
  const [viewsStatus, setViewsStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [viewsError, setViewsError] = useState<string | null>(null);
  const [viewsRetryCounter, setViewsRetryCounter] = useState(0);
  const [postgisStatus, setPostgisStatus] = useState<string | null>(null);
  // The connection string the table list was fetched with. The submit uses
  // this snapshot (not the live input) so editing the field after a Connect
  // cannot silently read a same-named table from a different database.
  const [postgisConnection, setPostgisConnection] = useState("");
  // Invalidation token for the async table listing: editing the connection
  // string bumps it, so an in-flight listing for the previous string cannot
  // repopulate the dropdown after its results stopped being relevant.
  const listRequestRef = useRef(0);
  const viewsRequestRef = useRef(0);
  // Latest started editable-connect call. Only its own `finally` may clear
  // isSubmitting: an older, superseded call settling late must not re-enable
  // the controls mid-flight of a newer one. Separate from listRequestRef
  // because input edits bump that token without starting a request (guarding
  // on it in `finally` would leave isSubmitting stuck true).
  const connectFlightRef = useRef(0);
  // Invalidation token for the tiles-mode Martin connect, mirroring
  // listRequestRef for the editable list: a connection-string change bumps it
  // so an in-flight connect can't revive a server/catalog for the previous
  // database after the user has moved on.
  const martinRequestRef = useRef(0);

  // Clear the (shell-owned) Martin connection state so a stale server/catalog
  // from a previous connection can't be submitted (and submit is disabled)
  // after the connection string changes.
  const clearMartinState = () => {
    martinRequestRef.current += 1;
    // A completed connect leaves a real Martin process running. stopTransient
    // (on dialog close) only stops it while martin.server is set, so stop it
    // here before clearing the state — otherwise it leaks, and since the Rust
    // side refuses a second concurrent server a later reconnect would fail.
    // An in-flight connect (server not yet set) is instead torn down by
    // handleConnectPostgres's own staleness checks.
    if (martin.server) {
      void stopMartinServer().catch(() => {});
    }
    martin.setServer(null);
    martin.setSources([]);
    martin.setSelectedSourceId("");
    martin.setStatus(null);
  };

  // Reset the (shell-owned) Martin connection when the source opens, matching
  // the original dialog: a running server is preserved across reopens only
  // after a layer was added. But when opened from a Browser-panel table click
  // (initialPostgres), that preserve behavior would leave the previous add's
  // server/source connected — and submittable — for a *different* clicked
  // table, so force a clean slate (stopping the old server) instead.
  useEffect(() => {
    if (initialPostgres) clearMartinState();
    else martin.resetOnOpen();
    // Mount-only: `martin`/`clearMartinState` are intentionally excluded from
    // the deps — re-running on every render would clear state mid-flow.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleConnectionChange = (value: string) => {
    setPostgresConnectionString(value);
    // The fetched table list belongs to the previous connection string;
    // invalidate it (and any in-flight listing) so a stale selection cannot be
    // submitted against a different database.
    if (value.trim() !== postgisConnection) {
      listRequestRef.current += 1;
      viewsRequestRef.current += 1;
      setPostgisTables([]);
      setSelectedTableKey("");
      setAvailableViews([]);
      setSelectedViewName("");
      setViewRequiredForSelectedTable(false);
      setPostgisConnection("");
      setPostgisStatus(null);
      // A different database also invalidates the tiles-mode Martin
      // connection, so a layer from the old server can't be added.
      clearMartinState();
      // The Browser-panel table preselect belongs to the connection it was
      // opened for; once the user switches connections it no longer applies
      // and must not preselect a same-named table in a different database.
      desiredTableRef.current = null;
    }
  };

  // List the database's spatial tables through the sidecar's /postgis
  // endpoints (psycopg) for the editable-layer mode. Martin is not involved:
  // the features are loaded as GeoJSON so edits can be written back.
  const handleConnectEditable = async () => {
    const requestToken = ++listRequestRef.current;
    const flightId = ++connectFlightRef.current;
    source.setError(null);
    setPostgisStatus(null);
    source.shell.setIsSubmitting(true);
    setPostgisTables([]);
    setSelectedTableKey("");
    setSelectedGeometryColumn("");
    setAvailableViews([]);
    setSelectedViewName("");
    setViewRequiredForSelectedTable(false);

    try {
      if (!desktopRuntime) {
        throw new Error(t("addData.postgres.errorDesktopOnly"));
      }
      // Defensive: the source is hidden from the Add Data menu in the Mac App
      // Store build (no sidecar), but a saved dialog state could still reach
      // this handler.
      if (IS_MAS_BUILD) {
        throw new Error(t("masBuild.unavailable"));
      }
      if (!postgresConnectionString.trim()) {
        throw new Error(t("addData.postgres.errorConnectionString"));
      }
      const connectionString = postgresConnectionString.trim();
      setPostgisStatus(t("addData.postgres.statusListingTables"));
      // Best-effort: the sidecar may already be running (or be started
      // externally in dev); the status check below surfaces a missing runtime.
      // Only a stale sidecar from an earlier session is surfaced from here.
      await startGeoLibreSidecar().catch(ignoreSidecarStartError);
      // Check the runtime first so a missing psycopg reads as "install the
      // postgis extra", not as a generic connection failure (mirrors how the
      // other optional engines gate their dialogs on a *Status call).
      const status = await fetchPostgisStatus();
      if (!status.available) {
        throw new Error(t("addData.postgres.errorRuntimeMissing"));
      }
      const listed = await listPostgisTables(connectionString);
      if (listRequestRef.current !== requestToken) {
        // The connection string changed while the listing was in flight; do
        // not revive a table list that belongs to the previous string.
        return;
      }
      const tables = listed;
      setSavedPostgresConnections(rememberPostgresConnection(connectionString));
      setPostgisConnection(connectionString);
      setPostgisTables(tables);
      // Prefer the table the user clicked in the Browser panel (when writable),
      // else the first writable table (single-column primary key); read-only
      // tables are listed but disabled, so with no writable table nothing is
      // preselected and the submit stays disabled.
      const desired = desiredTableRef.current;
      const desiredTable = desired
        ? tables.find(
            (table) =>
              table.primary_key &&
              table.table === desired.table &&
              (!desired.schema || table.schema === desired.schema),
          )
        : undefined;
      const defaultTable = desiredTable ?? tables.find((table) => table.primary_key);
      setSelectedTableKey(defaultTable ? databaseTableKey(defaultTable) : "");
      setSelectedGeometryColumn(defaultTable?.geometry_column ?? "");
      // Consumed once: a later reconnect on the same connection must not undo a
      // manual table pick by re-applying the originally-clicked table.
      desiredTableRef.current = null;
      setPostgisStatus(
        tables.length > 0
          ? t("addData.postgres.statusTablesFound", {
              count: new Set(tables.map(databaseTableKey)).size,
            })
          : t("addData.postgres.statusNoTables"),
      );
    } catch (err) {
      if (listRequestRef.current === requestToken) {
        source.setError(errorMessage(err, t("addData.postgres.errorConnect")));
        setPostgisStatus(null);
      }
    } finally {
      if (connectFlightRef.current === flightId) {
        source.shell.setIsSubmitting(false);
      }
    }
  };

  const handleConnectPostgres = async () => {
    const requestToken = ++martinRequestRef.current;
    source.setError(null);
    martin.setStatus(null);
    source.shell.setIsSubmitting(true);
    martin.setSources([]);
    martin.setSelectedSourceId("");

    try {
      if (!desktopRuntime) {
        throw new Error(t("addData.postgres.errorDesktopOnly"));
      }
      // Defensive, mirroring handleConnectEditable: no martin server in the
      // Mac App Store build.
      if (IS_MAS_BUILD) {
        throw new Error(t("masBuild.unavailable"));
      }
      if (!postgresConnectionString.trim()) {
        throw new Error(t("addData.postgres.errorConnectionString"));
      }
      const connectionString = postgresConnectionString.trim();

      martin.setStatus(t("addData.postgres.statusCheckingBinary"));
      const binary = await ensureMartinBinary();
      martin.setStatus(
        binary.downloaded
          ? t("addData.postgres.statusDownloaded")
          : t("addData.postgres.statusStarting"),
      );
      const server = await startMartinServer({
        connectionString,
        defaultSrid: postgresDefaultSrid,
      });
      if (martinRequestRef.current !== requestToken) {
        // The connection string changed while connecting; discard this server
        // for the now-stale database rather than showing it as connected.
        await stopMartinServer().catch(() => {});
        return;
      }
      setSavedPostgresConnections(rememberPostgresConnection(connectionString));
      martin.setServer(server);
      martin.setStatus(t("addData.postgres.statusReadingCatalog"));

      const sources = await fetchMartinCatalog(server);
      if (martinRequestRef.current !== requestToken) {
        // Mirror the earlier staleness check: a superseded request must stop
        // its server rather than leaving it running in the background.
        await stopMartinServer().catch(() => {});
        return;
      }
      martin.setSources(sources);
      // Preselect the table the user clicked in the Browser panel, if Martin
      // published it; otherwise fall back to the first source.
      const desired = desiredTableRef.current;
      const match = desired
        ? sources.find((s) => martinSourceMatchesTable(s.id, desired.schema, desired.table))
        : undefined;
      martin.setSelectedSourceId(match?.id ?? sources[0]?.id ?? "");
      // Consumed once: a later reconnect on the same connection must not undo a
      // manual source pick by re-applying the originally-clicked table.
      desiredTableRef.current = null;
      martin.setStatus(
        sources.length > 0
          ? t("addData.postgres.statusFound", { count: sources.length })
          : t("addData.postgres.statusNoSources"),
      );
    } catch (err) {
      // Ignore a superseded call's failure so it can't wipe a fresher, working
      // connection or show a misleading error for a connection the user has
      // already moved on from. (finally stays unguarded — clearMartinState also
      // bumps this token without starting a request, so guarding it would leave
      // the Connect button stuck disabled.)
      if (martinRequestRef.current === requestToken) {
        martin.setServer(null);
        source.setError(errorMessage(err, t("addData.postgres.errorConnect")));
        martin.setStatus(null);
      }
    } finally {
      source.shell.setIsSubmitting(false);
    }
  };

  const handleStopMartin = async () => {
    source.setError(null);
    source.shell.setIsSubmitting(true);
    try {
      await stopMartinServer();
      martin.setServer(null);
      martin.setSources([]);
      martin.setSelectedSourceId("");
      martin.setStatus(t("addData.postgres.statusStopped"));
    } catch (err) {
      source.setError(errorMessage(err, t("addData.postgres.errorStop")));
    } finally {
      source.shell.setIsSubmitting(false);
    }
  };

  const addMartinSource = async (sourceId: string) => {
    const server = martin.server;
    if (!server) throw new Error(t("addData.postgres.errorConnectFirst"));
    const tilejson = await fetchMartinTileJson(server, sourceId);
    const vectorLayers = tilejson.vector_layers ?? tilejson.vectorLayers ?? [];
    const sourceLayer = vectorLayers[0]?.id;
    if (!sourceLayer) {
      throw new Error(t("addData.postgres.errorNoVectorLayers"));
    }

    const summary = martin.sources.find((candidate) => candidate.id === sourceId);
    const tilejsonUrl = martinTileJsonUrl(server, sourceId);
    martin.markLayerAdded();
    source.addAndClose(
      createBaseLayer(
        source.layerName.trim() || tilejson.name || summary?.name || sourceId,
        "vector-tiles",
        {
          type: "vector",
          url: tilejsonUrl,
          sourceLayer,
          sourceLayers: vectorLayers.map((vectorLayer) => vectorLayer.id),
          bounds: tilejson.bounds,
          minzoom: tilejson.minzoom,
          maxzoom: tilejson.maxzoom,
        },
        {
          bounds: tilejson.bounds,
          center: tilejson.center,
          maxzoom: tilejson.maxzoom,
          minzoom: tilejson.minzoom,
          martinPort: server.port,
          martinSourceId: sourceId,
          sourceKind: "martin-postgis",
          sourceLayers: vectorLayers.map((vectorLayer) => vectorLayer.id),
          tilejsonUrl,
        },
      ),
      { fit: true },
    );
  };

  // Load the selected table's features as an editable GeoJSON layer. The
  // connection string is kept in an in-memory registry (plus a masked label on
  // the layer metadata) so "Save edits to PostGIS table" can commit changes
  // back without persisting credentials in the project file.
  const addEditableTable = async (tableKey: string) => {
    const table = postgisTables.find(
      (candidate) =>
        databaseTableKey(candidate) === tableKey &&
        candidate.geometry_column === selectedGeometryColumn,
    );
    if (!table) {
      throw new Error(t("addData.postgres.errorSelectTable"));
    }
    // The snapshot taken when the table list was fetched, not the live input.
    const connectionString = postgisConnection;
    if (!connectionString) {
      throw new Error(t("addData.postgres.errorConnectFirst"));
    }
    const result = await readPostgisTable({
      connection: connectionString,
      schema_name: table.schema,
      table: table.table,
      geometry_column: table.geometry_column,
      ...(selectedViewName ? { view_name: selectedViewName } : {}),
    });
    const savedView = mapServerSavedViewMetadata(result.view);
    const capabilities = mergeSavedViewCapabilities(undefined, result.view);
    const layer = {
      ...createBaseLayer(
        source.layerName.trim() || result.view?.label || table.table,
        "geojson",
        {
          type: "geojson",
          service: "postgis",
          schema: result.schema,
          table: result.table,
        },
        {
          featureCount: result.feature_count,
          sourceKind: "postgis-table",
          postgisSchema: result.schema,
          postgisTable: result.table,
          postgisPrimaryKey: result.primary_key,
          postgisGeometryColumn: result.geometry_column,
          postgisSrid: result.srid,
          postgisConnectionLabel: savedPostgresConnectionLabel(connectionString),
          ...(result.view?.name ? { postgisViewName: result.view.name } : {}),
          // Persisted with the project so the deletion-scoping baseline
          // survives a reload (keys are not credentials).
          postgisBaselineKeys: databaseFeatureKeys(result.geojson),
          // Base fingerprints for offline, conflict-aware sync-back (#3530).
          [EDIT_SYNC_BASELINE_KEY]: postgisSyncBaseline(result.geojson, result.primary_key),
        },
        { geojson: result.geojson },
      ),
      geojson: result.geojson,
      ...(capabilities ? { capabilities } : {}),
      ...(savedView ? { savedView } : {}),
    };
    registerPostgisConnection(layer.id, connectionString);
    source.addAndClose(layer, { fit: true });
  };

  const handleSubmit = source.runSubmit(async () => {
    if (loadMode === "editable") {
      if (postgisTables.length === 0) {
        throw new Error(t("addData.postgres.errorConnectFirst"));
      }
      if (!selectedTableKey) {
        throw new Error(t("addData.postgres.errorSelectTable"));
      }
      if (!viewsReadyForCurrentSelection) {
        throw new Error(viewsError ?? t("addData.postgres.savedViewDiscoveryPending"));
      }
      await addEditableTable(selectedTableKey);
      return;
    }
    if (!martin.server) {
      throw new Error(t("addData.postgres.errorConnectFirst"));
    }
    if (!martin.selectedSourceId) {
      throw new Error(t("addData.postgres.errorSelectSource"));
    }
    await addMartinSource(martin.selectedSourceId);
  });

  const uniquePostgisTables = uniqueDatabaseTables(postgisTables);
  const crsRegistry = useCrsRegistry(postgisTables.length > 0);
  const selectedTableGeometries = postgisTables.filter(
    (table) => databaseTableKey(table) === selectedTableKey,
  );
  const selectedEditableTable = useMemo(
    () =>
      postgisTables.find(
        (table) =>
          databaseTableKey(table) === selectedTableKey &&
          (!selectedGeometryColumn || table.geometry_column === selectedGeometryColumn),
      ),
    [postgisTables, selectedTableKey, selectedGeometryColumn],
  );

  const currentViewsKey =
    loadMode === "editable" && postgisConnection && selectedEditableTable
      ? `${postgisConnection}\0${selectedEditableTable.schema}.${selectedEditableTable.table}\0${selectedEditableTable.geometry_column}`
      : null;
  const viewsReadyForCurrentSelection =
    currentViewsKey !== null && viewsDiscoveryKey === currentViewsKey && viewsStatus === "ready";
  const viewsFailedForCurrentSelection =
    currentViewsKey !== null && viewsDiscoveryKey === currentViewsKey && viewsStatus === "error";

  // Discover any server-configured saved views for the selected PostGIS table.
  // Only runs in editable (sidecar per-request) mode; Martin vector tiles use
  // published PostgreSQL views/functions instead of sidecar runtime predicates.
  useEffect(() => {
    const token = ++viewsRequestRef.current;
    setAvailableViews([]);
    setSelectedViewName("");
    setViewRequiredForSelectedTable(false);
    setViewsError(null);
    if (!currentViewsKey || !selectedEditableTable) {
      setViewsDiscoveryKey(null);
      setViewsStatus("idle");
      return;
    }
    setViewsDiscoveryKey(currentViewsKey);
    setViewsStatus("loading");
    const { schema, table, geometry_column } = selectedEditableTable;
    void listPostgisViews({ schema_name: schema, table })
      .then((res) => {
        if (viewsRequestRef.current !== token) return;
        const matching = res.views.filter(
          (view) => !view.geometry_column || view.geometry_column === geometry_column,
        );
        const required =
          res.require_view || res.require_view_for_tables.includes(`${schema}.${table}`);
        setAvailableViews(matching);
        setViewRequiredForSelectedTable(required);
        setSelectedViewName(required && matching.length > 0 ? matching[0].name : "");
        setViewsError(null);
        setViewsStatus("ready");
      })
      .catch((err) => {
        if (viewsRequestRef.current !== token) return;
        setAvailableViews([]);
        setSelectedViewName("");
        setViewRequiredForSelectedTable(false);
        // Older sidecars that predate GET /postgis/views return HTTP 404. Treat
        // 404 as "no saved views configured" so editable PostGIS loading stays
        // backward-compatible, while surfacing real discovery errors for retry.
        if (err instanceof PostgisRequestError && err.status === 404) {
          setViewsError(null);
          setViewsStatus("ready");
          return;
        }
        setViewsError(errorMessage(err, t("addData.postgres.savedViewDiscoveryError")));
        setViewsStatus("error");
      });
  }, [currentViewsKey, selectedEditableTable, t, viewsRetryCounter]);

  const selectedViewSummary = useMemo(
    () =>
      viewsReadyForCurrentSelection
        ? availableViews.find((view) => view.name === selectedViewName)
        : undefined,
    [availableViews, selectedViewName, viewsReadyForCurrentSelection],
  );

  return (
    <AddDataSourceForm
      layerName={source.layerName}
      onLayerNameChange={source.setLayerName}
      beforeLayerId={source.beforeLayerId}
      onBeforeLayerIdChange={source.setBeforeLayerId}
      onSubmit={handleSubmit}
      error={source.error}
      submitDisabled={
        source.isSubmitting ||
        (loadMode === "editable"
          ? !selectedTableKey ||
            !viewsReadyForCurrentSelection ||
            (viewRequiredForSelectedTable && !selectedViewName)
          : !martin.server || !martin.selectedSourceId)
      }
    >
      <div className="space-y-3">
        {!desktopRuntime ? (
          <p className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
            {t("addData.postgres.webUnavailableNotice")}
          </p>
        ) : null}
        <div className="space-y-1.5">
          <Label htmlFor="postgres-load-mode">{t("addData.postgres.loadMode")}</Label>
          <Select
            id="postgres-load-mode"
            value={loadMode}
            onChange={(event) => setLoadMode(event.target.value as PostgresLoadMode)}
          >
            <option value="tiles">{t("addData.postgres.loadModeTiles")}</option>
            <option value="editable">{t("addData.postgres.loadModeEditable")}</option>
          </Select>
          {loadMode === "editable" ? (
            <p className="text-xs text-muted-foreground">{t("addData.postgres.editableNotice")}</p>
          ) : null}
        </div>
        <PostgresConnectionFields
          savedConnections={savedPostgresConnections}
          connectionString={postgresConnectionString}
          onConnectionChange={handleConnectionChange}
        />
        <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
          <div className="space-y-1.5">
            {loadMode === "tiles" ? (
              <>
                <Label htmlFor="postgres-default-srid">{t("addData.postgres.defaultSrid")}</Label>
                <CrsField
                  id="postgres-default-srid"
                  title={t("crsExplorer.title.defaultSrid")}
                  valueFormat="wkid"
                  inputMode="numeric"
                  placeholder={t("addData.common.optional")}
                  value={postgresDefaultSrid}
                  onChange={setPostgresDefaultSrid}
                />
              </>
            ) : null}
          </div>
          <div className="flex items-end">
            <div className="flex gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={loadMode === "editable" ? handleConnectEditable : handleConnectPostgres}
                disabled={source.isSubmitting || !desktopRuntime}
              >
                {t("addData.postgres.connect")}
              </Button>
              {loadMode === "tiles" && martin.server ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleStopMartin}
                  disabled={source.isSubmitting}
                >
                  {t("addData.postgres.stop")}
                </Button>
              ) : null}
            </div>
          </div>
        </div>
        {loadMode === "tiles" && martin.status ? (
          <p className="text-xs text-muted-foreground">{martin.status}</p>
        ) : null}
        {loadMode === "editable" && postgisStatus ? (
          <p className="text-xs text-muted-foreground">{postgisStatus}</p>
        ) : null}
        {loadMode === "editable" && postgisTables.length > 0 ? (
          <div className="space-y-1.5">
            <Label htmlFor="postgis-table">{t("addData.postgres.editableTable")}</Label>
            <Select
              id="postgis-table"
              value={selectedTableKey}
              onChange={(event) => {
                const tableKey = event.target.value;
                setSelectedTableKey(tableKey);
                setSelectedGeometryColumn(
                  postgisTables.find((table) => databaseTableKey(table) === tableKey)
                    ?.geometry_column ?? "",
                );
              }}
            >
              {uniquePostgisTables.map((table) => {
                const key = databaseTableKey(table);
                const label = databaseTableLabel(table);
                // Tables without a usable key stay visible (so the user sees
                // why they are missing) but cannot be picked: this mode exists
                // to save edits back, which needs a primary key.
                return (
                  <option key={key} value={key} disabled={!table.primary_key}>
                    {table.primary_key
                      ? label
                      : t("addData.postgres.tableReadOnly", { table: label })}
                  </option>
                );
              })}
            </Select>
          </div>
        ) : null}
        {loadMode === "editable" && selectedTableGeometries.length > 1 ? (
          <div className="space-y-1.5">
            <Label htmlFor="postgis-geometry-column">{t("addData.postgres.geometryColumn")}</Label>
            <Select
              id="postgis-geometry-column"
              value={selectedGeometryColumn}
              onChange={(event) => setSelectedGeometryColumn(event.target.value)}
            >
              {selectedTableGeometries.map((table) => (
                <option key={table.geometry_column} value={table.geometry_column}>
                  {table.geometry_column} ({table.geometry_type},{" "}
                  {crsDisplayName(
                    crsRegistry,
                    // spatial_ref_sys holds ESRI rows too; its srid column is unique across both.
                    crsRegistry?.byId.has(`ESRI:${table.srid}`) ? "ESRI" : "EPSG",
                    table.srid,
                  )}
                  )
                </option>
              ))}
            </Select>
          </div>
        ) : null}
        {loadMode === "editable" && selectedEditableTable && viewsFailedForCurrentSelection ? (
          <div className="space-y-2 rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive">
            <p>{viewsError ?? t("addData.postgres.savedViewDiscoveryError")}</p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setViewsRetryCounter((count) => count + 1)}
            >
              {t("addData.postgres.savedViewRetry")}
            </Button>
          </div>
        ) : null}
        {loadMode === "editable" &&
        selectedEditableTable &&
        viewsReadyForCurrentSelection &&
        (availableViews.length > 0 || viewRequiredForSelectedTable) ? (
          <div className="space-y-1.5">
            <Label htmlFor="postgis-saved-view">{t("addData.postgres.savedView")}</Label>
            <Select
              id="postgis-saved-view"
              value={selectedViewName}
              onChange={(event) => setSelectedViewName(event.target.value)}
            >
              {!viewRequiredForSelectedTable ? (
                <option value="">{t("addData.postgres.savedViewNone")}</option>
              ) : null}
              {availableViews.map((view) => (
                <option key={view.name} value={view.name}>
                  {view.label}
                </option>
              ))}
            </Select>
            {viewRequiredForSelectedTable && availableViews.length === 0 ? (
              <p className="text-xs text-destructive">
                {t("addData.postgres.savedViewRequiredUnavailable")}
              </p>
            ) : null}
            {selectedViewSummary ? (
              <div className="space-y-1 rounded-md border border-border bg-muted/40 p-2 text-xs">
                <p className="font-mono text-[11px] text-foreground">
                  {selectedViewSummary.filter_summary}
                </p>
                {selectedViewSummary.description ? (
                  <p className="text-muted-foreground">{selectedViewSummary.description}</p>
                ) : null}
                <p className="text-[11px] text-muted-foreground">
                  {t("addData.postgres.savedViewEnforcedHint")}
                </p>
              </div>
            ) : null}
          </div>
        ) : null}
        {loadMode === "tiles" && martin.sources.length > 0 ? (
          <div className="space-y-1.5">
            <Label htmlFor="martin-source">{t("addData.postgres.martinSource")}</Label>
            <Select
              id="martin-source"
              value={martin.selectedSourceId}
              onChange={(event) => martin.setSelectedSourceId(event.target.value)}
            >
              {martin.sources.map((martinSource) => (
                <option key={martinSource.id} value={martinSource.id}>
                  {martinSource.name}
                </option>
              ))}
            </Select>
          </div>
        ) : null}
        {loadMode === "tiles" && martin.server ? (
          <p className="text-xs text-muted-foreground">
            {t("addData.postgres.runningOnPort", { port: martin.server.port })}
          </p>
        ) : null}
      </div>
    </AddDataSourceForm>
  );
}
