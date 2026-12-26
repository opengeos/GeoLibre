import assert from "node:assert/strict";
import { it } from "node:test";
import {
  ensureGeneratedImageHandler,
  registerGeneratedImage,
  registerGeneratedImageFamily,
  type GeneratedImageResult,
} from "../packages/map/src/generated-images";

it("resolves generated patterns before MapLibre collects the requested images", async () => {
  let resolveMissing: ((id: string) => void | Promise<void>) | undefined;
  let installations = 0;
  const images = new Map<string, unknown>();
  const map = {
    on() {},
    hasImage: (id: string) => images.has(id),
    addImage: (id: string, image: unknown) => images.set(id, image),
    setMissingStyleImageResolver(resolver: typeof resolveMissing) {
      installations += 1;
      resolveMissing = resolver;
    },
  };
  const result: GeneratedImageResult = {
    image: { width: 1, height: 1, data: new Uint8Array([0, 249, 0, 255]) },
    pixelRatio: 1,
  };
  registerGeneratedImage("test-url-pattern-builtin", () => result);
  let finishSvg!: (value: GeneratedImageResult) => void;
  registerGeneratedImage(
    "test-url-pattern-svg",
    () =>
      new Promise((resolve) => {
        finishSvg = resolve;
      }),
  );
  ensureGeneratedImageHandler(map as never);
  ensureGeneratedImageHandler(map as never);
  assert.equal(installations, 1);
  assert.ok(resolveMissing);
  await resolveMissing("unregistered-basemap-image");
  assert.equal(images.has("unregistered-basemap-image"), false);
  await resolveMissing("test-url-pattern-builtin");
  assert.equal(images.get("test-url-pattern-builtin"), result.image);
  const svgReady = resolveMissing("test-url-pattern-svg");
  assert.ok(svgReady instanceof Promise, "MapLibre must be able to await SVG rasterization");
  assert.equal(images.has("test-url-pattern-svg"), false);
  finishSvg(result);
  await svgReady;
  assert.equal(images.get("test-url-pattern-svg"), result.image);
});

it("keeps the event-based image path for older GL engines", () => {
  let missing: ((event: { id: string }) => void) | undefined;
  let calls = 0;
  let imageOptions: unknown;
  const images = new Map<string, unknown>();
  const map = {
    on: (_event: string, handler: typeof missing) => {
      missing = handler;
    },
    hasImage: (id: string) => images.has(id),
    addImage: (id: string, image: unknown, options: unknown) => {
      images.set(id, image);
      imageOptions = options;
    },
  };
  const image = { width: 1, height: 1, data: new Uint8Array([0, 249, 0, 255]) };
  registerGeneratedImage("test-legacy-pattern", () => {
    calls += 1;
    return { image, pixelRatio: 2 };
  });
  ensureGeneratedImageHandler(map as never);
  assert.ok(missing);
  missing({ id: "test-legacy-pattern" });
  missing({ id: "test-legacy-pattern" });
  assert.equal(calls, 1);
  assert.equal(images.get("test-legacy-pattern"), image);
  assert.deepEqual(imageOptions, { pixelRatio: 2 });
});

it("resolves failed asynchronous factories to a transparent fallback", async () => {
  let resolveMissing: ((id: string) => void | Promise<void>) | undefined;
  const images = new Map<string, unknown>();
  const map = {
    on() {},
    hasImage: (id: string) => images.has(id),
    addImage: (id: string, image: unknown) => images.set(id, image),
    setMissingStyleImageResolver: (resolver: typeof resolveMissing) => {
      resolveMissing = resolver;
    },
  };
  registerGeneratedImage("test-rejected-svg", () => Promise.reject(new Error("invalid SVG")));
  registerGeneratedImage("test-empty-svg", () => Promise.resolve(null));
  ensureGeneratedImageHandler(map as never);
  assert.ok(resolveMissing);
  for (const id of ["test-rejected-svg", "test-empty-svg"]) {
    await resolveMissing(id);
    assert.deepEqual(images.get(id), { width: 1, height: 1, data: new Uint8Array([0, 0, 0, 0]) });
  }
});

it("adds an image that finishes loading late only while its map is still there", async () => {
  // Both Mapbox (event-based) and MapLibre (resolver-based) maps must ignore
  // images that settle after `remove` so removed maps are never mutated.
  const image = { width: 1, height: 1, data: new Uint8Array([0, 249, 0, 255]) };
  for (const mode of ["event", "resolver"] as const) {
    for (const removed of [false, true]) {
      const handlers = new Map<string, (event?: { id: string }) => void>();
      let resolveMissing: ((id: string) => void | Promise<void>) | undefined;
      const added: string[] = [];
      const map: Record<string, unknown> = {
        on: (event: string, handler: (event?: { id: string }) => void) =>
          handlers.set(event, handler),
        hasImage: () => false,
        addImage: (id: string) => added.push(id),
      };
      if (mode === "resolver") {
        map.setMissingStyleImageResolver = (resolver: typeof resolveMissing) => {
          resolveMissing = resolver;
        };
      }
      const loaded = `test-late-icon-${mode}-${removed}`;
      const broken = `test-late-broken-icon-${mode}-${removed}`;
      const finish: (() => void)[] = [];
      registerGeneratedImage(
        loaded,
        () => new Promise((resolve) => finish.push(() => resolve({ image, pixelRatio: 1 }))),
      );
      registerGeneratedImage(
        broken,
        () => new Promise((_resolve, reject) => finish.push(() => reject(new Error("no icon")))),
      );
      ensureGeneratedImageHandler(map as never);
      const pending: Array<void | Promise<void>> = [];
      if (mode === "resolver") {
        pending.push(resolveMissing?.(loaded), resolveMissing?.(broken));
      } else {
        handlers.get("styleimagemissing")?.({ id: loaded });
        handlers.get("styleimagemissing")?.({ id: broken });
      }
      if (removed) handlers.get("remove")?.();
      assert.equal(finish.length, 2);
      for (const settle of finish) settle();
      await Promise.all(pending);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(
        added,
        removed ? [] : [loaded, broken],
        `mode: ${mode}, removed: ${removed}`,
      );
    }
  }
});

it("skips removed maps when replacing a placeholder image", () => {
  const handlers = new Map<string, () => void>();
  let touched = false;
  const map = {
    on: (event: string, handler: () => void) => handlers.set(event, handler),
    hasImage: () => {
      touched = true;
      return true;
    },
    removeImage: () => {
      touched = true;
    },
    addImage: () => {
      touched = true;
    },
  };
  ensureGeneratedImageHandler(map as never);
  handlers.get("remove")?.();
  registerGeneratedImage("test-removed-map-placeholder", () => ({
    image: { width: 1, height: 1, data: new Uint8Array([0, 249, 0, 255]) },
    pixelRatio: 1,
  }));
  assert.equal(touched, false);
});

it("hands non-generated ids to a resolver installed before GeoLibre's", async () => {
  const requested: string[] = [];
  let resolveMissing: ((id: string) => void | Promise<void>) | undefined;
  const images = new Map<string, unknown>();
  const map = {
    on() {},
    hasImage: (id: string) => images.has(id),
    addImage: (id: string, image: unknown) => images.set(id, image),
    _missingStyleImageResolver: (id: string) => {
      requested.push(id);
    },
    setMissingStyleImageResolver(resolver: typeof resolveMissing) {
      resolveMissing = resolver;
    },
  };
  const image = { width: 1, height: 1, data: new Uint8Array([0, 249, 0, 255]) };
  registerGeneratedImage("test-chained-pattern", () => ({ image, pixelRatio: 1 }));
  ensureGeneratedImageHandler(map as never);
  assert.ok(resolveMissing);
  await resolveMissing("app-custom-icon");
  assert.deepEqual(requested, ["app-custom-icon"]);
  await resolveMissing("test-chained-pattern");
  assert.deepEqual(requested, ["app-custom-icon"]);
  assert.equal(images.get("test-chained-pattern"), image);
});

it("draws a family's images by id without pushing other images out of the registry", async () => {
  let resolveMissing: ((id: string) => void | Promise<void>) | undefined;
  const images = new Map<string, unknown>();
  const map = {
    on() {},
    hasImage: (id: string) => images.has(id),
    addImage: (id: string, image: unknown) => images.set(id, image),
    setMissingStyleImageResolver: (resolver: typeof resolveMissing) => {
      resolveMissing = resolver;
    },
  };
  const single = { width: 1, height: 1, data: new Uint8Array([1, 2, 3, 255]) };
  registerGeneratedImage("test-single", () => ({ image: single, pixelRatio: 1 }));
  registerGeneratedImageFamily("test-family-", (id) => ({
    image: { width: Number(id.slice("test-family-".length)), height: 1, data: new Uint8Array(4) },
    pixelRatio: 1,
  }));
  ensureGeneratedImageHandler(map as never);
  assert.ok(resolveMissing);
  // More images than the registry of single images holds.
  for (let index = 1; index <= 600; index += 1) await resolveMissing(`test-family-${index}`);
  assert.equal((images.get("test-family-600") as { width: number }).width, 600);
  await resolveMissing("test-single");
  assert.equal(images.get("test-single"), single);
});
