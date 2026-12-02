import { Tool, tool, type JSONValue, type ToolContext } from "@strands-agents/sdk";
import type { AssistantToolSpec } from "./types";

interface Entry {
  tool: Tool;
  ownerPluginId?: string;
  /** The name the plugin registered, before owner scoping. */
  localName: string;
  /** The tool the plugin registered, before owner scoping. */
  original: Tool;
  /** The plain spec, when registered through {@link registerAssistantToolSpec}. */
  spec?: AssistantToolSpec;
}
const registry = new Map<string, Entry>();
/** One registered guidance block: its text and the plugin that owns it. */
export interface AssistantGuidanceEntry {
  text: string;
  ownerPluginId?: string;
}
/** Keyed by owner + text so re-registering identical guidance replaces in place. */
const guidanceRegistry = new Map<string, AssistantGuidanceEntry>();
/** Shared by tools and guidance: the agent refreshes both when it changes. */
let version = 0;
const ownerScopes = new Map<string, { active: boolean }>();
const OWNER_PATTERN = /^[a-zA-Z0-9_-]+$/;

/** Upper bound on one guidance registration, so a plugin cannot crowd out the host prompt. */
export const MAX_ASSISTANT_GUIDANCE_LENGTH = 4000;

/** Internal lifecycle token: invalidated scopes remain stale after an owner is reused. */
export function getAssistantToolOwnerScope(owner: string): { readonly active: boolean } {
  let scope = ownerScopes.get(owner);
  if (!scope) {
    scope = { active: true };
    ownerScopes.set(owner, scope);
  }
  return scope;
}

/** Register an SDK tool in the same registry used by JSON Schema specs.
 * Names are scoped by owner, with a length prefix to avoid ambiguous joins.
 * Re-registration replaces the same name. Stale disposers are harmless.
 */
export function registerAssistantTool(original: Tool, ownerPluginId?: string): () => void {
  return registerEntry(original, ownerPluginId);
}

function registerEntry(
  original: Tool,
  ownerPluginId: string | undefined,
  spec?: AssistantToolSpec,
): () => void {
  const owner = ownerPluginId ?? "";
  if (!OWNER_PATTERN.test(original.name) || (owner && !OWNER_PATTERN.test(owner))) {
    throw new Error(
      "Assistant tool names and plugin IDs must use letters, digits, underscores or hyphens.",
    );
  }
  const name = `plugin_${owner.length}_${owner}_${original.name}`;
  if (name.length > 64 || !original.description?.trim()) {
    throw new Error(
      "Assistant tools require a description and a scoped name of at most 64 characters.",
    );
  }
  const normalize = (value: string) => value.toLowerCase().replaceAll("_", "-");
  for (const existing of registry.keys()) {
    if (existing !== name && normalize(existing) === normalize(name)) {
      throw new Error(`Assistant tool name conflicts with ${existing}.`);
    }
  }
  // Delegate the complete SDK streaming protocol, including zod validation.
  // An old agent cannot execute a removed or replaced registration.
  class ScopedTool extends Tool {
    name = name;
    description = original.description;
    toolSpec = { ...original.toolSpec, name };
    async *stream(context: ToolContext) {
      if (registry.get(name) !== entry)
        throw new Error(`Assistant tool ${name} is no longer registered.`);
      return yield* original.stream({
        ...context,
        toolUse: { ...context.toolUse, name: original.name },
      });
    }
  }
  const entry: Entry = {
    tool: new ScopedTool(),
    ownerPluginId,
    localName: original.name,
    original,
    ...(spec ? { spec } : {}),
  };
  registry.set(name, entry);
  version++;
  return () => {
    if (registry.get(name) !== entry) return;
    registry.delete(name);
    version++;
  };
}

/** Adapt a dependency-free spec using the SDK's JSON Schema overload.
 * Input is deliberately not parsed: the callback is responsible for validation.
 */
export function registerAssistantToolSpec(
  spec: AssistantToolSpec,
  ownerPluginId?: string,
): () => void {
  return registerEntry(
    tool({
      name: spec.name,
      description: spec.description,
      inputSchema: spec.inputSchema,
      callback: async (input, toolContext): Promise<JSONValue> => {
        // Without the signal, a running tool outlives Stop (Agent.cancel only
        // stops at the next safe point), blocking the next message. Direct
        // invocations (the fast path) build a context without one, so fall
        // back to a signal that never aborts rather than hand plugins undefined.
        const signal = toolContext?.cancelSignal ?? new AbortController().signal;
        const result = await spec.callback(input, { signal });
        // The SDK wraps and copies callback results. Avoid serializing twice;
        // plugins are responsible for the documented JSON return contract.
        return (result === undefined ? null : result) as JSONValue;
      },
    }),
    ownerPluginId,
    spec,
  );
}

export function listAssistantTools(): Tool[] {
  return [...registry.values()].map((entry) => entry.tool);
}

/** One registered tool with the plugin that owns it, for grouping by plugin. */
export interface AssistantToolEntry {
  tool: Tool;
  ownerPluginId?: string;
}

/** Registered tools in registration order, each with its owning plugin. */
export function listAssistantToolEntries(): AssistantToolEntry[] {
  return [...registry.values()].map(({ tool, ownerPluginId }) => ({
    tool,
    ...(ownerPluginId ? { ownerPluginId } : {}),
  }));
}

/** One tool a plugin registered, described for a caller outside the agent loop. */
export interface PluginAssistantToolInfo {
  /** The name the plugin registered (not the owner-scoped agent name). */
  name: string;
  description: string;
  /** JSON Schema of the input, as the agent sees it. */
  inputSchema: JSONValue;
}

/**
 * The tools one plugin has registered, in registration order, for callers that
 * reach them outside the agent (Live MCP).
 *
 * @param pluginId The owning plugin.
 * @returns Each tool's plugin-local name, description and input schema.
 */
export function listPluginAssistantTools(pluginId: string): PluginAssistantToolInfo[] {
  return [...registry.values()]
    .filter((entry) => entry.ownerPluginId === pluginId)
    .map(({ tool: registered, localName }) => ({
      name: localName,
      description: registered.description ?? "",
      inputSchema: (registered.toolSpec.inputSchema ?? {
        type: "object",
        properties: {},
      }) as JSONValue,
    }));
}

/** Distinct `toolUseId`s for direct calls, even within one millisecond. */
let directCallSeq = 0;

/**
 * Turn a tool result block back into a value, for a tool with no `invoke`
 * (the SDK's `tool()` factory always provides one, so only a hand-written
 * `Tool` subclass lands here). The SDK wraps objects in a JSON block, arrays in
 * `{ $value }`, and primitives (and `null`) in text, so text stays text. The
 * block cannot tell the array wrapper from an object of the tool's own with a
 * `$value` key, so such an object comes back as its `$value`.
 *
 * @param content The result block's content.
 * @returns The unwrapped value, `null` for empty content.
 */
function unwrapToolResultContent(content: readonly unknown[]): unknown {
  const values = content.map((block) => {
    const item = block as { json?: unknown; text?: unknown; toJSON?: () => unknown };
    if (item.json !== undefined) {
      const json = item.json as { $value?: unknown } | null;
      return json && typeof json === "object" && !Array.isArray(json) && "$value" in json
        ? json.$value
        : json;
    }
    if (typeof item.text === "string") return item.text;
    return typeof item.toJSON === "function" ? item.toJSON() : block;
  });
  if (values.length === 0) return null;
  return values.length === 1 ? values[0] : values;
}

/**
 * Run one of a plugin's registered tools outside the agent loop, as Live MCP
 * does. A spec tool's callback is called directly, and an SDK tool through its
 * `invoke` (which applies its input validation), so either result comes back
 * exactly as the tool returned it. A tool without `invoke` runs through its
 * streaming protocol and its result block is unwrapped, with the limits
 * {@link unwrapToolResultContent} describes.
 *
 * @param pluginId The owning plugin.
 * @param name The name the plugin registered the tool under.
 * @param input The tool input.
 * @param signal Aborts the call, as Stop does for the assistant.
 * @returns The tool's result, `null` when it returned nothing.
 * @throws When the plugin has no such tool, or the tool fails.
 */
export async function callPluginAssistantTool(
  pluginId: string,
  name: string,
  input: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  const entry = [...registry.values()].find(
    (candidate) => candidate.ownerPluginId === pluginId && candidate.localName === name,
  );
  if (!entry) {
    const available = listPluginAssistantTools(pluginId).map((info) => info.name);
    throw new Error(
      available.length
        ? `Plugin ${pluginId} has no tool named ${name}. Its tools: ${available.join(", ")}.`
        : `Plugin ${pluginId} has no tools registered yet. Turn it on, or call live_list_plugins to check its tools.`,
    );
  }
  if (entry.spec) {
    const result = await entry.spec.callback(input, { signal });
    return result === undefined ? null : result;
  }
  const toolUse = { name: entry.localName, toolUseId: `live-${++directCallSeq}`, input };
  const context = { toolUse, cancelSignal: signal } as unknown as ToolContext;
  const invokable = entry.original as Tool & {
    invoke?: (input: unknown, context?: ToolContext) => Promise<unknown>;
  };
  if (typeof invokable.invoke === "function") {
    const result = await invokable.invoke(input, context);
    return result === undefined ? null : result;
  }
  const stream = entry.original.stream(context);
  let next = await stream.next();
  while (!next.done) next = await stream.next();
  const result = next.value;
  if (result.status === "error") {
    throw result.error ?? new Error(`Plugin tool ${name} failed.`);
  }
  return unwrapToolResultContent(result.content);
}

/** Append guidance to the assistant's system prompt for as long as it stays registered.
 * Tool descriptions are read only after the model has chosen a tool, so rules about
 * *when* to call a plugin's tools belong here, next to the host's own guidelines.
 * Identical text from the same owner replaces the earlier registration in place.
 * Re-registration bumps the shared version so the agent refreshes before its next prompt.
 */
export function registerAssistantGuidance(text: string, ownerPluginId?: string): () => void {
  const owner = ownerPluginId ?? "";
  if (owner && !OWNER_PATTERN.test(owner)) {
    throw new Error("Assistant plugin IDs must use letters, digits, underscores or hyphens.");
  }
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed) throw new Error("Assistant guidance must be a non-empty string.");
  if (trimmed.length > MAX_ASSISTANT_GUIDANCE_LENGTH) {
    throw new Error(
      `Assistant guidance must be at most ${MAX_ASSISTANT_GUIDANCE_LENGTH} characters.`,
    );
  }
  const key = `${owner.length}_${owner}_${trimmed}`;
  const entry: AssistantGuidanceEntry = { text: trimmed, ownerPluginId };
  guidanceRegistry.set(key, entry);
  version++;
  return () => {
    if (guidanceRegistry.get(key) !== entry) return;
    guidanceRegistry.delete(key);
    version++;
  };
}

/** Registered guidance in registration order, with its owner for attribution. */
export function listAssistantGuidance(): AssistantGuidanceEntry[] {
  return [...guidanceRegistry.values()].map(({ text, ownerPluginId }) => ({
    text,
    ...(ownerPluginId ? { ownerPluginId } : {}),
  }));
}

export function getAssistantToolsVersion(): number {
  return version;
}

/** Host lifecycle cleanup, including failed activation and plugin removal.
 * Removes the owner's tools and guidance together: both live for one activation.
 */
export function unregisterAssistantToolsByOwner(ownerPluginId: string): void {
  const scope = ownerScopes.get(ownerPluginId);
  if (scope) scope.active = false;
  ownerScopes.delete(ownerPluginId);
  for (const [name, entry] of registry) {
    if (entry.ownerPluginId === ownerPluginId) {
      registry.delete(name);
      version++;
    }
  }
  for (const [key, entry] of guidanceRegistry) {
    if (entry.ownerPluginId === ownerPluginId) {
      guidanceRegistry.delete(key);
      version++;
    }
  }
}
