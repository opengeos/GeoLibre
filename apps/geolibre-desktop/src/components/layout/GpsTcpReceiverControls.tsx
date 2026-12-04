/**
 * TCP (network) NMEA receiver controls for GPS Tracking (issue #3828).
 * Connects to a local relay app (127.0.0.1), gpsd (port 2947), RTKLIB
 * str2str/RTKNAVI, or a network receiver through the Rust TCP client.
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Input, Label } from "@geolibre/ui";
import { Network } from "lucide-react";
import {
  DEFAULT_TCP_NMEA_PORT,
  GPSD_DEFAULT_PORT,
  loadTcpNmeaConfig,
  normalizeTcpNmeaConfig,
  saveTcpNmeaConfig,
  tcpNmeaConfigProblem,
  type TcpNmeaConfig,
} from "../../lib/gnss-tcp";

interface TcpReceiverControlsProps {
  connecting: boolean;
  disabled: boolean;
  onConnect: (config: TcpNmeaConfig) => void;
}

/** Host/port/gpsd form persisted across sessions for TCP NMEA streams. */
export function TcpReceiverControls({ connecting, disabled, onConnect }: TcpReceiverControlsProps) {
  const { t } = useTranslation();
  const [config, setConfig] = useState<TcpNmeaConfig>(loadTcpNmeaConfig);

  const update = (patch: Partial<TcpNmeaConfig>) => {
    setConfig((prev) => {
      const next = { ...prev, ...patch };
      saveTcpNmeaConfig(next);
      return next;
    });
  };

  const toggleGpsd = (checked: boolean) => {
    setConfig((prev) => {
      let port = prev.port;
      if (checked && (port === DEFAULT_TCP_NMEA_PORT || !port)) port = GPSD_DEFAULT_PORT;
      else if (!checked && port === GPSD_DEFAULT_PORT) port = DEFAULT_TCP_NMEA_PORT;
      const next = { ...prev, gpsd: checked, port };
      saveTcpNmeaConfig(next);
      return next;
    });
  };

  const problem = tcpNmeaConfigProblem(config);

  const connect = () => {
    if (problem != null) return;
    const normalized = normalizeTcpNmeaConfig(config);
    setConfig(normalized);
    saveTcpNmeaConfig(normalized);
    onConnect(normalized);
  };

  return (
    <div className="space-y-2 rounded-md border p-2">
      <div className="text-sm font-medium">{t("gps.nmeaTcpTitle")}</div>
      <div className="flex gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <Label htmlFor="gps-nmea-tcp-host" className="text-xs font-normal text-muted-foreground">
            {t("gps.nmeaTcpHost")}
          </Label>
          <Input
            id="gps-nmea-tcp-host"
            value={config.host}
            disabled={disabled}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="127.0.0.1"
            onChange={(e) => update({ host: e.target.value })}
          />
        </div>
        <div className="w-24 space-y-1">
          <Label htmlFor="gps-nmea-tcp-port" className="text-xs font-normal text-muted-foreground">
            {t("gps.nmeaTcpPort")}
          </Label>
          <Input
            id="gps-nmea-tcp-port"
            inputMode="numeric"
            value={config.port || ""}
            disabled={disabled}
            placeholder={String(config.gpsd ? GPSD_DEFAULT_PORT : DEFAULT_TCP_NMEA_PORT)}
            onChange={(e) => update({ port: Number(e.target.value.replace(/\D/g, "")) })}
          />
        </div>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={config.gpsd}
          disabled={disabled}
          onChange={(e) => toggleGpsd(e.target.checked)}
        />
        {t("gps.nmeaTcpGpsd")}
      </label>
      <Button size="sm" disabled={disabled || problem != null} onClick={connect}>
        <Network className="me-1 h-3.5 w-3.5" />
        {connecting ? t("gps.nmeaConnecting") : t("gps.nmeaTcpConnect")}
      </Button>
      {problem && config.host.trim() !== "" && (
        <p className="text-xs text-muted-foreground">{t(`gps.${problem}`)}</p>
      )}
      <p className="text-xs text-muted-foreground">{t("gps.nmeaTcpHint")}</p>
    </div>
  );
}
