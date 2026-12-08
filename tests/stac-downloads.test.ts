import assert from "node:assert/strict";
import test from "node:test";
import type { StacItem } from "../packages/plugins/src/plugins/stac-api";
import {
  browserDownloadFolder,
  clampParallelDownloads,
  defaultParallelDownloads,
  planDownloads,
  runDownloads,
  type DownloadDirectoryHandle,
  type DownloadJob,
  type DownloadProgress,
} from "../packages/plugins/src/plugins/stac-downloads";

const item = (id: string, href?: string): StacItem =>
  ({
    type: "Feature",
    id,
    geometry: null,
    properties: {},
    assets: href ? { data: { href } } : {},
  }) as unknown as StacItem;

const jobs = (count: number): DownloadJob[] =>
  Array.from({ length: count }, (_, i) => ({
    item: item(`i${i}`),
    href: `https://x.test/${i}.tif`,
    fileName: `${i}.tif`,
  }));

test("the parallel default is three quarters of the cores, within 1 to 16", () => {
  assert.equal(defaultParallelDownloads(8), 6);
  assert.equal(defaultParallelDownloads(1), 1);
  assert.equal(defaultParallelDownloads(64), 16);
  assert.equal(defaultParallelDownloads(undefined), 3);
  assert.equal(clampParallelDownloads(0), 1);
  assert.equal(clampParallelDownloads(99), 16);
  assert.equal(clampParallelDownloads(Number.NaN), 1);
});

test("a plan prefixes colliding names with the item id and reports what has no file", () => {
  const { jobs: planned, missing } = planDownloads(
    [
      item("scene-a", "https://x.test/a/B04.tif?sig=1"),
      item("scene-b", "https://x.test/b/B04.tif"),
      item("unique", "https://x.test/c/own%20name.tif"),
      item("none"),
      item("store", "s3://bucket/x.tif"),
      item("again", "https://x.test/b/B04.tif"),
    ],
    "data",
  );
  assert.deepEqual(
    planned.map((job) => job.fileName),
    ["scene-a_B04.tif", "scene-b_B04.tif", "own name.tif"],
  );
  assert.deepEqual(
    missing.map((entry) => entry.id),
    ["none", "store"],
  );
});

test("a file name cannot climb out of the folder", () => {
  const { jobs: planned } = planDownloads(
    [item("a", "https://x.test/%2E%2E%2F%2E%2E%2Fevil.exe")],
    "data",
  );
  assert.doesNotMatch(planned[0].fileName, /[/\\]|^\./);
});

test("downloads run no more than the limit at once, and one failure spares the rest", async () => {
  let active = 0;
  let peak = 0;
  const outcome = await runDownloads(
    jobs(7),
    async (job) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      if (job.fileName === "2.tif") throw new Error("HTTP 404");
    },
    { parallel: 3 },
  );
  assert.equal(peak, 3);
  assert.equal(outcome.completed.length, 6);
  assert.deepEqual(
    outcome.failed.map((entry) => [entry.job.fileName, entry.error]),
    [["2.tif", "HTTP 404"]],
  );
  assert.equal(outcome.cancelled, false);
});

test("progress counts bytes once every size is known", async () => {
  const seen: DownloadProgress[] = [];
  const sizes = [300, 100];
  await runDownloads(
    jobs(2),
    async (job, onProgress) => {
      const size = sizes[Number(job.fileName[0])];
      onProgress(0, size);
      onProgress(size / 2, size);
    },
    { parallel: 1, onProgress: (progress) => seen.push(progress) },
  );
  // Half of the first, 300 byte file with the second's size still unknown is a quarter by files.
  assert.ok(seen.some((progress) => progress.done === 0 && progress.percent === 25));
  // Once both sizes are known, half of the 100 byte file on top of 300 done is 350 of 400.
  assert.ok(seen.some((progress) => progress.done === 1 && progress.percent === 87));
  assert.deepEqual(seen.at(-1), { done: 2, total: 2, percent: 100 });
});

test("cancelling stops further files and is not counted as a failure", async () => {
  const controller = new AbortController();
  const started: string[] = [];
  const outcome = await runDownloads(
    jobs(5),
    async (job) => {
      started.push(job.fileName);
      if (job.fileName === "1.tif") {
        controller.abort();
        throw new DOMException("Aborted", "AbortError");
      }
    },
    { parallel: 1, signal: controller.signal },
  );
  assert.deepEqual(started, ["0.tif", "1.tif"]);
  assert.equal(outcome.completed.length, 1);
  assert.deepEqual(outcome.failed, []);
  assert.equal(outcome.cancelled, true);
});

/** An in-memory stand-in for a picked folder. */
function folderOf(files: Map<string, string>): DownloadDirectoryHandle {
  const missing = () => Object.assign(new Error("missing"), { name: "NotFoundError" });
  return {
    name: "picked",
    async getFileHandle(name, options) {
      if (!files.has(name)) {
        if (!options?.create) throw missing();
        files.set(name, "");
      }
      return {
        async createWritable() {
          let text = "";
          return {
            async write(data) {
              text += new TextDecoder().decode(data);
            },
            async close() {
              files.set(name, text);
            },
            async abort() {},
          };
        },
      };
    },
    async removeEntry(name) {
      files.delete(name);
    },
  };
}

test("a browser download writes the bytes and never replaces a file already there", async () => {
  const files = new Map([["a.tif", "old"]]);
  const folder = browserDownloadFolder(folderOf(files), async (url) => new Response(String(url)));
  await Promise.all([
    folder.save("https://x.test/one", "a.tif", () => {}, undefined),
    folder.save("https://x.test/two", "a.tif", () => {}, undefined),
  ]);
  assert.equal(files.get("a.tif"), "old");
  assert.deepEqual([files.get("a (1).tif"), files.get("a (2).tif")].sort(), [
    "https://x.test/one",
    "https://x.test/two",
  ]);
});

test("a download that fails or ends early leaves no file behind", async () => {
  const files = new Map<string, string>();
  const refused = browserDownloadFolder(
    folderOf(files),
    async () => new Response("no", { status: 403 }),
  );
  await assert.rejects(
    refused.save("https://x.test/a", "a.tif", () => {}, undefined),
    /HTTP 403/,
  );
  const short = browserDownloadFolder(
    folderOf(files),
    async () => new Response("abc", { headers: { "content-length": "10" } }),
  );
  await assert.rejects(
    short.save("https://x.test/b", "b.tif", () => {}, undefined),
    /ended early/,
  );
  assert.equal(files.size, 0);
});

test("a file whose writer cannot open is removed again", async () => {
  const files = new Map<string, string>();
  const base = folderOf(files);
  const folder = browserDownloadFolder(
    {
      ...base,
      async getFileHandle(name, options) {
        await base.getFileHandle(name, options);
        return {
          async createWritable() {
            throw new Error("no room");
          },
        };
      },
    },
    async () => new Response("abc"),
  );
  await assert.rejects(
    folder.save("https://x.test/a", "a.tif", () => {}, undefined),
    /no room/,
  );
  assert.equal(files.size, 0);
});

test("a cross-origin length that differs from the decoded bytes is not a failure", async () => {
  const files = new Map<string, string>();
  // A gzip response seen through CORS: the compressed length shows, its encoding does not.
  const folder = browserDownloadFolder(folderOf(files), async () =>
    Object.defineProperty(
      new Response("decoded body", { headers: { "content-length": "5" } }),
      "type",
      {
        value: "cors",
      },
    ),
  );
  await folder.save("https://x.test/a", "a.json", () => {}, undefined);
  assert.equal(files.get("a.json"), "decoded body");
});

test("a cross-origin download shorter than its length is still refused", async () => {
  const files = new Map<string, string>();
  const folder = browserDownloadFolder(folderOf(files), async () =>
    Object.defineProperty(new Response("abc", { headers: { "content-length": "10" } }), "type", {
      value: "cors",
    }),
  );
  await assert.rejects(
    folder.save("https://x.test/a", "a.tif", () => {}, undefined),
    /ended early/,
  );
  assert.equal(files.size, 0);
});

test("a Windows device name is not used as a file name", () => {
  const { jobs: planned } = planDownloads([item("a", "https://x.test/dir/CON.tif")], "data");
  assert.equal(planned[0].fileName, "_CON.tif");
});
