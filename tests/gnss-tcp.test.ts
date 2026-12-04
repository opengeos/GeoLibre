import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_TCP_NMEA_CONFIG,
  DEFAULT_TCP_NMEA_HOST,
  DEFAULT_TCP_NMEA_PORT,
  loadTcpNmeaConfig,
  normalizeTcpNmeaConfig,
  saveTcpNmeaConfig,
  tcpNmeaConfigProblem,
} from "../apps/geolibre-desktop/src/lib/gnss-tcp";

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => {
      data.delete(key);
    },
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

describe("gnss-tcp config", () => {
  it("normalizes pasted schemes, paths, and host:port forms including IPv6", () => {
    assert.deepEqual(
      normalizeTcpNmeaConfig({
        host: "  tcp://192.168.1.25:2947/stream ",
        port: 10110,
        gpsd: true,
      }),
      { host: "192.168.1.25", port: 2947, gpsd: true },
    );

    assert.deepEqual(
      normalizeTcpNmeaConfig({
        host: "[::1]:2947",
        port: 10110,
        gpsd: false,
      }),
      { host: "[::1]", port: 2947, gpsd: false },
    );
  });

  it("validates host and port constraints", () => {
    assert.equal(tcpNmeaConfigProblem(DEFAULT_TCP_NMEA_CONFIG), null);
    assert.equal(tcpNmeaConfigProblem({ host: "[::1]", port: 2947, gpsd: true }), null);
    assert.equal(tcpNmeaConfigProblem({ host: "  ", port: 2947, gpsd: false }), "tcpNeedsHost");
    assert.equal(
      tcpNmeaConfigProblem({ host: "127.0.0.1", port: 0, gpsd: false }),
      "tcpBadPort",
    );
    assert.equal(
      tcpNmeaConfigProblem({ host: "127.0.0.1", port: 70000, gpsd: false }),
      "tcpBadPort",
    );
    assert.equal(
      tcpNmeaConfigProblem({ host: "bad host", port: 2947, gpsd: false }),
      "tcpBadCharacters",
    );
    assert.equal(
      tcpNmeaConfigProblem({ host: "bad\nhost", port: 2947, gpsd: false }),
      "tcpBadCharacters",
    );
    assert.equal(
      tcpNmeaConfigProblem({ host: "::1", port: 2947, gpsd: false }),
      "tcpBadHost",
    );
    assert.equal(
      tcpNmeaConfigProblem({ host: "[]", port: 2947, gpsd: false }),
      "tcpBadHost",
    );
  });

  it("persists and reloads TCP settings with graceful fallback on corrupt storage", () => {
    const storage = memoryStorage();
    assert.deepEqual(loadTcpNmeaConfig(storage), {
      host: DEFAULT_TCP_NMEA_HOST,
      port: DEFAULT_TCP_NMEA_PORT,
      gpsd: false,
    });

    saveTcpNmeaConfig({ host: "10.0.0.5", port: 2947, gpsd: true }, storage);
    assert.deepEqual(loadTcpNmeaConfig(storage), {
      host: "10.0.0.5",
      port: 2947,
      gpsd: true,
    });

    storage.setItem("geolibre.gpsTracking.tcp", "{not-json");
    assert.deepEqual(loadTcpNmeaConfig(storage), DEFAULT_TCP_NMEA_CONFIG);
  });
});
