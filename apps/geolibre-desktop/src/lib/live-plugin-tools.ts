import type { AssistantToolEntry } from "@geolibre/plugins/assistant-tool-registry";
import type { JSONValue, Tool, ToolContext, ToolResultContent } from "@strands-agents/sdk";
import type { ActivatablePlugin } from "./assistant/plugin-activation";
import type { ScriptingHandlers } from "./scripting/scriptingApi";

/** How the Live MCP plugin commands reach the plugin manager. */
export interface LivePluginHost {
  /** Installed plugins, active or not; `assistant` is set when they declare assistant tools. */
  list: () => { id: string; name: string; assistant?: unknown }[];
  isActive: (pluginId: string) => boolean;
  /** Plugins the assistant may turn on (declare assistant tools, supported, visible). */
  listActivatable: () => ActivatablePlugin[];
  /** Turn a plugin on, as the Plugins menu does. Resolves to whether it is on. */
  activate: (pluginId: string) => Promise<boolean>;
  /** Turn a plugin off, as the Plugins menu does. Resolves to whether it is still on. */
  deactivate: (pluginId: string) => Promise<boolean>;
  /** Registered plugin tools, each with its owning plugin. */
  listToolEntries: () => AssistantToolEntry[];
  /** Wait until a just-activated plugin has registered its tools. */
  waitForTools: (pluginId: string) => Promise<unknown>;
}

/**
 * The registry scopes a plugin's tool names as `plugin_<id length>_<id>_<name>`
 * (registerAssistantTool). Live MCP shows and takes the plugin's own name.
 */
function scopedPrefix(pluginId: string): string {
  return `plugin_${pluginId.length}_${pluginId}_`;
}

/** Cancelled tokens remembered for a call that has not started yet, oldest dropped first. */
const MAX_PENDING_CANCELS = 64;

/**
 * Build the Live MCP plugin commands. They are installed only on the
 * consent-gated desktop relay, never on the general scripting API, so they
 * exist only while "Allow AI agents to drive the map" is on.
 *
 * @param host The plugin manager bridge.
 * @returns The `listPlugins`, `setPluginActive`, `callPluginTool` and
 *   `cancelPluginTool` handlers, and `abortAll`, which cancels every running
 *   plugin tool call when that consent is withdrawn.
 */
export function createLivePluginCommands(host: LivePluginHost): {
  handlers: ScriptingHandlers;
  abortAll: () => void;
} {
  // Running calls by token, with the plugin that owns the tool.
  const running = new Map<string, { controller: AbortController; pluginId: string }>();
  // A cancel can reach the app before its call does (separate relay requests).
  const cancelled = new Set<string>();

  // Bumped when consent is withdrawn, so an activation that was in flight
  // then can tell, once it resolves, that it must not stand.
  let consentEpoch = 0;

  const abortAll = () => {
    consentEpoch += 1;
    for (const { controller } of running.values()) controller.abort();
    cancelled.clear();
  };

  const handlers: ScriptingHandlers = {
    listPlugins: () =>
      host.list().map(({ id, name }) => {
        const active = host.isActive(id);
        return {
          id,
          name,
          active,
          tools: active
            ? host
                .listToolEntries()
                .filter((entry) => entry.ownerPluginId === id)
                .map(({ tool }) => ({
                  name: tool.name.slice(scopedPrefix(id).length),
                  description: tool.toolSpec.description,
                  inputSchema: tool.toolSpec.inputSchema,
                }))
            : [],
        };
      }),
    setPluginActive: async ({ pluginId, active }) => {
      const plugin =
        typeof pluginId === "string" ? host.list().find(({ id }) => id === pluginId) : undefined;
      if (!plugin || typeof active !== "boolean") throw new Error("Invalid plugin or state");
      if (!active) {
        if (!host.isActive(plugin.id)) return false;
        // Only the plugins an agent may turn on can be turned off, so an agent
        // cannot switch off (and persist off) a plugin unrelated to its tools.
        if (!plugin.assistant) throw new Error("Plugin does not declare assistant tools");
        // The registry only checks a tool when its run starts, so stop the
        // plugin's running calls before tearing it down.
        for (const call of running.values()) {
          if (call.pluginId === plugin.id) call.controller.abort();
        }
        return host.deactivate(plugin.id);
      }
      const epoch = consentEpoch;
      // If consent is withdrawn before this request finishes, undo what it
      // turned on, so the plugin is not left on (and saved on) after the
      // agent lost access. A plugin that was already on stays on.
      const undoIfWithdrawn = async (turnedOn: boolean) => {
        if (epoch === consentEpoch) return;
        if (turnedOn && host.isActive(plugin.id)) await host.deactivate(plugin.id);
        throw new Error("Live MCP access was withdrawn during activation");
      };
      const turnedOn = !host.isActive(plugin.id);
      if (turnedOn) {
        if (!host.listActivatable().some(({ id }) => id === plugin.id)) {
          throw new Error("Plugin unavailable for assistant activation");
        }
        const activated = await host.activate(plugin.id);
        await undoIfWithdrawn(true);
        if (!activated) throw new Error("Activation failed");
      } else if (!plugin.assistant) {
        // Already on and declares no tools: there is nothing to wait for.
        return true;
      }
      // A plugin reads as active before an async activation has finished, so
      // wait for its tools even when it was already on.
      await host.waitForTools(plugin.id);
      await undoIfWithdrawn(turnedOn);
      return host.isActive(plugin.id);
    },
    cancelPluginTool: ({ token }) => {
      if (typeof token !== "string") return false;
      const call = running.get(token);
      if (call) {
        call.controller.abort();
        return true;
      }
      cancelled.add(token);
      if (cancelled.size > MAX_PENDING_CANCELS) {
        cancelled.delete(cancelled.values().next().value as string);
      }
      return false;
    },
    callPluginTool: async ({ pluginId, tool: name, arguments: input, token }) => {
      if (typeof pluginId !== "string" || !host.isActive(pluginId)) {
        throw new Error("Inactive plugin");
      }
      const scopedName = typeof name === "string" ? scopedPrefix(pluginId) + name : undefined;
      const tool = host
        .listToolEntries()
        .find((entry) => entry.ownerPluginId === pluginId && entry.tool.name === scopedName)?.tool;
      if (
        !tool ||
        typeof token !== "string" ||
        !input ||
        typeof input !== "object" ||
        Array.isArray(input)
      ) {
        throw new Error("Invalid plugin tool call");
      }
      if (running.has(token)) throw new Error(`A plugin tool call with token ${token} is running`);
      if (cancelled.delete(token)) throw new Error("Plugin tool call cancelled");
      const controller = new AbortController();
      running.set(token, { controller, pluginId });
      try {
        return await runPluginTool(tool, token, input as JSONValue, controller.signal);
      } finally {
        running.delete(token);
      }
    },
  };
  return { handlers, abortAll };
}

/** Drain one tool run and return its content, or throw its error. */
async function runPluginTool(
  tool: Tool,
  toolUseId: string,
  input: JSONValue,
  cancelSignal: AbortSignal,
): Promise<unknown> {
  // Plugin tools read only toolUse and cancelSignal (registerAssistantToolSpec);
  // the agent and invocation state exist only inside an Assistant run.
  const context: Pick<ToolContext, "toolUse" | "cancelSignal"> = {
    toolUse: { name: tool.name, toolUseId, input },
    cancelSignal,
  };
  const stream = tool.stream(context as ToolContext);
  let next = await stream.next();
  while (!next.done) next = await stream.next();
  if (next.value.status === "error") {
    throw new Error(next.value.error?.message ?? "Plugin tool failed");
  }
  return unwrapToolResult(next.value.content);
}

/**
 * Undo the SDK's wrapping of a tool's return value (FunctionTool
 * `_wrapInToolResult`), so the caller gets the plugin's JSON back: an object
 * is a JSON block, an array a JSON block holding `{ $value: array }`, a
 * string a text block. A bare number, boolean or null also becomes a text
 * block, so it comes back as its string form. Content that is none of these
 * (several blocks, images) is returned as the SDK gave it. Known limit: an
 * object whose only key is `$value`, holding an array, is indistinguishable
 * from a wrapped array and comes back as that array.
 */
export function unwrapToolResult(content: ToolResultContent[]): unknown {
  if (content.length !== 1) return content;
  const [block] = content;
  if (block.type === "textBlock") return block.text;
  if (block.type !== "jsonBlock") return content;
  const json = block.json;
  if (
    json !== null &&
    typeof json === "object" &&
    !Array.isArray(json) &&
    Object.keys(json).length === 1 &&
    "$value" in json &&
    Array.isArray(json.$value)
  ) {
    return json.$value;
  }
  return json;
}
