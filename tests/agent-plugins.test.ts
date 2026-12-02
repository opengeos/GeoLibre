import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
  DEFAULT_PLUGIN_TOOL_TIMEOUT_SECONDS,
  MAX_PLUGIN_TOOL_TIMEOUT_SECONDS,
  PENDING_MOUNT_WAIT_MS,
  listAgentPlugins,
  runPluginToolCommand,
  setAgentPluginActive,
  type AgentPluginHost,
  type AgentPluginRecord,
} from "../apps/geolibre-desktop/src/lib/agent-plugins";

const TOOL = { name: "search", description: "Search", inputSchema: { type: "object" } };

/** A fake plugin manager that records what the agent commands asked of it. */
function fakeHost(records: AgentPluginRecord[], overrides: Partial<AgentPluginHost> = {}) {
  const calls: string[] = [];
  const byId = new Map(records.map((record) => [record.id, { ...record }]));
  const host: AgentPluginHost = {
    plugins: () => [...byId.values()].map((record) => ({ ...record })),
    pendingActivation: () => undefined,
    activate: async (id) => {
      calls.push(`activate:${id}`);
      byId.get(id)!.active = true;
      return true;
    },
    deactivate: (id) => {
      calls.push(`deactivate:${id}`);
      byId.get(id)!.active = false;
    },
    waitForTools: async (id) => {
      calls.push(`wait:${id}`);
    },
    listTools: (id) => (id === "rndt" ? [TOOL] : []),
    ...overrides,
  };
  return { host, calls, byId };
}

const rndt: AgentPluginRecord = {
  id: "rndt",
  name: "RNDT",
  assistantDescription: "Search the RNDT catalogue.",
  active: false,
  supported: true,
  visible: true,
};

test("lists visible plugins, with tools only for active ones", () => {
  const { host } = fakeHost([
    rndt,
    { ...rndt, id: "hidden", name: "Hidden", visible: false },
    { id: "plain", name: "Plain", active: true, supported: true, visible: true },
  ]);
  assert.deepEqual(listAgentPlugins(host), [
    {
      id: "rndt",
      name: "RNDT",
      active: false,
      supported: true,
      assistantDescription: "Search the RNDT catalogue.",
      tools: [],
    },
    { id: "plain", name: "Plain", active: true, supported: true, tools: [] },
  ]);
});

test("turning a plugin on activates it, waits for its tools and returns them", async () => {
  const { host, calls } = fakeHost([rndt]);
  const summary = await setAgentPluginActive(host, "rndt", true);
  assert.deepEqual(calls, ["activate:rndt", "wait:rndt"]);
  assert.equal(summary.active, true);
  assert.deepEqual(summary.tools, [TOOL]);
});

test("a plugin still mounting is awaited rather than reported without tools", async () => {
  let settle!: (value: boolean) => void;
  const pending = new Promise<boolean>((resolve) => (settle = resolve));
  const { host, calls } = fakeHost([{ ...rndt, active: true }], {
    pendingActivation: () => pending,
  });
  const result = setAgentPluginActive(host, "rndt", true);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(calls, []);
  settle(true);
  assert.deepEqual((await result).tools, [TOOL]);
  assert.deepEqual(calls, ["wait:rndt"]);

  const failed = fakeHost([{ ...rndt, active: true }], {
    pendingActivation: async () => false,
  });
  await assert.rejects(setAgentPluginActive(failed.host, "rndt", true), /could not be turned on/);
});

test("a plugin already on is returned without waiting for tools", async () => {
  const { host, calls } = fakeHost([{ ...rndt, active: true }]);
  assert.deepEqual((await setAgentPluginActive(host, "rndt", true)).tools, [TOOL]);
  assert.deepEqual(calls, []);
});

test("refuses hidden, unknown and unsupported plugins, and failed activation", async () => {
  const { host, calls } = fakeHost([
    { ...rndt, id: "hidden", visible: false },
    { ...rndt, id: "cesium-only", supported: false },
  ]);
  await assert.rejects(setAgentPluginActive(host, "hidden", true), /No installed plugin/);
  await assert.rejects(setAgentPluginActive(host, "missing", true), /No installed plugin/);
  await assert.rejects(setAgentPluginActive(host, "cesium-only", true), /renderer/);
  assert.deepEqual(calls, []);

  const refused = fakeHost([rndt], { activate: async () => false });
  await assert.rejects(setAgentPluginActive(refused.host, "rndt", true), /could not be turned on/);
});

test("turning off a plugin that is still mounting waits for the mount first", async () => {
  let settle!: (value: boolean) => void;
  const pending = new Promise<boolean>((resolve) => (settle = resolve));
  const { host, calls } = fakeHost([{ ...rndt, active: true }], {
    pendingActivation: () => pending,
  });
  const result = setAgentPluginActive(host, "rndt", false);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(calls, []);
  settle(true);
  assert.equal((await result).active, false);
  assert.deepEqual(calls, ["deactivate:rndt"]);
});

test("turning a plugin off deactivates it once and reports a failed teardown", async () => {
  const { host, calls } = fakeHost([{ ...rndt, active: true }]);
  assert.equal((await setAgentPluginActive(host, "rndt", false)).active, false);
  assert.equal((await setAgentPluginActive(host, "rndt", false)).active, false);
  assert.deepEqual(calls, ["deactivate:rndt"]);

  const broken = fakeHost([{ ...rndt, active: true }], {
    deactivate: () => {
      throw new Error("boom");
    },
  });
  await assert.rejects(
    setAgentPluginActive(broken.host, "rndt", false),
    /failed while turning off/,
  );
});

test("callPluginTool validates its params and aborts the tool when the wait runs out", async () => {
  const seen: unknown[] = [];
  const result = await runPluginToolCommand(
    { pluginId: "rndt", tool: "search", arguments: { query: "alberi" } },
    async (pluginId, tool, input) => {
      seen.push(pluginId, tool, input);
      return { ok: true };
    },
  );
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(seen, ["rndt", "search", { query: "alberi" }]);

  await runPluginToolCommand(
    { pluginId: "rndt", tool: "search", arguments: [1] },
    async (...args) => {
      assert.deepEqual(args[2], {});
    },
  );

  const aborted = await runPluginToolCommand(
    { pluginId: "rndt", tool: "wait", timeoutSeconds: 0.02 },
    (_id, _tool, _input, signal) =>
      new Promise((resolve) =>
        signal.addEventListener("abort", () => resolve((signal.reason as Error).message)),
      ),
  );
  assert.equal(aborted, "The Live MCP call timed out.");

  // With no timeoutSeconds the relays' default wait still bounds the tool.
  const timers: number[] = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms: number) => {
    timers.push(ms);
    return realSetTimeout(fn, ms);
  }) as typeof setTimeout;
  try {
    await runPluginToolCommand({ pluginId: "rndt", tool: "search" }, async () => null);
    // A huge wait is clamped, or setTimeout would fire at once.
    await runPluginToolCommand(
      { pluginId: "rndt", tool: "search", timeoutSeconds: 1e9 },
      async () => null,
    );
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.deepEqual(timers, [
    DEFAULT_PLUGIN_TOOL_TIMEOUT_SECONDS * 1000,
    MAX_PLUGIN_TOOL_TIMEOUT_SECONDS * 1000,
  ]);

  const never = async () => null;
  await assert.rejects(runPluginToolCommand({ tool: "search" }, never), /pluginId/);
  await assert.rejects(runPluginToolCommand({ pluginId: "rndt" }, never), /tool must/);
});

test("callPluginTool only reaches active plugins the UI profile shows", async () => {
  const { host } = fakeHost([
    { ...rndt, active: true },
    { ...rndt, id: "hidden", active: true, visible: false },
    { ...rndt, id: "off" },
  ]);
  const ran: string[] = [];
  const call = async (pluginId: string) => {
    ran.push(pluginId);
    return null;
  };
  await runPluginToolCommand({ pluginId: "rndt", tool: "search" }, call, host);
  await assert.rejects(
    runPluginToolCommand({ pluginId: "hidden", tool: "search" }, call, host),
    /No active plugin with id hidden/,
  );
  await assert.rejects(
    runPluginToolCommand({ pluginId: "off", tool: "search" }, call, host),
    /Turn it on first/,
  );
  assert.deepEqual(ran, ["rndt"]);
});

test("turning off a plugin whose mount never settles stops waiting after a bound", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { host, calls } = fakeHost([{ ...rndt, active: true }], {
      pendingActivation: () => new Promise<boolean>(() => {}),
    });
    const result = setAgentPluginActive(host, "rndt", false);
    await Promise.resolve();
    assert.deepEqual(calls, []);
    mock.timers.tick(PENDING_MOUNT_WAIT_MS);
    assert.equal((await result).active, false);
    assert.deepEqual(calls, ["deactivate:rndt"]);
  } finally {
    mock.timers.reset();
  }
});
