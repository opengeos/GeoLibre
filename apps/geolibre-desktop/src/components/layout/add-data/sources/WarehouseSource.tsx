import {
  DEFAULT_LAYER_STYLE,
  listWarehouseConnectors,
  useAppStore,
  type GeoLibreLayer,
  type WarehouseAggregationOp,
  type WarehouseConnectionConfig,
  type WarehouseDialect,
} from "@geolibre/core";
import { Button, Input, Label, Select, Textarea } from "@geolibre/ui";
import { Check, Copy } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  approveWarehouseAutoRefresh,
  clampWarehouseRowLimit,
  compileWarehousePreviewSql,
  DEFAULT_WAREHOUSE_ROW_LIMIT,
  isSecureWarehouseTokenEndpoint,
  isValidWarehouseEndpointUrl,
  runHttpWarehousePushdown,
  setWarehouseSessionToken,
  viewportBoundsToWarehouseBBox,
  WAREHOUSE_AGGREGATION_OPS,
  WAREHOUSE_QUERY_MODES,
  type WarehouseLayerMetadata,
  type WarehouseQueryMode,
} from "../../../../lib/warehouse-client";
import { AddDataSourceForm, useAddDataSource } from "../shared";

interface WarehouseSourceProps {
  initialUrl?: string;
}

/**
 * Add Data source for Cloud Data Warehouse Spatial Pushdown (BigQuery,
 * Snowflake, Databricks, MotherDuck, ClickHouse). Compiles dialect-aware
 * viewport SQL (raw features, H3 hex bins, or A5 cells), previews it live, and
 * executes it against a configured HTTP SQL gateway endpoint.
 */
export function WarehouseSource({ initialUrl }: WarehouseSourceProps) {
  const { t } = useTranslation();
  const source = useAddDataSource(t("addData.warehouse.defaultName"));
  const connectors = useMemo(() => listWarehouseConnectors(), []);

  const [dialect, setDialect] = useState<WarehouseDialect>("bigquery");
  const [table, setTable] = useState("");
  const [geometryColumn, setGeometryColumn] = useState("geom");
  const [latitudeColumn, setLatitudeColumn] = useState("");
  const [endpointUrl, setEndpointUrl] = useState(initialUrl ?? "");
  const [bearerToken, setBearerToken] = useState("");
  const [database, setDatabase] = useState("");
  const [schema, setSchema] = useState("");
  const [warehouse, setWarehouse] = useState("");
  const [mode, setMode] = useState<WarehouseQueryMode>("features");
  const [metricColumn, setMetricColumn] = useState("");
  const [aggregation, setAggregation] = useState<WarehouseAggregationOp>("count");
  const [limit, setLimit] = useState(String(DEFAULT_WAREHOUSE_ROW_LIMIT));
  const [autoViewportRefresh, setAutoViewportRefresh] = useState(true);
  const [copiedSql, setCopiedSql] = useState(false);
  const submitAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => submitAbortRef.current?.abort(), []);

  const selectedConnector = useMemo(
    () => connectors.find((item) => item.dialect === dialect) ?? connectors[0],
    [connectors, dialect],
  );

  const viewZoom = useAppStore((s) => s.mapView.zoom);
  const currentBBox = useMemo(
    () => viewportBoundsToWarehouseBBox(source.shell.mapControllerRef.current?.getViewBounds()),
    // Re-read when dialect or mode toggles so the SQL preview stays representative.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dialect, mode, viewZoom],
  );

  const connectionConfig = useMemo<WarehouseConnectionConfig>(
    () => ({
      dialect,
      table: table.trim(),
      geometryColumn: geometryColumn.trim(),
      ...(dialect === "clickhouse" && latitudeColumn.trim()
        ? { latitudeColumn: latitudeColumn.trim() }
        : {}),
      ...(endpointUrl.trim() ? { endpointUrl: endpointUrl.trim() } : {}),
      ...(database.trim() ? { database: database.trim() } : {}),
      ...(schema.trim() ? { schema: schema.trim() } : {}),
      ...(warehouse.trim() ? { warehouse: warehouse.trim() } : {}),
    }),
    [dialect, table, geometryColumn, latitudeColumn, endpointUrl, database, schema, warehouse],
  );

  const compiledPreview = useMemo(() => {
    if (!connectionConfig.table || !connectionConfig.geometryColumn) return null;
    return compileWarehousePreviewSql(connectionConfig, {
      bbox: currentBBox,
      zoom: viewZoom,
      mode,
      limit: clampWarehouseRowLimit(limit),
      ...(mode !== "features" && metricColumn.trim() ? { metricColumn: metricColumn.trim() } : {}),
      ...(mode !== "features" ? { aggregation } : {}),
    });
  }, [connectionConfig, currentBBox, viewZoom, mode, limit, metricColumn, aggregation]);

  const handleCopySql = async () => {
    if (!compiledPreview?.sql) return;
    try {
      await navigator.clipboard.writeText(compiledPreview.sql);
      setCopiedSql(true);
      setTimeout(() => setCopiedSql(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  const handleSubmit = source.runSubmit(async () => {
    if (!connectionConfig.table) {
      throw new Error(t("addData.warehouse.errorTable"));
    }
    if (!connectionConfig.geometryColumn) {
      throw new Error(t("addData.warehouse.errorGeometryColumn"));
    }
    if (
      !connectionConfig.endpointUrl ||
      !isValidWarehouseEndpointUrl(connectionConfig.endpointUrl)
    ) {
      throw new Error(t("addData.warehouse.errorEndpoint"));
    }
    if (bearerToken.trim() && !isSecureWarehouseTokenEndpoint(connectionConfig.endpointUrl)) {
      throw new Error(t("addData.warehouse.errorInsecureTokenEndpoint"));
    }
    const rowLimit = clampWarehouseRowLimit(limit);
    const viewBounds = source.shell.mapControllerRef.current?.getViewBounds() ?? null;
    if (!viewBounds) {
      throw new Error(t("addData.warehouse.errorNoMapBounds"));
    }
    const liveBBox = viewportBoundsToWarehouseBBox(viewBounds);
    submitAbortRef.current?.abort();
    const controller = new AbortController();
    submitAbortRef.current = controller;
    const timeoutHandle = setTimeout(() => controller.abort(), 30_000);
    let result;
    try {
      result = await runHttpWarehousePushdown(
        connectionConfig,
        {
          bbox: liveBBox,
          zoom: useAppStore.getState().mapView.zoom,
          mode,
          limit: rowLimit,
          ...(mode !== "features" && metricColumn.trim()
            ? { metricColumn: metricColumn.trim() }
            : {}),
          ...(mode !== "features" ? { aggregation } : {}),
        },
        { bearerToken, signal: controller.signal },
      );
    } catch (err) {
      if (controller.signal.aborted) {
        throw new Error(t("addData.warehouse.errorTimeout"));
      }
      throw err;
    } finally {
      clearTimeout(timeoutHandle);
      if (submitAbortRef.current === controller) submitAbortRef.current = null;
    }
    if (controller.signal.aborted) return;

    const layerId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? `warehouse-${crypto.randomUUID()}`
        : `warehouse-${Date.now()}`;
    if (bearerToken.trim()) {
      setWarehouseSessionToken(layerId, bearerToken, connectionConfig.endpointUrl);
    }
    const pushdownMeta: WarehouseLayerMetadata = {
      config: connectionConfig,
      mode,
      ...(mode !== "features" && metricColumn.trim() ? { metricColumn: metricColumn.trim() } : {}),
      ...(mode !== "features" ? { aggregation } : {}),
      limit: rowLimit,
      autoViewportRefresh,
      lastSql: result.sql,
      lastElapsedMs: result.elapsedMs,
      lastRowCount: result.rowCount,
      truncated: result.truncated,
      lastSyncedAt: new Date().toISOString(),
    };
    if (autoViewportRefresh) {
      approveWarehouseAutoRefresh(layerId, pushdownMeta);
    }

    const layer: GeoLibreLayer = {
      id: layerId,
      name: source.layerName.trim() || connectionConfig.table,
      type: "geojson",
      visible: true,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE },
      source: { type: "geojson", data: result.geojson },
      geojson: result.geojson,
      ...(result.geoarrow ? { geoarrow: result.geoarrow } : {}),
      metadata: {
        sourceKind: "warehouse-pushdown",
        warehousePushdown: pushdownMeta,
      },
    };
    source.addAndClose(layer, { fit: result.geojson.features.length > 0 });
  });

  return (
    <AddDataSourceForm
      layerName={source.layerName}
      onLayerNameChange={source.setLayerName}
      beforeLayerId={source.beforeLayerId}
      onBeforeLayerIdChange={source.setBeforeLayerId}
      onSubmit={handleSubmit}
      error={source.error}
      useServiceIcon
      submitDisabled={
        source.isSubmitting ||
        !table.trim() ||
        !geometryColumn.trim() ||
        !endpointUrl.trim() ||
        Boolean(compiledPreview?.error)
      }
    >
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="warehouse-dialect">{t("addData.warehouse.dialect")}</Label>
          <Select
            id="warehouse-dialect"
            value={dialect}
            onChange={(event) => setDialect(event.target.value as WarehouseDialect)}
          >
            {connectors.map((connector) => (
              <option key={connector.dialect} value={connector.dialect}>
                {connector.displayName}
              </option>
            ))}
          </Select>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="warehouse-mode">{t("addData.warehouse.mode")}</Label>
          <Select
            id="warehouse-mode"
            value={mode}
            onChange={(event) => setMode(event.target.value as WarehouseQueryMode)}
          >
            {WAREHOUSE_QUERY_MODES.map((candidate) => (
              <option key={candidate} value={candidate}>
                {t(`addData.warehouse.modeOption.${candidate}`)}
              </option>
            ))}
          </Select>
        </div>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="warehouse-endpoint">{t("addData.warehouse.endpointUrl")}</Label>
        <Input
          id="warehouse-endpoint"
          type="url"
          value={endpointUrl}
          onChange={(event) => setEndpointUrl(event.target.value)}
          placeholder="https://sql-gateway.example.com/v1/query"
        />
        <p className="text-xs text-muted-foreground">{t("addData.warehouse.endpointHint")}</p>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="warehouse-table">{t("addData.warehouse.table")}</Label>
          <Input
            id="warehouse-table"
            value={table}
            onChange={(event) => setTable(event.target.value)}
            placeholder="my_project.geo.buildings"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="warehouse-geom">
            {dialect === "clickhouse"
              ? t("addData.warehouse.longitudeColumn")
              : t("addData.warehouse.geometryColumn")}
          </Label>
          <Input
            id="warehouse-geom"
            value={geometryColumn}
            onChange={(event) => setGeometryColumn(event.target.value)}
            placeholder={dialect === "clickhouse" ? "lon" : "geom"}
          />
        </div>
      </div>

      {dialect === "clickhouse" && (
        <div className="space-y-1.5">
          <Label htmlFor="warehouse-lat">{t("addData.warehouse.latitudeColumn")}</Label>
          <Input
            id="warehouse-lat"
            value={latitudeColumn}
            onChange={(event) => setLatitudeColumn(event.target.value)}
            placeholder="lat"
          />
        </div>
      )}

      {mode !== "features" && (
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="warehouse-agg">{t("addData.warehouse.aggregation")}</Label>
            <Select
              id="warehouse-agg"
              value={aggregation}
              onChange={(event) => setAggregation(event.target.value as WarehouseAggregationOp)}
            >
              {WAREHOUSE_AGGREGATION_OPS.map((op) => (
                <option key={op} value={op}>
                  {op.toUpperCase()}
                </option>
              ))}
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="warehouse-metric">{t("addData.warehouse.metricColumn")}</Label>
            <Input
              id="warehouse-metric"
              value={metricColumn}
              onChange={(event) => setMetricColumn(event.target.value)}
              placeholder={t("addData.warehouse.metricColumnPlaceholder")}
            />
          </div>
        </div>
      )}

      <div className="grid grid-cols-3 gap-2">
        <div className="space-y-1.5">
          <Label htmlFor="warehouse-db">{t("addData.warehouse.database")}</Label>
          <Input
            id="warehouse-db"
            value={database}
            onChange={(event) => setDatabase(event.target.value)}
            placeholder={t("common.optional")}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="warehouse-schema">{t("addData.warehouse.schema")}</Label>
          <Input
            id="warehouse-schema"
            value={schema}
            onChange={(event) => setSchema(event.target.value)}
            placeholder={t("common.optional")}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="warehouse-limit">{t("addData.warehouse.rowLimit")}</Label>
          <Input
            id="warehouse-limit"
            type="number"
            min={1}
            max={100000}
            value={limit}
            onChange={(event) => setLimit(event.target.value)}
          />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="warehouse-compute">{t("addData.warehouse.warehouseName")}</Label>
          <Input
            id="warehouse-compute"
            value={warehouse}
            onChange={(event) => setWarehouse(event.target.value)}
            placeholder={t("common.optional")}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="warehouse-token">{t("addData.warehouse.authToken")}</Label>
          <Input
            id="warehouse-token"
            type="password"
            autoComplete="off"
            value={bearerToken}
            onChange={(event) => setBearerToken(event.target.value)}
            placeholder={t("addData.warehouse.authTokenPlaceholder")}
          />
        </div>
      </div>

      <label className="flex cursor-pointer items-center gap-2 text-xs">
        <input
          type="checkbox"
          className="h-3.5 w-3.5 rounded border-input"
          checked={autoViewportRefresh}
          onChange={(event) => setAutoViewportRefresh(event.target.checked)}
        />
        <span>{t("addData.warehouse.autoViewportRefresh")}</span>
      </label>

      {selectedConnector && (
        <div className="space-y-1.5 rounded-md border border-border/70 bg-muted/30 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              {t("addData.warehouse.sqlPreview", { dialect: selectedConnector.displayName })}
            </span>
            {compiledPreview?.sql && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 gap-1 px-2 text-xs"
                onClick={() => void handleCopySql()}
              >
                {copiedSql ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                {copiedSql ? t("common.copied") : t("common.copy")}
              </Button>
            )}
          </div>
          {compiledPreview?.error ? (
            <p className="text-xs text-destructive">{compiledPreview.error}</p>
          ) : (
            <Textarea
              readOnly
              rows={4}
              className="font-mono text-[11px]"
              value={compiledPreview?.sql ?? t("addData.warehouse.sqlPreviewPlaceholder")}
            />
          )}
        </div>
      )}
    </AddDataSourceForm>
  );
}
