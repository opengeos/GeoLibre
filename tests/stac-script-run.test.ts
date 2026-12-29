/**
 * Runs the exported scripts for real, against a local server that plays a STAC API: the checks in
 * stac-script.test.ts read the text of a script, this one runs it. Each test skips itself when the
 * interpreter is not on the machine, the way the MCP server tests skip without their SDK.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildStacScript } from "../packages/plugins/src/plugins/stac-script";
import type { StacSearchOptions } from "../packages/plugins/src/plugins/stac-api";

/** The name of a Python 3 that runs, or undefined; the Windows Store stub does not count. */
function findPython(): string | undefined {
  for (const name of ["python3", "python"]) {
    const run = spawnSync(name, ["-I", "-c", "import sys; print(sys.version_info[0])"], {
      encoding: "utf8",
    });
    if (run.status === 0 && run.stdout.trim() === "3") return name;
  }
  return undefined;
}

const python = findPython();
const bash =
  process.platform !== "win32" &&
  spawnSync("bash", ["--version"]).status === 0 &&
  spawnSync("curl", ["--version"]).status === 0;

/** Runs a program without blocking this process, so the server in it can answer. */
function run(
  program: string,
  args: string[],
  options: { cwd?: string; input?: string },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd: options.cwd });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), 60_000);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
    child.stdin.end(options.input ?? "");
  });
}

/** A server that answers a search with three items and serves their assets. */
async function serve(posted: unknown[]): Promise<{ server: Server; base: string }> {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const send = (status: number, text: string, type = "text/plain") => {
        response.writeHead(status, { "Content-Type": type });
        response.end(text);
      };
      if (request.method === "POST" && request.url === "/old") {
        // The search moved: a 307 keeps the method and the body.
        response.writeHead(307, { Location: "/search" });
        response.end();
      } else if (request.method === "POST" && request.url === "/search") {
        posted.push(JSON.parse(body));
        const address = server.address() as AddressInfo;
        const base = `http://127.0.0.1:${address.port}`;
        send(
          200,
          JSON.stringify({
            type: "FeatureCollection",
            features: [
              // An id that tries to leave the folder, with an absolute asset address.
              { id: "../evil", collection: "c", assets: { data: { href: `${base}/f1.tif` } } },
              // A relative asset address, resolved against the search address.
              { id: "ok-2", collection: "c", assets: { data: { href: "/f2.tif" } } },
              // An asset that is not there: only that one fails.
              { id: "gone-3", collection: "c", assets: { data: { href: `${base}/missing.tif` } } },
            ],
          }),
          "application/geo+json",
        );
      } else if (request.url === "/f1.tif") send(200, "ONE");
      else if (request.url === "/f2.tif") send(200, "TWO22");
      else send(404, "not found");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const SEARCH = { collections: ["c"], limit: 5 } as StacSearchOptions;

describe("the exported scripts, run", () => {
  // The tests below skip without an interpreter, which would leave CI green and hollow. The
  // Linux runners have both, so there a missing one is a failure, not a skip.
  it(
    "finds Python, bash and curl where CI runs the tests",
    { skip: process.env.CI && process.platform === "linux" ? false : "not a Linux CI run" },
    () => {
      assert.ok(python, "python3 is not on this runner, so the Python run tests would skip");
      assert.ok(bash, "bash and curl are not on this runner, so the bash run test would skip");
    },
  );

  for (const kind of ["python", "notebook"] as const) {
    it(
      `${kind} lists the items, follows a redirect, and downloads inside its folder`,
      { skip: python ? false : "no Python 3 on this machine" },
      async () => {
        const posted: unknown[] = [];
        const { server, base } = await serve(posted);
        const dir = mkdtempSync(join(tmpdir(), "stac-script-"));
        try {
          const connection = { url: `${base}/`, isApi: true, searchUrl: `${base}/old` };
          const script = buildStacScript(connection, SEARCH, kind, { workers: 2 });
          // The notebook's code cell is the same Python.
          const text =
            kind === "notebook"
              ? (JSON.parse(script.text).cells[1].source as string[]).join("")
              : script.text;
          const out = join(dir, "downloads");
          const edited = text
            .replace("ASSETS = []", 'ASSETS = ["data"]')
            .replace('OUTPUT_DIR = "stac-downloads"', `OUTPUT_DIR = ${JSON.stringify(out)}`);
          assert.notEqual(edited, text, "the settings were found");
          const file = join(dir, "stac-search.py");
          writeFileSync(file, edited);

          const result = await run(python as string, ["-I", file], { cwd: dir });
          assert.equal(result.status, 0, result.stderr);
          assert.match(result.stdout, /3 items/);
          assert.match(result.stdout, /failed gone-3 data/);

          // The hostile id stays inside the folder, and the relative address was reached.
          assert.equal(readFileSync(join(out, "c", "_evil", "data", "f1.tif"), "utf8"), "ONE");
          assert.equal(readFileSync(join(out, "c", "ok-2", "data", "f2.tif"), "utf8"), "TWO22");
          const names = readdirSync(dir, { recursive: true }).map(String);
          assert.ok(!names.some((name) => name.endsWith(".part")), "no half file is left");
          assert.ok(!names.some((name) => name.includes("evil") && !name.startsWith("downloads")));
          // The redirect kept the POST and its body.
          assert.deepEqual((posted[0] as { collections: string[] }).collections, ["c"]);
        } finally {
          server.close();
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );
  }

  it(
    "bash posts the body through a redirect and prints the search",
    { skip: bash ? false : "no bash and curl, or Windows" },
    async () => {
      const posted: unknown[] = [];
      const { server, base } = await serve(posted);
      try {
        const connection = { url: `${base}/`, isApi: true, searchUrl: `${base}/old` };
        const { text } = buildStacScript(connection, SEARCH, "bash");
        const result = await run("bash", ["-s"], { input: text });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(JSON.parse(result.stdout).features.length, 3);
        assert.deepEqual((posted[0] as { collections: string[] }).collections, ["c"]);
      } finally {
        server.close();
      }
    },
  );
});
