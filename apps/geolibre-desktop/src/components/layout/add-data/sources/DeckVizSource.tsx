import { getActiveMapCrsInfo, MAP_CRS_CHANGE_EVENT, shouldZoomToNewLayers } from "@geolibre/core";
import { createDeckVizStoreLayer } from "@geolibre/plugins/deckgl-viz/store-layer";
import {
  DECK_VIZ_CATEGORY_LABELS,
  DEFAULT_DECK_VIZ_SCENEGRAPH,
  DEFAULT_DECK_VIZ_STYLE,
  getDeckVizLayerDef,
  listDeckVizLayerDefs,
} from "@geolibre/plugins/deckgl-viz/registry";
import {
  ensureMercatorProjection,
  isCustomMapLibreProjection,
} from "@geolibre/plugins/map-projection-utils";
import {
  type DeckVizCategory,
  type DeckVizFieldMapping,
  type DeckVizScenegraphConfig,
  type DeckVizStyle,
} from "@geolibre/plugins";
import type { MapboxEngine } from "@geolibre/map";
import { Button, ColorField, Input, Label, Select } from "@geolibre/ui";
import { Columns3, FileUp, Globe2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  autoDetectFieldMapping,
  computeDeckVizBounds,
  type DeckVizParsedInput,
  detectAndParseDeckVizInput,
} from "../../../../lib/deck-viz-input";
import {
  deckVizCategoryLabel,
  deckVizKindDescription,
  deckVizKindLabel,
  deckVizRoleLabel,
} from "../../../../lib/deck-viz-i18n";
import { SHANGHAI_MODEL_SAMPLE, modelSampleBounds } from "../../../../lib/model-samples";
import { MAX_LOCAL_GLTF_BYTES, embedLocalGltf } from "../../../../lib/local-gltf";
import { openLocalDataFileWithFallback } from "../../../../lib/tauri-io";
import { DECK_VIZ_SIZE_WARN_BYTES } from "../constants";
import { errorMessage, geoJsonToPointRows } from "../helpers";
import { AddDataSourceForm, useAddDataSource } from "../shared";

const airplaneSample = getDeckVizLayerDef("scenegraph")!.example;
const MODEL_SAMPLES = [
  {
    id: "airplane",
    labelKey: "addData.deckViz.sampleAirplane" as const,
    location: airplaneSample.scenegraphLocation!,
    scenegraph: airplaneSample.scenegraph!,
  },
  SHANGHAI_MODEL_SAMPLE,
];

interface DeckVizSourceProps {
  /**
   * Deck.gl layer kind to pre-select (e.g. a "3D model" menu entry opens the
   * dialog on the scenegraph layer type).
   */
  initialDeckVizKind?: string;
}

/** Add a deck.gl layer from tabular data, a model sample, or an embedded local model. */
export function DeckVizSource({ initialDeckVizKind }: DeckVizSourceProps) {
  const { t } = useTranslation();
  const startKind = initialDeckVizKind || "scatterplot";
  const startExample = getDeckVizLayerDef(startKind)?.example;
  const startSg = startExample?.scenegraph;
  const [startLng, startLat] = startExample?.scenegraphLocation ?? ["", ""];

  const startDef = getDeckVizLayerDef(startKind);
  const source = useAddDataSource(
    startDef ? deckVizKindLabel(t, startDef) : t("addData.deckViz.defaultName"),
  );

  const [deckVizKind, setDeckVizKind] = useState(startKind);
  const [deckVizMode, setDeckVizMode] = useState<"url" | "file">("url");
  const [deckVizUrl, setDeckVizUrl] = useState("");
  const [deckVizSourcePath, setDeckVizSourcePath] = useState("");
  const [deckVizParsed, setDeckVizParsed] = useState<DeckVizParsedInput | null>(null);
  const [deckVizMapping, setDeckVizMapping] = useState<DeckVizFieldMapping>({});
  const [deckVizStyle, setDeckVizStyle] = useState<DeckVizStyle>({
    ...DEFAULT_DECK_VIZ_STYLE,
  });
  const [deckVizStatus, setDeckVizStatus] = useState<string | null>(null);
  const [isLoadingDeckViz, setIsLoadingDeckViz] = useState(false);
  const [closeAfterDeckVizAdd, setCloseAfterDeckVizAdd] = useState(true);
  // Scenegraph (glTF 3D model) layer-specific inputs.
  const [deckVizModelUrl, setDeckVizModelUrl] = useState(startSg?.modelUrl ?? "");
  const [modelFileName, setModelFileName] = useState("");
  const [isLoadingModel, setIsLoadingModel] = useState(false);
  // Identifies the current local-model read so a slow one cannot apply its
  // model (or its error) to a form the user has since changed.
  const modelLoadToken = useRef(0);
  const [deckVizModelMode, setDeckVizModelMode] = useState<"single" | "data">("single");
  const [deckVizModelScale, setDeckVizModelScale] = useState(
    String(startSg?.sizeScale ?? DEFAULT_DECK_VIZ_SCENEGRAPH.sizeScale),
  );
  const [deckVizModelBearing, setDeckVizModelBearing] = useState(String(startSg?.bearing ?? 0));
  const [deckVizModelAltitude, setDeckVizModelAltitude] = useState(String(startSg?.altitude ?? 0));
  const [deckVizModelLng, setDeckVizModelLng] = useState(String(startLng));
  const [deckVizModelLat, setDeckVizModelLat] = useState(String(startLat));

  const [customMapCrsActive, setCustomMapCrsActive] = useState(() => {
    const mapLibreMap = source.shell.mapControllerRef.current?.getMap();
    return Boolean(getActiveMapCrsInfo(mapLibreMap)) || isCustomMapLibreProjection(mapLibreMap);
  });

  // The deck.gl overlay only aligns in a Mercator viewport, so switch away from
  // globe when the Deck.gl Layer dialog opens. `getMap` is MapLibre-only; the
  // Mapbox engine exposes its map through `getMapboxMap` instead. When a custom
  // MapLibre CRS (e.g. EPSG:2056) is active, preserve it and disable Add until
  // the user returns to default Mercator.
  useEffect(() => {
    let styleLoadMap: ReturnType<
      NonNullable<typeof source.shell.mapControllerRef.current>["getMap"]
    > = null;

    const applyCrsState = (isCustom: boolean) => {
      const engine = source.shell.mapControllerRef.current;
      const mapLibreMap = engine?.getMap();
      setCustomMapCrsActive(isCustom);
      if (isCustom) return;
      ensureMercatorProjection(
        mapLibreMap ??
          // eslint-disable-next-line local/no-renderer-kind-checks -- reaches the Mapbox engine's own map handle
          (engine?.kind === "mapbox" ? (engine as MapboxEngine).getMapboxMap() : null),
      );
    };

    const syncFromLiveProjection = () => {
      const mapLibreMap = source.shell.mapControllerRef.current?.getMap();
      applyCrsState(
        Boolean(getActiveMapCrsInfo(mapLibreMap)) || isCustomMapLibreProjection(mapLibreMap),
      );
    };

    const bindStyleLoadListener = () => {
      const mapLibreMap = source.shell.mapControllerRef.current?.getMap() ?? null;
      if (styleLoadMap === mapLibreMap) return;
      styleLoadMap?.off("style.load", syncFromLiveProjection);
      styleLoadMap = mapLibreMap;
      styleLoadMap?.on("style.load", syncFromLiveProjection);
    };

    const handleMapCrsChange = () => {
      bindStyleLoadListener();
      const mapLibreMap = source.shell.mapControllerRef.current?.getMap();
      // `MAP_CRS_CHANGE_EVENT` fires before the replacement style finishes
      // loading, so read the committed CRS immediately; the `style.load`
      // listener re-syncs once the replacement style is ready.
      applyCrsState(Boolean(getActiveMapCrsInfo(mapLibreMap)));
    };

    // Subscribe to `style.load` on mount as well so opening the dialog while a
    // previous CRS-to-default style swap is still loading re-enables Add once
    // Mercator finishes loading.
    bindStyleLoadListener();
    syncFromLiveProjection();
    if (typeof window !== "undefined") {
      window.addEventListener(MAP_CRS_CHANGE_EVENT, handleMapCrsChange);
    }
    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener(MAP_CRS_CHANGE_EVENT, handleMapCrsChange);
      }
      styleLoadMap?.off("style.load", syncFromLiveProjection);
      styleLoadMap = null;
    };
    // `mapControllerRef` is a stable ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const deckVizDef = getDeckVizLayerDef(deckVizKind);
  const isScenegraphKind = deckVizKind === "scenegraph";
  // Single-location scenegraph mode types a coordinate instead of loading a
  // point file, so the data-loader UI is hidden then.
  const showDeckVizDataLoader = !(isScenegraphKind && deckVizModelMode === "single");

  const handleDeckVizKindChange = (nextKind: string) => {
    // Reading a model file is asynchronous and the layer-type select stays
    // enabled meanwhile, so retire any pending read: its result belongs to the
    // form the user just left. Drop the loading flag with it, or the new form
    // stays unsubmittable until a read the user abandoned settles.
    modelLoadToken.current += 1;
    setIsLoadingModel(false);
    setDeckVizKind(nextKind);
    setModelFileName("");
    setDeckVizParsed(null);
    setDeckVizMapping({});
    setDeckVizStatus(null);
    source.setError(null);
    setDeckVizStyle({ ...DEFAULT_DECK_VIZ_STYLE });
    const nextDef = getDeckVizLayerDef(nextKind);
    source.setLayerName(nextDef ? deckVizKindLabel(t, nextDef) : t("addData.deckViz.defaultName"));
    // Pre-fill the scenegraph model URL and transform from the bundled example
    // so the user can place a model immediately (and tweak from there).
    const exampleSg = nextDef?.example.scenegraph;
    if (nextKind === "scenegraph" && exampleSg) {
      setDeckVizModelUrl(exampleSg.modelUrl);
      setDeckVizModelScale(String(exampleSg.sizeScale));
      setDeckVizModelBearing(String(exampleSg.bearing));
      setDeckVizModelAltitude(String(exampleSg.altitude));
      // Reset placement back to single-location: the data-mode parse was
      // cleared above, so leaving mode on "data" would strand the submit
      // button disabled with no point file loaded.
      setDeckVizModelMode("single");
      const [lng, lat] = nextDef?.example.scenegraphLocation ?? ["", ""];
      setDeckVizModelLng(String(lng));
      setDeckVizModelLat(String(lat));
    }
  };

  const handleModelSample = (id: string) => {
    const sample = MODEL_SAMPLES.find((item) => item.id === id);
    if (!sample) {
      // "Custom model" drops the whole placement the previous sample filled
      // in, not just its URL: its coordinates and transform describe that
      // model, not whatever the user is about to supply. Scale goes back to
      // the neutral default rather than the example's magnification.
      const [lng, lat] = deckVizDef?.example.scenegraphLocation ?? ["", ""];
      setDeckVizModelUrl("");
      setModelFileName("");
      setDeckVizModelLng(String(lng));
      setDeckVizModelLat(String(lat));
      setDeckVizModelScale(String(DEFAULT_DECK_VIZ_SCENEGRAPH.sizeScale));
      setDeckVizModelBearing("0");
      setDeckVizModelAltitude("0");
      return;
    }
    setDeckVizModelUrl(sample.scenegraph.modelUrl);
    setModelFileName("");
    setDeckVizModelLng(String(sample.location[0]));
    setDeckVizModelLat(String(sample.location[1]));
    setDeckVizModelScale(String(sample.scenegraph.sizeScale));
    setDeckVizModelBearing(String(sample.scenegraph.bearing));
    setDeckVizModelAltitude(String(sample.scenegraph.altitude));
    setDeckVizModelMode("single");
    setDeckVizParsed(null);
    setDeckVizMapping({});
    setDeckVizStatus(null);
    source.setError(null);
    source.setLayerName(t(sample.labelKey));
  };

  const handleLocalModel = async () => {
    const token = (modelLoadToken.current += 1);
    setIsLoadingModel(true);
    source.setError(null);
    try {
      const selected = await openLocalDataFileWithFallback({
        filters: [{ name: "glTF / GLB", extensions: ["glb", "gltf"] }],
        accept: ".glb,.gltf",
        readBinary: true,
      });
      if (!selected?.data) return;
      const url = await embedLocalGltf(selected.data);
      if (modelLoadToken.current !== token) return;
      const example = deckVizDef?.example.scenegraph;
      if (example && deckVizModelUrl === example.modelUrl) {
        // Loading is asynchronous; keep scale edits made while reading the file.
        setDeckVizModelScale((current) =>
          Number(current) === example.sizeScale
            ? String(DEFAULT_DECK_VIZ_SCENEGRAPH.sizeScale)
            : current,
        );
      }
      setDeckVizModelUrl(url);
      setModelFileName(selected.path.split(/[/\\]/).pop() || selected.path);
    } catch (error) {
      if (modelLoadToken.current !== token) return;
      const reason = error instanceof Error ? error.message : "";
      source.setError(
        reason === "modelTooLarge"
          ? t("addData.deckViz.modelTooLarge", {
              limit: Math.round(MAX_LOCAL_GLTF_BYTES / (1024 * 1024)),
            })
          : t(
              reason === "externalResources"
                ? "addData.deckViz.modelExternalResources"
                : "addData.deckViz.modelFileError",
            ),
      );
    } finally {
      // A retired read must not clear the flag for the one that replaced it.
      if (modelLoadToken.current === token) setIsLoadingModel(false);
    }
  };

  // Builds the scenegraph config from the dialog inputs, falling back to the
  // defaults for any field the user left blank/invalid.
  const buildScenegraphConfig = (): DeckVizScenegraphConfig => {
    const numOr = (value: string, fallback: number): number => {
      // Number("") is 0 (and finite), so treat a blank field as unset and use
      // the fallback rather than silently zeroing scale/bearing/altitude.
      if (value.trim() === "") return fallback;
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : fallback;
    };
    return {
      modelUrl: deckVizModelUrl.trim(),
      sizeScale: numOr(deckVizModelScale, DEFAULT_DECK_VIZ_SCENEGRAPH.sizeScale),
      // Persisted explicitly so a meter-scale model keeps its geographic size
      // at every zoom, without changing how projects saved before this field
      // existed (they keep the 1 px default floor) render.
      sizeMinPixels: 0,
      bearing: numOr(deckVizModelBearing, 0),
      altitude: numOr(deckVizModelAltitude, 0),
    };
  };

  const readDeckVizSource = async (): Promise<{
    sourcePath: string;
    text: string;
  }> => {
    let result: { sourcePath: string; text: string };
    if (deckVizMode === "file") {
      const selected = await openLocalDataFileWithFallback({
        filters: [
          {
            name: "Data",
            extensions: ["csv", "tsv", "txt", "json", "geojson"],
          },
        ],
        accept: ".csv,.tsv,.txt,.json,.geojson",
        readText: true,
      });
      if (!selected?.text) {
        throw new Error(t("addData.deckViz.errorChooseFile"));
      }
      result = { sourcePath: selected.path, text: selected.text };
    } else {
      const sourcePath = deckVizUrl.trim();
      if (!sourcePath) throw new Error(t("addData.deckViz.errorUrl"));
      const response = await fetch(sourcePath);
      if (!response.ok) {
        throw new Error(t("addData.common.requestFailed", { status: response.status }));
      }
      result = { sourcePath, text: await response.text() };
    }
    if (result.text.length > DECK_VIZ_SIZE_WARN_BYTES) {
      console.warn(
        "[GeoLibre] deck-viz: large payload stored inline in the project",
        result.text.length,
        "bytes",
      );
    }
    return result;
  };

  // Validates format/role completeness, then writes the deck-viz store layer
  // and fits the map.
  const finalizeDeckVizLayer = (params: {
    parsed: DeckVizParsedInput;
    mapping: DeckVizFieldMapping;
    style: DeckVizStyle;
    sourcePath: string;
    scenegraph?: DeckVizScenegraphConfig;
    bounds?: [number, number, number, number];
  }) => {
    const def = getDeckVizLayerDef(deckVizKind);
    if (!def) throw new Error(t("addData.deckViz.errorUnknownType"));
    // The model URL is already enforced by the submit handler and the disabled
    // state of the Add button, and the example path always supplies one, so no
    // redundant guard is needed here.
    const { style, sourcePath, scenegraph } = params;
    let { parsed, mapping } = params;

    // The 3D-model layer renders from row data; a dropped GeoJSON point
    // collection is converted to rows so GeoJSON point files work alongside
    // CSV/JSON (the shared file picker offers .geojson).
    if (def.kind === "scenegraph" && parsed.format === "geojson") {
      const rows = geoJsonToPointRows(parsed.geojson);
      if (rows.length === 0) {
        throw new Error(t("toolbar.error.scenegraphNoPointFeatures"));
      }
      parsed = {
        format: "csv-rows",
        columns: Object.keys(rows[0]).map((key) => ({ value: key, label: key })),
        rows,
        rowCount: rows.length,
      };
      // lon/lat come from geometry; keep any property-mapped roles intact.
      mapping = { ...mapping, lng: "lng", lat: "lat" };
    }

    if (def.format === "geojson" && parsed.format !== "geojson") {
      throw new Error(t("addData.deckViz.needsGeojson", { label: deckVizKindLabel(t, def) }));
    }
    if (def.format !== "geojson" && parsed.format === "geojson") {
      throw new Error(t("addData.deckViz.needsTabular", { label: deckVizKindLabel(t, def) }));
    }
    const missing = def.roles.filter(
      (role) => role.required && (mapping[role.key] === undefined || mapping[role.key] === ""),
    );
    if (missing.length > 0) {
      throw new Error(
        t("addData.deckViz.mapRequiredFields", {
          count: missing.length,
          fields: missing.map((role) => deckVizRoleLabel(t, role)).join(", "),
        }),
      );
    }

    const bounds =
      params.bounds ??
      (parsed.format === "geojson"
        ? undefined
        : (computeDeckVizBounds(parsed.rows ?? [], mapping) ?? undefined));
    const layer = createDeckVizStoreLayer({
      name: source.layerName.trim() || deckVizKindLabel(t, def),
      config: {
        layerKind: def.kind,
        format: parsed.format,
        fieldMapping: mapping,
        style,
        ...(scenegraph ? { scenegraph } : {}),
      },
      rows: parsed.format === "geojson" ? undefined : parsed.rows,
      geojson: parsed.geojson,
      sourcePath,
      bounds,
    });
    source.shell.addLayer(layer, source.beforeLayer);
    // GeoJSON fits from its geometry; row-based layers fit from the stored
    // bounds (also used by the layer panel's "Zoom to layer").
    if (shouldZoomToNewLayers()) {
      if (def.format === "geojson") {
        source.shell.mapControllerRef.current?.fitLayer(layer);
      } else if (bounds) {
        source.shell.mapControllerRef.current?.fitBounds(bounds);
      }
    }
    if (closeAfterDeckVizAdd) {
      source.shell.closeDialog();
    }
  };

  const handleUseDeckVizExample = () => {
    const def = getDeckVizLayerDef(deckVizKind);
    if (!def) return;
    source.setError(null);
    setDeckVizStatus(null);
    setDeckVizMode("url");
    setDeckVizUrl(def.example.url);
    setDeckVizSourcePath("");
    setDeckVizParsed(null);
    setDeckVizMapping({});
  };

  const handleRetrieveDeckVizColumns = async () => {
    const def = getDeckVizLayerDef(deckVizKind);
    if (!def) return;
    source.setError(null);
    setDeckVizStatus(null);
    setIsLoadingDeckViz(true);
    try {
      const { sourcePath, text } = await readDeckVizSource();
      const parsed = detectAndParseDeckVizInput(text);
      if (def.format === "geojson" && parsed.format !== "geojson") {
        throw new Error(t("addData.deckViz.needsGeojson", { label: deckVizKindLabel(t, def) }));
      }
      if (def.format !== "geojson" && parsed.format === "geojson") {
        throw new Error(t("addData.deckViz.needsTabular", { label: deckVizKindLabel(t, def) }));
      }
      setDeckVizParsed(parsed);
      setDeckVizSourcePath(sourcePath);
      setDeckVizMapping(autoDetectFieldMapping(def.roles, parsed.columns));
      setDeckVizStatus(
        parsed.format === "geojson"
          ? t("addData.deckViz.loadedFeatures", { count: parsed.rowCount })
          : // `loadedTabular` interpolates {{rows}} and {{columns}} as already-
            // pluralized fragments ("3 rows", "2 columns") from loadedRows/
            // loadedColumns. Composing this way keeps each count on its own
            // i18next plural rules (correct for languages with >2 plural forms),
            // while loadedTabular still owns the "Loaded …", the separator, and
            // the trailing period so translators control order and punctuation.
            t("addData.deckViz.loadedTabular", {
              rows: t("addData.deckViz.loadedRows", { count: parsed.rowCount }),
              columns: t("addData.deckViz.loadedColumns", {
                count: parsed.columns.length,
              }),
            }),
      );
    } catch (err) {
      source.setError(errorMessage(err, t("addData.deckViz.errorLoad")));
      setDeckVizParsed(null);
    } finally {
      setIsLoadingDeckViz(false);
    }
  };

  const setDeckVizRole = (roleKey: string, value: string) => {
    setDeckVizMapping((current) => {
      const next = { ...current };
      if (value === "") {
        delete next[roleKey];
        return next;
      }
      // Numeric columns (JSON tuple arrays) are stored as indices.
      const numeric = Number(value);
      next[roleKey] =
        deckVizParsed?.format === "json-array" && Number.isFinite(numeric) ? numeric : value;
      return next;
    });
  };

  const handleSubmit = source.runSubmit(() => {
    const mapLibreMap = source.shell.mapControllerRef.current?.getMap();
    if (Boolean(getActiveMapCrsInfo(mapLibreMap)) || isCustomMapLibreProjection(mapLibreMap)) {
      throw new Error(t("addData.deckViz.customCrsUnsupported"));
    }
    const isScenegraph = deckVizKind === "scenegraph";
    const scenegraph = isScenegraph ? buildScenegraphConfig() : undefined;
    if (isScenegraph && !scenegraph?.modelUrl) {
      throw new Error(t("toolbar.error.scenegraphModelUrlRequired"));
    }
    // Single-location mode synthesizes a one-row dataset from the typed
    // coordinate instead of loading a point file.
    if (isScenegraph && deckVizModelMode === "single") {
      // Number("") is 0, so treat a blank field as missing rather than the
      // valid coordinate 0.
      const parseCoord = (value: string): number =>
        value.trim() === "" ? Number.NaN : Number(value);
      const lng = parseCoord(deckVizModelLng);
      const lat = parseCoord(deckVizModelLat);
      if (!Number.isFinite(lng) || !Number.isFinite(lat)) {
        throw new Error(t("toolbar.error.scenegraphInvalidLngLat"));
      }
      if (lng < -180 || lng > 180 || lat < -90 || lat > 90) {
        throw new Error(t("toolbar.error.scenegraphOutOfRange"));
      }
      finalizeDeckVizLayer({
        parsed: {
          format: "csv-rows",
          columns: [
            { value: "lng", label: "lng" },
            { value: "lat", label: "lat" },
          ],
          rows: [{ lng, lat }],
          rowCount: 1,
        },
        mapping: { lng: "lng", lat: "lat" },
        style: deckVizStyle,
        bounds: scenegraph ? modelSampleBounds(scenegraph, lng, lat) : undefined,
        sourcePath: modelFileName || scenegraph?.modelUrl || "",
        scenegraph,
      });
      return;
    }
    if (!deckVizParsed) {
      throw new Error(t("addData.deckViz.errorLoadFirst"));
    }
    finalizeDeckVizLayer({
      parsed: deckVizParsed,
      mapping: deckVizMapping,
      style: deckVizStyle,
      sourcePath: deckVizSourcePath,
      scenegraph,
    });
  });

  const submitDisabled =
    customMapCrsActive ||
    source.isSubmitting ||
    isLoadingDeckViz ||
    isLoadingModel ||
    (isScenegraphKind && !deckVizModelUrl.trim()) ||
    (!deckVizParsed && !(isScenegraphKind && deckVizModelMode === "single"));

  return (
    <AddDataSourceForm
      layerName={source.layerName}
      onLayerNameChange={source.setLayerName}
      beforeLayerId={source.beforeLayerId}
      onBeforeLayerIdChange={source.setBeforeLayerId}
      onSubmit={handleSubmit}
      error={customMapCrsActive ? t("addData.deckViz.customCrsUnsupported") : source.error}
      submitDisabled={submitDisabled}
    >
      <div className="space-y-3">
        <div className="space-y-1.5">
          <Label htmlFor="deckviz-kind">{t("addData.common.layerType")}</Label>
          <Select
            id="deckviz-kind"
            value={deckVizKind}
            disabled={isLoadingDeckViz}
            onChange={(event) => handleDeckVizKindChange(event.target.value)}
          >
            {(Object.keys(DECK_VIZ_CATEGORY_LABELS) as DeckVizCategory[]).map((category) => (
              <optgroup
                key={category}
                label={deckVizCategoryLabel(t, category, DECK_VIZ_CATEGORY_LABELS[category])}
              >
                {listDeckVizLayerDefs()
                  .filter((def) => def.category === category)
                  .map((def) => (
                    <option key={def.kind} value={def.kind}>
                      {deckVizKindLabel(t, def)}
                    </option>
                  ))}
              </optgroup>
            ))}
          </Select>
          {deckVizDef ? (
            <p className="text-xs text-muted-foreground">{deckVizKindDescription(t, deckVizDef)}</p>
          ) : null}
        </div>

        {isScenegraphKind ? (
          <div className="space-y-3 rounded-md border border-border p-3">
            <div className="space-y-1.5">
              <Label htmlFor="deckviz-model-sample">{t("addData.deckViz.sampleDataset")}</Label>
              <Select
                id="deckviz-model-sample"
                value={
                  MODEL_SAMPLES.find((sample) => sample.scenegraph.modelUrl === deckVizModelUrl)
                    ?.id ?? ""
                }
                disabled={isLoadingModel || source.isSubmitting}
                onChange={(event) => handleModelSample(event.target.value)}
              >
                <option value="">{t("addData.deckViz.sampleCustom")}</option>
                {MODEL_SAMPLES.map((sample) => (
                  <option key={sample.id} value={sample.id}>
                    {t(sample.labelKey)}
                  </option>
                ))}
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="deckviz-model-url">{t("toolbar.scenegraph.modelUrl")}</Label>
              <Input
                id="deckviz-model-url"
                placeholder={t("addData.deckViz.modelUrlPlaceholder")}
                value={modelFileName ? "" : deckVizModelUrl}
                disabled={isLoadingModel}
                onChange={(event) => {
                  const nextUrl = event.target.value;
                  const example = deckVizDef?.example.scenegraph;
                  // The airplane demo needs magnification. Do not carry its
                  // 3000x scale into a user-supplied meter-scale GLB. Preserve
                  // a scale the user has already edited deliberately.
                  if (
                    example &&
                    deckVizModelUrl.trim() === example.modelUrl &&
                    nextUrl.trim() !== example.modelUrl &&
                    Number(deckVizModelScale) === example.sizeScale
                  ) {
                    setDeckVizModelScale(String(DEFAULT_DECK_VIZ_SCENEGRAPH.sizeScale));
                  }
                  setDeckVizModelUrl(nextUrl);
                  setModelFileName("");
                }}
              />
              <Button
                type="button"
                variant="outline"
                disabled={isLoadingModel || source.isSubmitting}
                onClick={() => void handleLocalModel()}
              >
                <FileUp className="me-2 size-4" />
                {t("addData.deckViz.chooseModelFile")}
              </Button>
              {modelFileName ? (
                <p className="break-all text-xs" role="status">
                  {modelFileName}
                </p>
              ) : null}
              <p className="text-xs text-muted-foreground">{t("addData.deckViz.modelFileHint")}</p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="deckviz-model-mode">{t("toolbar.scenegraph.placement")}</Label>
              <Select
                id="deckviz-model-mode"
                value={deckVizModelMode}
                onChange={(event) => {
                  setDeckVizModelMode(event.target.value as "single" | "data");
                  setDeckVizParsed(null);
                  setDeckVizStatus(null);
                }}
              >
                <option value="single">{t("toolbar.scenegraph.placementSingle")}</option>
                <option value="data">{t("toolbar.scenegraph.placementData")}</option>
              </Select>
            </div>

            {deckVizModelMode === "single" ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="deckviz-model-lng">{t("toolbar.scenegraph.longitude")}</Label>
                  <Input
                    id="deckviz-model-lng"
                    inputMode="decimal"
                    placeholder="-122.45"
                    value={deckVizModelLng}
                    onChange={(event) => setDeckVizModelLng(event.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="deckviz-model-lat">{t("toolbar.scenegraph.latitude")}</Label>
                  <Input
                    id="deckviz-model-lat"
                    inputMode="decimal"
                    placeholder="37.78"
                    value={deckVizModelLat}
                    onChange={(event) => setDeckVizModelLat(event.target.value)}
                  />
                </div>
              </div>
            ) : null}

            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="deckviz-model-scale">{t("toolbar.scenegraph.scale")}</Label>
                <Input
                  id="deckviz-model-scale"
                  inputMode="numeric"
                  value={deckVizModelScale}
                  onChange={(event) => setDeckVizModelScale(event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="deckviz-model-bearing">{t("toolbar.scenegraph.bearing")}</Label>
                <Input
                  id="deckviz-model-bearing"
                  inputMode="numeric"
                  value={deckVizModelBearing}
                  onChange={(event) => setDeckVizModelBearing(event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="deckviz-model-altitude">{t("toolbar.scenegraph.altitude")}</Label>
                <Input
                  id="deckviz-model-altitude"
                  inputMode="numeric"
                  value={deckVizModelAltitude}
                  onChange={(event) => setDeckVizModelAltitude(event.target.value)}
                />
              </div>
            </div>
          </div>
        ) : null}

        {showDeckVizDataLoader ? (
          <>
            <Button
              type="button"
              variant="outline"
              onClick={handleUseDeckVizExample}
              disabled={isLoadingDeckViz}
            >
              <Globe2 className="me-2 h-3.5 w-3.5" />
              {isLoadingDeckViz ? t("addData.common.loading") : t("addData.deckViz.useExample")}
            </Button>

            <div className="space-y-1.5">
              <Label htmlFor="deckviz-mode">{t("addData.deckViz.loadYourOwn")}</Label>
              <Select
                id="deckviz-mode"
                value={deckVizMode}
                disabled={isLoadingDeckViz}
                onChange={(event) => {
                  setDeckVizMode(event.target.value as "url" | "file");
                  setDeckVizParsed(null);
                  setDeckVizStatus(null);
                  setIsLoadingDeckViz(false);
                }}
              >
                <option value="url">{t("addData.deckViz.dataUrl")}</option>
                <option value="file">{t("addData.deckViz.localFile")}</option>
              </Select>
            </div>

            {deckVizMode === "url" ? (
              <div className="space-y-1.5">
                <Label htmlFor="deckviz-url">{t("addData.deckViz.dataUrl")}</Label>
                <Input
                  id="deckviz-url"
                  placeholder={t("addData.deckViz.urlPlaceholder")}
                  value={deckVizUrl}
                  onChange={(event) => {
                    setDeckVizUrl(event.target.value);
                    setDeckVizParsed(null);
                  }}
                />
              </div>
            ) : null}

            <Button
              type="button"
              variant="outline"
              onClick={handleRetrieveDeckVizColumns}
              disabled={isLoadingDeckViz || (deckVizMode === "url" && !deckVizUrl.trim())}
            >
              {deckVizMode === "file" ? (
                <FileUp className="me-2 h-3.5 w-3.5" />
              ) : (
                <Columns3 className="me-2 h-3.5 w-3.5" />
              )}
              {isLoadingDeckViz
                ? t("addData.common.loading")
                : deckVizMode === "file"
                  ? t("addData.deckViz.chooseFileLoad")
                  : t("addData.deckViz.loadData")}
            </Button>
            {deckVizStatus ? (
              <p className="text-xs text-muted-foreground">{deckVizStatus}</p>
            ) : null}

            {deckVizParsed && deckVizDef && deckVizDef.roles.length > 0 ? (
              <div className="grid gap-3 sm:grid-cols-2">
                {deckVizDef.roles.map((role) => (
                  <div key={role.key} className="space-y-1.5">
                    <Label htmlFor={`deckviz-role-${role.key}`}>{deckVizRoleLabel(t, role)}</Label>
                    <Select
                      id={`deckviz-role-${role.key}`}
                      value={String(deckVizMapping[role.key] ?? "")}
                      onChange={(event) => setDeckVizRole(role.key, event.target.value)}
                    >
                      <option value="">
                        {role.required
                          ? t("addData.deckViz.selectRole")
                          : t("addData.deckViz.roleNone")}
                      </option>
                      {deckVizParsed.columns.map((column) => (
                        <option key={String(column.value)} value={String(column.value)}>
                          {column.label}
                        </option>
                      ))}
                    </Select>
                  </div>
                ))}
              </div>
            ) : null}
          </>
        ) : null}

        {deckVizDef ? (
          <div className="grid gap-3 sm:grid-cols-2">
            {deckVizDef.styleControls.includes("color") ? (
              <div className="space-y-1.5">
                <Label htmlFor="deckviz-color">{t("addData.deckViz.color")}</Label>
                <ColorField
                  id="deckviz-color"
                  eyedropperLabel={t("common.pickColorFromScreen")}
                  value={deckVizStyle.color}
                  onChange={(color) =>
                    setDeckVizStyle((style) => ({
                      ...style,
                      color,
                    }))
                  }
                />
              </div>
            ) : null}
            {deckVizDef.styleControls.includes("radius") ? (
              <div className="space-y-1.5">
                <Label htmlFor="deckviz-radius">{t("addData.deckViz.pointSize")}</Label>
                <Input
                  id="deckviz-radius"
                  inputMode="numeric"
                  value={String(deckVizStyle.radius)}
                  onChange={(event) =>
                    setDeckVizStyle((style) => ({
                      ...style,
                      radius: Number.isFinite(Number(event.target.value))
                        ? Number(event.target.value)
                        : style.radius,
                    }))
                  }
                />
              </div>
            ) : null}
            {deckVizDef.styleControls.includes("cellSize") ? (
              <div className="space-y-1.5">
                <Label htmlFor="deckviz-cellsize">{t("addData.deckViz.cellSize")}</Label>
                <Input
                  id="deckviz-cellsize"
                  inputMode="numeric"
                  value={String(deckVizStyle.cellSize)}
                  onChange={(event) =>
                    setDeckVizStyle((style) => ({
                      ...style,
                      cellSize: Number.isFinite(Number(event.target.value))
                        ? Number(event.target.value)
                        : style.cellSize,
                    }))
                  }
                />
              </div>
            ) : null}
            {deckVizDef.styleControls.includes("lineWidth") ? (
              <div className="space-y-1.5">
                <Label htmlFor="deckviz-linewidth">{t("addData.deckViz.lineWidth")}</Label>
                <Input
                  id="deckviz-linewidth"
                  inputMode="numeric"
                  value={String(deckVizStyle.lineWidth)}
                  onChange={(event) =>
                    setDeckVizStyle((style) => ({
                      ...style,
                      lineWidth: Number.isFinite(Number(event.target.value))
                        ? Number(event.target.value)
                        : style.lineWidth,
                    }))
                  }
                />
              </div>
            ) : null}
            {deckVizDef.styleControls.includes("extruded") ? (
              <label className="flex items-center gap-2 self-end pb-2 text-sm">
                <input
                  type="checkbox"
                  checked={deckVizStyle.extruded}
                  onChange={(event) =>
                    setDeckVizStyle((style) => ({
                      ...style,
                      extruded: event.target.checked,
                    }))
                  }
                />
                {t("addData.deckViz.extrusion")}
              </label>
            ) : null}
          </div>
        ) : null}

        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={closeAfterDeckVizAdd}
            onChange={(event) => setCloseAfterDeckVizAdd(event.target.checked)}
          />
          {t("addData.deckViz.closeAfterAdd")}
        </label>
      </div>
    </AddDataSourceForm>
  );
}
