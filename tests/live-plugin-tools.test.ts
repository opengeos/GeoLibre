import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  listAssistantToolEntries,
  registerAssistantToolSpec,
  unregisterAssistantToolsByOwner,
} from "../packages/plugins/src/assistant-tool-registry";
import {
  createLivePluginCommands,
  type LivePluginHost,
} from "../apps/geolibre-desktop/src/lib/live-plugin-tools";

afterEach(() => unregisterAssistantToolsByOwner("rndt"));

/** A plugin manager stand-in: `rndt` declares assistant tools, `other` does not. */
function fakeHost(active: Set<string> = new Set()) {
  const calls: string[] = [];
  const host: LivePluginHost = {
    list: () => [
      { id: "rndt", name: "RNDT catalogue", assistant: { description: "Search RNDT" } },
      { id: "other", name: "Other" },
    ],
    isActive: (pluginId) => active.has(pluginId),
    listActivatable: () =>
      active.has("rndt")
        ? []
        : [{ id: "rndt", name: "RNDT catalogue", description: "Search RNDT" }],
    activate: async (pluginId) => {
      calls.push(`activate:${pluginId}`);
      active.add(pluginId);
      return true;
    },
    deactivate: async (pluginId) => {
      calls.push(`deactivate:${pluginId}`);
      active.delete(pluginId);
      return false;
    },
    listToolEntries: listAssistantToolEntries,
    waitForTools: async (pluginId) => {
      calls.push(`wait:${pluginId}`);
    },
  };
  return { host, calls, active };
}

/** Register an RNDT search tool whose callback the test controls; returns its name. */
function registerSearch(
  callback: (input: unknown, context?: { signal: AbortSignal }) => unknown,
): string {
  registerAssistantToolSpec(
    {
      name: "search",
      description: "Search RNDT.",
      inputSchema: { type: "object", properties: { text: { type: "string" } } },
      callback,
    },
    "rndt",
  );
  // The registry scopes the name; Live MCP shows and takes the plugin's own.
  assert.ok(listAssistantToolEntries().some((item) => item.tool.name === "plugin_4_rndt_search"));
  return "search";
}

/** Register an RNDT search that runs until its cancel signal aborts. */
function blockingSearch(): {
  name: string;
  started: Promise<void>;
  signal: () => AbortSignal | undefined;
} {
  let signal: AbortSignal | undefined;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const name = registerSearch(
    (_input, context) =>
      new Promise((resolve) => {
        signal = context?.signal;
        markStarted();
        context?.signal.addEventListener("abort", () => resolve("stopped"));
      }),
  );
  return { name, started, signal: () => signal };
}

test("listPlugins lists every plugin and only an active plugin's tools", async () => {
  const name = registerSearch(() => null);
  const { host } = fakeHost(new Set(["rndt"]));
  const listing = (await createLivePluginCommands(host).handlers.listPlugins({})) as {
    id: string;
    active: boolean;
    tools: { name: string }[];
  }[];
  assert.deepEqual(
    listing.map(({ id, active, tools }) => [id, active, tools.map((tool) => tool.name)]),
    [
      ["rndt", true, [name]],
      ["other", false, []],
    ],
  );
});

test("setPluginActive turns on an activatable plugin and waits for its tools", async () => {
  const { host, calls, active } = fakeHost();
  const handlers = createLivePluginCommands(host).handlers;
  assert.equal(await handlers.setPluginActive({ pluginId: "rndt", active: true }), true);
  assert.deepEqual(calls, ["activate:rndt", "wait:rndt"]);
  assert.ok(active.has("rndt"));
  assert.equal(await handlers.setPluginActive({ pluginId: "rndt", active: false }), false);
  assert.deepEqual(calls.at(-1), "deactivate:rndt");
});

test("setPluginActive refuses a plugin the assistant may not turn on", async () => {
  const { host, calls } = fakeHost();
  const handlers = createLivePluginCommands(host).handlers;
  await assert.rejects(
    async () => handlers.setPluginActive({ pluginId: "other", active: true }),
    /unavailable for assistant activation/,
  );
  await assert.rejects(
    async () => handlers.setPluginActive({ pluginId: "missing", active: true }),
    /Invalid plugin/,
  );
  assert.deepEqual(calls, []);
});

test("setPluginActive will not turn off a plugin without assistant tools", async () => {
  const { host, calls, active } = fakeHost(new Set(["other"]));
  const handlers = createLivePluginCommands(host).handlers;
  await assert.rejects(
    async () => handlers.setPluginActive({ pluginId: "other", active: false }),
    /does not declare assistant tools/,
  );
  assert.ok(active.has("other"));
  assert.deepEqual(calls, []);
});

test("callPluginTool runs the plugin's tool and returns its content", async () => {
  const inputs: unknown[] = [];
  const name = registerSearch((input) => {
    inputs.push(input);
    return { records: 41 };
  });
  const handlers = createLivePluginCommands(fakeHost(new Set(["rndt"])).host).handlers;
  const content = await handlers.callPluginTool({
    pluginId: "rndt",
    tool: name,
    arguments: { text: "alberi monumentali" },
    token: "t1",
  });
  assert.deepEqual(inputs, [{ text: "alberi monumentali" }]);
  assert.deepEqual(content, { records: 41 });
});

test("callPluginTool refuses an inactive plugin or another plugin's tool", async () => {
  const name = registerSearch(() => null);
  const inactive = createLivePluginCommands(fakeHost().host).handlers;
  await assert.rejects(
    async () =>
      inactive.callPluginTool({ pluginId: "rndt", tool: name, arguments: {}, token: "a" }),
    /Inactive plugin/,
  );
  const handlers = createLivePluginCommands(fakeHost(new Set(["rndt", "other"])).host).handlers;
  await assert.rejects(
    async () =>
      handlers.callPluginTool({ pluginId: "other", tool: name, arguments: {}, token: "b" }),
    /Invalid plugin tool call/,
  );
});

test("cancelPluginTool aborts the running tool's signal", async () => {
  const search = blockingSearch();
  const handlers = createLivePluginCommands(fakeHost(new Set(["rndt"])).host).handlers;
  const call = handlers.callPluginTool({
    pluginId: "rndt",
    tool: search.name,
    arguments: {},
    token: "t2",
  });
  await search.started;
  assert.equal(await handlers.cancelPluginTool({ token: "t2" }), true);
  await call;
  assert.equal(search.signal()?.aborted, true);
});

test("a cancel that arrives before its call stops the call from running", async () => {
  let ran = false;
  const name = registerSearch(() => {
    ran = true;
  });
  const handlers = createLivePluginCommands(fakeHost(new Set(["rndt"])).host).handlers;
  assert.equal(await handlers.cancelPluginTool({ token: "early" }), false);
  await assert.rejects(
    async () =>
      handlers.callPluginTool({ pluginId: "rndt", tool: name, arguments: {}, token: "early" }),
    /cancelled/,
  );
  assert.equal(ran, false);
  // The remembered cancel is used up: the same token can run afterwards.
  await handlers.callPluginTool({ pluginId: "rndt", tool: name, arguments: {}, token: "early" });
  assert.equal(ran, true);
});

test("abortAll cancels a running call when consent is withdrawn", async () => {
  const search = blockingSearch();
  const { handlers, abortAll } = createLivePluginCommands(fakeHost(new Set(["rndt"])).host);
  const call = handlers.callPluginTool({
    pluginId: "rndt",
    tool: search.name,
    arguments: {},
    token: "t3",
  });
  await search.started;
  abortAll();
  await call;
  assert.equal(search.signal()?.aborted, true);
});

test("setPluginActive waits for the tools of a plugin that is already on", async () => {
  const { host, calls } = fakeHost(new Set(["rndt"]));
  const handlers = createLivePluginCommands(host).handlers;
  assert.equal(await handlers.setPluginActive({ pluginId: "rndt", active: true }), true);
  assert.deepEqual(calls, ["wait:rndt"]);
});

test("setPluginActive reports the state after the wait, not the request", async () => {
  const { host, active } = fakeHost();
  // Something else turns the plugin off while its tools are awaited.
  host.waitForTools = async (pluginId) => {
    active.delete(pluginId);
  };
  const handlers = createLivePluginCommands(host).handlers;
  assert.equal(await handlers.setPluginActive({ pluginId: "rndt", active: true }), false);
});

test("turning a plugin off cancels its running calls", async () => {
  const search = blockingSearch();
  const { host, calls } = fakeHost(new Set(["rndt"]));
  const handlers = createLivePluginCommands(host).handlers;
  const call = handlers.callPluginTool({
    pluginId: "rndt",
    tool: search.name,
    arguments: {},
    token: "t4",
  });
  await search.started;
  assert.equal(await handlers.setPluginActive({ pluginId: "rndt", active: false }), false);
  await call;
  assert.equal(search.signal()?.aborted, true);
  assert.deepEqual(calls, ["deactivate:rndt"]);
});

test("setPluginActive does not wait for an active plugin that declares no tools", async () => {
  const { host, calls } = fakeHost(new Set(["other"]));
  const handlers = createLivePluginCommands(host).handlers;
  assert.equal(await handlers.setPluginActive({ pluginId: "other", active: true }), true);
  assert.deepEqual(calls, []);
});

test("callPluginTool returns the plugin's JSON, not the SDK's content blocks", async () => {
  let value: unknown;
  const name = registerSearch(() => value);
  const handlers = createLivePluginCommands(fakeHost(new Set(["rndt"])).host).handlers;
  const call = (token: string) =>
    handlers.callPluginTool({ pluginId: "rndt", tool: name, arguments: {}, token });
  const cases: [unknown, unknown][] = [
    [{ records: [{ id: "r1" }] }, { records: [{ id: "r1" }] }],
    [
      [{ id: "r1" }, { id: "r2" }],
      [{ id: "r1" }, { id: "r2" }],
    ],
    [[], []],
    ["no records", "no records"],
    // The SDK turns bare scalars into text, so they come back as strings.
    [41, "41"],
    [null, "null"],
  ];
  for (const [index, [returned, expected]] of cases.entries()) {
    value = returned;
    assert.deepEqual(await call(`u${index}`), expected, JSON.stringify(returned));
  }
});

test("setPluginActive reports a plugin that refuses to turn on", async () => {
  const { host } = fakeHost();
  host.activate = async () => false;
  const handlers = createLivePluginCommands(host).handlers;
  await assert.rejects(
    async () => handlers.setPluginActive({ pluginId: "rndt", active: true }),
    /Activation failed/,
  );
});

test("withdrawing consent during an activation turns the plugin back off", async () => {
  const { host, calls, active } = fakeHost();
  const commands = createLivePluginCommands(host);
  const activate = host.activate;
  host.activate = async (pluginId) => {
    const on = await activate(pluginId);
    commands.abortAll(); // "Allow AI agents to drive the map" turned off meanwhile.
    return on;
  };
  await assert.rejects(
    async () => commands.handlers.setPluginActive({ pluginId: "rndt", active: true }),
    /access was withdrawn/,
  );
  assert.equal(active.has("rndt"), false);
  assert.deepEqual(calls, ["activate:rndt", "deactivate:rndt"]);
});

test("withdrawing consent while the tools register turns the plugin back off", async () => {
  const { host, calls, active } = fakeHost();
  const commands = createLivePluginCommands(host);
  host.waitForTools = async () => {
    commands.abortAll(); // Consent turned off while the plugin registers its tools.
  };
  await assert.rejects(
    async () => commands.handlers.setPluginActive({ pluginId: "rndt", active: true }),
    /access was withdrawn/,
  );
  assert.equal(active.has("rndt"), false);
  assert.deepEqual(calls, ["activate:rndt", "deactivate:rndt"]);
});

test("withdrawing consent leaves a plugin that was already on alone", async () => {
  const { host, calls, active } = fakeHost(new Set(["rndt"]));
  const commands = createLivePluginCommands(host);
  host.waitForTools = async () => {
    commands.abortAll();
  };
  await assert.rejects(
    async () => commands.handlers.setPluginActive({ pluginId: "rndt", active: true }),
    /access was withdrawn/,
  );
  assert.ok(active.has("rndt"));
  assert.deepEqual(calls, []);
});
