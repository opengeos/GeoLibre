import { useAppStore, useLayersWhen } from "@geolibre/core";
import { rendererCapabilities, type MapEngine } from "@geolibre/map";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@geolibre/ui";
import { Database } from "lucide-react";
import { useCallback, useMemo, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { AddDataShellProvider } from "./add-data/context";
import { KIND_I18N_KEY } from "./add-data/constants";
import { ArcGISSource } from "./add-data/sources/ArcGISSource";
import { CadSource } from "./add-data/sources/CadSource";
import { CesiumIonSource } from "./add-data/sources/CesiumIonSource";
import { CzmlSource } from "./add-data/sources/CzmlSource";
import { KmlSource } from "./add-data/sources/KmlSource";
import { CityJsonSource } from "./add-data/sources/CityJsonSource";
import { IndoorGmlSource } from "./add-data/sources/IndoorGmlSource";
import { LandXmlSource } from "./add-data/sources/LandXmlSource";
import { DeckVizSource } from "./add-data/sources/DeckVizSource";
import { DelimitedTextSource } from "./add-data/sources/DelimitedTextSource";
import { GdbSource } from "./add-data/sources/GdbSource";
import { GeoBoundariesSource } from "./add-data/sources/GeoBoundariesSource";
import { GeoRssSource } from "./add-data/sources/GeoRssSource";
import { GpxSource } from "./add-data/sources/GpxSource";
import { IcebergSource } from "./add-data/sources/IcebergSource";
import { StreamingSource } from "./add-data/sources/StreamingSource";
import { WarehouseSource } from "./add-data/sources/WarehouseSource";
import { RasterSource } from "./add-data/sources/RasterSource";
import { ZarrSource } from "./add-data/sources/ZarrSource";
import { PmtilesSource } from "./add-data/sources/PmtilesSource";
import { MbtilesSource } from "./add-data/sources/MbtilesSource";
import { OgcFeaturesSource } from "./add-data/sources/OgcFeaturesSource";
import { OgcCoveragesSource } from "./add-data/sources/OgcCoveragesSource";
import { OgcVectorTilesSource } from "./add-data/sources/OgcVectorTilesSource";
import { PhotosSource } from "./add-data/sources/PhotosSource";
import { PolylineSource } from "./add-data/sources/PolylineSource";
import { PostgresSource } from "./add-data/sources/PostgresSource";
import { MssqlSource } from "./add-data/sources/MssqlSource";
import { VideoSource } from "./add-data/sources/VideoSource";
import { GeoPdfSource } from "./add-data/sources/GeoPdfSource";
import { WfsSource } from "./add-data/sources/WfsSource";
import { WcsSource } from "./add-data/sources/WcsSource";
import { WmsSource } from "./add-data/sources/WmsSource";
import { CswSource } from "./add-data/sources/CswSource";
import { WmtsSource } from "./add-data/sources/WmtsSource";
import { XyzSource } from "./add-data/sources/XyzSource";
import type { AddDataKind } from "./add-data/types";
import type { OpenAddDataPostgres } from "./add-data/open-add-data";
import type { OpenAddDataMssql } from "./add-data/open-add-data";
import { useMartinConnection } from "./add-data/useMartinConnection";

export type { AddDataKind } from "./add-data/types";

interface AddDataDialogProps {
  kind: AddDataKind | null;
  mapControllerRef: RefObject<MapEngine | null>;
  onOpenChange: (open: boolean) => void;
  /**
   * Deck.gl Layer kind to pre-select when the dialog opens as `deckgl-viz`
   * (e.g. a "3D model" menu entry opens it on the scenegraph layer type).
   */
  initialDeckVizKind?: string;
  /**
   * Connection (and optional table) to pre-select when the dialog opens as
   * `postgres` — set when the Browser panel opens a saved connection or a
   * clicked PostGIS table.
   */
  initialPostgres?: OpenAddDataPostgres;
  /** Saved SQL Server connection and table to pre-select when opening from Browser. */
  initialMssql?: OpenAddDataMssql;
  /** Service URL supplied by a browser-extension deep link. */
  initialUrl?: string;
  /**
   * The layer that deep link asked for — a WMS `LAYERS` value, a WFS feature
   * type, a vector tile source layer. Prefilled so the form the extension opens
   * is complete rather than an endpoint the user must still name a layer on.
   */
  initialLayer?: string;
  /** Style document accompanying a deep-linked vector tileset. */
  initialStyleUrl?: string;
  /** Search term a saved CSW connection was stored with. */
  initialKeyword?: string;
  /**
   * Access token for the ArcGIS source's Authentication field, such as one the
   * Add Data hub took out of a pasted URL.
   */
  initialToken?: string;
  /** Group this dialog session's layers are moved into, when opened via
   * "Add data to group". */
  targetGroupId?: string | null;
}

/**
 * Renders the active data-source subcomponent for the given kind. Each source
 * is self-contained: it owns its own form state and submit logic and reads the
 * shared services from the dialog shell via context.
 */
function renderSource(
  kind: AddDataKind,
  initialDeckVizKind: string | undefined,
  initialPostgres: OpenAddDataPostgres | undefined,
  initialMssql: OpenAddDataMssql | undefined,
  initialUrl: string | undefined,
  initialLayer: string | undefined,
  initialStyleUrl: string | undefined,
  initialKeyword: string | undefined,
  initialToken: string | undefined,
) {
  switch (kind) {
    case "xyz":
      return <XyzSource initialUrl={initialUrl} />;
    case "cesium-ion":
      return <CesiumIonSource />;
    case "czml":
      return <CzmlSource initialUrl={initialUrl} />;
    case "kml":
      return <KmlSource initialUrl={initialUrl} />;
    case "wcs":
      return <WcsSource initialUrl={initialUrl} />;
    case "wms":
      return <WmsSource initialUrl={initialUrl} initialLayers={initialLayer} />;
    case "csw":
      return <CswSource initialUrl={initialUrl} initialKeyword={initialKeyword} />;
    case "wfs":
      return <WfsSource initialUrl={initialUrl} initialTypeName={initialLayer} />;
    case "wmts":
      return <WmtsSource initialUrl={initialUrl} />;
    case "ogc-features":
      return <OgcFeaturesSource initialUrl={initialUrl} />;
    case "ogc-coverages":
      return <OgcCoveragesSource initialUrl={initialUrl} />;
    case "ogc-vector-tiles":
      return (
        <OgcVectorTilesSource
          initialUrl={initialUrl}
          initialStyleUrl={initialStyleUrl}
          initialSourceLayers={initialLayer}
        />
      );
    case "gpx":
      return <GpxSource />;
    case "geopdf":
      return <GeoPdfSource />;
    case "landxml":
      return <LandXmlSource />;
    case "cityjson":
      return <CityJsonSource />;
    case "indoorgml":
      return <IndoorGmlSource />;
    case "georss":
      return <GeoRssSource />;
    case "geoboundaries":
      return <GeoBoundariesSource />;
    case "delimited-text":
      return <DelimitedTextSource initialUrl={initialUrl} />;
    case "cad":
      return <CadSource />;
    case "gdb":
      return <GdbSource />;
    case "photos":
      return <PhotosSource />;
    case "raster":
      return <RasterSource initialUrl={initialUrl} />;
    case "zarr":
      return <ZarrSource initialUrl={initialUrl} />;
    case "pmtiles":
      return <PmtilesSource initialUrl={initialUrl} />;
    case "mbtiles":
      return <MbtilesSource />;
    case "polyline":
      return <PolylineSource />;
    case "arcgis":
      return <ArcGISSource initialUrl={initialUrl} initialToken={initialToken} />;
    case "postgres":
      return <PostgresSource initialPostgres={initialPostgres} />;
    case "mssql":
      return <MssqlSource initialMssql={initialMssql} />;
    case "iceberg":
      return <IcebergSource />;
    case "warehouse":
      return <WarehouseSource initialUrl={initialUrl} />;
    case "streaming":
      return <StreamingSource initialUrl={initialUrl} />;
    case "video":
      return <VideoSource />;
    case "deckgl-viz":
      return <DeckVizSource initialDeckVizKind={initialDeckVizKind} />;
    default:
      return null;
  }
}

/**
 * Shell for the Add Data dialog. Owns the cross-cutting state (submit-in-progress,
 * the Martin connection that must survive source remounts) and exposes shared
 * services to the per-source subcomponents through context.
 */
export function AddDataDialog({
  kind,
  mapControllerRef,
  onOpenChange,
  initialDeckVizKind,
  initialPostgres,
  initialMssql,
  initialUrl,
  initialLayer,
  initialStyleUrl,
  initialKeyword,
  initialToken,
  targetGroupId = null,
}: AddDataDialogProps) {
  const { t } = useTranslation();
  const open = kind !== null;
  const addLayer = useAppStore((s) => s.addLayer);
  // Layers are only read while the dialog is open; closed, it stays mounted
  // without re-rendering on layer edits.
  const existingLayers = useLayersWhen(open);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const martin = useMartinConnection();

  const nativeGlobe = useAppStore((s) => rendererCapabilities(s.primaryRenderer).nativeDataSources);

  const title =
    kind === "raster"
      ? t("toolbar.item.rasterLayer")
      : kind === "zarr"
        ? t("toolbar.item.zarrLayer")
        : kind === "pmtiles"
          ? t("toolbar.item.pmtilesLayer")
          : kind
            ? t(`addData.kind.${KIND_I18N_KEY[kind]}.label`)
            : t("addData.title");
  // KML/KMZ is the one kind whose loader differs by renderer: native on the
  // globe, converted to map layers elsewhere.
  const description =
    kind === "kml" && !nativeGlobe
      ? t("addData.kml.mapDescription")
      : kind && kind !== "pmtiles" && kind !== "zarr" && kind !== "raster"
        ? t(`addData.kind.${KIND_I18N_KEY[kind]}.description`)
        : "";

  const closeDialog = useCallback(() => {
    martin.stopTransient();
    onOpenChange(false);
  }, [martin, onOpenChange]);

  const handleOpenChange = (next: boolean) => {
    if (!next && isSubmitting) return;
    if (!next) martin.stopTransient();
    onOpenChange(next);
  };

  // Memoized so context consumers (the source forms) only re-render when shell
  // state actually changes, not on every shell render. Effective because
  // `martin` and `closeDialog` are stable across renders (see their hooks).
  const contextValue = useMemo(
    () => ({
      mapControllerRef,
      addLayer,
      existingLayers,
      isSubmitting,
      setIsSubmitting,
      closeDialog,
      martin,
      targetGroupId,
    }),
    [mapControllerRef, addLayer, existingLayers, isSubmitting, closeDialog, martin, targetGroupId],
  );

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Database className="h-4 w-4" />
            {title}
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        {kind ? (
          <AddDataShellProvider value={contextValue}>
            {renderSource(
              kind,
              initialDeckVizKind,
              initialPostgres,
              initialMssql,
              initialUrl,
              initialLayer,
              initialStyleUrl,
              initialKeyword,
              initialToken,
            )}
          </AddDataShellProvider>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
