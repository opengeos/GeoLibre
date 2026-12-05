import { shouldZoomToNewLayers, unionLonLatExtents, type GeoLibreLayer } from "@geolibre/core";
import { getLayerBounds } from "@geolibre/map";
import { Button, Input, Label, Select } from "@geolibre/ui";
import { FileUp } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  CityJsonError,
  exceedsByteLimit,
  parseCityJson,
  type CityJsonModel,
} from "../../../../lib/cityjson";
import { ResponseLimitError } from "../../../../lib/bounded-response";
import {
  buildCityJsonImport,
  CityJsonImportError,
  type CityJsonDisplay,
  type CityJsonImport,
} from "../../../../lib/cityjson-import";
import {
  FileTooLargeError,
  openLocalDataFileWithFallback,
} from "../../../../lib/file-io/file-dialogs";
import {
  createBaseLayer,
  errorMessage,
  fileNameFromPath,
  layerNameFromPath,
  proxyFeedRequestUrl,
  readLimitedBody,
} from "../helpers";
import { AddDataSourceForm, useAddDataSource } from "../shared";
import type { CityJsonMode } from "../types";

interface SelectedCityJson {
  path: string;
  model: CityJsonModel;
}

const CITYJSON_MAX_BYTES = 200 * 1024 * 1024;

/** `rotterdam.city.json` becomes `rotterdam`. */
function cityLayerName(path: string, fallback: string): string {
  return layerNameFromPath(path, fallback).replace(/\.city$/i, "") || fallback;
}

/**
 * Add a CityJSON city model, either as its 3D surfaces or as object footprints
 * with the volumes extruded to their heights.
 */
export function CityJsonSource() {
  const { t } = useTranslation();
  const [defaultName] = useState(() => t("addData.cityjson.defaultName"));
  const source = useAddDataSource(defaultName);
  const [mode, setMode] = useState<CityJsonMode>("file");
  const [url, setUrl] = useState("");
  const [selectedFile, setSelectedFile] = useState<SelectedCityJson | null>(null);
  const [sourceCrs, setSourceCrs] = useState("");
  const [display, setDisplay] = useState<CityJsonDisplay>("surfaces");
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);

  const parse = (text: string): CityJsonModel => {
    try {
      return parseCityJson(text);
    } catch (error) {
      if (error instanceof CityJsonError) {
        throw new Error(t(`addData.cityjson.error.${error.code}`));
      }
      throw error;
    }
  };

  const handleChooseFile = async () => {
    source.setError(null);
    try {
      const result = await openLocalDataFileWithFallback({
        filters: [{ name: "CityJSON", extensions: ["json", "cityjson"] }],
        accept: ".json,.cityjson",
        readText: true,
        maxBytes: CITYJSON_MAX_BYTES,
      });
      if (!result) return;
      if (!result.text) throw new Error(t("addData.cityjson.error.fileMissing"));
      if (exceedsByteLimit(result.text, CITYJSON_MAX_BYTES)) {
        throw new Error(t("addData.cityjson.error.tooLarge"));
      }
      const model = parse(result.text);
      // A CRS typed for the previous file doesn't apply to this one.
      if (selectedFile) setSourceCrs("");
      setSelectedFile({ path: result.path, model });
      source.setLayerName((current) =>
        current.trim() && current !== defaultName
          ? current
          : cityLayerName(result.path, defaultName),
      );
    } catch (error) {
      // Its CRS override goes with it.
      if (selectedFile) setSourceCrs("");
      setSelectedFile(null);
      source.setError(
        error instanceof FileTooLargeError
          ? t("addData.cityjson.error.tooLarge")
          : errorMessage(error, t("addData.cityjson.error.read")),
      );
    }
  };

  const readSource = async (signal: AbortSignal): Promise<SelectedCityJson> => {
    if (mode === "file") {
      if (!selectedFile) throw new Error(t("addData.cityjson.error.chooseFile"));
      return selectedFile;
    }
    let sourceUrl: URL;
    try {
      sourceUrl = new URL(url.trim());
    } catch {
      throw new Error(t("addData.cityjson.error.url"));
    }
    if (sourceUrl.protocol !== "http:" && sourceUrl.protocol !== "https:") {
      throw new Error(t("addData.cityjson.error.url"));
    }
    const path = sourceUrl.toString();
    const response = await fetch(proxyFeedRequestUrl(path), { signal });
    if (!response.ok) {
      throw new Error(t("addData.common.requestFailed", { status: response.status }));
    }
    let bytes: Uint8Array;
    try {
      bytes = await readLimitedBody(response, CITYJSON_MAX_BYTES);
    } catch (error) {
      if (error instanceof ResponseLimitError) {
        throw new Error(t("addData.cityjson.error.tooLarge"));
      }
      throw error;
    }
    return { path, model: parse(new TextDecoder().decode(bytes)) };
  };

  const addCityModel = async (signal: AbortSignal) => {
    const { path, model } = await readSource(signal);
    signal.throwIfAborted();
    let built: CityJsonImport;
    try {
      built = await buildCityJsonImport(model, {
        display,
        crs: sourceCrs,
        signal,
        onProgress: (done, total) => setProgress({ done, total }),
      });
    } catch (error) {
      if (error instanceof CityJsonImportError) {
        throw new Error(t(`addData.cityjson.error.${error.code}`, { crs: error.crs }));
      }
      throw error;
    }
    const { instances, pointsAndLines, appearance, invalidObjects, invalidGeometries } =
      model.skipped;
    if (instances || pointsAndLines || appearance) {
      console.warn("[CityJSON] Not drawn:", model.skipped);
    }
    if (invalidObjects)
      console.warn(`[CityJSON] ${invalidObjects} city objects could not be read.`);
    if (invalidGeometries) {
      console.warn(`[CityJSON] ${invalidGeometries} geometries could not be read.`);
    }
    if (built.assumedLongitudeLatitude) {
      console.warn("[CityJSON] No CRS named: reading longitude/latitude.");
    }
    if (built.terrainLeftOut) {
      console.warn(
        `[CityJSON] ${built.terrainLeftOut} terrain objects are only drawn as 3D surfaces.`,
      );
    }
    if (built.partials) console.warn(`[CityJSON] ${built.partials} footprints are incomplete.`);
    if (built.hulls) {
      console.warn(`[CityJSON] ${built.hulls} footprints are the convex hull of their points.`);
    }

    const baseName = source.layerName.trim() || defaultName;
    const layers: GeoLibreLayer[] = [];
    for (const { kind, geojson, style, metadata } of built.layers) {
      const base = createBaseLayer(
        t(`addData.cityjson.layer.${kind}`, { name: baseName }),
        "geojson",
        { type: "geojson", url: path },
        {
          sourceKind: "cityjson",
          cityJsonVersion: model.version,
          sourceCrs: `EPSG:${built.code}`,
          featureCount: geojson.features.length,
          ...metadata,
        },
        { geojson, pendingLayers: layers },
      );
      layers.push({ ...base, style: { ...base.style, ...style }, geojson, sourcePath: path });
    }

    for (const layer of layers) source.shell.addLayer(layer, source.beforeLayer);
    if (shouldZoomToNewLayers()) {
      // Joined the short way round, for layers on both sides of the antimeridian.
      const bounds = unionLonLatExtents(
        layers
          .map((layer) => getLayerBounds(layer))
          .filter((item): item is [number, number, number, number] => !!item),
      );
      if (bounds) source.shell.mapControllerRef.current?.fitBounds(bounds);
    }
    source.shell.closeDialog();
  };

  const handleSubmit = source.runSubmit(async () => {
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      await addCityModel(controller.signal);
    } catch (error) {
      // Cancelling isn't a failure to report.
      if (!controller.signal.aborted) throw error;
    } finally {
      setProgress(null);
    }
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
    >
      <div className="space-y-3">
        <div className="space-y-1.5">
          <Label htmlFor="cityjson-mode">{t("addData.common.sourceType")}</Label>
          <Select
            id="cityjson-mode"
            disabled={source.isSubmitting}
            value={mode}
            onChange={(event) => {
              setMode(event.target.value as CityJsonMode);
              setSelectedFile(null);
            }}
          >
            <option value="file">{t("addData.cityjson.file")}</option>
            <option value="url">{t("addData.cityjson.url")}</option>
          </Select>
        </div>

        {mode === "file" ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={handleChooseFile}
              disabled={source.isSubmitting}
            >
              <FileUp className="me-2 h-3.5 w-3.5" />
              {t("addData.common.chooseFile")}
            </Button>
            <span className="min-w-0 truncate text-xs text-muted-foreground">
              {selectedFile
                ? fileNameFromPath(selectedFile.path)
                : t("addData.common.noFileSelected")}
            </span>
          </div>
        ) : (
          <div className="space-y-1.5">
            <Label htmlFor="cityjson-url">{t("addData.cityjson.url")}</Label>
            <Input
              id="cityjson-url"
              placeholder={t("addData.cityjson.urlPlaceholder")}
              value={url}
              onChange={(event) => setUrl(event.target.value)}
            />
          </div>
        )}

        {selectedFile ? (
          <div className="rounded-md border border-border/60 bg-muted/30 p-3 text-xs">
            {t("addData.cityjson.summary", { count: selectedFile.model.objects.length })}
          </div>
        ) : null}

        {source.isSubmitting ? (
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span role="status">
              {progress
                ? t("addData.cityjson.progress", { done: progress.done, total: progress.total })
                : t("addData.cityjson.reading")}
            </span>
            <Button type="button" variant="outline" onClick={() => abortRef.current?.abort()}>
              {t("addData.cityjson.stop")}
            </Button>
          </div>
        ) : null}

        <div className="space-y-1.5">
          <Label htmlFor="cityjson-display">{t("addData.cityjson.display")}</Label>
          <Select
            id="cityjson-display"
            value={display}
            disabled={source.isSubmitting}
            onChange={(event) => setDisplay(event.target.value as CityJsonDisplay)}
          >
            <option value="surfaces">{t("addData.cityjson.displaySurfaces")}</option>
            <option value="footprints">{t("addData.cityjson.displayFootprints")}</option>
          </Select>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="cityjson-crs">{t("addData.cityjson.crs")}</Label>
          <Input
            id="cityjson-crs"
            value={sourceCrs}
            placeholder={selectedFile?.model.referenceSystem ?? "EPSG:28992"}
            onChange={(event) => setSourceCrs(event.target.value)}
          />
          <p className="text-xs text-muted-foreground">{t("addData.cityjson.crsHelp")}</p>
        </div>
      </div>
    </AddDataSourceForm>
  );
}
