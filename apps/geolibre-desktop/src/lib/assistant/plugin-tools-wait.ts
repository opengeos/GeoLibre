// Kept apart from plugin-activation.ts, which imports the assistant SDK.
// The live relay also waits for plugin tools, and it starts with the app (issue #4110).
import type { AssistantToolEntry } from "@geolibre/plugins/assistant-tool-registry";

/** How long to wait for a plugin that registers its tools after a deferred mount. */
const TOOL_REGISTRATION_TIMEOUT_MS = 3000;
/** How long registrations must stay quiet before a plugin counts as done registering. */
const TOOL_REGISTRATION_SETTLE_MS = 250;
const TOOL_REGISTRATION_POLL_MS = 50;

/**
 * Wait until a just-activated plugin has finished registering its tools. A
 * plugin may register from a deferred mount, after `activate` has already
 * resolved, and in more than one step, so the wait ends once its tool list has
 * stopped changing for a short settle period (or at the timeout).
 *
 * @param pluginId The plugin that was turned on.
 * @param listEntries Reads the registered plugin tools.
 * @param timeoutMs The longest time to wait.
 * @param settleMs How long the plugin's tool list must stay unchanged.
 * @returns The plugin's registered tools, possibly empty after the timeout.
 */
export async function waitForPluginTools(
  pluginId: string,
  listEntries: () => AssistantToolEntry[],
  timeoutMs: number = TOOL_REGISTRATION_TIMEOUT_MS,
  settleMs: number = TOOL_REGISTRATION_SETTLE_MS,
): Promise<AssistantToolEntry[]> {
  const deadline = Date.now() + timeoutMs;
  let previous = "";
  let stableSince = 0;
  for (;;) {
    const owned = listEntries().filter((entry) => entry.ownerPluginId === pluginId);
    const now = Date.now();
    const names = owned.map((entry) => entry.tool.name).join("\n");
    if (names !== previous) {
      previous = names;
      stableSince = now;
    }
    if (now >= deadline || (owned.length > 0 && now - stableSince >= settleMs)) return owned;
    await new Promise((resolve) => setTimeout(resolve, TOOL_REGISTRATION_POLL_MS));
  }
}
