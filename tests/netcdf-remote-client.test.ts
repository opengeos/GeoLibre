import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isNetcdfFileUrl,
  openRemoteNetcdfFile,
} from "../apps/geolibre-desktop/src/lib/netcdf-remote-client";
import {
  NetworkBlockedError,
  resetNetworkPolicyForTests,
  setNetworkPolicy,
} from "../apps/geolibre-desktop/src/lib/network-policy";
import { setLocalizedErrorTranslator } from "../packages/plugins/src/localized-error";

/**
 * Run `body` with a stub `Worker` and the `window` timer functions the client
 * uses, restoring both afterwards. Node has neither.
 *
 * @param WorkerStub - The constructor to answer `new Worker(...)` with.
 * @param body - Receives the ids passed to `window.clearTimeout`.
 */
async function withWorkerStub(
  WorkerStub: unknown,
  body: (cleared: number[]) => Promise<void>,
): Promise<void> {
  const globals = globalThis as Record<string, unknown>;
  const had = { window: "window" in globals, Worker: "Worker" in globals };
  const previous = { window: globals.window, Worker: globals.Worker };
  const cleared: number[] = [];
  globals.window = {
    setTimeout: (fn: () => void, ms?: number) => Number(setTimeout(fn, ms)),
    clearTimeout: (id: number) => {
      cleared.push(id);
      clearTimeout(id);
    },
  };
  globals.Worker = WorkerStub;
  try {
    await body(cleared);
  } finally {
    if (had.window) globals.window = previous.window;
    else delete globals.window;
    if (had.Worker) globals.Worker = previous.Worker;
    else delete globals.Worker;
  }
}

describe("isNetcdfFileUrl", () => {
  it("recognizes the NetCDF/HDF extensions the reader opens", () => {
    for (const extension of ["nc", "nc4", "h5", "hdf5", "cdf"]) {
      assert.equal(isNetcdfFileUrl(`https://example.com/data/scene.${extension}`), true, extension);
    }
  });

  it("ignores a query string, so a presigned URL still routes", () => {
    assert.equal(
      isNetcdfFileUrl("https://example.com/scene.nc?X-Amz-Signature=abc&X-Amz-Expires=900"),
      true,
    );
    assert.equal(isNetcdfFileUrl("https://example.com/scene.nc#band=1"), true);
  });

  it("is case-insensitive", () => {
    assert.equal(isNetcdfFileUrl("https://example.com/SCENE.NC"), true);
  });

  it("rejects a kerchunk manifest, which goes to the reference loader instead", () => {
    assert.equal(isNetcdfFileUrl("https://example.com/air-temperature.kerchunk.json"), false);
  });

  it("rejects other stores and unrelated URLs", () => {
    assert.equal(isNetcdfFileUrl("https://example.com/store.zarr"), false);
    assert.equal(isNetcdfFileUrl("https://example.com/scene.tif"), false);
    assert.equal(isNetcdfFileUrl("https://example.com/"), false);
  });

  it("tolerates a relative path with no parseable origin", () => {
    assert.equal(isNetcdfFileUrl("/data/scene.nc"), true);
    assert.equal(isNetcdfFileUrl("  /data/scene.nc?v=2  "), true);
  });

  it("does not match an extension that merely appears mid-path", () => {
    assert.equal(isNetcdfFileUrl("https://example.com/nc/readme.txt"), false);
  });
});

describe("openRemoteNetcdfFile startup", () => {
  it("fails as soon as the worker errors, without waiting out the ready timeout", async () => {
    /** A worker whose module fails to load: it errors before any request is sent. */
    class FailingWorker {
      onmessage: ((event: unknown) => void) | null = null;
      onerror: ((event: { message: string }) => void) | null = null;
      terminated = false;
      constructor() {
        // After the caller has attached its handlers, as a real load failure is.
        setTimeout(() => this.onerror?.({ message: "module load failed" }), 0);
      }
      postMessage(): void {}
      terminate(): void {
        this.terminated = true;
      }
    }

    await withWorkerStub(FailingWorker, async () => {
      const started = Date.now();
      await assert.rejects(
        openRemoteNetcdfFile("https://example.com/scene.nc"),
        /module load failed/,
      );
      // The readiness timeout is 20 s; the point of the fix is not paying it for a
      // failure already reported. `pending` is still empty at this stage, so
      // rejecting only pending requests would leave nothing to reject.
      assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started}ms`);
    });
  });

  it("releases the readiness timer once the worker reports ready", async () => {
    /** A worker that starts normally and answers `open` with no variables. */
    class ReadyWorker {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: ((event: { message: string }) => void) | null = null;
      constructor() {
        setTimeout(() => this.onmessage?.({ data: { ready: true } }), 0);
      }
      postMessage(message: { id: number }): void {
        setTimeout(() => this.onmessage?.({ data: { id: message.id, ok: true, result: [] } }), 0);
      }
      terminate(): void {}
    }

    await withWorkerStub(ReadyWorker, async (cleared) => {
      const file = await openRemoteNetcdfFile("https://example.com/scene.nc");
      assert.deepEqual(file.variables, []);
      // Left armed, the timer would reject an already-resolved promise 20 s later
      // and hold the event loop open for that long.
      assert.equal(cleared.length, 1);
      file.close();
    });
  });

  it("passes the worker's download progress on while the file opens", async () => {
    class DownloadingWorker {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: ((event: { message: string }) => void) | null = null;
      constructor() {
        setTimeout(() => this.onmessage?.({ data: { ready: true } }), 0);
      }
      postMessage(message: { id: number }): void {
        setTimeout(() => {
          this.onmessage?.({ data: { progress: { received: 512, total: 2048 } } });
          this.onmessage?.({ data: { progress: { received: 2048, total: null } } });
          this.onmessage?.({ data: { id: message.id, ok: true, result: [] } });
        }, 0);
      }
      terminate(): void {}
    }

    await withWorkerStub(DownloadingWorker, async () => {
      const seen: Array<[number, number | null]> = [];
      const file = await openRemoteNetcdfFile("https://example.com/sst.nc", {
        onProgress: (received, total) => seen.push([received, total]),
      });
      assert.deepEqual(seen, [
        [512, 2048],
        [2048, null],
      ]);
      file.close();
    });
  });

  it("tells the worker where to load h5wasm from in the open request", async () => {
    // A production worker build has no h5wasm of its own; it imports the main
    // build's chunk from this URL (vite-plugins/shared-h5wasm.ts) and throws
    // without it. Outside a build the URL is null and the worker imports h5wasm
    // normally, but the field must still travel with `open`.
    const sent: Array<Record<string, unknown>> = [];
    class RecordingWorker {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: ((event: { message: string }) => void) | null = null;
      constructor() {
        setTimeout(() => this.onmessage?.({ data: { ready: true } }), 0);
      }
      postMessage(message: Record<string, unknown> & { id: number }): void {
        sent.push(message);
        setTimeout(() => this.onmessage?.({ data: { id: message.id, ok: true, result: [] } }), 0);
      }
      terminate(): void {}
    }

    await withWorkerStub(RecordingWorker, async () => {
      const file = await openRemoteNetcdfFile("https://example.com/scene.nc");
      file.close();
    });
    const open = sent.find((message) => message.type === "open");
    assert.ok(open, "no open request was sent");
    assert.ok("h5wasmUrl" in open, "the open request does not carry h5wasmUrl");
    assert.equal(open.h5wasmUrl, null);
    assert.equal(open.url, "https://example.com/scene.nc");
  });

  it("fails the in-flight reads when the file is closed", async () => {
    /** A worker that answers `open` but never replies to anything after it. */
    class SilentWorker {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: ((event: { message: string }) => void) | null = null;
      terminated = false;
      constructor() {
        setTimeout(() => this.onmessage?.({ data: { ready: true } }), 0);
      }
      postMessage(message: { id: number; type: string }): void {
        if (message.type !== "open") return;
        setTimeout(() => this.onmessage?.({ data: { id: message.id, ok: true, result: [] } }), 0);
      }
      terminate(): void {
        this.terminated = true;
      }
    }

    await withWorkerStub(SilentWorker, async () => {
      const file = await openRemoteNetcdfFile("https://example.com/scene.nc");
      const inFlight = file.readGrid("reflectance");
      // A cube read issues dozens of these in sequence, and closing the layer
      // (or opening a second cube, which releases the first file) lands in the
      // middle of one. `terminate()` drops the reply, so without rejecting here
      // the awaiting read would hang forever with its progress bar frozen and
      // its abort checks never reached.
      file.close();
      await assert.rejects(inFlight, /closed/);
    });
  });

  it("gives up on a file still opening when its signal aborts", async () => {
    let worker: SilentWorker | undefined;
    /** A worker that starts but never answers, as during a long download. */
    class SilentWorker {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: ((event: { message: string }) => void) | null = null;
      terminated = false;
      received: string[] = [];
      constructor() {
        worker = this;
        setTimeout(() => this.onmessage?.({ data: { ready: true } }), 0);
      }
      postMessage(message: { type: string }): void {
        this.received.push(message.type);
      }
      terminate(): void {
        this.terminated = true;
      }
    }

    await withWorkerStub(SilentWorker, async () => {
      const controller = new AbortController();
      const opening = openRemoteNetcdfFile("https://example.com/sst.nc", {
        signal: controller.signal,
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
      assert.deepEqual(worker?.received, ["open"]);
      controller.abort();
      // The worker is what reads or downloads the file, so only ending it stops that.
      assert.equal(worker?.terminated, true);
      await assert.rejects(opening, /cancelled/);
    });
  });

  it("gives up on a worker still starting when its signal aborts", async () => {
    let worker: StartingWorker | undefined;
    /** A worker that never reports ready. */
    class StartingWorker {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: ((event: { message: string }) => void) | null = null;
      terminated = false;
      constructor() {
        worker = this;
      }
      postMessage(): void {}
      terminate(): void {
        this.terminated = true;
      }
    }

    await withWorkerStub(StartingWorker, async (cleared) => {
      const controller = new AbortController();
      const opening = openRemoteNetcdfFile("https://example.com/sst.nc", {
        signal: controller.signal,
      });
      controller.abort();
      await assert.rejects(opening, /cancelled/);
      assert.equal(worker?.terminated, true);
      assert.equal(cleared.length, 1, "the readiness timer was left armed");

      worker = undefined;
      await assert.rejects(
        openRemoteNetcdfFile("https://example.com/sst.nc", { signal: controller.signal }),
      );
      assert.equal(worker, undefined, "an aborted signal still started a worker");
    });
  });

  it("leaves an open file alone when the signal that opened it aborts", async () => {
    class AnsweringWorker {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: ((event: { message: string }) => void) | null = null;
      constructor() {
        setTimeout(() => this.onmessage?.({ data: { ready: true } }), 0);
      }
      postMessage(message: { id: number }): void {
        setTimeout(() => this.onmessage?.({ data: { id: message.id, ok: true, result: [] } }), 0);
      }
      terminate(): void {}
    }

    await withWorkerStub(AnsweringWorker, async () => {
      const controller = new AbortController();
      const file = await openRemoteNetcdfFile("https://example.com/sst.nc", {
        signal: controller.signal,
      });
      controller.abort();
      assert.deepEqual(await file.listAxes("sst"), []);
      file.close();
    });
  });

  it("keeps the URL's credentials out of the worker's error messages", async () => {
    const url =
      "https://reader:hunter2@example.com/sst.nc?v=2&X-Amz-Credential=AKIA1&X-Amz-Signature=5ig";
    /** A worker that fails to open the file, naming the URL as the reader does. */
    class RefusingWorker {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: ((event: { message: string }) => void) | null = null;
      constructor() {
        setTimeout(() => this.onmessage?.({ data: { ready: true } }), 0);
      }
      postMessage(message: { id: number; url: string }): void {
        const error = `The server answered 403 Forbidden for ${message.url}.`;
        setTimeout(() => this.onmessage?.({ data: { id: message.id, ok: false, error } }), 0);
      }
      terminate(): void {}
    }

    await withWorkerStub(RefusingWorker, async () => {
      await assert.rejects(openRemoteNetcdfFile(url), {
        message: "The server answered 403 Forbidden for https://example.com/sst.nc?v=2.",
      });
    });
  });

  it("rebuilds a catalog error from its template, keeping braces in the URL", async () => {
    const url = "https://example.com/{{tile}}.nc?sig=5ecret";
    const englishTemplate = "{{url}} is a CDF-5 (64-bit data) NetCDF file.";
    /** A worker that refuses the file with a catalog error, as the reader does. */
    class RefusingWorker {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: ((event: { message: string }) => void) | null = null;
      constructor() {
        setTimeout(() => this.onmessage?.({ data: { ready: true } }), 0);
      }
      postMessage(message: { id: number; url: string }): void {
        const data = {
          id: message.id,
          ok: false,
          error: englishTemplate.replace("{{url}}", message.url),
          localized: {
            key: "addData.netcdf.errors.cdf5Unsupported",
            englishTemplate,
            params: { url: message.url },
          },
        };
        setTimeout(() => this.onmessage?.({ data }), 0);
      }
      terminate(): void {}
    }

    await withWorkerStub(RefusingWorker, async () => {
      await assert.rejects(openRemoteNetcdfFile(url), {
        name: "LocalizedError",
        message: "https://example.com/{{tile}}.nc is a CDF-5 (64-bit data) NetCDF file.",
        englishMessage: "https://example.com/{{tile}}.nc is a CDF-5 (64-bit data) NetCDF file.",
      });
    });
  });

  it("translates an error from the catalog, which the worker can only word in English", async () => {
    // The real worker module, run in-process: it assigns `onmessage` on `self` and
    // replies through `self.postMessage`.
    const globals = globalThis as Record<string, unknown>;
    const hadSelf = "self" in globals;
    const previous = { self: globals.self, fetch: globalThis.fetch };
    class InProcessWorker {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: ((event: { message: string }) => void) | null = null;
      scope = {
        onmessage: null as ((event: { data: unknown }) => void) | null,
        postMessage: (data: unknown) => void setTimeout(() => this.onmessage?.({ data }), 0),
      };
      constructor() {
        globals.self = this.scope;
        void import("../apps/geolibre-desktop/src/workers/netcdf-remote.worker");
      }
      postMessage(data: unknown): void {
        this.scope.onmessage?.({ data });
      }
      terminate(): void {}
    }
    // A CDF-5 file, which the reader refuses by name.
    globalThis.fetch = async () =>
      new Response(new Uint8Array([0x43, 0x44, 0x46, 0x05]), { status: 206 });
    setLocalizedErrorTranslator((key, _english, params) => `${key} für ${params?.url}`);
    try {
      await withWorkerStub(InProcessWorker, async () => {
        await assert.rejects(openRemoteNetcdfFile("https://example.com/sst.nc?v=2&sig=5ecret"), {
          name: "LocalizedError",
          message: "addData.netcdf.errors.cdf5Unsupported für https://example.com/sst.nc?v=2",
        });
      });
    } finally {
      setLocalizedErrorTranslator(null);
      globalThis.fetch = previous.fetch;
      if (hadSelf) globals.self = previous.self;
      else delete globals.self;
    }
  });

  it("fails a read that starts after the file is closed", async () => {
    /** A worker that answers `open` but never replies to anything after it. */
    class SilentWorker {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: ((event: { message: string }) => void) | null = null;
      constructor() {
        setTimeout(() => this.onmessage?.({ data: { ready: true } }), 0);
      }
      postMessage(message: { id: number; type: string }): void {
        if (message.type !== "open") return;
        setTimeout(() => this.onmessage?.({ data: { id: message.id, ok: true, result: [] } }), 0);
      }
      terminate(): void {}
    }

    await withWorkerStub(SilentWorker, async () => {
      const file = await openRemoteNetcdfFile("https://example.com/scene.nc");
      file.close();
      // Rejecting what was already pending is not enough on its own: a cube
      // read yields to the event loop between planes, so a close lands in that
      // gap and the next plane would register a fresh request against a worker
      // that is already gone — the same hang, one plane later.
      await assert.rejects(file.readGrid("reflectance"), /closed/);
      await assert.rejects(file.listAxes("reflectance"), /closed/);
    });
  });
});

describe("openRemoteNetcdfFile under the network policy", () => {
  it("refuses a remote URL in strict offline mode before any worker is created", async () => {
    let constructed = 0;
    class CountingWorker {
      constructor() {
        constructed += 1;
      }
    }
    setNetworkPolicy({ mode: "strict-offline", allowedOrigins: [], source: "deployment" });
    try {
      await withWorkerStub(CountingWorker, async () => {
        await assert.rejects(
          openRemoteNetcdfFile("https://data.example.com/scene.nc"),
          (error: unknown) => error instanceof NetworkBlockedError,
        );
      });
      assert.equal(constructed, 0);
    } finally {
      resetNetworkPolicyForTests();
    }
  });
});
