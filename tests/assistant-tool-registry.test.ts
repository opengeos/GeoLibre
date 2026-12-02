import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { tool, type Tool, type ToolContext } from "@strands-agents/sdk";
import { z } from "zod";
import {
  registerAssistantTool,
  registerAssistantToolSpec,
  registerAssistantGuidance,
  listAssistantTools,
  listAssistantGuidance,
  unregisterAssistantToolsByOwner,
  getAssistantToolsVersion,
  MAX_ASSISTANT_GUIDANCE_LENGTH,
  listPluginAssistantTools,
  callPluginAssistantTool,
} from "../packages/plugins/src/assistant-tool-registry";
import { PluginManager } from "../packages/plugins/src/plugin-manager";
import type {
  AssistantToolSpec,
  GeoLibreAppAPI,
  GeoLibrePlugin,
} from "../packages/plugins/src/types";

const owners = ["test", "other", "a_b", "a"];
afterEach(() => owners.forEach(unregisterAssistantToolsByOwner));
const spec = (callback: AssistantToolSpec["callback"] = (input) => input) => ({
  name: "echo",
  description: "Echo input",
  callback,
  inputSchema: { type: "object" as const, properties: { value: { type: "string" as const } } },
});
async function run(registered: Tool, input: unknown, cancelSignal?: AbortSignal) {
  const stream = registered.stream({
    toolUse: { name: registered.name, toolUseId: "test-use", input },
    cancelSignal,
  } as ToolContext);
  let result = await stream.next();
  while (!result.done) result = await stream.next();
  return result.value;
}

test("JSON Schema and SDK tools share a registry and preserve SDK validation", async () => {
  registerAssistantToolSpec(spec(), "test");
  registerAssistantTool(
    tool({
      name: "typed",
      description: "Typed input",
      inputSchema: z.object({ value: z.string() }),
      callback: (input) => input,
    }),
    "test",
  );
  const [plain, typed] = listAssistantTools();
  assert.equal(plain.toolSpec.name, plain.name);
  assert.equal((await run(plain, { value: 4 })).status, "success");
  assert.equal((await run(typed, { value: 4 })).status, "error");
  assert.equal((await run(typed, { value: "ok" })).status, "success");
});

test("callback failures become SDK error results and async/void results work", async () => {
  registerAssistantToolSpec(
    spec(() => {
      throw new Error("invalid input");
    }),
    "test",
  );
  assert.equal((await run(listAssistantTools()[0], {})).status, "error");
  registerAssistantToolSpec(
    spec(async () => ({ count: 3 })),
    "test",
  );
  const result = await run(listAssistantTools()[0], {});
  assert.equal(result.status, "success");
  assert.match(JSON.stringify(result), /count/);
  registerAssistantToolSpec(
    { name: "echo", description: "No input", callback: () => undefined },
    "test",
  );
  assert.equal((await run(listAssistantTools()[0], {})).status, "success");
});

test("replacement, stale disposers, ownership and stale execution", async () => {
  const before = getAssistantToolsVersion();
  const dispose = registerAssistantToolSpec(spec(), "test");
  const old = listAssistantTools()[0];
  registerAssistantToolSpec(spec(), "test");
  registerAssistantToolSpec(spec(), "other");
  dispose();
  assert.equal(listAssistantTools().length, 2);
  await assert.rejects(() => run(old, {}), /no longer registered/);
  unregisterAssistantToolsByOwner("test");
  assert.equal(listAssistantTools().length, 1);
  assert.ok(getAssistantToolsVersion() > before);
});

test("scoped names cannot collide across ambiguous owner/name joins", () => {
  registerAssistantToolSpec({ ...spec(), name: "c" }, "a_b");
  registerAssistantToolSpec({ ...spec(), name: "b_c" }, "a");
  assert.equal(new Set(listAssistantTools().map((t) => t.name)).size, 2);
  assert.throws(() => registerAssistantToolSpec({ ...spec(), name: "bad name" }, "test"));
  assert.throws(() => registerAssistantToolSpec({ ...spec(), name: "x".repeat(64) }, "test"));
  registerAssistantToolSpec(spec(), "test");
  assert.throws(() => registerAssistantToolSpec({ ...spec(), name: "ECHO" }, "test"), /conflicts/);
});

test("spec callbacks receive the cancel signal so Stop can interrupt a running tool", async () => {
  const controller = new AbortController();
  let seen: AbortSignal | undefined;
  registerAssistantToolSpec(
    spec(
      (_input, context) =>
        new Promise((resolve, reject) => {
          seen = context?.signal;
          context?.signal.addEventListener("abort", () => reject(new Error("stopped")));
        }),
    ),
    "test",
  );
  const [registered] = listAssistantTools();
  const pending = run(registered, {}, controller.signal);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(seen, controller.signal);
  controller.abort();
  const result = await pending;
  assert.equal(result.status, "error");
});

test("spec callbacks get a live signal even when the tool context has none", async () => {
  let seen: AbortSignal | undefined;
  registerAssistantToolSpec(
    spec((_input, context) => {
      seen = context?.signal;
      return { aborted: context?.signal.aborted };
    }),
    "test",
  );
  const [registered] = listAssistantTools();
  assert.equal((await run(registered, {})).status, "success");
  assert.ok(seen instanceof AbortSignal);
  assert.equal(seen.aborted, false);
});

const app = {
  registerAssistantTool,
  registerAssistantToolSpec,
  registerAssistantGuidance,
} as GeoLibreAppAPI;
function plugin(activate: GeoLibrePlugin["activate"], deactivate = () => {}): GeoLibrePlugin {
  return { id: "test", name: "Test", version: "1.0.0", activate, deactivate };
}

test("manager injects owner and cleans up even when deactivation throws", () => {
  const manager = new PluginManager();
  manager.register(
    plugin(
      (api) => {
        api.registerAssistantToolSpec!(spec(), "other");
      },
      () => {
        throw new Error("teardown");
      },
    ),
  );
  manager.activate("test", app);
  assert.match(listAssistantTools()[0].name, /^plugin_4_test_/);
  assert.throws(() => manager.deactivate("test", app), /teardown/);
  assert.equal(listAssistantTools().length, 0);
});

test("sync and async activation failures remove tools", async () => {
  for (const outcome of ["false", "throw", "async-false", "async-throw"]) {
    const manager = new PluginManager();
    manager.register(
      plugin((api) => {
        api.registerAssistantToolSpec!(spec());
        if (outcome === "throw") throw new Error("failed");
        if (outcome === "async-throw") return Promise.reject(new Error("failed"));
        return outcome === "async-false" ? Promise.resolve(false) : false;
      }),
    );
    if (outcome === "throw") assert.throws(() => manager.activate("test", app));
    else assert.equal(await manager.activate("test", app), false);
    assert.equal(listAssistantTools().length, 0, outcome);
  }
});

test("registration is activation-only: an inactive plugin cannot add a tool", () => {
  const manager = new PluginManager();
  const seen: Array<GeoLibreAppAPI["registerAssistantToolSpec"]> = [];
  manager.register({
    id: "test",
    name: "Test",
    version: "1.0.0",
    activate: () => {},
    deactivate: () => {},
    // Runs for inactive plugins too, on both the direct call and a project
    // restore, so the app it receives must not carry the registration methods.
    applyProjectState: (api) => {
      seen.push(api.registerAssistantToolSpec);
      api.registerAssistantToolSpec?.(spec());
    },
  });
  manager.applyPluginState("test", app, { any: "state" });
  manager.restoreProjectState(
    {
      manifestUrls: [],
      activePluginIds: [],
      mapControlPositions: {},
      settings: { test: { any: "state" } },
    },
    app,
  );
  assert.deepEqual(seen, [undefined, undefined]);
  assert.equal(listAssistantTools().length, 0);
});

test("late async registration cannot survive deactivation or replace a new activation", async () => {
  const manager = new PluginManager();
  let stale: GeoLibreAppAPI;
  manager.register(
    plugin((api) => {
      stale = api;
      api.registerAssistantToolSpec!(spec());
    }),
  );
  manager.activate("test", app);
  const first = stale!;
  manager.deactivate("test", app);
  first.registerAssistantToolSpec!(spec());
  assert.equal(listAssistantTools().length, 0);
  manager.activate("test", app);
  first.registerAssistantToolSpec!({ ...spec(), name: "late" });
  assert.equal(listAssistantTools().length, 1);
  manager.unregister("test", app);
  assert.equal(listAssistantTools().length, 0);
});

test("guidance is versioned, trimmed, replaced in place and disposable", () => {
  const before = getAssistantToolsVersion();
  const dispose = registerAssistantGuidance("  Call get_ranking directly.  ", "test");
  assert.ok(getAssistantToolsVersion() > before);
  assert.deepEqual(listAssistantGuidance(), [
    { text: "Call get_ranking directly.", ownerPluginId: "test" },
  ]);
  // Identical text from the same owner replaces rather than duplicates, and the
  // older disposer can no longer remove the replacement.
  const replacement = registerAssistantGuidance("Call get_ranking directly.", "test");
  registerAssistantGuidance("Call get_ranking directly.", "other");
  registerAssistantGuidance("Never wrap plugin tools in SQL.", "test");
  dispose();
  assert.equal(listAssistantGuidance().length, 3);
  replacement();
  assert.deepEqual(
    listAssistantGuidance().map((entry) => entry.text),
    ["Call get_ranking directly.", "Never wrap plugin tools in SQL."],
  );
  const versionBefore = getAssistantToolsVersion();
  replacement();
  assert.equal(getAssistantToolsVersion(), versionBefore);
  unregisterAssistantToolsByOwner("test");
  assert.deepEqual(listAssistantGuidance(), [
    { text: "Call get_ranking directly.", ownerPluginId: "other" },
  ]);
  unregisterAssistantToolsByOwner("other");
  assert.deepEqual(listAssistantGuidance(), []);
});

test("guidance rejects empty, oversized and badly owned text", () => {
  assert.throws(() => registerAssistantGuidance("   ", "test"), /non-empty/);
  assert.throws(() => registerAssistantGuidance(undefined as unknown as string, "test"));
  assert.throws(
    () => registerAssistantGuidance("x".repeat(MAX_ASSISTANT_GUIDANCE_LENGTH + 1), "test"),
    /at most/,
  );
  assert.throws(() => registerAssistantGuidance("ok", "bad owner"), /plugin IDs/);
  registerAssistantGuidance("x".repeat(MAX_ASSISTANT_GUIDANCE_LENGTH), "test");
  assert.equal(listAssistantGuidance().length, 1);
});

test("manager scopes guidance to the activating plugin and removes it on teardown", () => {
  const manager = new PluginManager();
  const seen: Array<GeoLibreAppAPI["registerAssistantGuidance"]> = [];
  let stale: GeoLibreAppAPI;
  manager.register({
    id: "test",
    name: "Test",
    version: "1.0.0",
    activate: (api) => {
      stale = api;
      api.registerAssistantGuidance!("Prefer plugin_4_test_echo for rankings.", "other");
    },
    deactivate: () => {},
    applyProjectState: (api) => {
      seen.push(api.registerAssistantGuidance);
      api.registerAssistantGuidance?.("leaked");
    },
  });
  manager.activate("test", app);
  assert.deepEqual(listAssistantGuidance(), [
    { text: "Prefer plugin_4_test_echo for rankings.", ownerPluginId: "test" },
  ]);
  manager.applyPluginState("test", app, { any: "state" });
  assert.deepEqual(seen, [undefined]);
  manager.deactivate("test", app);
  assert.deepEqual(listAssistantGuidance(), []);
  // Owner "other" was ignored: the host injected "test", so its cleanup applied.
  stale!.registerAssistantGuidance!("late");
  assert.deepEqual(listAssistantGuidance(), []);
});

test("failed activation removes guidance along with tools", async () => {
  for (const outcome of ["false", "throw", "async-false", "async-throw"]) {
    const manager = new PluginManager();
    manager.register(
      plugin((api) => {
        api.registerAssistantGuidance!("guidance");
        api.registerAssistantToolSpec!(spec());
        if (outcome === "throw") throw new Error("failed");
        if (outcome === "async-throw") return Promise.reject(new Error("failed"));
        return outcome === "async-false" ? Promise.resolve(false) : false;
      }),
    );
    if (outcome === "throw") assert.throws(() => manager.activate("test", app));
    else assert.equal(await manager.activate("test", app), false);
    assert.deepEqual(listAssistantGuidance(), [], outcome);
    assert.equal(listAssistantTools().length, 0, outcome);
  }
});

test("Live MCP lists a plugin's tools by their own names and calls them directly", async () => {
  let received: { input: unknown; signal?: AbortSignal } | undefined;
  registerAssistantToolSpec(
    spec((input, context) => {
      received = { input, signal: context?.signal };
      return [{ id: "r1" }];
    }),
    "test",
  );
  registerAssistantTool(
    tool({
      name: "typed",
      description: "Typed input",
      inputSchema: z.object({ value: z.string() }),
      callback: (input) => ({ echoed: input.value }),
    }),
    "test",
  );
  registerAssistantToolSpec({ ...spec(), name: "foreign" }, "other");

  const listed = listPluginAssistantTools("test");
  assert.deepEqual(
    listed.map((info) => info.name),
    ["echo", "typed"],
  );
  assert.equal(listed[0].description, "Echo input");
  assert.deepEqual(listed[0].inputSchema, spec().inputSchema);
  assert.equal((listed[1].inputSchema as { type?: string }).type, "object");

  // A spec callback's result comes back unchanged (an SDK result would wrap the
  // array in { $value }), and it gets the caller's signal.
  const controller = new AbortController();
  assert.deepEqual(
    await callPluginAssistantTool("test", "echo", { value: "x" }, controller.signal),
    [{ id: "r1" }],
  );
  assert.deepEqual(received?.input, { value: "x" });
  assert.equal(received?.signal, controller.signal);

  // An SDK tool keeps its own validation and its JSON result is unwrapped.
  const signal = new AbortController().signal;
  assert.deepEqual(await callPluginAssistantTool("test", "typed", { value: "ok" }, signal), {
    echoed: "ok",
  });
  await assert.rejects(callPluginAssistantTool("test", "typed", { value: 4 }, signal));

  // Tools are looked up within the named plugin only.
  await assert.rejects(
    callPluginAssistantTool("test", "foreign", {}, signal),
    /no tool named foreign\. Its tools: echo, typed/,
  );
  await assert.rejects(callPluginAssistantTool("a", "echo", {}, signal), /no tools registered yet/);
});

test("Live MCP returns an SDK tool's result exactly, strings and arrays included", async () => {
  const results: unknown[] = ["null", [1, 2], { $value: "kept" }, 7];
  for (const [index, value] of results.entries()) {
    registerAssistantTool(
      tool({
        name: `t${index}`,
        description: "Returns a fixed value",
        inputSchema: z.object({}),
        callback: () => value as never,
      }),
      "test",
    );
  }
  const signal = new AbortController().signal;
  for (const [index, value] of results.entries()) {
    assert.deepEqual(await callPluginAssistantTool("test", `t${index}`, {}, signal), value);
  }
});

test("Live MCP unwraps the result block of a tool without invoke", async () => {
  // A hand-written Tool subclass has only stream(); its result goes through the
  // SDK's result block, so the array wrapper and text come back unwrapped.
  const streamOnly = (name: string, value: unknown): Tool => {
    const base = tool({
      name,
      description: "Stream only",
      inputSchema: z.object({}),
      callback: () => value as never,
    });
    return {
      name: base.name,
      description: base.description,
      toolSpec: base.toolSpec,
      stream: (context: ToolContext) => base.stream(context),
    } as unknown as Tool;
  };
  registerAssistantTool(streamOnly("arr", [1, 2]), "test");
  registerAssistantTool(streamOnly("obj", { a: 1 }), "test");
  registerAssistantTool(streamOnly("txt", "hello"), "test");
  const signal = new AbortController().signal;
  assert.deepEqual(await callPluginAssistantTool("test", "arr", {}, signal), [1, 2]);
  assert.deepEqual(await callPluginAssistantTool("test", "obj", {}, signal), { a: 1 });
  assert.equal(await callPluginAssistantTool("test", "txt", {}, signal), "hello");
});

test("Live MCP calls return null for a tool that returns nothing", async () => {
  registerAssistantToolSpec(
    spec(() => undefined),
    "test",
  );
  assert.equal(
    await callPluginAssistantTool("test", "echo", {}, new AbortController().signal),
    null,
  );
});
