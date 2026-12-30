import type { ProcessingToolProvider, ProviderToolDescriptor } from "@geolibre/core";

/**
 * Imperative registry of runtime processing providers.
 *
 * A plugin (through its scoped `app.registerProcessingProvider`) or the host
 * registers a {@link ProcessingToolProvider}; the Processing menu, the provider
 * tools dialog, the Model Builder palette and the assistant's algorithm list
 * all read from here, so one descriptor serves every surface. Mirrors the
 * owner-scoped register/subscribe pattern of `menu-contribution-registry.ts`:
 * the PluginManager injects the owner id and releases a plugin's providers on
 * deactivate or failed activation, so a plugin cannot leave tools behind.
 */

export interface ProcessingProviderEntry {
  provider: ProcessingToolProvider;
  ownerPluginId?: string;
}

/** Reactive snapshot for `useSyncExternalStore`; `entries` is stable between mutations. */
export interface ProcessingProvidersSnapshot {
  entries: ProcessingProviderEntry[];
  version: number;
}

/** A descriptor paired with the provider that owns it. */
export interface ProviderToolEntry {
  provider: ProcessingToolProvider;
  tool: ProviderToolDescriptor;
  /** Globally unique palette key, `"<providerId>:<toolId>"`. */
  key: string;
}

const registry = new Map<string, ProcessingProviderEntry>();
const listeners = new Set<() => void>();
let version = 0;
let snapshot: ProcessingProvidersSnapshot = { entries: [], version: 0 };

function emit(): void {
  version += 1;
  snapshot = { entries: [...registry.values()], version };
  for (const listener of listeners) listener();
}

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

function validateProvider(provider: ProcessingToolProvider): void {
  if (!provider || typeof provider !== "object") {
    throw new Error("registerProcessingProvider requires a provider object.");
  }
  if (typeof provider.id !== "string" || !ID_PATTERN.test(provider.id)) {
    throw new Error("Processing provider id must be a short identifier ([a-z0-9._-]).");
  }
  if (typeof provider.run !== "function") {
    throw new Error(`Processing provider "${provider.id}" must implement run().`);
  }
  if (!provider.engine || typeof provider.engine.id !== "string" || !provider.engine.id) {
    throw new Error(`Processing provider "${provider.id}" must name its engine.`);
  }
  if (!Array.isArray(provider.tools)) {
    throw new Error(`Processing provider "${provider.id}" must have a tools array.`);
  }
  const seen = new Set<string>();
  for (const tool of provider.tools) {
    if (!tool || typeof tool.id !== "string" || !ID_PATTERN.test(tool.id)) {
      throw new Error(`Processing provider "${provider.id}" has a tool with an invalid id.`);
    }
    if (seen.has(tool.id)) {
      throw new Error(`Processing provider "${provider.id}" declares tool "${tool.id}" twice.`);
    }
    seen.add(tool.id);
    if (
      !Array.isArray(tool.parameters) ||
      !Array.isArray(tool.inputs) ||
      !Array.isArray(tool.outputs)
    ) {
      throw new Error(
        `Tool "${tool.id}" of provider "${provider.id}" must declare parameters, inputs and outputs arrays.`,
      );
    }
  }
}

/**
 * Register a processing provider. Returns a disposer (call it from the plugin's
 * `deactivate`). Re-registering the same id from the same owner replaces the
 * provider; a different owner is refused, so a plugin can neither take over
 * the host's providers nor another plugin's (ids are global: prefix them with
 * the plugin id). `ownerPluginId` is injected by the host; plugins pass one
 * argument.
 */
export function registerProcessingProvider(
  provider: ProcessingToolProvider,
  ownerPluginId?: string,
): () => void {
  validateProvider(provider);
  const entry: ProcessingProviderEntry = { provider, ownerPluginId };
  const previous = registry.get(provider.id);
  if (previous && previous.ownerPluginId !== ownerPluginId) {
    throw new Error(
      `Processing provider "${provider.id}" is already registered by ` +
        `"${previous.ownerPluginId ?? "the host"}"; prefix provider ids with your plugin id.`,
    );
  }
  registry.set(provider.id, entry);
  emit();
  return () => {
    if (registry.get(provider.id) === entry) unregisterProcessingProvider(provider.id);
  };
}

/** Remove a provider; with `ownerPluginId`, only when that plugin owns it. */
export function unregisterProcessingProvider(id: string, ownerPluginId?: string): void {
  const entry = registry.get(id);
  if (!entry) return;
  if (ownerPluginId !== undefined && entry.ownerPluginId !== ownerPluginId) return;
  registry.delete(id);
  emit();
}

/** Remove every provider a plugin registered (PluginManager teardown hook). */
export function unregisterProcessingProvidersByOwner(ownerPluginId: string): void {
  let changed = false;
  for (const [id, entry] of registry) {
    if (entry.ownerPluginId === ownerPluginId) {
      registry.delete(id);
      changed = true;
    }
  }
  if (changed) emit();
}

export function listProcessingProviders(): ProcessingProviderEntry[] {
  return [...registry.values()];
}

export function getProcessingProvider(id: string): ProcessingToolProvider | undefined {
  return registry.get(id)?.provider;
}

/** Build the palette key for a provider tool. */
export function providerToolKey(providerId: string, toolId: string): string {
  return `${providerId}:${toolId}`;
}

/** Every tool of every registered provider, in registration order. */
export function listProviderTools(): ProviderToolEntry[] {
  const out: ProviderToolEntry[] = [];
  for (const { provider } of registry.values()) {
    for (const tool of provider.tools) {
      out.push({ provider, tool, key: providerToolKey(provider.id, tool.id) });
    }
  }
  return out;
}

export function getProviderTool(providerId: string, toolId: string): ProviderToolEntry | undefined {
  const provider = registry.get(providerId)?.provider;
  const tool = provider?.tools.find((candidate) => candidate.id === toolId);
  return provider && tool
    ? { provider, tool, key: providerToolKey(providerId, toolId) }
    : undefined;
}

export function subscribeProcessingProviders(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getProcessingProvidersSnapshot(): ProcessingProvidersSnapshot {
  return snapshot;
}

/** Test hook: clear the registry and listeners. */
export function __resetProcessingProviderRegistryForTests(): void {
  registry.clear();
  listeners.clear();
  version = 0;
  snapshot = { entries: [], version: 0 };
}
