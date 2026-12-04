import assert from "node:assert/strict";
import { it } from "node:test";
import { addProtocol, config, removeProtocol } from "maplibre-gl";
import { registerPluginMapProtocol } from "../apps/geolibre-desktop/src/lib/plugin-map-protocol";

const load = async () => ({ data: new ArrayBuffer(0) });

it("passes MapLibre's request and cancellation through to the tile loader", async () => {
  const request = { url: "plugin-test://tiles/1/2/3" };
  const abort = new AbortController();
  const data = new ArrayBuffer(4);
  const dispose = registerPluginMapProtocol("plugin-test", async (actualRequest, actualAbort) => {
    assert.equal(actualRequest, request);
    assert.equal(actualAbort, abort);
    return { data };
  });
  try {
    const handler = config.REGISTERED_PROTOCOLS["plugin-test"];
    assert.ok(handler);
    assert.equal((await handler(request, abort)).data, data);
  } finally {
    dispose();
    dispose();
  }
  assert.equal(config.REGISTERED_PROTOCOLS["plugin-test"], undefined);
});

it("protects existing protocols and newer registrations from old disposers", () => {
  const scheme = "plugin-owned";
  addProtocol(scheme, load);
  try {
    assert.throws(() => registerPluginMapProtocol(scheme, load), /already registered/);
    assert.equal(config.REGISTERED_PROTOCOLS[scheme], load);
  } finally {
    removeProtocol(scheme);
  }
  const first = registerPluginMapProtocol(scheme, load);
  first();
  const second = registerPluginMapProtocol(scheme, load);
  try {
    first();
    assert.ok(config.REGISTERED_PROTOCOLS[scheme]);
  } finally {
    second();
  }
});

it("rejects browser schemes, GeoLibre's own schemes and malformed names", () => {
  for (const scheme of ["http", "https", "file", "blob", "data", "ws", "wss", "Bad Scheme"]) {
    assert.throws(() => registerPluginMapProtocol(scheme, load), /invalid/i);
  }
  // Not registered yet, so only the reserved list can refuse them.
  for (const scheme of ["pmtiles", "cog", "geolibre-mbtiles", "stacrender"]) {
    assert.equal(config.REGISTERED_PROTOCOLS[scheme], undefined);
    assert.throws(() => registerPluginMapProtocol(scheme, load), /invalid/i);
  }
});
