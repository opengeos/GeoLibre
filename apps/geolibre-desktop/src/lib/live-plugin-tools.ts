import type { RefObject } from "react";
import type { MapEngine } from "@geolibre/map";
import { listAssistantToolEntries } from "@geolibre/plugins/assistant-tool-registry";
import {
  activatePluginForAssistant,
  deactivateLivePlugin,
  getPluginManager,
  listAssistantActivatablePlugins,
} from "../hooks/usePlugins";
import { waitForPluginTools } from "./assistant/plugin-activation";
import type { ScriptingHandlers } from "./scripting/scriptingApi";

/** Only installed on the consent-gated desktop relay, not the general scripting API. */
export function livePluginHandlers(
  ref: RefObject<MapEngine | null>
): ScriptingHandlers {
  const running = new Map<string, AbortController>();
  const manager = getPluginManager();
  return {
    listPlugins: () =>
      manager.list().map(({ id, name }) => ({
        id,
        name,
        active: manager.isActive(id),
        tools: listAssistantToolEntries()
          .filter((e) => e.ownerPluginId === id && manager.isActive(id))
          .map(({ tool }) => tool.toolSpec),
      })),
    setPluginActive: async ({ pluginId, active }) => {
      if (
        typeof pluginId !== "string" ||
        typeof active !== "boolean" ||
        !manager.list().some((p) => p.id === pluginId)
      )
        throw new Error("Invalid plugin or state");
      if (active === manager.isActive(pluginId)) return active;
      if (!active) return deactivateLivePlugin(pluginId, ref);
      if (!listAssistantActivatablePlugins().some((p) => p.id === pluginId))
        throw new Error("Plugin unavailable for assistant activation");
      if (!(await activatePluginForAssistant(pluginId, ref)))
        throw new Error("Activation failed");
      await waitForPluginTools(pluginId, listAssistantToolEntries);
      return true;
    },
    cancelPluginTool: ({ token }) =>
      typeof token === "string" && running.get(token)?.abort(),
    callPluginTool: async ({
      pluginId,
      tool: name,
      arguments: input,
      token,
    }) => {
      if (typeof pluginId !== "string" || !manager.isActive(pluginId))
        throw new Error("Inactive plugin");
      const tool = listAssistantToolEntries().find(
        (e) => e.ownerPluginId === pluginId && e.tool.name === name
      )?.tool;
      if (
        !tool ||
        typeof token !== "string" ||
        running.has(token) ||
        !input ||
        typeof input !== "object" ||
        Array.isArray(input)
      )
        throw new Error("Invalid plugin tool call");
      const controller = new AbortController();
      running.set(token, controller);
      try {
        const stream = tool.stream({
          toolUse: { name, toolUseId: token, input },
          cancelSignal: controller.signal,
        } as Parameters<typeof tool.stream>[0]);
        let next = await stream.next();
        while (!next.done) next = await stream.next();
        if (next.value.status === "error")
          throw new Error(next.value.error?.message ?? "Plugin tool failed");
        return next.value.content;
      } finally {
        running.delete(token);
      }
    },
  };
}
