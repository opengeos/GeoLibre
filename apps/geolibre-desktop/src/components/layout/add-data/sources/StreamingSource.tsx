import {
  DEFAULT_LAYER_STYLE,
  STREAMING_PROTOCOLS,
  useAppStore,
  type GeoLibreLayer,
  type StreamingGeofence,
  type StreamingProtocol,
} from "@geolibre/core";
import { Button, Input, Label, Select } from "@geolibre/ui";
import { Crosshair, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  approveStreamAutoConnect,
  buildCircleGeofence,
  buildStreamingLayerConfig,
} from "../../../../lib/streaming-runtime";
import { sniffDataUrl } from "../../../../lib/url-sniffer";
import { AddDataSourceForm, useAddDataSource } from "../shared";

interface StreamingSourceProps {
  initialUrl?: string;
}

/**
 * Add Data source for live `"streaming"` layers (WebSocket, Server-Sent Events,
 * MQTT over WebSocket, and OGC SensorThings API) with ring-buffered trails,
 * sliding temporal windows, and circular geofence enter/exit alert definitions.
 */
export function StreamingSource({ initialUrl }: StreamingSourceProps) {
  const { t } = useTranslation();
  const source = useAddDataSource(t("addData.streaming.defaultName"));
  const sniffedProtocol = initialUrl ? sniffDataUrl(initialUrl)?.streamingProtocol : undefined;

  const [protocol, setProtocol] = useState<StreamingProtocol>(sniffedProtocol ?? "websocket");
  const [url, setUrl] = useState(initialUrl ?? "");
  const [topic, setTopic] = useState("");
  const [entityIdField, setEntityIdField] = useState("id");
  const [timestampField, setTimestampField] = useState("timestamp");
  const [trailMaxPoints, setTrailMaxPoints] = useState("64");
  const [maxEntities, setMaxEntities] = useState("2000");
  const [temporalWindowSeconds, setTemporalWindowSeconds] = useState("");
  const [pollIntervalSeconds, setPollIntervalSeconds] = useState("10");

  const [geofences, setGeofences] = useState<StreamingGeofence[]>([]);
  const [fenceName, setFenceName] = useState("");
  const [fenceLon, setFenceLon] = useState("");
  const [fenceLat, setFenceLat] = useState("");
  const [fenceRadius, setFenceRadius] = useState("500");

  const handleUseMapCenter = () => {
    const view =
      source.shell.mapControllerRef.current?.readView() ?? useAppStore.getState().mapView;
    setFenceLon(view.center[0].toFixed(5));
    setFenceLat(view.center[1].toFixed(5));
  };

  const handleAddGeofence = () => {
    const lonStr = fenceLon.trim();
    const latStr = fenceLat.trim();
    const radiusStr = fenceRadius.trim();
    if (!lonStr || !latStr || !radiusStr) {
      source.setError(t("addData.streaming.invalidGeofence"));
      return;
    }
    const fence = buildCircleGeofence({
      id: `fence-${Date.now()}-${geofences.length + 1}`,
      name: fenceName || t("addData.streaming.defaultFenceName", { index: geofences.length + 1 }),
      lon: Number(lonStr),
      lat: Number(latStr),
      radiusMeters: Number(radiusStr),
    });
    if (!fence) {
      source.setError(t("addData.streaming.invalidGeofence"));
      return;
    }
    source.setError(null);
    setGeofences((prev) => [...prev, fence]);
    setFenceName("");
  };

  const handleSubmit = source.runSubmit(() => {
    const built = buildStreamingLayerConfig({
      protocol,
      url,
      topic,
      entityIdField,
      timestampField,
      trailMaxPoints,
      maxEntities,
      temporalWindowSeconds,
      pollIntervalSeconds,
      geofences,
    });
    if (!built.ok) {
      throw new Error(t(`addData.streaming.error.${built.code}`));
    }

    const layerId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? `streaming-${crypto.randomUUID()}`
        : `streaming-${Date.now()}`;

    const emptyFc = { type: "FeatureCollection" as const, features: [] };
    const layer: GeoLibreLayer = {
      id: layerId,
      name: source.layerName.trim() || t("addData.streaming.defaultName"),
      type: "streaming",
      visible: true,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE },
      source: { type: "geojson", data: emptyFc },
      geojson: emptyFc,
      streaming: built.config,
      metadata: {
        sourceKind: "streaming",
        protocol: built.config.protocol,
      },
    };
    approveStreamAutoConnect(layerId, built.config);
    source.addAndClose(layer);
  });

  const urlPlaceholder =
    protocol === "websocket"
      ? "wss://stream.example.com/positions"
      : protocol === "mqtt"
        ? "wss://broker.example.com:8084/mqtt"
        : protocol === "sse"
          ? "https://stream.example.com/events"
          : "https://frost.example.com/v1.1/Observations";

  return (
    <AddDataSourceForm
      layerName={source.layerName}
      onLayerNameChange={source.setLayerName}
      beforeLayerId={source.beforeLayerId}
      onBeforeLayerIdChange={source.setBeforeLayerId}
      onSubmit={handleSubmit}
      error={source.error}
      useServiceIcon
      submitDisabled={!url.trim()}
    >
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="streaming-protocol">{t("addData.streaming.protocol")}</Label>
          <Select
            id="streaming-protocol"
            value={protocol}
            onChange={(event) => setProtocol(event.target.value as StreamingProtocol)}
          >
            {STREAMING_PROTOCOLS.map((item) => (
              <option key={item} value={item}>
                {t(`addData.streaming.protocolOption.${item}`)}
              </option>
            ))}
          </Select>
        </div>

        {(protocol === "mqtt" || protocol === "sensorthings") && (
          <div className="space-y-1.5">
            <Label htmlFor="streaming-topic">
              {protocol === "mqtt"
                ? t("addData.streaming.mqttTopic")
                : t("addData.streaming.sensorThingsFilter")}
            </Label>
            <Input
              id="streaming-topic"
              value={topic}
              onChange={(event) => setTopic(event.target.value)}
              placeholder={protocol === "mqtt" ? "fleet/+/position" : "?$top=50"}
            />
          </div>
        )}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="streaming-url">{t("addData.streaming.endpointUrl")}</Label>
        <Input
          id="streaming-url"
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          placeholder={urlPlaceholder}
        />
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="streaming-entity-field">{t("addData.streaming.entityIdField")}</Label>
          <Input
            id="streaming-entity-field"
            value={entityIdField}
            onChange={(event) => setEntityIdField(event.target.value)}
            placeholder="id"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="streaming-time-field">{t("addData.streaming.timestampField")}</Label>
          <Input
            id="streaming-time-field"
            value={timestampField}
            onChange={(event) => setTimestampField(event.target.value)}
            placeholder="timestamp"
          />
        </div>
      </div>

      <div className="grid grid-cols-3 gap-2">
        <div className="space-y-1.5">
          <Label htmlFor="streaming-trail">{t("addData.streaming.trailMaxPoints")}</Label>
          <Input
            id="streaming-trail"
            type="number"
            min={1}
            max={2000}
            value={trailMaxPoints}
            onChange={(event) => setTrailMaxPoints(event.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="streaming-max-entities">{t("addData.streaming.maxEntities")}</Label>
          <Input
            id="streaming-max-entities"
            type="number"
            min={1}
            max={50000}
            value={maxEntities}
            onChange={(event) => setMaxEntities(event.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="streaming-window">{t("addData.streaming.temporalWindowSeconds")}</Label>
          <Input
            id="streaming-window"
            type="number"
            min={1}
            value={temporalWindowSeconds}
            onChange={(event) => setTemporalWindowSeconds(event.target.value)}
            placeholder={t("common.optional")}
          />
        </div>
      </div>

      {protocol === "sensorthings" && (
        <div className="space-y-1.5">
          <Label htmlFor="streaming-poll">{t("addData.streaming.pollIntervalSeconds")}</Label>
          <Input
            id="streaming-poll"
            type="number"
            min={1}
            value={pollIntervalSeconds}
            onChange={(event) => setPollIntervalSeconds(event.target.value)}
          />
        </div>
      )}

      <div className="space-y-2 rounded-md border border-border/70 bg-muted/30 p-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium">{t("addData.streaming.geofencesHeading")}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 gap-1 px-2 text-xs"
            onClick={handleUseMapCenter}
          >
            <Crosshair className="h-3 w-3" />
            {t("addData.streaming.useMapCenter")}
          </Button>
        </div>

        <div className="grid grid-cols-4 gap-1.5">
          <Input
            aria-label={t("addData.streaming.fenceName")}
            value={fenceName}
            onChange={(event) => setFenceName(event.target.value)}
            placeholder={t("addData.streaming.fenceName")}
            className="h-7 text-xs"
          />
          <Input
            aria-label={t("addData.streaming.fenceLon")}
            value={fenceLon}
            onChange={(event) => setFenceLon(event.target.value)}
            placeholder={t("addData.streaming.fenceLon")}
            className="h-7 text-xs"
          />
          <Input
            aria-label={t("addData.streaming.fenceLat")}
            value={fenceLat}
            onChange={(event) => setFenceLat(event.target.value)}
            placeholder={t("addData.streaming.fenceLat")}
            className="h-7 text-xs"
          />
          <div className="flex gap-1">
            <Input
              aria-label={t("addData.streaming.fenceRadius")}
              type="number"
              min={1}
              value={fenceRadius}
              onChange={(event) => setFenceRadius(event.target.value)}
              placeholder={t("addData.streaming.fenceRadiusPlaceholder")}
              className="h-7 text-xs"
            />
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="h-7 w-7 shrink-0"
              aria-label={t("addData.streaming.addFence")}
              onClick={handleAddGeofence}
            >
              <Plus className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        {geofences.length > 0 && (
          <ul className="space-y-1 text-xs">
            {geofences.map((fence) => (
              <li
                key={fence.id}
                className="flex items-center justify-between gap-2 rounded border border-border/60 bg-background px-2 py-1"
              >
                <span className="truncate">
                  {fence.kind === "circle"
                    ? t("addData.streaming.fenceCircleSummary", {
                        name: fence.name,
                        lon: fence.center[0].toFixed(3),
                        lat: fence.center[1].toFixed(3),
                        radius: fence.radiusMeters,
                      })
                    : fence.name}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-5 w-5 shrink-0"
                  aria-label={t("common.remove")}
                  onClick={() =>
                    setGeofences((prev) => prev.filter((item) => item.id !== fence.id))
                  }
                >
                  <Trash2 className="h-3 w-3" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </AddDataSourceForm>
  );
}
