import {
  buildWmtsLayerConfig,
  evaluateWmtsEngineCompatibility,
  getMapCrsPreset,
  mapCrsPreferencePatch,
  normalizeArcgisWkid,
  normalizeMapCrs,
  standardWebMercatorTileUrl,
  useAppStore,
  type WmtsCapabilities,
  type WmtsLayerConfig,
} from "@geolibre/core";
import { resolveMapCrs } from "@geolibre/map";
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
  const [retrievedCapabilitiesUrl, setRetrievedCapabilitiesUrl] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<WmtsCapabilities | null>(null);
  const [selectedLayerId, setSelectedLayerId] = useState("");
  const [selectedStyleId, setSelectedStyleId] = useState("");
  const [selectedFormat, setSelectedFormat] = useState("");
  const [selectedTmsId, setSelectedTmsId] = useState("");
  const [selectedDimensions, setSelectedDimensions] = useState<Record<string, string>>({});
  const [isRetrieving, setIsRetrieving] = useState(false);
  const [retrieveError, setRetrieveError] = useState<string | null>(null);
  const [crsSwitchError, setCrsSwitchError] = useState<string | null>(null);

  const [manualWmtsUrl, setManualWmtsUrl] = useState(
    initialLooksLikeCapabilities ? "" : initialUrl,
  );
  const [wmtsTileSize, setWmtsTileSize] = useState("256");

  const retrieveTokenRef = useRef(0);
  const retrieveAbortRef = useRef<AbortController | null>(null);
  const autoFilledLayerNameRef = useRef<string | null>(null);
  const layerNameRef = useRef(source.layerName);
  layerNameRef.current = source.layerName;

  const cancelInFlightRetrieval = () => {
    retrieveTokenRef.current += 1;
    retrieveAbortRef.current?.abort();
    retrieveAbortRef.current = null;
    setIsRetrieving(false);
  };

  useEffect(() => () => cancelInFlightRetrieval(), []);

  const normalizedMapCrs = normalizeMapCrs(preferences.map.mapCrs);
  const activeMapCrs = normalizedMapCrs
    ? (getMapCrsPreset(normalizedMapCrs)?.code ?? normalizedMapCrs)
    : null;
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

  const selectedLink = useMemo(
    () =>
      selectedLayer?.tileMatrixSetLinks.find((link) => link.tileMatrixSet === selectedTmsId) ??
      null,
    [selectedLayer, selectedTmsId],
  );

  const resolvedConfigResult = useMemo<{
    config: WmtsLayerConfig | null;
    error: string | null;
  }>(() => {
    if (!capabilities || !selectedLayer) return { config: null, error: null };
    if (!selectedTms) {
      return { config: null, error: t("addData.wmts.retrieveError") };
    }
    try {
      const config = buildWmtsLayerConfig(capabilities, {
        layerId: selectedLayer.identifier,
        styleId: selectedStyleId || undefined,
        format: selectedFormat || undefined,
        tileMatrixSetId: selectedTms.identifier,
        dimensions: selectedDimensions,
        capabilitiesUrl: retrievedCapabilitiesUrl ?? undefined,
      });
      return { config, error: null };
    } catch (error) {
      return {
        config: null,
        error: error instanceof Error ? error.message : t("addData.wmts.retrieveError"),
      };
    }
  }, [
    capabilities,
    selectedLayer,
    selectedTms,
    selectedStyleId,
    selectedFormat,
    selectedDimensions,
    retrievedCapabilitiesUrl,
    t,
  ]);

  const resolvedConfig = resolvedConfigResult.config;
  const resolvedConfigError = resolvedConfigResult.error;
  const displayedWmtsUrl = resolvedConfig
    ? (standardWebMercatorTileUrl(resolvedConfig) ?? resolvedConfig.tileUrlTemplate)
    : manualWmtsUrl;
  const displayedTileSize = resolvedConfig ? String(resolvedConfig.tileWidth || 256) : wmtsTileSize;

  const compatibility = useMemo(() => {
    if (!selectedTms) return null;
    return evaluateWmtsEngineCompatibility(selectedTms, {
      engine: primaryRenderer,
      mapCrs: activeMapCrs,
      arcgisWkid: activeArcgisWkid,
      hasLimits: Boolean(selectedLink?.limits && selectedLink.limits.length > 0),
    });
  }, [selectedTms, primaryRenderer, activeMapCrs, activeArcgisWkid, selectedLink]);

  const selectLayerOption = (caps: WmtsCapabilities, layerId: string) => {
    setSelectedLayerId(layerId);
    const layer = caps.layers.find((entry) => entry.identifier === layerId);
    if (!layer) return;
    setSelectedStyleId(defaultStyleForLayer(layer.styles));
    setSelectedFormat(defaultFormatForLayer(layer.formats));
    setSelectedDimensions(defaultDimensionsForLayer(layer.dimensions));
    const availableLinks = layer.tileMatrixSetLinks
      .map((link) => ({ link, tms: caps.tileMatrixSets[link.tileMatrixSet] }))
      .filter(
        (
          entry,
        ): entry is {
          link: (typeof layer.tileMatrixSetLinks)[number];
          tms: NonNullable<(typeof caps.tileMatrixSets)[string]>;
        } => Boolean(entry.tms),
      );
    // Prefer a TileMatrixSet compatible with the active engine & map CRS.
    const best =
      availableLinks.find(
        ({ link, tms }) =>
          evaluateWmtsEngineCompatibility(tms, {
            engine: primaryRenderer,
            mapCrs: activeMapCrs,
            arcgisWkid: activeArcgisWkid,
            hasLimits: Boolean(link.limits && link.limits.length > 0),
          }).status === "supported",
      ) ?? availableLinks[0];
    setSelectedTmsId(best?.tms.identifier ?? "");
    const nextTitle = layer.title || layer.identifier;
    const currentName = layerNameRef.current;
    if (
      !currentName.trim() ||
      currentName === t("addData.wmts.defaultName") ||
      currentName === autoFilledLayerNameRef.current
    ) {
      source.setLayerName(nextTitle);
      autoFilledLayerNameRef.current = nextTitle;
    }
  };

  const clearDiscoveredState = () => {
    setCapabilities(null);
    setRetrievedCapabilitiesUrl(null);
    setSelectedLayerId("");
    setSelectedTmsId("");
    setRetrieveError(null);
    setCrsSwitchError(null);
  };

  const retrieveCapabilitiesFrom = async (endpointRaw: string) => {
    const endpoint = endpointRaw.trim();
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
    setCrsSwitchError(null);
    try {
      const parsed = await fetchWmtsCapabilities(endpoint, { signal: controller.signal });
      if (isStale()) return;
      if (parsed.layers.length === 0) {
        clearDiscoveredState();
        setRetrieveError(t("addData.wmts.noLayersFound"));
        return;
      }
      setCapabilities(parsed);
      setRetrievedCapabilitiesUrl(endpoint);
      selectLayerOption(parsed, parsed.layers[0].identifier);
    } catch (error) {
      if (isStale()) return;
      clearDiscoveredState();
      setRetrieveError(serviceRequestErrorMessage(error, t, t("addData.wmts.retrieveError")));
    } finally {
      if (token === retrieveTokenRef.current) setIsRetrieving(false);
    }
  };

  const handleRetrieveCapabilities = () => retrieveCapabilitiesFrom(capabilitiesUrl);

  const handleSwitchMapCrs = async (crsCode: string) => {
    setCrsSwitchError(null);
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
    if (targetCrs !== null) {
      const resolved = await resolveMapCrs(targetCrs);
      if (!resolved) {
        setCrsSwitchError(t("addData.wmts.unknownCrsWarning"));
        return;
      }
    }
    const patch = mapCrsPreferencePatch(targetCrs);
    setPreferences({
      ...preferences,
      map: { ...preferences.map, ...patch },
    });
  };

  const getFields = (): ServiceFields => ({
    url: displayedWmtsUrl,
    tileSize: displayedTileSize,
    ...(capabilitiesUrl.trim() ? { capabilitiesUrl: capabilitiesUrl.trim() } : {}),
  });

  const applyFields = (fields: ServiceFields) => {
    cancelInFlightRetrieval();
    clearDiscoveredState();
    const cap = serviceFieldString(fields, "capabilitiesUrl");
    const tpl = serviceFieldString(fields, "url");
    setCapabilitiesUrl(cap);
    // Avoid placing an unexpanded `{TileMatrix}` template into the manual XYZ
    // field when a saved/sample entry points to a GetCapabilities document;
    // trigger discovery so the full TileMatrixSet config is populated instead.
    const hasWmtsTokens = /\{Tile(?:Matrix|Row|Col)\}/i.test(tpl);
    setManualWmtsUrl(cap && hasWmtsTokens ? "" : tpl);
    setWmtsTileSize(serviceFieldString(fields, "tileSize", "256"));
    if (cap) {
      void retrieveCapabilitiesFrom(cap);
    }
  };

  const handleSubmit = source.runSubmit(() => {
    const name = source.layerName.trim() || selectedLayer?.title || t("addData.wmts.defaultName");
    if (capabilities) {
      if (!resolvedConfig) {
        throw new Error(resolvedConfigError ?? t("addData.wmts.retrieveError"));
      }
      source.addAndClose(
        buildWmtsLayer({
          name,
          url: displayedWmtsUrl,
          tileSize: displayedTileSize,
          wmts: resolvedConfig,
        }),
      );
      return;
    }
    if (!manualWmtsUrl.trim() || /\{Tile(?:Matrix|Row|Col)\}/i.test(manualWmtsUrl)) {
      throw new Error(t("addData.wmts.errorUrl"));
    }
    source.addAndClose(buildWmtsLayer({ name, url: manualWmtsUrl, tileSize: wmtsTileSize }));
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
                cancelInFlightRetrieval();
                setCapabilitiesUrl(event.target.value);
                clearDiscoveredState();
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
                      onClick={() => void handleSwitchMapCrs(compatibility.requiredCrs!)}
                    >
                      {t("addData.wmts.switchMapCrsButton", { crs: compatibility.requiredCrs })}
                    </Button>
                  ) : null}
                  {crsSwitchError ? <p className="text-destructive">{crsSwitchError}</p> : null}
                </div>
              </div>
            ) : null}
            {resolvedConfigError ? (
              <p className="text-xs text-destructive">{resolvedConfigError}</p>
            ) : null}
          </div>
        ) : null}

        <div className="grid gap-3 sm:grid-cols-[1fr_7rem]">
          <div className="space-y-1.5">
            <Label htmlFor="wmts-url">{t("addData.common.tileUrlTemplate")}</Label>
            <Input
              id="wmts-url"
              placeholder={t("addData.wmts.urlPlaceholder")}
              value={displayedWmtsUrl}
              onChange={(event) => {
                cancelInFlightRetrieval();
                clearDiscoveredState();
                setManualWmtsUrl(event.target.value);
              }}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="wmts-tile-size">{t("addData.common.tileSize")}</Label>
            <Input
              id="wmts-tile-size"
              inputMode="numeric"
              readOnly={Boolean(resolvedConfig)}
              value={displayedTileSize}
              onChange={(event) => {
                if (!resolvedConfig) setWmtsTileSize(event.target.value);
              }}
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
