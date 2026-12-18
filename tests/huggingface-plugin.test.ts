import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseHTML } from "linkedom";
import {
  layerFileName,
  maplibreHuggingFacePlugin,
  rasterFileName,
  repaintPreservingScroll,
} from "../packages/plugins/src/plugins/maplibre-huggingface";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";

describe("layerFileName", () => {
  it("slugs a layer name into a .geojson filename", () => {
    assert.equal(layerFileName("Knox County Parks"), "Knox-County-Parks.geojson");
  });

  it("strips path separators, so a name cannot redirect the commit path", () => {
    assert.equal(layerFileName("a/b/c"), "a-b-c.geojson");
    assert.equal(layerFileName("../../etc/passwd"), "etc-passwd.geojson");
  });

  it("strips leading and trailing dots rather than escaping them", () => {
    assert.equal(layerFileName("..hidden.."), "hidden.geojson");
  });

  it("collapses runs of replacement characters", () => {
    assert.equal(layerFileName("a   ---   b"), "a-b.geojson");
  });

  it("falls back when a name slugs away to nothing", () => {
    assert.equal(layerFileName("///"), "layer.geojson");
    assert.equal(layerFileName("   "), "layer.geojson");
  });

  it("bounds the length, so one long name cannot dominate a path", () => {
    assert.ok(layerFileName("x".repeat(500)).length <= 80 + ".geojson".length);
  });
});

describe("rasterFileName", () => {
  it("keeps the name the file was opened under", () => {
    assert.equal(rasterFileName("dem.tif", "Elevation"), "dem.tif");
  });

  it("takes only the basename of a full path", () => {
    assert.equal(rasterFileName("/home/me/data/dem.tif", "Elevation"), "dem.tif");
    assert.equal(rasterFileName("C:\\data\\dem.tif", "Elevation"), "dem.tif");
  });

  it("slugs an unsafe original name while keeping its extension", () => {
    assert.equal(rasterFileName("my dem (2024).tif", "Elevation"), "my-dem-2024.tif");
  });

  it("falls back to the layer name when the original has no extension", () => {
    // A name that lost its extension would upload a file the Hub cannot type.
    assert.equal(rasterFileName("dem", "Elevation Model"), "Elevation-Model.tif");
  });

  it("does not double the extension when the layer is named after its file", () => {
    // A raster layer very often carries its own filename as its display name
    // (a processing-tool output, say), so the fallback has to honour an
    // extension already present rather than appending one.
    assert.equal(rasterFileName("", "clip_output.tif"), "clip_output.tif");
    assert.equal(rasterFileName("", "Knox DEM (2024).tif"), "Knox-DEM-2024.tif");
  });

  it("falls back when there is no original name at all", () => {
    assert.equal(rasterFileName("", "Elevation"), "Elevation.tif");
    assert.equal(rasterFileName("", ""), "raster.tif");
  });

  it("preserves a non-tif raster extension", () => {
    assert.equal(rasterFileName("scene.tiff", "S"), "scene.tiff");
  });
});

describe("repaintPreservingScroll", () => {
  /** Stands in for a scroll container; only `scrollTop` is touched. */
  function fakeList(scrollTop: number) {
    return { scrollTop } as unknown as HTMLElement;
  }

  it("keeps the user's place when the repaint resets the offset", () => {
    // What `replaceChildren` does: the container is momentarily empty, so the
    // browser clamps scrollTop to 0. Pressing Add in a long file listing used
    // to jump back to the top for exactly this reason.
    const list = fakeList(700);
    repaintPreservingScroll(list, () => {
      list.scrollTop = 0;
    });
    assert.equal(list.scrollTop, 700);
  });

  it("still runs the repaint", () => {
    let painted = 0;
    const list = fakeList(0);
    repaintPreservingScroll(list, () => {
      painted += 1;
    });
    assert.equal(painted, 1);
  });

  it("leaves a list that was already at the top alone", () => {
    const list = fakeList(0);
    repaintPreservingScroll(list, () => {
      list.scrollTop = 0;
    });
    assert.equal(list.scrollTop, 0);
  });

  it("restores after the paint, not before, so the paint cannot win", () => {
    const seen: number[] = [];
    const list = fakeList(120);
    repaintPreservingScroll(list, () => {
      seen.push(list.scrollTop);
      list.scrollTop = 0;
    });
    assert.deepEqual(seen, [120]);
    assert.equal(list.scrollTop, 120);
  });
});

describe("Hugging Face session-only credential expiry", () => {
  it("clears the cached token and verified identity when session credentials expire and refreshes hint on mode change", async () => {
    const { document, window: domWindow } = parseHTML(
      '<html><body><div id="hf-panel"></div></body></html>',
    );
    const container = document.getElementById("hf-panel") as unknown as HTMLElement;
    const originalDocument = globalThis.document;
    const originalWindow = globalThis.window;
    const originalFetch = globalThis.fetch;

    const authHeaders: Array<string | null> = [];
    globalThis.document = document as unknown as Document;
    globalThis.window = domWindow as unknown as Window & typeof globalThis;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      authHeaders.push(headers.get("authorization"));
      if (url.includes("/api/whoami-v2")) {
        return new Response(
          JSON.stringify({ name: "alice", orgs: [], auth: { accessToken: { role: "write" } } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    let currentToken = "hf_session_secret";
    let currentLocation: "browser" | "session" = "browser";
    let unmountPanel: (() => void) | null = null;
    const app = {
      getMap: () => null,
      registerRightPanel: (options: { render: (host: HTMLElement) => () => void }) => {
        unmountPanel = options.render(container);
        return () => {
          unmountPanel?.();
          unmountPanel = null;
        };
      },
      openRightPanel: () => {},
      credentials: {
        get: (name: string) => (name === "token" ? currentToken : ""),
        set: (name: string, value: string) => {
          if (name === "token") currentToken = value;
          return currentLocation === "browser";
        },
        location: () => currentLocation,
      },
    } as unknown as GeoLibreAppAPI;

    try {
      maplibreHuggingFacePlugin.activate(app);
      // Let initial whoAmI verification settle.
      await new Promise((resolve) => setTimeout(resolve, 20));

      // Switch to the Upload tab.
      const uploadTab = [...container.querySelectorAll("button")].find(
        (btn) => btn.textContent === "Upload",
      );
      assert.ok(uploadTab);
      uploadTab.click();

      assert.match(container.textContent ?? "", /Signed in as alice/);
      const hintNode = container.querySelector<HTMLElement>("[data-hf-token-hint='true']");
      assert.ok(hintNode);
      assert.match(hintNode.textContent ?? "", /stored in this browser only/i);

      // Switching to session-only mode refreshes the token hint copy in place.
      currentLocation = "session";
      domWindow.dispatchEvent(new domWindow.Event("geolibre:credential-storage-mode-changed"));
      assert.match(hintNode.textContent ?? "", /memory for this page session only/i);

      // Session expiry clears the host credential and notifies the mounted panel.
      currentToken = "";
      domWindow.dispatchEvent(new domWindow.Event("geolibre:session-credentials-cleared"));

      assert.doesNotMatch(container.textContent ?? "", /Signed in as alice/);
      const tokenInput = container.querySelector<HTMLInputElement>("input[type='password']");
      assert.ok(tokenInput);
      assert.equal(tokenInput.value, "");

      // Subsequent requests after session clear must NOT send the old bearer token.
      authHeaders.length = 0;
      const browseTab = [...container.querySelectorAll("button")].find(
        (btn) => btn.textContent === "Browse",
      );
      assert.ok(browseTab);
      browseTab.click();
      const searchInput = container.querySelector<HTMLInputElement>("input[type='search']");
      assert.ok(searchInput);
      searchInput.value = "giswqs";
      searchInput.dispatchEvent(new domWindow.Event("input"));
      const searchButton = [...container.querySelectorAll("button")].find(
        (btn) => btn.textContent === "Search",
      );
      assert.ok(searchButton);
      searchButton.click();
      await new Promise((resolve) => setTimeout(resolve, 20));

      assert.ok(authHeaders.length > 0);
      assert.equal(
        authHeaders.some((header) => header?.includes("hf_session_secret")),
        false,
      );
    } finally {
      maplibreHuggingFacePlugin.deactivate?.(app);
      globalThis.document = originalDocument;
      globalThis.window = originalWindow;
      globalThis.fetch = originalFetch;
    }
  });

  it("cancels an in-flight upload awaiting file reads when session credentials expire", async () => {
    const { document, window: domWindow } = parseHTML(
      '<html><body><div id="hf-upload-panel"></div></body></html>',
    );
    const container = document.getElementById("hf-upload-panel") as unknown as HTMLElement;
    const originalDocument = globalThis.document;
    const originalWindow = globalThis.window;
    const originalFetch = globalThis.fetch;

    const uploadRequests: string[] = [];
    globalThis.document = document as unknown as Document;
    globalThis.window = domWindow as unknown as Window & typeof globalThis;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/whoami-v2")) {
        return new Response(
          JSON.stringify({ name: "alice", orgs: [], auth: { accessToken: { role: "write" } } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/commit/") || url.includes("/preupload/")) {
        uploadRequests.push(url);
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    let currentToken = "hf_upload_secret";
    let unmountPanel: (() => void) | null = null;
    const app = {
      getMap: () => null,
      registerRightPanel: (options: { render: (host: HTMLElement) => () => void }) => {
        unmountPanel = options.render(container);
        return () => {
          unmountPanel?.();
          unmountPanel = null;
        };
      },
      openRightPanel: () => {},
      credentials: {
        get: (name: string) => (name === "token" ? currentToken : ""),
        set: (name: string, value: string) => {
          if (name === "token") currentToken = value;
          return false;
        },
        location: () => "session" as const,
      },
    } as unknown as GeoLibreAppAPI;

    try {
      maplibreHuggingFacePlugin.activate(app);
      await new Promise((resolve) => setTimeout(resolve, 20));

      const uploadTab = [...container.querySelectorAll("button")].find(
        (btn) => btn.textContent === "Upload",
      );
      assert.ok(uploadTab);
      uploadTab.click();

      // Set target dataset id and stage a file whose arrayBuffer() stays pending across pagehide.
      const targetInput = [...container.querySelectorAll<HTMLInputElement>("input")].find((input) =>
        (input.placeholder ?? "").includes("/"),
      );
      assert.ok(targetInput);
      targetInput.value = "alice/demo-dataset";
      targetInput.dispatchEvent(new domWindow.Event("input"));

      let resolveFileRead!: (buf: ArrayBuffer) => void;
      const slowFile = {
        name: "points.geojson",
        size: 16,
        arrayBuffer: () =>
          new Promise<ArrayBuffer>((resolve) => {
            resolveFileRead = resolve;
          }),
      } as unknown as File;
      const fileInput = container.querySelector<HTMLInputElement>("input[type='file']");
      assert.ok(fileInput);
      Object.defineProperty(fileInput, "files", { configurable: true, value: [slowFile] });
      fileInput.dispatchEvent(new domWindow.Event("change"));

      const uploadButton = [...container.querySelectorAll("button")]
        .filter((btn) => btn.textContent === "Upload")
        .at(-1);
      assert.ok(uploadButton);
      assert.equal(uploadButton.disabled, false);
      uploadButton.click();

      // Session expires while file.arrayBuffer() is still pending.
      currentToken = "";
      domWindow.dispatchEvent(new domWindow.Event("geolibre:session-credentials-cleared"));

      // Resolve file read after bfcache restore; no preupload/commit request may fire.
      resolveFileRead(new Uint8Array([1, 2, 3]).buffer);
      await new Promise((resolve) => setTimeout(resolve, 25));

      assert.deepEqual(uploadRequests, []);
    } finally {
      maplibreHuggingFacePlugin.deactivate?.(app);
      globalThis.document = originalDocument;
      globalThis.window = originalWindow;
      globalThis.fetch = originalFetch;
    }
  });
});
