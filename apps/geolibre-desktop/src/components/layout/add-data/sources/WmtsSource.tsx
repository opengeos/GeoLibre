import {
  buildWmtsLayerConfig,
  evaluateWmtsEngineCompatibility,
  mapCrsPreferencePatch,
  normalizeArcgisWkid,
  normalizeMapCrs,
  standardWebMercatorTileUrl,
  useAppStore,
  type WmtsCapabilities,
  type WmtsLayerConfig,
} from "@geolibre/core";
import { Button, Input, Label, Select } from "@geolibre/ui";
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isTauri } from "../../../../lib/is-tauri";
import { isHttpWmsUrl } from "../../../../lib/native-wms-url";
import { buildWmtsLayer } from "../apply-service";
import {
  DEFAULT_WMTS_URL,
  SWISSTOPO_WMTS_2056_CAPABILITIES_URL,
  SWISSTOPO_WMTS_3857_CAPABILITIES_URL,
} from "../constants";
import { fetchWmtsCapabilities, isServiceFormUrl, serviceRequestErrorMessage } from "../helpers";
import { ServiceLibrarySection } from "../ServiceLibrarySection";
import { serviceFieldString, type ServiceFields } from "../service-library";
import { AddDataSourceForm, SampleDataSelect, useAddDataSource } from "../shared";

function defaultStyleForLayer(styles: Array<{ identifier: string; isDefault: boolean }>): string {
  return styles.find((s) => s.isDefault)?.identifier ?? styles[0]?.identifier ?? "";
}

function defaultFormatForLayer(formats: string[]): string {
  return (
    formats.find((f) => /image\/png/i.test(f)) ??
    formats.find((f) => /image\/jpe?g/i.test(f)) ??
    formats[0] ??
    ""
  );
}

function defaultDimensionsForLayer(
  dimensions: Array<{ identifier: string; defaultValue?: string; values: string[] }>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const dim of dimensions) {
    const val = dim.defaultValue ?? dim.values[0];
    if (val) result[dim.identifier] = val;
  }
  return result;
}

export function WmtsSource({ initialUrl = "" }: { initialUrl?: string }) {
  const { t } = useTranslation();
  const source = useAddDataSource(t("addData.wmts.defaultName"));
  const primaryRenderer = useAppStore((s) => s.primaryRenderer);
  const preferences = useAppStore((s) => s.preferences);
  const setPreferences = useAppStore((s) => s.setPreferences);

  const initialLooksLikeCapabilities = /wmtscapabilities|request=getcapabilities/i.test(initialUrl);
  const [capabilitiesUrl, setCapabilitiesUrl] = useState(
    initialLooksLikeCapabilities ? initialUrl : "",
  );
  const [capabilities, setCapabilities] = useState<WmtsCapabilities | null>(null);
  const [selectedLayerId, setSelectedLayerId] = useState("");
  const [selectedStyleId, setSelectedStyleId] = useState("");
  const [selectedFormat, setSelectedFormat] = useState("");
  const [selectedTmsId, setSelectedTmsId] = useState("");
  const [selectedDimensions, setSelectedDimensions] = useState<Record<string, string>>({});
  const [isRetrieving, setIsRetrieving] = useState(false);
  const [retrieveError, setRetrieveError] = useState<string | null>(null);

  const [wmtsUrl, setWmtsUrl] = useState(initialLooksLikeCapabilities ? "" : initialUrl);
  const [wmtsTileSize, setWmtsTileSize] = useState("256");

  const retrieveTokenRef = useRef(0);
  const retrieveAbortRef = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      retrieveTokenRef.current += 1;
      retrieveAbortRef.current?.abort();
    },
    [],
  );

  const activeMapCrs = normalizeMapCrs(preferences.map.mapCrs) ?? null;
  const activeArcgisWkid = normalizeArcgisWkid(preferences.map.arcgisWkid) ?? null;

  const selectedLayer = useMemo(
    () => capabilities?.layers.find((l) => l.identifier === selectedLayerId) ?? null,
    [capabilities, selectedLayerId],
  );

  const linkedTmsList = useMemo(() => {
    if (!capabilities || !selectedLayer) return [];
    return selectedLayer.tileMatrixSetLinks
      .map((link) => capabilities.tileMatrixSets[link.tileMatrixSet])
      .filter((tms): tms is NonNullable<typeof tms> => Boolean(tms));
  }, [capabilities, selectedLayer]);

  const selectedTms = useMemo(
    () =>
      capabilities && selectedTmsId ? (capabilities.tileMatrixSets[selectedTmsId] ?? null) : null,
    [capabilities, selectedTmsId],
  );

  const resolvedConfig = useMemo<WmtsLayerConfig | null>(() => {
    if (!capabilities || !selectedLayer || !selectedTms) return null;
    try {
      return buildWmtsLayerConfig(capabilities, {
        layerId: selectedLayer.identifier,
        styleId: selectedStyleId || undefined,
        format: selectedFormat || undefined,
        tileMatrixSetId: selectedTms.identifier,
        dimensions: selectedDimensions,
        capabilitiesUrl: capabilitiesUrl.trim() || undefined,
      });
    } catch {
      return null;
    }
  }, [
    capabilities,
    selectedLayer,
    selectedTms,
    selectedStyleId,
    selectedFormat,
    selectedDimensions,
    capabilitiesUrl,
  ]);

  const compatibility = useMemo(() => {
    if (!selectedTms) return null;
    return evaluateWmtsEngineCompatibility(selectedTms, {
      engine: primaryRenderer,
      mapCrs: activeMapCrs,
      arcgisWkid: activeArcgisWkid,
    });
  }, [selectedTms, primaryRenderer, activeMapCrs, activeArcgisWkid]);

  const selectLayerOption = (caps: WmtsCapabilities, layerId: string) => {
    setSelectedLayerId(layerId);
    const layer = caps.layers.find((entry) => entry.identifier === layerId);
    if (!layer) return;
    setSelectedStyleId(defaultStyleForLayer(layer.styles));
    setSelectedFormat(defaultFormatForLayer(layer.formats));
    setSelectedDimensions(defaultDimensionsForLayer(layer.dimensions));
    const availableTms = layer.tileMatrixSetLinks
      .map((link) => caps.tileMatrixSets[link.tileMatrixSet])
      .filter((tms): tms is NonNullable<typeof tms> => Boolean(tms));
    // Prefer a TileMatrixSet compatible with the active engine & map CRS.
    const bestTms =
      availableTms.find(
        (tms) =>
          evaluateWmtsEngineCompatibility(tms, {
            engine: primaryRenderer,
            mapCrs: activeMapCrs,
            arcgisWkid: activeArcgisWkid,
          }).status === "supported",
      ) ?? availableTms[0];
    setSelectedTmsId(bestTms?.identifier ?? "");
    if (!source.layerName.trim() || source.layerName === t("addData.wmts.defaultName")) {
      source.setLayerName(layer.title || layer.identifier);
    }
  };

  useEffect(() => {
    if (!resolvedConfig) return;
    const direct = standardWebMercatorTileUrl(resolvedConfig);
    setWmtsUrl(direct ?? resolvedConfig.tileUrlTemplate);
    setWmtsTileSize(String(resolvedConfig.tileWidth || 256));
  }, [resolvedConfig]);

  const handleRetrieveCapabilities = async () => {
    const endpoint = capabilitiesUrl.trim();
    if (!isServiceFormUrl(endpoint) || (isTauri() && !isHttpWmsUrl(endpoint))) {
      setRetrieveError(t("addData.wmts.errorCapabilitiesUrl"));
      return;
    }
    retrieveAbortRef.current?.abort();
    const controller = new AbortController();
    retrieveAbortRef.current = controller;
    const token = ++retrieveTokenRef.current;
    const isStale = () => token !== retrieveTokenRef.current || controller.signal.aborted;
    setIsRetrieving(true);
    setRetrieveError(null);
    try {
      const parsed = await fetchWmtsCapabilities(endpoint, { signal: controller.signal });
      if (isStale()) return;
      if (parsed.layers.length === 0) {
        setCapabilities(null);
        setRetrieveError(t("addData.wmts.noLayersFound"));
        return;
      }
      setCapabilities(parsed);
      selectLayerOption(parsed, parsed.layers[0].identifier);
    } catch (error) {
      if (isStale()) return;
      setCapabilities(null);
      setRetrieveError(serviceRequestErrorMessage(error, t, t("addData.wmts.retrieveError")));
    } finally {
      if (token === retrieveTokenRef.current) setIsRetrieving(false);
    }
  };

  const handleSwitchMapCrs = (crsCode: string) => {
    if (compatibility?.reason === "switch-arcgis-crs") {
      const match = /^EPSG:(\d+)$/i.exec(crsCode);
      const wkid = match ? Number.parseInt(match[1], 10) : undefined;
      setPreferences({
        ...preferences,
        map: {
          ...preferences.map,
          arcgisWkid: wkid === 3857 ? undefined : wkid,
          ...(wkid && wkid !== 3857 ? { projection: "mercator" as const } : {}),
        },
      });
      return;
    }
    const targetCrs = crsCode === "EPSG:3857" ? null : crsCode;
    const patch = mapCrsPreferencePatch(targetCrs);
    setPreferences({
      ...preferences,
      map: { ...preferences.map, ...patch },
    });
  };

  const getFields = (): ServiceFields => ({
    url: wmtsUrl,
    tileSize: wmtsTileSize,
    ...(capabilitiesUrl.trim() ? { capabilitiesUrl: capabilitiesUrl.trim() } : {}),
  });

  const applyFields = (fields: ServiceFields) => {
    const cap = serviceFieldString(fields, "capabilitiesUrl");
    const tpl = serviceFieldString(fields, "url");
    setCapabilitiesUrl(cap);
    if (cap) {
      setCapabilities(null);
      setSelectedLayerId("");
      setSelectedTmsId("");
      setRetrieveError(null);
    }
    setWmtsUrl(tpl);
    setWmtsTileSize(serviceFieldString(fields, "tileSize", "256"));
  };

  const handleSubmit = source.runSubmit(() => {
    const name = source.layerName.trim() || selectedLayer?.title || t("addData.wmts.defaultName");
    if (resolvedConfig) {
      source.addAndClose(
        buildWmtsLayer({
          name,
          url: wmtsUrl,
          tileSize: wmtsTileSize,
          wmts: resolvedConfig,
        }),
      );
      return;
    }
    if (!wmtsUrl.trim()) {
      throw new Error(t("addData.wmts.errorUrl"));
    }
    source.addAndClose(buildWmtsLayer({ name, url: wmtsUrl, tileSize: wmtsTileSize }));
  });

  return (
    <AddDataSourceForm
      layerName={source.layerName}
      onLayerNameChange={source.setLayerName}
      beforeLayerId={source.beforeLayerId}
      onBeforeLayerIdChange={source.setBeforeLayerId}
      onSubmit={handleSubmit}
      error={source.error}
      submitDisabled={source.isSubmitting}
      useServiceIcon
    >
      <div className="space-y-3">
        <ServiceLibrarySection
          kind="wmts"
          layerName={source.layerName}
          getFields={getFields}
          onApply={(entry) => {
            source.setLayerName(entry.name);
            applyFields(entry.fields);
          }}
        />

        <div className="space-y-1.5">
          <Label htmlFor="wmts-capabilities-url">{t("addData.wmts.capabilitiesUrl")}</Label>
          <div className="flex gap-2">
            <Input
              id="wmts-capabilities-url"
              placeholder={t("addData.wmts.capabilitiesPlaceholder")}
              value={capabilitiesUrl}
              onChange={(event) => {
                setCapabilitiesUrl(event.target.value);
                setRetrieveError(null);
              }}
            />
            <Button
              type="button"
              variant="outline"
              disabled={isRetrieving || !capabilitiesUrl.trim()}
              onClick={() => void handleRetrieveCapabilities()}
            >
              {isRetrieving ? (
                <Loader2 className="me-1.5 h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="me-1.5 h-3.5 w-3.5" />
              )}
              {isRetrieving ? t("addData.wmts.retrieving") : t("addData.wmts.retrieveLayers")}
            </Button>
          </div>
          {retrieveError ? <p className="text-xs text-destructive">{retrieveError}</p> : null}
        </div>

        {capabilities && selectedLayer ? (
          <div className="space-y-3 rounded-md border bg-muted/20 p-3">
            <div className="space-y-1.5">
              <Label htmlFor="wmts-layer-select">{t("addData.wmts.layerLabel")}</Label>
              <Select
                id="wmts-layer-select"
                value={selectedLayerId}
                onChange={(event) => selectLayerOption(capabilities, event.target.value)}
              >
                {capabilities.layers.map((layer) => (
                  <option key={layer.identifier} value={layer.identifier}>
                    {layer.title && layer.title !== layer.identifier
                      ? `${layer.title} (${layer.identifier})`
                      : layer.identifier}
                  </option>
                ))}
              </Select>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              {selectedLayer.styles.length > 0 ? (
                <div className="space-y-1.5">
                  <Label htmlFor="wmts-style-select">{t("addData.wmts.styleLabel")}</Label>
                  <Select
                    id="wmts-style-select"
                    value={selectedStyleId}
                    onChange={(event) => setSelectedStyleId(event.target.value)}
                  >
                    {selectedLayer.styles.map((style) => (
                      <option key={style.identifier} value={style.identifier}>
                        {style.title || style.identifier}
                      </option>
                    ))}
                  </Select>
                </div>
              ) : null}

              {selectedLayer.formats.length > 0 ? (
                <div className="space-y-1.5">
                  <Label htmlFor="wmts-format-select">{t("addData.wmts.formatLabel")}</Label>
                  <Select
                    id="wmts-format-select"
                    value={selectedFormat}
                    onChange={(event) => setSelectedFormat(event.target.value)}
                  >
                    {selectedLayer.formats.map((fmt) => (
                      <option key={fmt} value={fmt}>
                        {fmt}
                      </option>
                    ))}
                  </Select>
                </div>
              ) : null}
            </div>

            {selectedLayer.dimensions.length > 0 ? (
              <div className="grid gap-3 sm:grid-cols-2">
                {selectedLayer.dimensions.map((dim) => (
                  <div key={dim.identifier} className="space-y-1.5">
                    <Label htmlFor={`wmts-dim-${dim.identifier}`}>
                      {dim.title || dim.identifier}
                    </Label>
                    {dim.values.length > 0 ? (
                      <Select
                        id={`wmts-dim-${dim.identifier}`}
                        value={selectedDimensions[dim.identifier] ?? dim.defaultValue ?? ""}
                        onChange={(event) =>
                          setSelectedDimensions((prev) => ({
                            ...prev,
                            [dim.identifier]: event.target.value,
                          }))
                        }
                      >
                        {dim.values.map((val) => (
                          <option key={val} value={val}>
                            {val}
                          </option>
                        ))}
                      </Select>
                    ) : (
                      <Input
                        id={`wmts-dim-${dim.identifier}`}
                        value={selectedDimensions[dim.identifier] ?? dim.defaultValue ?? ""}
                        onChange={(event) =>
                          setSelectedDimensions((prev) => ({
                            ...prev,
                            [dim.identifier]: event.target.value,
                          }))
                        }
                      />
                    )}
                  </div>
                ))}
              </div>
            ) : null}

            {linkedTmsList.length > 0 ? (
              <div className="space-y-1.5">
                <Label htmlFor="wmts-tms-select">{t("addData.wmts.tileMatrixSetLabel")}</Label>
                <Select
                  id="wmts-tms-select"
                  value={selectedTmsId}
                  onChange={(event) => setSelectedTmsId(event.target.value)}
                >
                  {linkedTmsList.map((tms) => {
                    const crsLabel = tms.epsgCode ?? tms.supportedCrs;
                    return (
                      <option key={tms.identifier} value={tms.identifier}>
                        {`${tms.identifier} (${crsLabel})`}
                      </option>
                    );
                  })}
                </Select>
                {resolvedConfig ? (
                  <p className="text-xs text-muted-foreground">
                    {t("addData.wmts.matrixSummary", {
                      levels: resolvedConfig.tileMatrices.length,
                      width: resolvedConfig.tileWidth,
                      height: resolvedConfig.tileHeight,
                      encoding: resolvedConfig.requestEncoding,
                    })}
                  </p>
                ) : null}
              </div>
            ) : null}

            {compatibility ? (
              <div
                role="status"
                className={`flex items-start gap-2 rounded-md border px-2.5 py-2 text-xs ${
                  compatibility.status === "supported"
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                    : compatibility.status === "needs-map-crs"
                      ? "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300"
                      : "border-destructive/40 bg-destructive/10 text-destructive"
                }`}
              >
                {compatibility.status === "supported" ? (
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                ) : (
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                )}
                <div className="min-w-0 flex-1 space-y-1.5">
                  <p>
                    {compatibility.reason === "compatible"
                      ? t("addData.wmts.compatibleNote", {
                          crs: compatibility.epsgCode ?? selectedTms?.supportedCrs ?? "",
                        })
                      : compatibility.reason === "switch-maplibre-crs"
                        ? t("addData.wmts.switchMapCrsWarning", {
                            crs: compatibility.requiredCrs ?? "",
                          })
                        : compatibility.reason === "switch-arcgis-crs"
                          ? t("addData.wmts.switchArcgisCrsWarning", {
                              crs: compatibility.requiredCrs ?? "",
                            })
                          : compatibility.reason === "cesium-projected-unsupported"
                            ? t("addData.wmts.cesiumUnsupportedWarning", {
                                crs: compatibility.epsgCode ?? "",
                              })
                            : compatibility.reason === "mapbox-custom-tms-unsupported"
                              ? t("addData.wmts.mapboxUnsupportedWarning")
                              : t("addData.wmts.unknownCrsWarning")}
                  </p>
                  {compatibility.status === "needs-map-crs" && compatibility.requiredCrs ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 px-2 text-xs"
                      onClick={() => handleSwitchMapCrs(compatibility.requiredCrs!)}
                    >
                      {t("addData.wmts.switchMapCrsButton", { crs: compatibility.requiredCrs })}
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="grid gap-3 sm:grid-cols-[1fr_7rem]">
          <div className="space-y-1.5">
            <Label htmlFor="wmts-url">{t("addData.common.tileUrlTemplate")}</Label>
            <Input
              id="wmts-url"
              placeholder={t("addData.wmts.urlPlaceholder")}
              value={wmtsUrl}
              onChange={(event) => {
                setWmtsUrl(event.target.value);
                if (capabilities) setCapabilities(null);
              }}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="wmts-tile-size">{t("addData.common.tileSize")}</Label>
            <Input
              id="wmts-tile-size"
              inputMode="numeric"
              value={wmtsTileSize}
              onChange={(event) => setWmtsTileSize(event.target.value)}
            />
          </div>
        </div>
        <SampleDataSelect
          samples={[
            { label: t("addData.wmts.sampleLabel"), value: { url: DEFAULT_WMTS_URL } },
            {
              label: t("addData.wmts.sampleSwisstopo3857"),
              value: { capabilitiesUrl: SWISSTOPO_WMTS_3857_CAPABILITIES_URL, url: "" },
            },
            {
              label: t("addData.wmts.sampleSwisstopo2056"),
              value: { capabilitiesUrl: SWISSTOPO_WMTS_2056_CAPABILITIES_URL, url: "" },
            },
          ]}
          onSelect={applyFields}
        />
      </div>
    </AddDataSourceForm>
  );
}
