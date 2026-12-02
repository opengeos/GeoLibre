import type { PluginAssistantToolInfo } from "@geolibre/plugins/assistant-tool-registry";

// What Live MCP clients can do with installed plugins (#3797): the logic behind
// the `listPlugins`, `setPluginActive` and `callPluginTool` scripting commands.
// The plugin manager is reached through `AgentPluginHost`, so this module does
// not pull in the app and can be tested on its own.

/** One installed plugin, as the host reports it. */
export interface AgentPluginRecord {
  id: string;
  name: string;
  /** The plugin's `assistant.description`, when it declares assistant tools. */
  assistantDescription?: string;
  active: boolean;
  /** Whether the current renderer can run it. */
  supported: boolean;
  /** Whether the UI profile shows it, as the Plugins menu does. */
  visible: boolean;
}

/** How the agent commands reach the plugin manager. */
export interface AgentPluginHost {
  /** Every registered plugin. */
  plugins: () => AgentPluginRecord[];
  /** The activation still settling for a plugin, if any. */
  pendingActivation: (pluginId: string) => Promise<boolean> | undefined;
  /**
   * Turn a plugin on as the AI Assistant's `activate_plugin` does; resolves
   * whether it is on. Menu-only side effects (the swipe toggle collapsing a
   * split-map grid) do not apply.
   */
  activate: (pluginId: string) => Promise<boolean>;
  /** Turn a plugin off as the Plugins menu does; throws when the plugin's teardown did. */
  deactivate: (pluginId: string) => void;
  /** Wait until a plugin that was just turned on has registered its tools. */
  waitForTools: (pluginId: string) => Promise<unknown>;
  /** The assistant tools a plugin has registered. */
  listTools: (pluginId: string) => PluginAssistantToolInfo[];
}

/** How long turning a plugin off waits for a mount still in flight. */
export const PENDING_MOUNT_WAIT_MS = 10_000;

/** An installed plugin as Live MCP clients see it (`live_list_plugins`). */
export interface AgentPluginSummary {
  id: string;
  name: string;
  active: boolean;
  /** Whether the current renderer can run it; an unsupported plugin cannot be turned on. */
  supported: boolean;
  /** The plugin's `assistant.description`, when it declares assistant tools. */
  assistantDescription?: string;
  /** The assistant tools an active plugin has registered. */
  tools: PluginAssistantToolInfo[];
}

/**
 * The plugins an external agent may see and drive: those the UI profile shows,
 * each with its active state and, once active, its registered assistant tools.
 *
 * @param host The plugin manager bridge.
 * @returns One summary per visible plugin, in registration order.
 */
export function listAgentPlugins(host: AgentPluginHost): AgentPluginSummary[] {
  return host.plugins().flatMap((plugin) =>
    plugin.visible
      ? [
          {
            id: plugin.id,
            name: plugin.name,
            active: plugin.active,
            supported: plugin.supported,
            ...(plugin.assistantDescription
              ? { assistantDescription: plugin.assistantDescription }
              : {}),
            tools: plugin.active ? host.listTools(plugin.id) : [],
          },
        ]
      : [],
  );
}

/**
 * Turn a plugin on or off for an external agent. Turning one on waits for an
 * activation already in flight and for the tools the plugin registers, so the
 * summary returned lists them.
 *
 * @param host The plugin manager bridge.
 * @param pluginId A plugin id from {@link listAgentPlugins}.
 * @param active Whether the plugin should be on.
 * @returns The plugin's summary afterwards.
 * @throws When the plugin is not visible, the renderer cannot run it, it
 *   refused to turn on, or its teardown failed.
 */
export async function setAgentPluginActive(
  host: AgentPluginHost,
  pluginId: string,
  active: boolean,
): Promise<AgentPluginSummary> {
  const find = () => listAgentPlugins(host).find((plugin) => plugin.id === pluginId);
  const plugin = find();
  if (!plugin) throw new Error(`No installed plugin with id ${pluginId}.`);
  if (active) {
    // The manager marks a plugin active before an asynchronous mount settles,
    // so an "active" plugin may still be coming up: wait for it either way.
    // Only a plugin that is coming up now needs the tool wait: one already on
    // has registered its tools, and the wait would run to its timeout for a
    // plugin that has none.
    const pending = host.pendingActivation(pluginId);
    if (pending) {
      if (!(await pending)) throw new Error(`Plugin ${pluginId} could not be turned on.`);
      await host.waitForTools(pluginId);
    } else if (!plugin.active) {
      if (!plugin.supported) {
        throw new Error(`Plugin ${pluginId} does not support the current map renderer.`);
      }
      if (!(await host.activate(pluginId))) {
        throw new Error(`Plugin ${pluginId} could not be turned on.`);
      }
      await host.waitForTools(pluginId);
    }
  } else if (plugin.active) {
    // Let a mount in flight settle first, or it could finish after the
    // teardown and leave the plugin on while the agent was told it is off.
    // Bounded, so a mount that never settles cannot hold the call past the
    // relay's wait; the teardown below then runs against it anyway.
    const pending = host.pendingActivation(pluginId);
    if (pending) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        pending.catch(() => false),
        new Promise((resolve) => (timer = setTimeout(resolve, PENDING_MOUNT_WAIT_MS))),
      ]);
      clearTimeout(timer);
    }
    try {
      host.deactivate(pluginId);
    } catch {
      throw new Error(`Plugin ${pluginId} failed while turning off.`);
    }
  }
  return (
    find() ?? {
      id: plugin.id,
      name: plugin.name,
      active,
      supported: plugin.supported,
      ...(plugin.assistantDescription ? { assistantDescription: plugin.assistantDescription } : {}),
      tools: [],
    }
  );
}

/**
 * How long a plugin tool may run when the command names no wait: the relays'
 * default result wait for `callPluginTool` (`METHOD_TIMEOUT_SECONDS` in the
 * MCP client's `live.py`).
 */
export const DEFAULT_PLUGIN_TOOL_TIMEOUT_SECONDS = 5 * 60;

/** The longest wait any relay accepts (`MAX_TIMEOUT_SECONDS` in `live.py`). */
export const MAX_PLUGIN_TOOL_TIMEOUT_SECONDS = 4 * 60 * 60;

/** Runs one plugin tool: plugin id, tool name, input, cancel signal. */
export type PluginToolCaller = (
  pluginId: string,
  tool: string,
  input: unknown,
  signal: AbortSignal,
) => Promise<unknown>;

/**
 * Validate a `callPluginTool` command and run it. The relay has no cancel
 * message, so the tool's signal aborts when the caller stops waiting
 * (`timeoutSeconds`): a plugin tool that honors it (#3155) then stops too.
 *
 * @param params The command parameters: `pluginId`, `tool`, `arguments`,
 *   and an optional `timeoutSeconds`.
 * @param call Runs the tool.
 * @param host When given, the plugin must be one {@link listAgentPlugins}
 *   shows as active.
 * @returns What the tool returned.
 * @throws When `pluginId` or `tool` is missing, the plugin is hidden or off,
 *   or the tool fails.
 */
export async function runPluginToolCommand(
  params: Record<string, unknown>,
  call: PluginToolCaller,
  host?: AgentPluginHost,
): Promise<unknown> {
  const pluginId = requirePluginId(params);
  const name = params.tool;
  if (typeof name !== "string" || !name) throw new Error("tool must be a non-empty string");
  // The same boundary as listing and toggling: a plugin the UI profile hides
  // stays out of reach even if it was turned on before it was hidden.
  if (
    host &&
    !host.plugins().some((plugin) => plugin.id === pluginId && plugin.active && plugin.visible)
  ) {
    throw new Error(`No active plugin with id ${pluginId}. Turn it on first.`);
  }
  const input =
    params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
      ? params.arguments
      : {};
  // Callers other than the MCP tool (the notebook client, a raw relay POST)
  // send their wait only in the envelope, so fall back to the relays' default
  // wait for this command rather than letting the tool outlive the caller.
  const controller = new AbortController();
  const requested = Number(params.timeoutSeconds);
  // Clamped like the relays' own wait: setTimeout fires at once past 2^31 ms.
  const seconds =
    Number.isFinite(requested) && requested > 0
      ? Math.min(requested, MAX_PLUGIN_TOOL_TIMEOUT_SECONDS)
      : DEFAULT_PLUGIN_TOOL_TIMEOUT_SECONDS;
  const timer = setTimeout(
    () => controller.abort(new Error("The Live MCP call timed out.")),
    seconds * 1000,
  );
  try {
    return await call(pluginId, name, input, controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Validate a required string `pluginId` param, with a clear error if missing.
 *
 * @param params The command parameters.
 * @returns The plugin id.
 * @throws When `pluginId` is not a non-empty string.
 */
export function requirePluginId(params: Record<string, unknown>): string {
  const id = params.pluginId;
  if (typeof id !== "string" || !id) {
    throw new Error("pluginId must be a non-empty string");
  }
  return id;
}
