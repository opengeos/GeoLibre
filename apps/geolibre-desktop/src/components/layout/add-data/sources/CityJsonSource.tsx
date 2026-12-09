import { Button, Input, Label, Select } from "@geolibre/ui";
import { FileUp } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ResponseLimitError } from "../../../../lib/bounded-response";
import { isZipData, type CityTextureImages } from "../../../../lib/city-model-zip";
import { CITYJSON_MAX_BYTES, exceedsByteLimit, type CityJsonModel } from "../../../../lib/cityjson";
import type { CityJsonDisplay } from "../../../../lib/cityjson-import";
import { cityJsonHasMaterials, cityJsonLods } from "../../../../lib/cityjson-surfaces";
import {
  FileTooLargeError,
  openLocalDataFileWithFallback,
} from "../../../../lib/file-io/file-dialogs";
import {
  addCityLayers,
  buildCityJsonLayers,
  cityLayerName,
  notifyCityJsonWarnings,
  readCityArchive,
  readCityModel,
  zoomToCityLayers,
} from "../cityjson-add";
import { errorMessage, fileNameFromPath, proxyFeedRequestUrl, readLimitedBody } from "../helpers";
import { AddDataSourceForm, useAddDataSource } from "../shared";
import type { CityJsonMode } from "../types";

interface SelectedCityJson {
  path: string;
  model: CityJsonModel;
  /** The texture images, when the source is a ZIP. */
  images?: CityTextureImages;
  /** The file as read, kept only when it has themes to read it again under. */
  raw?: string | Uint8Array;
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
  const [lod, setLod] = useState("");
  const [materials, setMaterials] = useState(true);
  const [textures, setTextures] = useState(true);
  // "" is the file's own choice (the first theme of its materials and of its textures);
  // else the place of the theme in the model's `themes`, whose unnamed one is "".
  const [theme, setTheme] = useState("");
  // True from choosing a file until it is read: it can take seconds.
  const [reading, setReading] = useState(false);
  // The dialog renders on every progress step: walk the model once.
  const lods = useMemo(
    () => (selectedFile ? cityJsonLods(selectedFile.model) : []),
    [selectedFile],
  );

  const hasMaterials = useMemo(
    () => !!selectedFile && cityJsonHasMaterials(selectedFile.model),
    [selectedFile],
  );

  const readRaw = async (raw: string | Uint8Array, appearance?: string) =>
    typeof raw === "string"
      ? { model: await readCityModel(raw, t, appearance) }
      : await readCityArchive(raw, t, appearance);

  // The theme colors and textures the faces as they are read: read the file again.
  const handleThemeChange = async (value: string) => {
    if (!selectedFile?.raw) return;
    source.setError(null);
    const previous = theme;
    setTheme(value);
    setReading(true);
    try {
      // The read blocks the page: let it paint "Reading…" and the disabled buttons first.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const read = await readRaw(
        selectedFile.raw,
        value === "" ? undefined : selectedFile.model.themes?.[Number(value)],
      );
      setSelectedFile((current) => (current ? { ...current, ...read } : current));
    } catch (error) {
      // The model on hand is still the previous theme's.
      setTheme(previous);
      source.setError(errorMessage(error, t("addData.cityjson.error.read")));
    } finally {
      setReading(false);
    }
  };

  const handleChooseFile = async () => {
    source.setError(null);
    setReading(true);
    try {
      const result = await openLocalDataFileWithFallback({
        filters: [
          { name: "CityGML / CityJSON", extensions: ["json", "cityjson", "gml", "xml", "zip"] },
        ],
        accept: ".json,.cityjson,.gml,.xml,.zip",
        readText: true,
        binaryExtensions: ["zip"],
        maxBytes: CITYJSON_MAX_BYTES,
      });
      if (!result) return;
      setLod("");
      setMaterials(true);
      setTextures(true);
      setTheme("");
      let raw: string | Uint8Array;
      if (result.data) {
        raw = new Uint8Array(result.data);
      } else {
        if (!result.text) throw new Error(t("addData.cityjson.error.fileMissing"));
        if (exceedsByteLimit(result.text, CITYJSON_MAX_BYTES)) {
          throw new Error(t("addData.cityjson.error.tooLarge"));
        }
        raw = result.text;
      }
      const read = await readRaw(raw);
      // A CRS typed for the previous file doesn't apply to this one.
      if (selectedFile) setSourceCrs("");
      setSelectedFile({
        path: result.path,
        ...(read.model.themes ? { raw } : {}),
        ...read,
      });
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
    } finally {
      setReading(false);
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
    if (isZipData(bytes)) return { path, ...(await readCityArchive(bytes, t)) };
    return { path, model: await readCityModel(new TextDecoder().decode(bytes), t) };
  };

  const addCityModel = async (signal: AbortSignal) => {
    const { path, model, images } = await readSource(signal);
    signal.throwIfAborted();
    const name = source.layerName.trim() || defaultName;
    const { layers, warnings } = await buildCityJsonLayers(
      model,
      { path, name, t },
      {
        display,
        // A level left from another file must not apply to this one.
        lod: lods.includes(lod) ? lod : undefined,
        materials,
        images,
        textures,
        crs: sourceCrs,
        signal,
        onProgress: (done, total) => setProgress({ done, total }),
      },
    );
    addCityLayers(
      layers,
      name,
      (layer) => source.shell.addLayer(layer, source.beforeLayer),
      source.shell.targetGroupId,
      source.beforeLayer,
    );
    notifyCityJsonWarnings(name, warnings, t);
    zoomToCityLayers(layers, source.shell.mapControllerRef.current);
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
      submitDisabled={source.isSubmitting || reading}
    >
      <div className="space-y-3">
        <div className="space-y-1.5">
          <Label htmlFor="cityjson-mode">{t("addData.common.sourceType")}</Label>
          <Select
            id="cityjson-mode"
            disabled={source.isSubmitting || reading}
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
              disabled={source.isSubmitting || reading}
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

        {reading ? (
          <p role="status" className="text-xs text-muted-foreground">
            {t("addData.cityjson.reading")}
          </p>
        ) : null}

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

        {display === "surfaces" && lods.length > 1 ? (
          <div className="space-y-1.5">
            <Label htmlFor="cityjson-lod">{t("addData.cityjson.lod")}</Label>
            <Select id="cityjson-lod" value={lod} onChange={(event) => setLod(event.target.value)}>
              <option value="">{t("addData.cityjson.lodHighest")}</option>
              {lods.map((item) => (
                <option key={item} value={item}>
                  {t("addData.cityjson.lodValue", { lod: item })}
                </option>
              ))}
            </Select>
            <p className="text-xs text-muted-foreground">{t("addData.cityjson.lodHelp")}</p>
          </div>
        ) : null}

        {/* A URL's model is only read when it is added: offer the choice up front. */}
        {display === "surfaces" && (mode === "url" || hasMaterials) ? (
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={materials}
              disabled={source.isSubmitting}
              onChange={(event) => setMaterials(event.target.checked)}
            />
            {t("addData.cityjson.materials")}
          </label>
        ) : null}

        {/* As with materials, a URL's ZIP is only read when it is added. */}
        {display === "surfaces" &&
        (mode === "url" || Object.keys(selectedFile?.images?.urls ?? {}).length > 0) ? (
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={textures}
              disabled={source.isSubmitting}
              onChange={(event) => setTextures(event.target.checked)}
            />
            {t("addData.cityjson.textures")}
          </label>
        ) : null}

        {display === "surfaces" &&
        mode === "file" &&
        selectedFile?.model.themes &&
        (materials || textures) ? (
          <div className="space-y-1.5">
            <Label htmlFor="cityjson-theme">{t("addData.cityjson.theme")}</Label>
            <Select
              id="cityjson-theme"
              value={theme}
              disabled={source.isSubmitting || reading}
              onChange={(event) => void handleThemeChange(event.target.value)}
            >
              <option value="">{t("addData.cityjson.themeDefault")}</option>
              {selectedFile.model.themes.map((item, index) => (
                <option key={item} value={String(index)}>
                  {item || t("addData.cityjson.themeUnnamed")}
                </option>
              ))}
            </Select>
            <p className="text-xs text-muted-foreground">{t("addData.cityjson.themeHelp")}</p>
          </div>
        ) : null}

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
