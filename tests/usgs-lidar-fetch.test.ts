import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createUsgsLidarServiceFetch,
  installUsgsLidarServiceFetch,
} from "../packages/plugins/src/plugins/usgs-lidar-fetch.ts";

describe("USGS LiDAR clipped-COPC transport", () => {
  it("routes only USA LiDAR HTTPS requests through the desktop native fetch", async () => {
    const calls: string[] = [];
    const browserFetch = (async (input: RequestInfo | URL) => {
      calls.push(`browser:${input instanceof Request ? input.url : input.toString()}`);
      return new Response("browser");
    }) as typeof fetch;
    const nativeFetch = (async (input: RequestInfo | URL) => {
      calls.push(`native:${input instanceof Request ? input.url : input.toString()}`);
      return new Response("native");
    }) as typeof fetch;
    const routed = createUsgsLidarServiceFetch(browserFetch, nativeFetch);

    assert.equal(await (await routed("https://usalidar.io/api/orders")).text(), "native");
    assert.equal(
      await (await routed(new Request("https://api.usalidar.io/jobs/42"))).text(),
      "native",
    );
    assert.equal(await (await routed("http://usalidar.io/insecure")).text(), "browser");
    assert.equal(await (await routed("https://usalidar.io.evil.test/api")).text(), "browser");
    assert.equal(
      await (await routed("https://planetarycomputer.microsoft.com/api")).text(),
      "browser",
    );
    assert.deepEqual(
      calls.map((call) => call.split(":", 1)[0]),
      ["native", "native", "browser", "browser", "browser"],
    );
  });

  it("restores the global fetch after the control is unmounted", async () => {
    const original = globalThis.fetch;
    const nativeFetch = (async () => new Response("native")) as typeof fetch;
    const restore = installUsgsLidarServiceFetch(nativeFetch);
    try {
      assert.notEqual(globalThis.fetch, original);
      assert.equal(
        await (await globalThis.fetch("https://usalidar.io/api/orders")).text(),
        "native",
      );
    } finally {
      restore();
    }
    assert.equal(globalThis.fetch, original);
  });

  it("does not overwrite a newer global fetch wrapper installed later and stops routing on restore", async () => {
    const original = globalThis.fetch;
    const browserFetch = (async () => new Response("browser")) as typeof fetch;
    const nativeFetch = (async () => new Response("native")) as typeof fetch;
    globalThis.fetch = browserFetch;
    const restore = installUsgsLidarServiceFetch(nativeFetch);
    const routed = globalThis.fetch;
    const newerFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      routed(input, init)) as typeof fetch;
    try {
      globalThis.fetch = newerFetch;
      restore();
      assert.equal(globalThis.fetch, newerFetch);
      assert.equal(
        await (await globalThis.fetch("https://usalidar.io/api/orders")).text(),
        "browser",
      );
    } finally {
      globalThis.fetch = original;
    }
  });
});
