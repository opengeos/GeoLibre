import { isProcessingParameterVisible } from "../../lib/processing-parameter-visibility";
import {
  buildToolDefaultParameters,
  clearSeededLayerParams,
  layerMatchesGeometryFilter,
  primaryLayerParameter,
} from "../../lib/processing-tool-defaults";
import {
  DEFAULT_LAYER_STYLE,
  getGeoArrowColumnNames,
  materializeLayerGeoJson,
  resolveLayerGeoArrow,
  resolveToolParametersWithBindings,
  shouldZoomToNewLayers,
  useAppStore,
  useLayersWhen,
  type CrsTransformMetadataRecord,
  type LayerDerivation,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import {
  VECTOR_TOOLS,
  WORKER_VECTOR_TOOL_IDS,
  getVectorTool,
  resolveVectorRerun,
  runAlgorithmInBackground,
  runVectorTool,
  fetchVectorStatus,
  maxResolutionForDggs,
  type AlgorithmParameter,
  type GeometryFamily,
  type ProcessingAlgorithm,
  type ProcessingContext,
  type VectorToolRequest,
  type VectorToolResult,
} from "@geolibre/processing";
import { rejectOnAbort } from "../../lib/abortable";
import { confirmCrsTransformPlacement } from "../../hooks/useCrsTransformWarning";
import { markLayerAsProcessingOutput } from "../../lib/processing-output";
import { uniqueLayerName } from "../../lib/unique-layer-name";
import { IS_MAS_BUILD } from "../../lib/build-flags";
import { onPyodideProgress, runVectorToolInPyodide } from "../../lib/pyodide/pyodide-vector-loader";
import { createDuckDbCapability } from "../../lib/duckdb-processing";
import { beginProcessingRun, type ProcessingRunTracker } from "../../lib/processing-history";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Label,
  ScrollArea,
  Select,
  cn,
} from "@geolibre/ui";
import {
  translateParameter,
  translateToolDescription,
  translateToolGroup,
  translateToolName,
} from "../../lib/processing-tool-i18n";
import { ParameterField } from "./ParameterField";
import { Loader2, Play, Server, Square } from "lucide-react";
import type { FeatureCollection } from "geojson";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";

interface VectorToolsDialogProps {
  mapControllerRef: React.RefObject<MapEngine | null>;
}

type Engine = "client" | "sidecar" | "pyodide";

/** Where one run sends its log lines and result layers. */
interface RunSink {
  appendLog: (message: string) => void;
  addResultLayer: (name: string, fc: FeatureCollection) => void;
}

/** Tools grouped by their `group` label, preserving registry order. */
function groupedTools(): { group: string; tools: ProcessingAlgorithm[] }[] {
  const groups: { group: string; tools: ProcessingAlgorithm[] }[] = [];
  for (const tool of VECTOR_TOOLS) {
    const label = tool.group ?? "Tools";
    let entry = groups.find((g) => g.group === label);
    if (!entry) {
      entry = { group: label, tools: [] };
      groups.push(entry);
    }
    entry.tools.push(tool);
  }
  return groups;
}

const CLEARED_AOI_REPLAY_SENTINEL = "__geolibre_cleared_aoi__";

function isGeoJsonAoiGeometry(
  value: unknown,
): value is import("geojson").Polygon | import("geojson").MultiPolygon {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const geom = value as { type?: unknown; coordinates?: unknown };
  return (
    (geom.type === "Polygon" || geom.type === "MultiPolygon") && Array.isArray(geom.coordinates)
  );
}

export function VectorToolsDialog({ mapControllerRef }: VectorToolsDialogProps): ReactElement {
  const { t } = useTranslation();
  const openTool = useAppStore((s) => s.ui.vectorToolOpen);
  const setVectorToolOpen = useAppStore((s) => s.setVectorToolOpen);
  // Layers are only read while the dialog is open; closed, it stays mounted (to
  // keep its form, log and in-flight run) without re-rendering on layer edits.
  const layers = useLayersWhen(openTool !== null);
  const addGeoJsonLayer = useAppStore((s) => s.addGeoJsonLayer);
  const appParameters = useAppStore((s) => s.appParameters);
  const rerun = useAppStore((s) => s.ui.processingRerun);
  const setProcessingRerun = useAppStore((s) => s.setProcessingRerun);

  const open = openTool !== null;
  const [selectedId, setSelectedId] = useState<string>(openTool ?? VECTOR_TOOLS[0].id);
  const [params, setParams] = useState<Record<string, unknown>>({});
  const [keepLinked, setKeepLinked] = useState(false);
  const [paramBindings, setParamBindings] = useState<Record<string, string>>({});
  const [engine, setEngine] = useState<Engine>("client");
  const [log, setLog] = useState<string[]>([]);
  const [running, setRunning] = useState(false);
  const [sidecarAvailable, setSidecarAvailable] = useState<boolean | null>(null);
  const [autoRunPending, setAutoRunPending] = useState(false);
  const logEndRef = useRef<HTMLDivElement>(null);
  const runTrackerRef = useRef<ProcessingRunTracker | null>(null);
  // Cancels the in-flight run: the Cancel button, closing the dialog, or
  // starting another run. A cancelled run adds no layer, fits no view and is not
  // recorded in the Processing History; a worker-run Turf tool is also stopped
  // (its worker is terminated).
  const abortRef = useRef<AbortController | null>(null);
  // Carries an explicitly seeded input layer (e.g. from Quick Analysis's
  // "Open in Processing…") when the user switches tools in the same open
  // session (#3975). Cleared when the dialog closes so normal Processing opens
  // keep the layer dropdown blank.
  const seededLayerIdRef = useRef<string | null>(null);

  const tool = useMemo(() => getVectorTool(selectedId) ?? VECTOR_TOOLS[0], [selectedId]);

  // One DuckDB capability per dialog instance; the H3 tools use it via ctx.
  const duckdb = useMemo(() => createDuckDbCapability(), []);

  useEffect(() => {
    if (open) return;
    const seededId = seededLayerIdRef.current;
    seededLayerIdRef.current = null;
    if (seededId) {
      // The dialog stays mounted when closed, so strip the Quick Analysis seed
      // from retained form state too; otherwise reopening the same tool later
      // from the Processing menu would still show the previous clicked point.
      setParams((prev) => clearSeededLayerParams(prev, tool, seededId));
    }
  }, [open, tool]);

  // When the menu opens the dialog with a specific tool, preselect it.
  useEffect(() => {
    if (openTool) setSelectedId(openTool);
  }, [openTool]);

  const engineRef = useRef<Engine>(engine);
  engineRef.current = engine;

  // Reset parameters to the selected tool's defaults whenever it changes.
  useEffect(() => {
    // Pick the engine that can actually run this tool: sidecar-only tools (e.g.
    // Reproject, whose client run just defers) default to "sidecar" so Run
    // produces a result without touching the selector; client-only tools force
    // "client". requiresSidecar is checked first so it wins even if a tool ever
    // sets it without supportsSidecar (the JSDoc says it implies supportsSidecar).
    // The Mac App Store build has no sidecar, so those tools run on Pyodide
    // (the same Python, in-browser) instead.
    const nextEngine: Engine = tool.requiresSidecar
      ? IS_MAS_BUILD
        ? "pyodide"
        : "sidecar"
      : !tool.supportsSidecar
        ? "client"
        : engineRef.current;
    const supportsBatch = nextEngine !== "client" || WORKER_VECTOR_TOOL_IDS.has(tool.id);
    setParams(
      buildToolDefaultParameters(tool, {
        carriedLayerId: seededLayerIdRef.current,
        layers: useAppStore.getState().layers,
        supportsBatchOnly: supportsBatch,
      }),
    );
    setParamBindings({});
    setLog([]);
    if (nextEngine !== engineRef.current) setEngine(nextEngine);
  }, [tool]);

  // Pre-fill from a pending History re-run or Quick Analysis launch once the
  // requested tool is selected. Declared after the defaults-reset effect above
  // so the supplied parameters win over defaults when both fire in one commit.
  useEffect(() => {
    if (!open || !rerun || rerun.kind !== "vector") return;
    // History may still carry pre-DGGS H3 tool ids — map them before lookup so
    // we do not clear the request as "unavailable" and leave it pending.
    const resolved = resolveVectorRerun(rerun.toolId, rerun.parameters);
    if (!getVectorTool(resolved.toolId)) {
      setLog((prev) => [
        ...prev,
        `Error: ${t("processing.history.toolUnavailable", {
          toolId: rerun.toolId,
        })}`,
      ]);
      setProcessingRerun(null);
      return;
    }
    if (resolved.toolId !== tool.id) {
      // Alias mapped to a different tool than the one currently selected
      // (e.g. History opened with a stale VectorToolKind). Switch over.
      if (selectedId !== resolved.toolId) setSelectedId(resolved.toolId);
      return;
    }
    const baseDefaults = buildToolDefaultParameters(tool);
    const mergedParams = { ...baseDefaults, ...resolved.parameters };
    const layerParam = primaryLayerParameter(tool);
    const seededCandidate = layerParam ? mergedParams[layerParam.id] : undefined;
    if (
      rerun.carryLayerAcrossTools &&
      typeof seededCandidate === "string" &&
      useAppStore.getState().layers.some((layer) => layer.id === seededCandidate)
    ) {
      seededLayerIdRef.current = seededCandidate;
    } else {
      seededLayerIdRef.current = null;
    }
    setParams(mergedParams);
    // Clear live parameter linking on Processing History replay so the replay
    // uses the recorded parameters instead of live app control values.
    setKeepLinked(false);
    setParamBindings({});
    if (rerun.engine === "client" || rerun.engine === "sidecar" || rerun.engine === "pyodide") {
      // A history entry recorded on a sidecar run re-runs on Pyodide in the
      // Mac App Store build, where the sidecar engine does not exist.
      setEngine(rerun.engine === "sidecar" && IS_MAS_BUILD ? "pyodide" : rerun.engine);
    }
    setProcessingRerun(null);
    if (rerun.autoRun) setAutoRunPending(true);
  }, [open, rerun, tool, selectedId, setProcessingRerun, t]);

  // Prefill the DGGS Generator's manual bounding-box fields from the current map
  // viewport when the user first switches to that source, so they can tweak the
  // box rather than type it from scratch. Only fills empty fields, so it never
  // clobbers manual edits. Keyed on the source value, not every keystroke.
  useEffect(() => {
    if (selectedId !== "dggs-grid" || params.source !== "bbox") return;
    if (
      params.west !== undefined ||
      params.south !== undefined ||
      params.east !== undefined ||
      params.north !== undefined
    )
      return;
    const b = mapControllerRef.current?.getViewBounds();
    if (!b) return;
    const round = (n: number) => Number(n.toFixed(6));
    setParams((prev) => ({
      ...prev,
      west: round(b[0]),
      south: round(b[1]),
      east: round(b[2]),
      north: round(b[3]),
    }));
    // params.west/south/east/north are read as a one-time guard; re-running only
    // when the source changes is intentional.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, params.source, mapControllerRef]);

  // Probe the sidecar's vector capability when the dialog opens. Skipped in
  // the Mac App Store build, which has no sidecar engine to probe.
  useEffect(() => {
    if (!open || IS_MAS_BUILD) return;
    let cancelled = false;
    fetchVectorStatus()
      .then((status) => {
        if (!cancelled) setSidecarAvailable(status.available);
      })
      .catch(() => {
        if (!cancelled) setSidecarAvailable(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  // Keep the newest log lines in view as they stream in.
  useEffect(() => {
    logEndRef.current?.scrollIntoView({ block: "end" });
  }, [log]);

  // Client tools report validation failures via ctx.log("Error: ...") plus a
  // plain return rather than throwing; capture the last such line so the run
  // is recorded as failed in the Processing History (#1292). Reset per run.
  const softErrorRef = useRef<string | null>(null);
  const appendLog = useCallback((message: string) => {
    if (message.startsWith("Error:")) {
      softErrorRef.current = message.slice("Error:".length).trim();
    }
    setLog((prev) => [...prev, message]);
  }, []);

  const supportsBatchOnlyLayers = engine !== "client" || WORKER_VECTOR_TOOL_IDS.has(tool.id);
  const layerOptions = useCallback(
    (filter?: GeometryFamily[]) =>
      layers.filter((layer) => layerMatchesGeometryFilter(layer, filter, supportsBatchOnlyLayers)),
    [layers, supportsBatchOnlyLayers],
  );

  // Attribute-field names per layer, memoized on the layer set (and the dialog
  // being open) so it doesn't recompute on every keystroke. GeoJSON is
  // schemaless, so sample the first FIELD_SCAN_SAMPLE features rather than
  // scanning a whole large layer on the React commit path.
  const fieldsByLayer = useMemo(() => {
    const FIELD_SCAN_SAMPLE = 1000;
    const map = new Map<string, string[]>();
    if (!open) return map;
    for (const layer of layers) {
      if (layer.type !== "geojson") continue;
      const batch = resolveLayerGeoArrow(layer);
      if (batch && !layer.geojson) {
        map.set(layer.id, getGeoArrowColumnNames(batch));
        continue;
      }
      if (!layer.geojson) continue;
      const keys = new Set<string>();
      for (const feature of layer.geojson.features.slice(0, FIELD_SCAN_SAMPLE)) {
        for (const key of Object.keys(feature.properties ?? {})) keys.add(key);
      }
      map.set(layer.id, [...keys]);
    }
    return map;
  }, [layers, open]);

  // Attribute-field options for a `type: "field"` parameter, read from the layer
  // chosen in its `fieldSource` parameter (default "layer"). O(1) lookup.
  const fieldOptions = useCallback(
    (param: AlgorithmParameter): string[] => {
      const sourceId = params[param.fieldSource ?? "layer"] as string | undefined;
      return (sourceId && fieldsByLayer.get(sourceId)) || [];
    },
    [fieldsByLayer, params],
  );

  // Update a parameter. When a layer parameter changes, also clear any
  // `type: "field"` parameter that draws its options from it, so the field
  // dropdown never keeps a value from the previous layer. Doing this at the
  // mutation site (rather than in an effect) avoids re-running on every keystroke
  // and means closing the dialog never wipes a valid selection.
  const handleParamChange = useCallback(
    (id: string, value: unknown) => {
      setParams((prev) => {
        const next = { ...prev, [id]: value };
        for (const param of tool.parameters) {
          if (param.type === "field" && (param.fieldSource ?? "layer") === id) {
            next[param.id] = undefined;
          }
        }
        return next;
      });
    },
    [tool],
  );

  // Whether a parameter should be shown, given another parameter's value
  // (e.g. hide the Value field for is-empty/is-not-empty operators).
  const isParamVisible = useCallback(
    (param: AlgorithmParameter) => isProcessingParameterVisible(param, params),
    [params],
  );
  const activeBindings = useMemo(() => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(paramBindings)) {
      if (v) out[k] = v;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }, [paramBindings]);

  const addResultLayer = useCallback(
    (
      name: string,
      fc: FeatureCollection,
      crsTransform?: CrsTransformMetadataRecord | null,
      crsTransformSourceExpression?: string,
    ) => {
      const isLinkedClientRun = keepLinked && engine === "client";
      if (!fc.features.length && !isLinkedClientRun) {
        appendLog(`No features produced for "${name}"`);
        return;
      }
      const layerName = uniqueLayerName(name, useAppStore.getState().layers);
      // Sanitize derivation.parameters so a History replay sentinel or raw
      // AOI geometry left in form state never persists as a layer ID.
      const cleanDerivationParams: Record<string, unknown> = { ...params };
      if (isLinkedClientRun) {
        for (const p of tool.parameters) {
          if (p.type !== "layer") continue;
          const v = cleanDerivationParams[p.id];
          if (v === CLEARED_AOI_REPLAY_SENTINEL || isGeoJsonAoiGeometry(v)) {
            delete cleanDerivationParams[p.id];
          }
        }
      }
      const derivation: LayerDerivation | undefined = isLinkedClientRun
        ? {
            kind: "vector-tool",
            toolId: tool.id,
            parameters: cleanDerivationParams,
            ...(activeBindings ? { parameterBindings: activeBindings } : {}),
            autoUpdate: true,
          }
        : undefined;
      const metadata =
        crsTransform || crsTransformSourceExpression
          ? {
              ...(crsTransform ? { crsTransform } : {}),
              ...(crsTransformSourceExpression ? { crsTransformSourceExpression } : {}),
            }
          : undefined;
      const extra =
        derivation || metadata
          ? {
              ...(derivation ? { derivation } : {}),
              ...(metadata ? { metadata } : {}),
            }
          : undefined;
      const layerId = addGeoJsonLayer(layerName, fc, undefined, null, extra);
      markLayerAsProcessingOutput(layerId);
      runTrackerRef.current?.addOutputLayer(layerName);
      const layer = useAppStore.getState().layers.find((item) => item.id === layerId);
      if (layer && fc.features.length > 0 && shouldZoomToNewLayers()) {
        mapControllerRef.current?.fitLayer(layer);
      }
    },
    [
      addGeoJsonLayer,
      appendLog,
      mapControllerRef,
      keepLinked,
      engine,
      tool.id,
      tool.parameters,
      params,
      activeBindings,
    ],
  );

  // Shared tail for the two Python engines (sidecar and Pyodide): both take the
  // same {tool_id, geojson, overlay, parameters} request and return
  // {geojson, messages}. Resolve the layers, invoke, then validate and add the
  // result. `label` describes where it ran, for the log line. Returns the
  // failure message when the run bailed out (so the caller records the run as
  // failed in the Processing History), or null on success.
  const runRemoteEngine = useCallback(
    async (
      label: string,
      invoke: (request: VectorToolRequest) => Promise<VectorToolResult>,
      sink: RunSink,
    ): Promise<string | null> => {
      const { appendLog, addResultLayer } = sink;
      const inputLayer = layers.find((l) => l.id === params.layer);
      const overlayLayer = layers.find((l) => l.id === params.overlay);
      const inputGeoJson = materializeLayerGeoJson(inputLayer);
      const overlayGeoJson = overlayLayer ? materializeLayerGeoJson(overlayLayer) : undefined;
      // A layer may have been removed from the project after the dialog opened;
      // bail out with a clear message instead of sending null GeoJSON.
      if (!inputGeoJson) {
        const message = "input layer no longer exists in the project";
        appendLog(`Error: ${message}`);
        return message;
      }
      if (params.overlay && !overlayGeoJson) {
        const message = "overlay layer no longer exists in the project";
        appendLog(`Error: ${message}`);
        return message;
      }
      appendLog(`Running "${tool.name}" ${label}...`);
      const result = await invoke({
        tool_id: tool.id,
        geojson: inputGeoJson,
        overlay: overlayGeoJson,
        parameters: params,
      });
      for (const message of result.messages) appendLog(message);
      // The engine response is untyped JSON; verify it is a FeatureCollection
      // before handing it to the map.
      const remoteResult = result.geojson as {
        type?: string;
        features?: unknown;
      } | null;
      if (remoteResult?.type === "FeatureCollection" && Array.isArray(remoteResult.features)) {
        addResultLayer(tool.name, remoteResult as unknown as FeatureCollection);
        return null;
      }
      const message = "engine returned invalid GeoJSON";
      appendLog(`Error: ${message}`);
      return message;
    },
    [layers, params, tool],
  );

  const handleRun = useCallback(async () => {
    setLog([]);
    softErrorRef.current = null;
    // Validate required parameters before doing any work. Skip raw validation
    // for parameters supplied by active linked app-control bindings or a
    // Processing History cleared-AOI pass-through replay sentinel.
    for (const param of tool.parameters) {
      if (!param.required || !isParamVisible(param)) continue;
      if (keepLinked && engine === "client" && activeBindings?.[param.id]) continue;
      const value = params[param.id];
      if (param.type === "layer" && value === CLEARED_AOI_REPLAY_SENTINEL) continue;
      if (
        value === undefined ||
        value === "" ||
        value === null ||
        (Array.isArray(value) && value.length === 0) ||
        (param.type === "number" && Number.isNaN(value))
      ) {
        appendLog(`Error: "${param.label}" is required`);
        return;
      }
    }

    const paramsById = new Map(appParameters.map((p) => [p.id, p] as const));
    const resolvedRun =
      engine === "client" && keepLinked && activeBindings
        ? resolveToolParametersWithBindings(
            {
              kind: "vector-tool",
              toolId: tool.id,
              parameters: params,
              parameterBindings: activeBindings,
            },
            paramsById,
            undefined,
            tool.parameters,
          )
        : { parameters: { ...params }, syntheticLayers: [] };

    // Record the effective parameters in Processing History BEFORE swapping any
    // replay AOI geometry for a transient synthetic layer ID, so replaying the
    // new History entry still preserves the replayable AOI geometry or sentinel.
    const historyParameters: Record<string, unknown> = { ...resolvedRun.parameters };
    if (engine === "client" && keepLinked && activeBindings) {
      for (const [toolParamKey, appParamId] of Object.entries(activeBindings)) {
        const bound = paramsById.get(appParamId);
        const paramDef = tool.parameters.find((p) => p.id === toolParamKey);
        if (bound?.type === "aoi") {
          if (bound.value) historyParameters[toolParamKey] = bound.value;
          else if (paramDef?.type === "layer" && toolParamKey !== "layer") {
            historyParameters[toolParamKey] = CLEARED_AOI_REPLAY_SENTINEL;
          } else {
            delete historyParameters[toolParamKey];
          }
        }
      }
    }

    // Support replaying Processing History entries that stored an AOI Polygon
    // or MultiPolygon geometry directly under a layer-typed parameter key.
    if (engine === "client") {
      for (const param of tool.parameters) {
        if (param.type !== "layer") continue;
        const val = resolvedRun.parameters[param.id];
        if (isGeoJsonAoiGeometry(val)) {
          const synId = `__geolibre_history_aoi_${param.id}`;
          resolvedRun.syntheticLayers.push({
            id: synId,
            name: param.label,
            geojson: {
              type: "FeatureCollection",
              features: [{ type: "Feature", properties: {}, geometry: val }],
            },
          });
          resolvedRun.parameters[param.id] = synId;
        }
      }
    }

    // Snapshot input layer geojson references for linked client runs so a
    // slow worker run cannot insert stale features if a source layer changed.
    const capturedInputGeoJson = new Map<string, unknown>();
    if (engine === "client" && keepLinked) {
      for (const param of tool.parameters) {
        if (param.type !== "layer" && param.type !== "layers") continue;
        const val = resolvedRun.parameters[param.id];
        const ids = typeof val === "string" ? [val] : Array.isArray(val) ? val : [];
        for (const id of ids) {
          if (typeof id !== "string") continue;
          const found = layers.find((l) => l.id === id);
          if (found)
            capturedInputGeoJson.set(id, found.geojson ?? found.datasetId ?? found.geoarrow);
        }
      }
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const { signal } = controller;

    let reprojectCrsRecord: CrsTransformMetadataRecord | null = null;
    let reprojectSourceExpression: string | undefined;
    if (tool.id === "reproject") {
      const sourceCrsParam = String(resolvedRun.parameters.source_crs ?? "").trim();
      if (sourceCrsParam) {
        const inputLayerId = resolvedRun.parameters.layer;
        const inputLayerName =
          typeof inputLayerId === "string"
            ? (layers.find((l) => l.id === inputLayerId)?.name ?? tool.name)
            : tool.name;
        const crsCheck = await confirmCrsTransformPlacement(sourceCrsParam, {
          layerName: inputLayerName,
          signal,
          allowContinueOnUnavailable: engine !== "client",
        });
        if (signal.aborted || abortRef.current !== controller) {
          return;
        }
        if (!crsCheck.proceed) {
          if (abortRef.current === controller) abortRef.current = null;
          appendLog(t("crsTransform.warning.cancelledLog"));
          return;
        }
        reprojectCrsRecord = crsCheck.record;
        reprojectSourceExpression = sourceCrsParam;
      }
    }

    // Everything the run does to the app goes through these, so a cancelled
    // run's late callbacks (an inline tool that ignores the signal, a sidecar
    // response still in flight) are dropped instead of reaching the map.
    const sink: RunSink = {
      appendLog: (message) => {
        if (!signal.aborted) appendLog(message);
      },
      addResultLayer: (name, fc) => {
        if (signal.aborted) return;
        if (engine === "client" && keepLinked && capturedInputGeoJson.size > 0) {
          const liveLayers = useAppStore.getState().layers;
          for (const [id, geojsonAtStart] of capturedInputGeoJson.entries()) {
            const live = liveLayers.find((l) => l.id === id);
            if (!live || (live.geojson ?? live.datasetId ?? live.geoarrow) !== geojsonAtStart) {
              appendLog(t("processing.vectorTools.linkedSourceChanged", { tool: tool.name }));
              return;
            }
          }
        }
        addResultLayer(name, fc, reprojectCrsRecord, reprojectSourceExpression);
      },
    };
    const tracker = beginProcessingRun({
      kind: "vector",
      toolId: tool.id,
      toolName: tool.name,
      engine,
      parameters: historyParameters,
    });
    runTrackerRef.current = tracker;
    setRunning(true);
    try {
      // A remote engine can bail out without throwing (missing layer, invalid
      // response); its returned failure message keeps the run from being
      // recorded as a green no-output success.
      const run = async (): Promise<string | null> => {
        if (engine === "sidecar") {
          return runRemoteEngine("on the Python sidecar", runVectorTool, sink);
        }
        if (engine === "pyodide") {
          // Progress phases (one-time runtime + GeoPandas download) stream into
          // the log; the subscription is dropped once the run finishes.
          const unsubscribe = onPyodideProgress((phase) => sink.appendLog(`${phase}...`));
          try {
            return await runRemoteEngine("in your browser (Pyodide)", runVectorToolInPyodide, sink);
          } finally {
            unsubscribe();
          }
        }
        // Apply cleared-AOI pass-through consistently with reactive-executor
        // when a secondary layer-typed overlay parameter is bound to a cleared
        // AOI or replayed from a cleared-AOI Processing History entry.
        const isClearedAoiReplay = tool.parameters.some(
          (p) =>
            p.type === "layer" &&
            p.id !== "layer" &&
            resolvedRun.parameters[p.id] === CLEARED_AOI_REPLAY_SENTINEL,
        );
        const hasClearedBoundAoi =
          keepLinked &&
          activeBindings &&
          Object.entries(activeBindings).some(([toolParamKey, appParamId]) => {
            const boundParam = paramsById.get(appParamId);
            const paramDef = tool.parameters.find((p) => p.id === toolParamKey);
            return (
              boundParam?.type === "aoi" &&
              boundParam.value === null &&
              paramDef?.type === "layer" &&
              toolParamKey !== "layer"
            );
          });
        if (isClearedAoiReplay || hasClearedBoundAoi) {
          const primaryLayerId = params.layer;
          if (typeof primaryLayerId === "string") {
            const primary = layers.find((l) => l.id === primaryLayerId);
            const primaryGeoJson = materializeLayerGeoJson(primary);
            if (primary && primaryGeoJson) {
              sink.appendLog(
                t("processing.vectorTools.aoiClearedPassthrough", {
                  layer: primary.name,
                  tool: tool.name,
                }),
              );
              sink.addResultLayer(tool.name, {
                type: "FeatureCollection",
                features: primaryGeoJson.features.slice(),
              });
              return null;
            }
          }
        }

        const runLayers =
          resolvedRun.syntheticLayers.length > 0
            ? [
                ...layers,
                ...resolvedRun.syntheticLayers.map((s) => ({
                  id: s.id,
                  name: s.name,
                  type: "geojson" as const,
                  source: { type: "geojson" as const },
                  visible: false,
                  opacity: 1,
                  style: { ...DEFAULT_LAYER_STYLE },
                  metadata: {},
                  geojson: s.geojson,
                })),
              ]
            : layers;
        const ctx: ProcessingContext = {
          layers: runLayers,
          parameters: resolvedRun.parameters,
          log: sink.appendLog,
          fitBounds: (bounds) => {
            if (!signal.aborted) mapControllerRef.current?.fitBounds(bounds);
          },
          addResultLayer: sink.addResultLayer,
          duckdb,
          viewportBounds: () => mapControllerRef.current?.getViewBounds() ?? null,
          signal,
        };
        // Turf tools run on a worker so a large layer does not freeze the UI
        // (#2858); DuckDB-backed tools still run here.
        await runAlgorithmInBackground(tool, ctx);
        return null;
      };
      // Settle on cancel even when the run cannot be interrupted (an inline
      // tool, a sidecar request), so the dialog is usable again at once.
      const failure = await Promise.race([run(), rejectOnAbort(signal)]);
      // A logged "Error: ..." line marks a soft failure (the client tools
      // bail out without throwing); don't record those as successes.
      const softError = failure ?? softErrorRef.current;
      if (softError) tracker.finish("error", softError);
      else tracker.finish("success");
    } catch (error) {
      // A cancelled run is not a failed one: say so, and leave the History
      // alone. A newer run that replaced this one reports for itself.
      if (signal.aborted) {
        if (abortRef.current === null) appendLog(t("processing.vectorTools.cancelled"));
        return;
      }
      appendLog(`Error: ${(error as Error).message}`);
      tracker.finish("error", (error as Error).message);
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      // A run replaced by a newer one must not clear the newer run's spinner.
      if (abortRef.current === null) setRunning(false);
    }
  }, [
    tool,
    params,
    engine,
    layers,
    appendLog,
    addResultLayer,
    runRemoteEngine,
    mapControllerRef,
    isParamVisible,
    duckdb,
    keepLinked,
    activeBindings,
    appParameters,
    t,
  ]);

  const handleCancel = useCallback(() => {
    const controller = abortRef.current;
    abortRef.current = null;
    controller?.abort();
  }, []);

  // Auto-run for a History "Re-run": kick off handleRun on the render after the
  // pre-fill effect committed the recorded parameters. The ref always points at
  // the latest handleRun closure, so the run sees the pre-filled state.
  const handleRunRef = useRef(handleRun);
  useEffect(() => {
    handleRunRef.current = handleRun;
  });
  useEffect(() => {
    if (!autoRunPending) return;
    setAutoRunPending(false);
    void handleRunRef.current();
  }, [autoRunPending]);

  const groups = useMemo(groupedTools, []);

  return (
    <Dialog
      open={open}
      onOpenChange={(next: boolean) => {
        if (!next) {
          handleCancel();
          setVectorToolOpen(null);
        }
      }}
    >
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t("processing.vectorTools.title")}</DialogTitle>
          <DialogDescription>{t("processing.vectorTools.description")}</DialogDescription>
        </DialogHeader>

        <div className="flex gap-4">
          {/* Tool list */}
          <ScrollArea className="h-[22rem] w-48 shrink-0 rounded-md border">
            <div className="p-1">
              {groups.map((group) => (
                <div key={group.group} className="mb-1">
                  <div className="px-2 py-1 text-xs font-medium text-muted-foreground">
                    {translateToolGroup(t, group.group)}
                  </div>
                  {group.tools.map((entry) => (
                    <button
                      key={entry.id}
                      type="button"
                      onClick={() => setSelectedId(entry.id)}
                      className={cn(
                        "w-full rounded-md px-2 py-1.5 text-start text-sm transition-colors hover:bg-accent",
                        entry.id === selectedId && "bg-accent font-medium text-accent-foreground",
                      )}
                    >
                      {translateToolName(t, "vector", entry)}
                    </button>
                  ))}
                </div>
              ))}
            </div>
          </ScrollArea>

          {/* Parameter form + run + log */}
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            <p className="text-sm text-muted-foreground">
              {translateToolDescription(t, "vector", tool)}
            </p>

            <div className="flex flex-col gap-3">
              {tool.parameters.filter(isParamVisible).map((param) => {
                // Narrow the resolution spinner to the selected DGGS type's range.
                const localized = translateParameter(t, "vector", tool.id, param);
                const fieldParam =
                  (tool.id === "dggs-grid" ||
                    tool.id === "dggs-bin" ||
                    tool.id === "dggs-compact") &&
                  param.id === "resolution"
                    ? (() => {
                        const dggsType =
                          params.dggsType === "s2" ||
                          params.dggsType === "a5" ||
                          params.dggsType === "dggrid" ||
                          params.dggsType === "dggal"
                            ? params.dggsType
                            : "h3";
                        const rawSubtype =
                          dggsType === "dggal" ? params.dggalType : params.dggridType;
                        const subtype = typeof rawSubtype === "string" ? rawSubtype : undefined;
                        const max = maxResolutionForDggs(dggsType, subtype);
                        return {
                          ...localized,
                          max,
                          label: t("processing.vectorTools.resolutionRange", {
                            max,
                          }),
                        };
                      })()
                    : localized;
                return (
                  <ParameterField
                    key={param.id}
                    param={fieldParam}
                    value={params[param.id]}
                    layerOptions={layerOptions(param.geometryFilter)}
                    fieldOptions={param.type === "field" ? fieldOptions(param) : undefined}
                    onChange={(value) => handleParamChange(param.id, value)}
                  />
                );
              })}
            </div>

            {engine === "client" && (
              <div className="space-y-2 rounded-md border bg-muted/30 p-2">
                <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground">
                  <input
                    type="checkbox"
                    checked={keepLinked}
                    onChange={(e) => setKeepLinked(e.target.checked)}
                    className="h-3.5 w-3.5 accent-primary"
                  />
                  <span>{t("processing.vectorTools.keepLinked")}</span>
                </label>
                {keepLinked && appParameters.length > 0 && (
                  <div className="space-y-1.5 pt-1">
                    {tool.parameters
                      .filter(
                        (p) =>
                          isParamVisible(p) &&
                          (p.type === "number" ||
                            p.type === "select" ||
                            p.type === "boolean" ||
                            p.type === "string" ||
                            (p.type === "layer" && p.id !== "layer")),
                      )
                      .map((p) => {
                        const compatibleParams = appParameters.filter((ap) => {
                          if (p.type === "layer") return ap.type === "aoi";
                          if (p.type === "number") {
                            if (ap.type === "number") return true;
                            if (ap.type === "select") {
                              return ap.options.every((opt) => {
                                const trimmed = opt.value.trim();
                                return trimmed !== "" && Number.isFinite(Number(trimmed));
                              });
                            }
                            return false;
                          }
                          if (p.type === "boolean") {
                            if (ap.type === "boolean") return true;
                            if (ap.type === "select") {
                              return ap.options.every((opt) =>
                                ["true", "false", "1", "0"].includes(
                                  opt.value.trim().toLowerCase(),
                                ),
                              );
                            }
                            return false;
                          }
                          if (p.type === "select") {
                            if (ap.type !== "select") return false;
                            const allowed = new Set((p.options ?? []).map((o) => o.value));
                            return ap.options.every((opt) => allowed.has(opt.value));
                          }
                          return (
                            ap.type === "select" || ap.type === "number" || ap.type === "boolean"
                          );
                        });
                        if (compatibleParams.length === 0) return null;
                        return (
                          <div
                            key={p.id}
                            className="flex items-center justify-between gap-2 text-[11px]"
                          >
                            <span className="truncate text-muted-foreground">
                              {t("processing.vectorTools.bindParameter", { name: p.label })}
                            </span>
                            <select
                              value={paramBindings[p.id] ?? ""}
                              onChange={(e) =>
                                setParamBindings((prev) => ({
                                  ...prev,
                                  [p.id]: e.target.value,
                                }))
                              }
                              aria-label={t("processing.vectorTools.bindParameter", {
                                name: p.label,
                              })}
                              className="h-6 max-w-[11rem] rounded border bg-background px-1.5 text-[11px]"
                            >
                              <option value="">{t("processing.vectorTools.bindNone")}</option>
                              {compatibleParams.map((ap) => (
                                <option key={ap.id} value={ap.id}>
                                  {ap.label} ({ap.id})
                                </option>
                              ))}
                            </select>
                          </div>
                        );
                      })}
                  </div>
                )}
              </div>
            )}

            {tool.supportsSidecar || tool.requiresSidecar ? (
              <div className="flex flex-col gap-1">
                <Label className="flex items-center gap-1.5 text-xs">
                  <Server className="h-3.5 w-3.5" /> {t("processing.vectorTools.engine")}
                </Label>
                <Select value={engine} onChange={(e) => setEngine(e.target.value as Engine)}>
                  {/* requiresSidecar tools (e.g. Reproject) have no working client
                      path, so don't let the user pick a dead-end engine. */}
                  <option value="client" disabled={tool.requiresSidecar}>
                    {t("processing.vectorTools.engineClient")}
                  </option>
                  {/* No sidecar engine in the Mac App Store build. */}
                  {!IS_MAS_BUILD && (
                    <option value="sidecar">{t("processing.vectorTools.engineSidecar")}</option>
                  )}
                  <option value="pyodide">{t("processing.vectorTools.enginePyodide")}</option>
                </Select>
                {engine === "sidecar" && sidecarAvailable === null ? (
                  <p className="text-xs text-muted-foreground">
                    {t("processing.vectorTools.checkingSidecar")}
                  </p>
                ) : null}
                {engine === "sidecar" && sidecarAvailable === false ? (
                  <p className="text-xs text-destructive">
                    {tool.requiresSidecar
                      ? t("processing.vectorTools.sidecarUnavailablePyodide")
                      : t("processing.vectorTools.sidecarUnavailableClient")}
                  </p>
                ) : null}
                {engine === "pyodide" ? (
                  <p className="text-xs text-muted-foreground">
                    {t("processing.vectorTools.pyodideNote")}
                  </p>
                ) : null}
              </div>
            ) : null}

            <div className="flex gap-2">
              <Button
                onClick={handleRun}
                disabled={running || (engine === "sidecar" && sidecarAvailable !== true)}
                className="gap-2"
              >
                {running ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Play className="h-4 w-4" />
                )}
                {t("processing.vectorTools.run")}
              </Button>
              {running ? (
                <Button variant="outline" onClick={handleCancel} className="gap-2">
                  <Square className="h-4 w-4" />
                  {t("processing.vectorTools.cancel")}
                </Button>
              ) : null}
            </div>

            <ScrollArea className="h-24 rounded-md border bg-muted/30 p-2 font-mono text-xs">
              {log.length === 0 ? (
                <span className="text-muted-foreground">
                  {t("processing.vectorTools.outputPlaceholder")}
                </span>
              ) : (
                log.map((line, index) => (
                  <div key={index} className="whitespace-pre-wrap">
                    {line}
                  </div>
                ))
              )}
              <div ref={logEndRef} />
            </ScrollArea>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
