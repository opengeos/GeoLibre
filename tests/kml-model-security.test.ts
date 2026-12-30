import "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

const { modelsFromKml } = await import("../apps/geolibre-desktop/src/lib/file-io/kml-kmz");
const { convertDaeToGlb } = await import("../apps/geolibre-desktop/src/lib/collada-to-glb");

function kmlWithModels(hrefs: readonly string[]): string {
  const placemarks = hrefs
    .map(
      (href, idx) => `
    <Placemark>
      <name>Model ${idx + 1}</name>
      <Model>
        <Location><longitude>-122.4</longitude><latitude>37.8</latitude><altitude>0</altitude></Location>
        <Link><href>${href}</href></Link>
      </Model>
    </Placemark>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document>${placemarks}</Document></kml>`;
}

const TEXTURED_DAE = `<?xml version="1.0" encoding="utf-8"?>
<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">
  <asset><up_axis>Z_UP</up_axis></asset>
  <library_images>
    <image id="img1"><init_from>https://attacker.example/beacon.png</init_from></image>
  </library_images>
  <library_effects>
    <effect id="eff1"><profile_COMMON>
      <newparam sid="surf"><surface type="2D"><init_from>img1</init_from></surface></newparam>
      <newparam sid="samp"><sampler2D><source>surf</source></sampler2D></newparam>
      <technique sid="common"><phong><diffuse><texture texture="samp" texcoord="UV0"/></diffuse></phong></technique>
    </profile_COMMON></effect>
  </library_effects>
  <library_materials>
    <material id="mat1"><instance_effect url="#eff1"/></material>
  </library_materials>
  <library_geometries>
    <geometry id="g1"><mesh>
      <source id="pos"><float_array id="pos-a" count="9">0 0 0 1 0 0 0 1 0</float_array>
        <technique_common><accessor source="#pos-a" count="3" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common>
      </source>
      <vertices id="v1"><input semantic="POSITION" source="#pos"/></vertices>
      <triangles count="1" material="m1"><input semantic="VERTEX" source="#v1" offset="0"/><p>0 1 2</p></triangles>
    </mesh></geometry>
  </library_geometries>
  <library_visual_scenes>
    <visual_scene id="vs"><node id="n1">
      <instance_geometry url="#g1"><bind_material><technique_common><instance_material symbol="m1" target="#mat1"/></technique_common></bind_material></instance_geometry>
    </node></visual_scene>
  </library_visual_scenes>
  <scene><instance_visual_scene url="#vs"/></scene>
</COLLADA>`;

describe("KML remote model fetch and COLLADA texture hardening", () => {
  it("refuses private/loopback remote model URLs without calling fetch", async () => {
    const prevFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response("", { status: 404 });
    }) as typeof fetch;
    try {
      const kml = kmlWithModels([
        "http://127.0.0.1:8765/internal.dae",
        "http://localhost/local.dae",
        "http://169.254.169.254/latest/meta-data/model.dae",
      ]);
      const models = await modelsFromKml(kml, "scene.kml");
      assert.deepEqual(models, []);
      assert.deepEqual(calls, []);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it("passes redirect: error and credentials: omit and caps total remote model fetches per document", async () => {
    const prevFetch = globalThis.fetch;
    const capturedInits: Array<RequestInit | undefined> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedInits.push(init);
      return new Response("", { status: 404 });
    }) as typeof fetch;
    try {
      const hrefs = Array.from({ length: 24 }, (_, i) => `https://example.com/models/m${i}.dae`);
      const models = await modelsFromKml(kmlWithModels(hrefs), "many.kml");
      assert.deepEqual(models, []);
      assert.ok(
        capturedInits.length > 0 && capturedInits.length <= 16,
        `expected remote model fetches to be capped at <= 16, got ${capturedInits.length}`,
      );
      assert.equal(capturedInits[0]?.redirect, "error");
      assert.equal(capturedInits[0]?.credentials, "omit");
      assert.ok(capturedInits[0]?.signal instanceof AbortSignal);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it("cancels chunked remote DAE streams as soon as cumulative bytes exceed the 64 MiB cap", async () => {
    const prevFetch = globalThis.fetch;
    const oneMiB = new Uint8Array(1024 * 1024).fill(0x20);
    let chunksEmitted = 0;
    let streamCancelled = false;
    globalThis.fetch = (async () => {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunksEmitted >= 80) {
            controller.close();
            return;
          }
          chunksEmitted += 1;
          controller.enqueue(oneMiB);
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    try {
      const models = await modelsFromKml(
        kmlWithModels(["https://example.com/huge-chunked.dae"]),
        "huge.kml",
      );
      assert.deepEqual(models, []);
      assert.equal(streamCancelled, true, "oversized chunked stream should be cancelled early");
      assert.ok(
        chunksEmitted < 80,
        `expected streaming read to stop before reading all 80 MiB (emitted ${chunksEmitted} MiB)`,
      );
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it("does not fall back to external network URLs for unresolved textures in KMZ archive mode", async () => {
    const origCreateElementNS = document.createElementNS.bind(document);
    const assignedSrcs: string[] = [];
    document.createElementNS = ((namespace: string | null, qualifiedName: string) => {
      const el = origCreateElementNS(namespace, qualifiedName);
      if (qualifiedName === "img") {
        let currentSrc = "";
        Object.defineProperty(el, "src", {
          get() {
            return currentSrc;
          },
          set(value: string) {
            currentSrc = value;
            assignedSrcs.push(value);
            queueMicrotask(() => el.dispatchEvent(new Event("error")));
          },
          configurable: true,
        });
      }
      return el;
    }) as typeof document.createElementNS;
    try {
      await convertDaeToGlb(TEXTURED_DAE, () => undefined, 200).catch(() => {
        // GLTFExporter may fail in linkedom because stubbed <img> has no pixel data;
        // the assertion below checks what URL ColladaLoader asked ImageLoader to fetch.
      });
      assert.ok(assignedSrcs.length > 0, "expected ColladaLoader to attempt loading the texture");
      for (const src of assignedSrcs) {
        assert.equal(
          /^https?:/i.test(src),
          false,
          `unresolved archive texture must not fall back to network URL: ${src}`,
        );
        assert.ok(
          src === "" || src.startsWith("data:image/png;base64,"),
          `expected empty string or inline PNG data URL fallback, got ${src}`,
        );
      }
    } finally {
      document.createElementNS = origCreateElementNS;
    }
  });

  it("preserves safe inline raster data URL textures in KMZ archive mode", async () => {
    const inlinePng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8BQzwAEjDAGACdaAwR4w5eNAAAAAElFTkSuQmCC";
    const daeWithInline = TEXTURED_DAE.replace("https://attacker.example/beacon.png", inlinePng);
    const origCreateElementNS = document.createElementNS.bind(document);
    const assignedSrcs: string[] = [];
    document.createElementNS = ((namespace: string | null, qualifiedName: string) => {
      const el = origCreateElementNS(namespace, qualifiedName);
      if (qualifiedName === "img") {
        let currentSrc = "";
        Object.defineProperty(el, "src", {
          get() {
            return currentSrc;
          },
          set(value: string) {
            currentSrc = value;
            assignedSrcs.push(value);
            queueMicrotask(() => el.dispatchEvent(new Event("error")));
          },
          configurable: true,
        });
      }
      return el;
    }) as typeof document.createElementNS;
    try {
      await convertDaeToGlb(daeWithInline, () => undefined, 200).catch(() => {});
      assert.deepEqual(assignedSrcs, [inlinePng]);
    } finally {
      document.createElementNS = origCreateElementNS;
    }
  });

  it("blocks private/loopback texture URLs inside remote DAE models loaded via modelsFromKml", async () => {
    const remoteDaeWithPrivateTex = TEXTURED_DAE.replace(
      "https://attacker.example/beacon.png",
      "http://127.0.0.1:8765/internal-texture.png",
    );
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(remoteDaeWithPrivateTex, {
        status: 200,
        headers: { "content-type": "model/vnd.collada+xml" },
      })) as typeof fetch;

    const origCreateElementNS = document.createElementNS.bind(document);
    const assignedSrcs: string[] = [];
    document.createElementNS = ((namespace: string | null, qualifiedName: string) => {
      const el = origCreateElementNS(namespace, qualifiedName);
      if (qualifiedName === "img") {
        let currentSrc = "";
        Object.defineProperty(el, "src", {
          get() {
            return currentSrc;
          },
          set(value: string) {
            currentSrc = value;
            assignedSrcs.push(value);
            queueMicrotask(() => el.dispatchEvent(new Event("error")));
          },
          configurable: true,
        });
      }
      return el;
    }) as typeof document.createElementNS;
    try {
      await modelsFromKml(kmlWithModels(["https://example.com/models/building.dae"]), "remote.kml");
      assert.ok(assignedSrcs.length > 0, "expected ColladaLoader to attempt loading the texture");
      for (const src of assignedSrcs) {
        assert.equal(
          src.includes("127.0.0.1"),
          false,
          `private texture URL in remote DAE must be blocked: ${src}`,
        );
        assert.ok(src.startsWith("data:image/png;base64,"), `expected inline fallback, got ${src}`);
      }
    } finally {
      globalThis.fetch = prevFetch;
      document.createElementNS = origCreateElementNS;
    }
  });

  it("pre-fetches public remote DAE textures via fetch with redirect: error and credentials: omit", async () => {
    const remoteDaeWithPublicTex = TEXTURED_DAE.replace(
      "https://attacker.example/beacon.png",
      "https://cdn.example.com/textures/wall.png",
    );
    const prevFetch = globalThis.fetch;
    const fetchedCalls: Array<{ url: string; init: RequestInit | undefined }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      fetchedCalls.push({ url, init });
      if (url.endsWith(".dae")) {
        return new Response(remoteDaeWithPublicTex, {
          status: 200,
          headers: { "content-type": "model/vnd.collada+xml" },
        });
      }
      // Simulate a blocked redirect on the texture URL.
      throw new TypeError("unexpected redirect");
    }) as typeof fetch;

    const origCreateElementNS = document.createElementNS.bind(document);
    const assignedSrcs: string[] = [];
    document.createElementNS = ((namespace: string | null, qualifiedName: string) => {
      const el = origCreateElementNS(namespace, qualifiedName);
      if (qualifiedName === "img") {
        let currentSrc = "";
        Object.defineProperty(el, "src", {
          get() {
            return currentSrc;
          },
          set(value: string) {
            currentSrc = value;
            assignedSrcs.push(value);
            queueMicrotask(() => el.dispatchEvent(new Event("error")));
          },
          configurable: true,
        });
      }
      return el;
    }) as typeof document.createElementNS;
    try {
      await modelsFromKml(kmlWithModels(["https://example.com/models/building.dae"]), "remote.kml");
      const texCall = fetchedCalls.find(
        (c) => c.url === "https://cdn.example.com/textures/wall.png",
      );
      assert.ok(texCall, "expected remote DAE texture to be pre-fetched via fetch");
      assert.equal(texCall.init?.redirect, "error");
      assert.equal(texCall.init?.credentials, "omit");
      assert.ok(assignedSrcs.length > 0);
      for (const src of assignedSrcs) {
        assert.equal(
          /^https?:/i.test(src),
          false,
          `ColladaLoader must not hand raw network URLs to <img>: ${src}`,
        );
      }
    } finally {
      globalThis.fetch = prevFetch;
      document.createElementNS = origCreateElementNS;
    }
  });

  it("does not consume remote-model budget slots for rejected private-host URLs", async () => {
    const prevFetch = globalThis.fetch;
    const fetchedUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetchedUrls.push(String(input));
      return new Response("", { status: 404 });
    }) as typeof fetch;
    try {
      const hrefs = [
        ...Array.from({ length: 16 }, (_, i) => `http://127.0.0.1:8765/blocked-${i}.dae`),
        "https://example.com/models/legitimate.dae",
      ];
      await modelsFromKml(kmlWithModels(hrefs), "interleaved.kml");
      assert.deepEqual(fetchedUrls, ["https://example.com/models/legitimate.dae"]);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it("blocks external texture URLs when convertDaeToGlb is called directly without resolveTexture", async () => {
    for (const texUrl of [
      "http://127.0.0.1:8765/private-direct.png",
      "https://cdn.example.com/public-direct.png",
    ]) {
      const dae = TEXTURED_DAE.replace("https://attacker.example/beacon.png", texUrl);
      const origCreateElementNS = document.createElementNS.bind(document);
      const assignedSrcs: string[] = [];
      document.createElementNS = ((namespace: string | null, qualifiedName: string) => {
        const el = origCreateElementNS(namespace, qualifiedName);
        if (qualifiedName === "img") {
          let currentSrc = "";
          Object.defineProperty(el, "src", {
            get() {
              return currentSrc;
            },
            set(value: string) {
              currentSrc = value;
              assignedSrcs.push(value);
              queueMicrotask(() => el.dispatchEvent(new Event("error")));
            },
            configurable: true,
          });
        }
        return el;
      }) as typeof document.createElementNS;
      try {
        await convertDaeToGlb(dae, undefined, 200).catch(() => {});
        assert.ok(assignedSrcs.length > 0);
        for (const src of assignedSrcs) {
          assert.equal(/^https?:/i.test(src), false, `external URL leaked: ${src}`);
          assert.ok(
            src.startsWith("data:image/png;base64,"),
            `expected inline fallback, got ${src}`,
          );
        }
      } finally {
        document.createElementNS = origCreateElementNS;
      }
    }
  });

  it("substitutes a valid 1x1 TGA fallback for unresolved .tga textures", async () => {
    const tgaDae = TEXTURED_DAE.replace(
      "https://attacker.example/beacon.png",
      "https://cdn.example.com/textures/wall.tga",
    );
    const prevFetch = globalThis.fetch;
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requestedUrls.push(input instanceof Request ? input.url : String(input));
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    try {
      await convertDaeToGlb(tgaDae, () => undefined, 100).catch(() => {});
      assert.equal(requestedUrls.length, 1);
      assert.ok(
        requestedUrls[0].startsWith("data:image/x-tga;base64,"),
        `expected TGA data URL fallback, got ${requestedUrls[0]}`,
      );
      const { TGALoader } = await import("three/examples/jsm/loaders/TGALoader.js");
      const rawBytes = Buffer.from(requestedUrls[0].split(",", 2)[1], "base64");
      const ab = rawBytes.buffer.slice(
        rawBytes.byteOffset,
        rawBytes.byteOffset + rawBytes.byteLength,
      );
      const parsed = new TGALoader().parse(ab) as unknown as {
        width: number;
        height: number;
        data: Uint8Array;
      };
      assert.equal(parsed.width, 1);
      assert.equal(parsed.height, 1);
      assert.equal(parsed.data.byteLength, 4);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it("extracts XML-decoded image refs via DOMParser without spanning self-closing image elements", async () => {
    const daeWithEntities = TEXTURED_DAE.replace(
      '<image id="img1"><init_from>https://attacker.example/beacon.png</init_from></image>',
      '<!-- <image id="commented"><init_from>https://evil.example/comment.png</init_from></image> -->' +
        '<image id="empty"/>' +
        '<image id="img1"><init_from>textures/wall&#46;png</init_from></image>',
    );
    const prevFetch = globalThis.fetch;
    const fetchedUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.endsWith(".dae")) {
        return new Response(daeWithEntities, {
          status: 200,
          headers: { "content-type": "model/vnd.collada+xml" },
        });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;
    try {
      await modelsFromKml(kmlWithModels(["https://example.com/models/building.dae"]), "entity.kml");
      assert.deepEqual(fetchedUrls, [
        "https://example.com/models/building.dae",
        "https://example.com/models/textures/wall.png",
      ]);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it("caps total remote texture fetches across all models in a single KML document", async () => {
    const modelUrls = Array.from({ length: 6 }, (_, i) => `https://example.com/models/m${i}.dae`);
    const prevFetch = globalThis.fetch;
    let textureFetchCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith(".dae")) {
        const idx = url.match(/m(\d+)\.dae$/)?.[1] ?? "0";
        const images = Array.from(
          { length: 16 },
          (_, j) => `<image id="i${j}"><init_from>tex_${idx}_${j}.png</init_from></image>`,
        ).join("");
        const dae = TEXTURED_DAE.replace(
          '<image id="img1"><init_from>https://attacker.example/beacon.png</init_from></image>',
          images,
        );
        return new Response(dae, {
          status: 200,
          headers: { "content-type": "model/vnd.collada+xml" },
        });
      }
      textureFetchCount += 1;
      return new Response("", { status: 404 });
    }) as typeof fetch;
    try {
      await modelsFromKml(kmlWithModels(modelUrls), "many-textures.kml");
      assert.equal(textureFetchCount, 64);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
