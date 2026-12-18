import { Button, Input, Label } from "@geolibre/ui";
import { addRasterToMap } from "@geolibre/plugins/maplibre-raster";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { createAppAPI } from "../../../../hooks/usePlugins";
import { isRecoverableNonTiledRasterError } from "@geolibre/plugins/non-tiled-raster-error";
import { startProjectImportSession } from "../../../../lib/project-import-session";
import {
  attachCrsTransformMetadata,
  confirmRasterCrsBeforePlace,
  consumePendingRasterCrsTransform,
  rememberPendingRasterCrsTransform,
} from "../../../../lib/raster-crs-guard";
import { isTauri, openLocalDataFileWithFallback } from "../../../../lib/tauri-io";
import { fileNameFromPath, layerNameFromPath } from "../helpers";
import { AddDataSourceForm, useAddDataSource } from "../shared";

interface RasterSourceProps {
  initialUrl?: string;
}

export function RasterSource({ initialUrl }: RasterSourceProps) {
  const { t } = useTranslation();
  const [defaultName] = useState(() => t("toolbar.item.rasterLayer"));
  const source = useAddDataSource(defaultName);
  const [url, setUrl] = useState(initialUrl ?? "");
  const [file, setFile] = useState<{ file: File; localPath?: string } | null>(null);
  const choose = async () => {
    source.setError(null);
    try {
      const selected = await openLocalDataFileWithFallback({
        filters: [{ name: "GeoTIFF", extensions: ["tif", "tiff"] }],
        accept: ".tif,.tiff",
        readBinary: true,
      });
      if (!selected?.data) return;
      const name = fileNameFromPath(selected.path) || "raster.tif";
      setFile({
        file: new File([selected.data], name),
        localPath: isTauri() ? selected.path : undefined,
      });
      setUrl("");
      source.setLayerName((current) =>
        current.trim() && current !== defaultName
          ? current
          : layerNameFromPath(selected.path, defaultName),
      );
    } catch (error) {
      source.setError(error instanceof Error ? error.message : String(error));
    }
  };
  const submit = source.runSubmit(async () => {
    let input: File | string;
    if (file) input = file.file;
    else {
      try {
        const address = new URL(url.trim());
        // s3:// is read with a configured S3 connection's credentials, or
        // anonymously from the public endpoint when none covers the bucket.
        if (!["http:", "https:", "s3:"].includes(address.protocol))
          throw new Error("Unsupported protocol");
        input = address.href;
      } catch {
        throw new Error(t("addData.raster.errorSource"));
      }
    }
    const layerName = source.layerName.trim() || defaultName;
    const session = startProjectImportSession();
    try {
      const crsCheck = await confirmRasterCrsBeforePlace(input, layerName, {
        signal: session.signal,
      });
      if (!crsCheck.proceed || session.signal.aborted) return;
      const rasterId = `raster-${crypto.randomUUID().slice(0, 8)}`;
      rememberPendingRasterCrsTransform(rasterId, crsCheck.record);
      try {
        const layerId = await addRasterToMap(createAppAPI(source.shell.mapControllerRef), input, {
          id: rasterId,
          name: layerName,
          localPath: file?.localPath,
          beforeId: source.beforeLayer ?? undefined,
          signal: session.signal,
        });
        if (session.signal.aborted) {
          consumePendingRasterCrsTransform(rasterId);
          return;
        }
        attachCrsTransformMetadata(layerId, crsCheck.record);
        source.shell.closeDialog();
      } catch (error) {
        if (session.signal.aborted || !isRecoverableNonTiledRasterError(error)) {
          consumePendingRasterCrsTransform(rasterId);
        }
        if (session.signal.aborted) return;
        throw error;
      }
    } finally {
      session.dispose();
    }
  });
  return (
    <AddDataSourceForm
      layerName={source.layerName}
      onLayerNameChange={source.setLayerName}
      beforeLayerId={source.beforeLayerId}
      onBeforeLayerIdChange={source.setBeforeLayerId}
      onSubmit={submit}
      error={source.error}
      submitDisabled={source.isSubmitting || (!file && !url.trim())}
    >
      <div>
        <Button type="button" variant="outline" onClick={choose}>
          {t("addData.common.chooseFile")}
        </Button>
        <span className="ms-2 text-xs">
          {file?.file.name ?? t("addData.common.noFileSelected")}
        </span>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="raster-url">{t("toolbar.item.urlLabel")}</Label>
        <Input
          id="raster-url"
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            setFile(null);
          }}
          placeholder={t("addData.raster.urlPlaceholder")}
        />
      </div>
    </AddDataSourceForm>
  );
}
