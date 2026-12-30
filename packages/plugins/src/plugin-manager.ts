import { isPluginEngineSupported } from "./types";
import {
  PLUGIN_API_VERSION,
  PluginApiIncompatibleError,
  checkPluginApiCompatibility,
  resolveHostPluginApiVersion,
  type PluginApiCompatibilityResult,
} from "./plugin-api-version";
import {
  createLazyPlugin,
  PluginOperationSupersededError,
  type LazyPluginRegistration,
} from "./builtin-plugin-lifecycle";
import {
  getAssistantToolOwnerScope,
  unregisterAssistantToolsByOwner,
} from "./assistant-tool-registry";
import { releaseTimelineRangeByOwner, unsubscribeTimelineByOwner } from "./time-slider-state";
import { unregisterFileHandlersByOwner } from "./file-handler-registry";
import { releasePluginDeckLayers } from "./plugin-deck-layer-release";
import { unregisterFloatingPanelsByOwner } from "./floating-panel-registry";
import { unregisterMenuContributionsByOwner } from "./menu-contribution-registry";
import {
  addRightPanelToRail,
  getExpandedRightPanelOwner,
  unregisterRightPanelsByOwner,
} from "./right-panel-registry";
import { unregisterToolbarMenusByOwner } from "./toolbar-menu-registry";
import type { MapRendererKind, ProjectPluginState } from "@geolibre/core";
import type { IControl } from "maplibre-gl";
import type {
  GeoLibreAppAPI,
  GeoLibreCredentialLocation,
  GeoLibreFileHandler,
  GeoLibreFloatingPanelRegistration,
  GeoLibreMapControlPosition,
  GeoLibreMapRecordingHandle,
  GeoLibreMapRecordingOptions,
  GeoLibrePlugin,
  GeoLibreMenuContribution,
  GeoLibreRightPanelRegistration,
  GeoLibreTimelineState,
  GeoLibreToolbarMenu,
} from "./types";

const ownedMapProtocols = new Map<string, Set<() => void>>();
/** The plugin behind each map recording that is starting or running. */
const ownedMapRecordings = new Map<AbortController, string>();

/**
 * Drop the host-side registrations a plugin owns once it stops being active
 * (deactivated, unregistered, or a failed activation). Host registries are
 * keyed by owner so a plugin that forgets to dispose of them in `deactivate`
 * cannot leave stale entries behind.
 */
function releaseOwnedRegistrations(id: string): void {
  // First, before any panel `onClose` hook below can run plugin code: a
  // protocol or timeline registration from there belongs to a newer activation.
  for (const dispose of ownedMapProtocols.get(id) ?? []) dispose();
  for (const [recording, owner] of ownedMapRecordings) if (owner === id) recording.abort();
  unsubscribeTimelineByOwner(id);
  releaseTimelineRangeByOwner(id);
  unregisterAssistantToolsByOwner(id);
  unregisterMenuContributionsByOwner(id);
  unregisterFileHandlersByOwner(id);
  unregisterToolbarMenusByOwner(id);
  unregisterRightPanelsByOwner(id);
  unregisterFloatingPanelsByOwner(id);
  releasePluginDeckLayers(id);
}

export class PluginManager {
  private renderer: MapRendererKind | null = null;
  private lastHostApiVersion: string = PLUGIN_API_VERSION;
  private deferredState: ProjectPluginState | null = null;
  private deferredActive = new Set<string>();
  /** Bumped by every restoreProjectState so a superseded restore's scopes go stale. */
  private restorePass = 0;

  private supportsEngine(id: string, app: GeoLibreAppAPI): boolean {
    return isPluginEngineSupported(this.plugins.get(id), app.getMapRenderer?.() ?? "maplibre");
  }

  private hostApiVersion(app: GeoLibreAppAPI): string {
    return resolveHostPluginApiVersion(app);
  }

  private apiCompatibility(id: string, app: GeoLibreAppAPI): PluginApiCompatibilityResult {
    return checkPluginApiCompatibility(this.plugins.get(id), this.hostApiVersion(app));
  }

  private isApiCompatible(id: string, app: GeoLibreAppAPI): boolean {
    return this.apiCompatibility(id, app).compatible;
  }

  /** Whether a session-scoped plugin stays active through a restore on this renderer. */
  private keepsSessionActivation(id: string, app: GeoLibreAppAPI): boolean {
    return (
      !this.disabled.has(id) &&
      Boolean(this.plugins.get(id)?.sessionScoped) &&
      this.supportsEngine(id, app)
    );
  }

  private scopeAppToPlugin(
    app: GeoLibreAppAPI,
    id: string,
    options: ScopeAppOptions = {},
    restorePass?: number,
  ): GeoLibreAppAPI {
    const generation = this.activationGenerations.get(id);
    // A later renderer handoff or re-registration invalidates the scope even
    // before the next restore bumps the pass.
    const plugin = this.plugins.get(id);
    const renderer = app.getMapRenderer?.() ?? "maplibre";
    // Settings and restore callbacks may register UI synchronously before
    // activation. Retained callbacks need a live activation after this turn,
    // except a project restore's: an inactive plugin may still mount the
    // panels its saved state describes once a dynamic import resolves (the
    // Components legend, colorbar, and HTML panels), until the next restore
    // (another project load or a renderer swap) supersedes this one.
    let synchronous = true;
    queueMicrotask(() => {
      synchronous = false;
    });
    const scoped = scopeAppToPlugin(app, id, {
      ...options,
      pluginName: plugin?.name,
      isLive: () =>
        !this.disabled.has(id) &&
        this.plugins.get(id) === plugin &&
        this.activationGenerations.get(id) === generation &&
        (this.activating.has(id) || this.active.has(id)),
      canAddControl: () =>
        !this.disabled.has(id) &&
        this.plugins.get(id) === plugin &&
        (app.getMapRenderer?.() ?? "maplibre") === renderer &&
        (options.hostHelper || this.supportsEngine(id, app)) &&
        this.activationGenerations.get(id) === generation &&
        (this.activating.has(id) ||
          this.active.has(id) ||
          (!options.assistantTools &&
            (synchronous || (restorePass !== undefined && restorePass === this.restorePass)))),
    });
    if (app.setUrlParameters) {
      scoped.setUrlParameters = (params) => {
        if (
          this.disabled.has(id) ||
          this.plugins.get(id) !== plugin ||
          this.activationGenerations.get(id) !== generation ||
          (!this.active.has(id) && !this.activating.has(id)) ||
          (app.getMapRenderer?.() ?? "maplibre") !== renderer
        )
          return;
        if (this.writeUrlParameters(id, app, params)) this.urlPublishingPlugins.add(id);
      };
    }
    return scoped;
  }

  private writeUrlParameters(id: string, app: GeoLibreAppAPI, params: URLSearchParams): boolean {
    // The trailing argument is host-only. Plugins only receive the scoped API.
    const write = app.setUrlParameters as
      | ((params: URLSearchParams, names: readonly string[]) => void)
      | undefined;
    if (!write) return false;
    const ownedNames = this.writableUrlParameterNamesById.get(id) ?? [];
    const declaredNames = new Set(this.urlParameterNamesById.get(id) ?? []);
    const currentNames = ownedNames.filter((name) => declaredNames.has(name));
    // Retired names remain reserved until this host-backed write clears them,
    // but a replacement may only publish its current declarations.
    const currentParams = new URLSearchParams();
    for (const name of currentNames) {
      for (const value of params.getAll(name)) currentParams.append(name, value);
    }
    try {
      write(currentParams, ownedNames);
      this.writableUrlParameterNamesById.set(id, currentNames);
      return true;
    } catch (error) {
      // Address-bar updates must not interrupt plugin lifecycle cleanup. Keep
      // retired claims until a later successful write can clear their values.
      console.warn(`Failed to update URL parameters for plugin '${id}'.`, error);
      return false;
    }
  }

  private clearUrlParameters(id: string, app: GeoLibreAppAPI, publishedOnly = false): void {
    // An activation that never published must leave its inbound link intact
    // so a declined or failed activation can be retried with the same input.
    if (publishedOnly && !this.urlPublishingPlugins.has(id)) return;
    if (this.writeUrlParameters(id, app, new URLSearchParams())) {
      this.urlPublishingPlugins.delete(id);
    }
  }

  private plugins = new Map<string, GeoLibrePlugin>();
  private active = new Set<string>();
  private defaultActive = new Set<string>();
  /** Plugin ids disabled by deployment policy (never activated or lazily loaded). */
  private disabled = new Set<string>();
  /**
   * Live project state captured when deployment policy disables a plugin
   * mid-session so subsequent project snapshots preserve user edits instead of
   * reverting to the older `deferredState`. Cleared on the next project restore,
   * re-enable, or unregister.
   */
  private disabledSnapshots = new Map<
    string,
    {
      position?: GeoLibreMapControlPosition;
      hasSettings: boolean;
      settings?: unknown;
    }
  >();
  /**
   * Plugin ids whose external bundles were refused for API incompatibility
   * before registration, kept so project restore and save preserve their
   * saved activation, control positions, and settings for compatible hosts.
   */
  private apiIncompatibleIds = new Set<string>();
  private defaultMapControlPositions = new Map<string, GeoLibreMapControlPosition>();
  private handledUrlParametersByContext = new Map<string, Set<string>>();
  private inFlightUrlContexts = new Map<string, number>();
  private urlParameterNamesById = new Map<string, string[]>();
  private writableUrlParameterNamesById = new Map<string, string[]>();
  private urlPublishingPlugins = new Set<string>();
  private listeners = new Set<() => void>();
  private beforeActivateListeners = new Set<(pluginId: string) => void>();
  private activationErrorListeners = new Set<(pluginId: string, error: unknown) => void>();
  private lastActivationErrors = new Map<string, unknown>();
  private activationGenerations = new Map<string, number>();
  private activationResults = new Map<string, Promise<boolean>>();
  /**
   * What the last restore wants on if a pending activation fails: the plugin of
   * the same exclusive group that the project lists. An empty list means that it
   * lists none, so nothing comes up. Without an entry, no restore has named this
   * activation, so the plugins that it displaced come back.
   */
  private readonly restoredFallbacks = new WeakMap<Promise<boolean>, string[]>();
  private activating = new Set<string>();
  private version = 0;
  private lazyPlugins = new Map<string, ReturnType<typeof createLazyPlugin>>();

  register(plugin: GeoLibrePlugin): void {
    this.lazyPlugins.delete(plugin.id);
    this.registerPlugin(plugin);
  }

  /** Register metadata now and defer implementation loading until it is needed. */
  registerLazy(registration: LazyPluginRegistration): void {
    const id = registration.metadata.id;
    if (this.plugins.has(id)) throw new Error(`Plugin '${id}' is already registered.`);
    const controller: ReturnType<typeof createLazyPlugin> = createLazyPlugin(registration, {
      restoreGeneration: () => this.restorePass,
      isRegistered: () => this.plugins.get(id) === controller.plugin,
      isDisabled: () => this.disabled.has(id),
      changed: () => this.notify(),
      reportError: (error) => console.warn(`[GeoLibre] Could not restore plugin '${id}'.`, error),
    });
    this.lazyPlugins.set(id, controller);
    this.registerPlugin(controller.plugin, true);
  }

  /** Prepare saved settings before a host invokes a module's data/UI helper. */
  async preparePlugin(id: string, app: GeoLibreAppAPI): Promise<GeoLibrePlugin | undefined> {
    if (this.disabled.has(id)) return undefined;
    const plugin = this.plugins.get(id);
    if (!plugin) return undefined;
    const controller = this.lazyPlugins.get(id);
    if (!controller) return plugin;
    const implementation = await controller.prepare(
      this.scopeAppToPlugin(app, id, { hostHelper: true }, this.restorePass),
    );
    if (this.disabled.has(id)) {
      throw new PluginOperationSupersededError(`Plugin '${id}' preparation was superseded.`);
    }
    return implementation;
  }

  /** Run a host helper against prepared state and the current project scope. */
  async runPluginHelper<Result>(
    id: string,
    app: GeoLibreAppAPI,
    action: (implementation: GeoLibrePlugin, app: GeoLibreAppAPI) => Result,
  ): Promise<Result | undefined> {
    const registered = this.plugins.get(id);
    const restorePass = this.restorePass;
    const renderer = app.getMapRenderer?.() ?? "maplibre";
    const implementation = await this.preparePlugin(id, app);
    if (!implementation) return;
    if (
      this.disabled.has(id) ||
      registered !== this.plugins.get(id) ||
      restorePass !== this.restorePass ||
      renderer !== (app.getMapRenderer?.() ?? "maplibre")
    )
      throw new PluginOperationSupersededError(`Plugin '${id}' helper was superseded.`);
    const result = action(
      implementation,
      this.scopeAppToPlugin(app, id, { hostHelper: true }, restorePass),
    );
    this.notify();
    return result;
  }

  private registerPlugin(plugin: GeoLibrePlugin, deferDefaultActivation = false): void {
    const previous = this.plugins.get(plugin.id);
    if (previous && previous !== plugin) {
      // Evict the plugin's dedup entries from every retained context so a
      // re-registered (e.g. hot-reloaded) plugin can handle the current URL
      // context again. This intentionally also lets it re-handle older
      // retained contexts if one of those is ever re-dispatched: the new
      // plugin instance has fresh state and never saw them.
      for (const handled of this.handledUrlParametersByContext.values()) {
        handled.delete(plugin.id);
      }
    }
    this.plugins.set(plugin.id, plugin);
    this.apiIncompatibleIds.delete(plugin.id);
    // Keep the first registration's claim so another plugin cannot overwrite
    // or clear its published state, even when that owner is inactive.
    const claimed = new Set(
      [...this.writableUrlParameterNamesById]
        .filter(([id]) => id !== plugin.id)
        .flatMap(([, names]) => names),
    );
    const requestedNames = normalizeUrlParameterNames(plugin.urlParameterNames);
    // URL reads remain shareable for backwards-compatible dispatch semantics.
    this.urlParameterNamesById.set(plugin.id, requestedNames);
    const conflictingNames = requestedNames.filter((name) => claimed.has(name));
    if (conflictingNames.length > 0) {
      console.warn(
        `Plugin '${plugin.id}' cannot own URL parameters already declared by another plugin: ${conflictingNames.join(", ")}`,
      );
    }
    this.writableUrlParameterNamesById.set(plugin.id, [
      ...new Set([
        ...(this.writableUrlParameterNamesById.get(plugin.id) ?? []),
        ...requestedNames.filter((name) => !claimed.has(name)),
      ]),
    ]);
    const defaultPosition = plugin.getMapControlPosition?.();
    if (defaultPosition) {
      this.defaultMapControlPositions.set(plugin.id, defaultPosition);
    }
    // activeByDefault only marks the plugin active; activate() is not called
    // here because no app API is available at registration time. Such plugins
    // must apply their initial side effects idempotently elsewhere (e.g. the
    // layer control is added by MapController.init regardless of plugin state).
    if (plugin.activeByDefault) {
      this.defaultActive.add(plugin.id);
      if (!deferDefaultActivation && !this.disabled.has(plugin.id)) this.active.add(plugin.id);
    } else {
      this.defaultActive.delete(plugin.id);
    }
    if (previous !== plugin) this.notify();
  }

  registerAll(plugins: GeoLibrePlugin[]): void {
    for (const p of plugins) this.register(p);
  }

  // Mark an already-registered plugin as active-by-default WITHOUT marking it
  // active now. Unlike `plugin.activeByDefault` handled in register() (built-ins
  // whose startup side effects are applied idempotently elsewhere), a plugin
  // marked here still needs its activate(app) called; leaving it out of `active`
  // lets restoreProjectState's activation loop do that with a real app API.
  // Used for bundled drop-in plugins whose manifest sets activeByDefault.
  markDefaultActive(id: string): void {
    if (!this.plugins.has(id)) return;
    this.defaultActive.add(id);
  }

  /** Clear a policy-applied default-active mark without undoing a plugin's own activeByDefault. */
  unmarkDefaultActive(id: string): void {
    const plugin = this.plugins.get(id);
    if (plugin?.activeByDefault) return;
    this.defaultActive.delete(id);
  }

  /** Whether a plugin is currently marked active by default for fresh projects. */
  isDefaultActive(id: string): boolean {
    return this.defaultActive.has(id) && !this.disabled.has(id);
  }

  /** Whether a plugin id is disabled by deployment policy. */
  isDisabled(id: string): boolean {
    return this.disabled.has(id);
  }

  /** Return all plugin ids currently disabled by deployment policy. */
  getDisabledIds(): string[] {
    return Array.from(this.disabled);
  }

  /**
   * Replace the set of policy-disabled plugin ids. Any currently active plugin
   * in the new set is deactivated (via `app` when provided, or cleared in place
   * during pre-mount startup). Returns the ids deactivated by this call.
   */
  setDisabledPlugins(ids: Iterable<string>, app?: GeoLibreAppAPI): string[] {
    const next = new Set<string>();
    for (const raw of ids) {
      const id = raw.trim();
      if (id) next.add(id);
    }
    const previousDisabled = this.disabled;
    const setChanged =
      next.size !== previousDisabled.size ||
      Array.from(next).some((id) => !previousDisabled.has(id));

    // Preserve live project state (activation, position, edited settings) for
    // plugins that were running before policy disabled them so a subsequent
    // save or snapshot does not revert edits or drop the plugin's activation.
    for (const id of next) {
      if (previousDisabled.has(id)) continue;
      const plugin = this.plugins.get(id);
      const wasActive = this.active.has(id);
      if (!plugin || (this.renderer === null && !wasActive)) continue;
      const compatible =
        (!this.renderer || isPluginEngineSupported(plugin, this.renderer)) &&
        checkPluginApiCompatibility(plugin, this.lastHostApiVersion).compatible;
      if (!compatible) continue;
      if (wasActive && !plugin.sessionScoped) {
        this.deferredActive.add(id);
      }
      let position: GeoLibreMapControlPosition | undefined;
      let hasSettings = false;
      let settings: unknown;
      try {
        position = plugin.getMapControlPosition?.();
        settings = plugin.getProjectState?.();
        hasSettings = true;
      } catch (error) {
        console.warn(
          `[GeoLibre] Could not snapshot plugin '${id}' before disabling for deployment policy.`,
          error,
        );
        position ??= this.deferredState?.mapControlPositions[id];
        if (
          this.deferredState?.settings &&
          Object.prototype.hasOwnProperty.call(this.deferredState.settings, id)
        ) {
          settings = this.deferredState.settings[id];
          hasSettings = true;
        }
      }
      this.disabledSnapshots.set(id, { position, hasSettings, settings });
    }
    const reEnabledSnapshots = new Map<
      string,
      {
        position?: GeoLibreMapControlPosition;
        hasSettings: boolean;
        settings?: unknown;
      }
    >();
    for (const id of previousDisabled) {
      if (!next.has(id)) {
        const snapshot = this.disabledSnapshots.get(id);
        if (snapshot) reEnabledSnapshots.set(id, snapshot);
        this.disabledSnapshots.delete(id);
      }
    }

    this.disabled = next;

    // Restore captured live settings/positions for plugins re-enabled after a
    // policy teardown (for example helper-created Components controls cleared
    // by `teardownLoaded`) so re-enabling does not discard project content.
    if (app && reEnabledSnapshots.size > 0) {
      for (const [id, snapshot] of reEnabledSnapshots) {
        const plugin = this.plugins.get(id);
        if (!plugin || !this.supportsEngine(id, app) || !this.isApiCompatible(id, app)) continue;
        const scopedApp = this.scopeAppToPlugin(app, id, { hostHelper: true }, this.restorePass);
        try {
          if (
            snapshot.position &&
            plugin.setMapControlPosition &&
            plugin.getMapControlPosition?.() !== snapshot.position
          ) {
            plugin.setMapControlPosition(scopedApp, snapshot.position);
          }
          if (snapshot.hasSettings && snapshot.settings !== undefined && plugin.applyProjectState) {
            plugin.applyProjectState(scopedApp, snapshot.settings);
          }
        } catch (error) {
          console.warn(
            `[GeoLibre] Plugin '${id}' threw while restoring state after re-enabling from deployment policy.`,
            error,
          );
        }
      }
    }
    const deactivated: string[] = [];
    for (const id of next) {
      // Cancel any pending lazy restore or activation even when the plugin is
      // currently inactive so an in-flight chunk load cannot apply state after
      // policy disabled it.
      if (!previousDisabled.has(id) || this.active.has(id) || this.activating.has(id)) {
        this.lazyPlugins.get(id)?.cancelPending();
      }
      if (!this.active.has(id)) {
        if (!previousDisabled.has(id) || this.activating.has(id)) {
          if (app) {
            try {
              this.lazyPlugins.get(id)?.teardownLoaded(this.scopeAppToPlugin(app, id));
            } catch (error) {
              console.warn(
                `[GeoLibre] Plugin '${id}' threw while tearing down helper UI for deployment policy.`,
                error,
              );
            }
          }
          this.nextActivationGeneration(id);
          this.activationResults.delete(id);
          releaseOwnedRegistrations(id);
        }
        continue;
      }
      if (app) {
        try {
          this.deactivate(id, app);
        } catch (error) {
          console.warn(
            `[GeoLibre] Plugin '${id}' threw while deactivating for deployment policy.`,
            error,
          );
          this.active.delete(id);
          this.nextActivationGeneration(id);
          this.activationResults.delete(id);
          releaseOwnedRegistrations(id);
        }
      } else {
        this.active.delete(id);
        this.nextActivationGeneration(id);
        this.activationResults.delete(id);
        releaseOwnedRegistrations(id);
      }
      deactivated.push(id);
    }
    if (setChanged || (deactivated.length > 0 && !app)) {
      this.notify();
    }
    return deactivated;
  }

  /**
   * Record a plugin id whose external bundle was refused for API
   * incompatibility before registration so project restore and save preserve
   * its saved activation, control position, and settings for compatible hosts.
   * Ignored when a plugin with that id is already registered.
   */
  markApiIncompatible(id: string, error?: unknown): void {
    if (this.plugins.has(id)) return;
    this.apiIncompatibleIds.add(id);
    if (error !== undefined) this.lastActivationErrors.set(id, error);
  }

  /** Clear a previously recorded pre-registration API-incompatibility mark. */
  clearApiIncompatible(id: string): void {
    if (this.plugins.has(id)) return;
    this.apiIncompatibleIds.delete(id);
    this.deferredActive.delete(id);
    if (this.lastActivationErrors.get(id) instanceof PluginApiIncompatibleError) {
      this.lastActivationErrors.delete(id);
    }
  }

  // Remove a plugin at runtime: deactivate it first (so an active plugin tears
  // down its map control) and drop all of its tracking state, then notify so
  // the Plugins menu updates without a reload. Used when an external plugin's
  // source is removed.
  unregister(id: string, app: GeoLibreAppAPI): void {
    const plugin = this.plugins.get(id);
    if (!plugin) return;
    if (this.active.has(id)) {
      try {
        plugin.deactivate(this.scopeAppToPlugin(app, id));
      } catch (error) {
        console.warn(`Plugin '${id}' threw while deactivating during unregister.`, error);
      }
      this.active.delete(id);
    }
    // Invalidate any watcher or retained scoped callback before releasing owned
    // registrations (whose `onClose` hooks run synchronously). Keep the counter
    // monotonic so a re-registered plugin cannot reuse the same generation id.
    this.nextActivationGeneration(id);
    this.activationResults.delete(id);
    this.activating.delete(id);
    this.lastActivationErrors.delete(id);
    releaseOwnedRegistrations(id);
    this.clearUrlParameters(id, app);
    this.plugins.delete(id);
    this.apiIncompatibleIds.delete(id);
    this.lazyPlugins.delete(id);
    this.disabledSnapshots.delete(id);
    this.deferredActive.delete(id);
    this.defaultActive.delete(id);
    this.defaultMapControlPositions.delete(id);
    this.urlParameterNamesById.delete(id);
    this.writableUrlParameterNamesById.delete(id);
    this.urlPublishingPlugins.delete(id);
    for (const handled of this.handledUrlParametersByContext.values()) {
      handled.delete(id);
    }
    this.notify();
  }

  list(): GeoLibrePlugin[] {
    return Array.from(this.plugins.values());
  }

  isActive(id: string): boolean {
    return this.active.has(id);
  }

  /**
   * The in-flight activation for a plugin whose `activate()` returned a
   * promise, or undefined when it has settled (or was synchronous).
   *
   * {@link isActive} turns true the moment activation starts, before an async
   * plugin's control has mounted, which is the right answer for the Plugins
   * menu but the wrong one for a caller that wants to *undo* the activation:
   * `deactivate` in that window tears down nothing and the mount lands
   * afterwards. Await this first. The read-only viewer preset is the caller
   * this exists for (see `VIEWER_BLOCKED_PLUGIN_IDS`).
   *
   * @param id - The plugin id.
   * @returns The activation promise, resolving false if the mount failed and
   *   was rolled back.
   */
  pendingActivation(id: string): Promise<boolean> | undefined {
    return this.activationResults.get(id);
  }

  /**
   * Snapshots every plugin's project state.
   *
   * @param fallbackState - Where a plugin that cannot report its own state
   *   (unsupported on this renderer, or its accessor threw) takes its entry
   *   from. Defaults to the state last restored; a caller holding a newer
   *   stored snapshot should pass it.
   * @returns The plugin state to persist with the project.
   */
  getProjectState(
    fallbackState: ProjectPluginState | null = this.deferredState,
  ): ProjectPluginState {
    const mapControlPositions: ProjectPluginState["mapControlPositions"] = {};
    const settings: ProjectPluginState["settings"] = {};
    for (const plugin of this.plugins.values()) {
      if (this.disabled.has(plugin.id)) {
        const snapshot = this.disabledSnapshots.get(plugin.id);
        if (snapshot) {
          if (snapshot.position) mapControlPositions[plugin.id] = snapshot.position;
          if (snapshot.hasSettings && snapshot.settings !== undefined) {
            settings[plugin.id] = snapshot.settings;
          }
        } else {
          const position = fallbackState?.mapControlPositions[plugin.id];
          if (position) mapControlPositions[plugin.id] = position;
          if (
            fallbackState?.settings &&
            Object.prototype.hasOwnProperty.call(fallbackState.settings, plugin.id)
          )
            settings[plugin.id] = fallbackState.settings[plugin.id];
        }
        continue;
      }
      if (
        (this.renderer && !isPluginEngineSupported(plugin, this.renderer)) ||
        !checkPluginApiCompatibility(plugin, this.lastHostApiVersion).compatible
      ) {
        const position = fallbackState?.mapControlPositions[plugin.id];
        if (position) mapControlPositions[plugin.id] = position;
        if (
          fallbackState?.settings &&
          Object.prototype.hasOwnProperty.call(fallbackState.settings, plugin.id)
        )
          settings[plugin.id] = fallbackState.settings[plugin.id];
        continue;
      }
      // One plugin that cannot report its state (an external plugin whose
      // control is gone, say) must not cost every other plugin its snapshot.
      try {
        const position = plugin.getMapControlPosition?.();
        if (position) mapControlPositions[plugin.id] = position;
        const pluginState = plugin.getProjectState?.();
        if (pluginState !== undefined) settings[plugin.id] = pluginState;
      } catch (error) {
        console.warn(`[GeoLibre] Could not read the project state of plugin "${plugin.id}"`, error);
        // Keep a live position read before the state accessor threw.
        if (!(plugin.id in mapControlPositions)) {
          const position = fallbackState?.mapControlPositions[plugin.id];
          if (position) mapControlPositions[plugin.id] = position;
        }
        if (
          fallbackState?.settings &&
          Object.prototype.hasOwnProperty.call(fallbackState.settings, plugin.id)
        )
          settings[plugin.id] = fallbackState.settings[plugin.id];
      }
    }

    for (const id of this.apiIncompatibleIds) {
      if (this.plugins.has(id)) continue;
      const position = fallbackState?.mapControlPositions[id];
      if (position) mapControlPositions[id] = position;
      if (
        fallbackState?.settings &&
        Object.prototype.hasOwnProperty.call(fallbackState.settings, id)
      ) {
        settings[id] = fallbackState.settings[id];
      }
    }

    const activePluginIds = Array.from(this.plugins.keys()).filter(
      (id) =>
        !this.plugins.get(id)?.sessionScoped &&
        (this.active.has(id) || this.deferredActive.has(id)),
    );
    for (const id of this.apiIncompatibleIds) {
      if (!this.plugins.has(id) && this.deferredActive.has(id)) {
        activePluginIds.push(id);
      }
    }

    return {
      // The manager does not track external plugin sources; callers that
      // persist project state must overwrite manifestUrls with the real list
      // (see TopToolbar.handleSave and persistProjectPluginState).
      manifestUrls: [],
      // A session-scoped plugin's activation is not part of the project.
      activePluginIds,
      mapControlPositions,
      settings,
    };
  }

  getMapControlPosition(id: string): GeoLibreMapControlPosition | undefined {
    return this.plugins.get(id)?.getMapControlPosition?.();
  }

  getVersion(): number {
    return this.version;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Register a synchronous hook invoked whenever a plugin is about to activate
   * (used by the host to kick off lazy stylesheet chunks before the plugin
   * mounts its DOM).
   */
  onBeforeActivate(listener: (pluginId: string) => void): () => void {
    this.beforeActivateListeners.add(listener);
    return () => this.beforeActivateListeners.delete(listener);
  }

  /**
   * Register a hook invoked whenever a plugin's async activation rejects and is
   * rolled back. Listeners are isolated so a throwing listener cannot disrupt
   * rollback cleanup.
   */
  onActivationError(listener: (pluginId: string, error: unknown) => void): () => void {
    this.activationErrorListeners.add(listener);
    return () => this.activationErrorListeners.delete(listener);
  }

  /** Return the most recent async activation error recorded for `id`, if any. */
  getLastActivationError(id: string): unknown | undefined {
    return this.lastActivationErrors.get(id);
  }

  /** Run the {@link onActivationError} listeners for `id`; a throwing one is logged, not fatal. */
  private notifyActivationError(id: string, error: unknown): void {
    for (const listener of this.activationErrorListeners) {
      try {
        listener(id, error);
      } catch (listenerError) {
        console.warn(`[GeoLibre] onActivationError listener failed for "${id}"`, listenerError);
      }
    }
  }

  /** Run the {@link onBeforeActivate} listeners for `id`; a throwing one is logged, not fatal. */
  private notifyBeforeActivate(id: string): void {
    for (const listener of this.beforeActivateListeners) {
      try {
        listener(id);
      } catch (error) {
        console.warn(`[GeoLibre] onBeforeActivate listener failed for "${id}"`, error);
      }
    }
  }

  /**
   * Activate a registered plugin. Returns `false` when the plugin is unknown,
   * unsupported on the active renderer, already activating, or declines
   * activation. Throws {@link PluginApiIncompatibleError} synchronously before
   * invoking `plugin.activate` when the plugin's declared `pluginApiVersion`
   * does not match the host API (cooperating plugins calling
   * `app.activatePlugin` receive `false` instead).
   */
  activate(id: string, app: GeoLibreAppAPI): boolean | Promise<boolean> {
    if (this.disabled.has(id)) return false;
    const plugin = this.plugins.get(id);
    if (!plugin || !this.supportsEngine(id, app) || this.activating.has(id)) return false;
    const pendingResult = this.activationResults.get(id);
    if (pendingResult) return pendingResult;
    if (this.active.has(id)) return true;
    const apiCompatibility = this.apiCompatibility(id, app);
    if (!apiCompatibility.compatible) {
      const error = new PluginApiIncompatibleError({
        pluginId: plugin.id,
        pluginName: plugin.name,
        declaredApiVersion: apiCompatibility.declaredApiVersion,
        hostApiVersion: apiCompatibility.hostApiVersion,
        reason: apiCompatibility.reason,
      });
      this.lastActivationErrors.set(id, error);
      throw error;
    }
    this.lastActivationErrors.delete(id);
    this.notifyBeforeActivate(id);
    const displaced = this.deactivateExclusiveSiblings(id, plugin, app);
    let result: Promise<boolean> | null = null;
    const restoreDisplaced = () => {
      const fallback = result ? this.restoredFallbacks.get(result) : undefined;
      for (const displacedId of fallback ?? displaced) {
        try {
          void this.activate(displacedId, app);
        } catch (restoreError) {
          console.warn(
            `Plugin '${displacedId}' threw while restoring after '${id}' failed to activate.`,
            restoreError,
          );
        }
      }
    };
    const generation = this.nextActivationGeneration(id);
    const scopedApp = this.scopeAppToPlugin(app, id, { assistantTools: true });
    this.activating.add(id);
    let activated: ReturnType<GeoLibrePlugin["activate"]>;
    try {
      activated = plugin.activate(scopedApp);
    } catch (error) {
      this.activating.delete(id);
      releaseOwnedRegistrations(id);
      this.clearUrlParameters(id, app, true);
      restoreDisplaced();
      throw error;
    } finally {
      this.activating.delete(id);
    }
    if (activated === false || this.disabled.has(id)) {
      if (activated !== false) {
        try {
          plugin.deactivate(this.scopeAppToPlugin(app, id));
        } catch (error) {
          console.warn(
            `[GeoLibre] Plugin '${id}' threw while reverting activation disabled by policy.`,
            error,
          );
        }
      }
      releaseOwnedRegistrations(id);
      this.clearUrlParameters(id, app, true);
      restoreDisplaced();
      return false;
    }
    this.deferredActive.delete(id);
    this.active.add(id);
    this.notify();
    result = this.watchAsyncActivation(id, activated, app, generation, restoreDisplaced);
    if (!result) return true;
    this.trackActivationResult(id, result);
    return result;
  }

  /**
   * Watch an async activation result so the optimistic active state can be
   * rolled back if the mount ultimately fails (resolves false or rejects). A
   * synchronous result is a no-op. Shared by {@link activate} and
   * {@link restoreProjectState}, which both add to `active` before the mount
   * has finished.
   *
   * `generation` ties the rollback to this specific activation attempt so a
   * stale promise from an earlier activate/deactivate cycle cannot revert a
   * newer activation of the same plugin.
   */
  private watchAsyncActivation(
    id: string,
    activated: boolean | void | PromiseLike<boolean | void>,
    app: GeoLibreAppAPI,
    generation: number,
    onFailure?: () => void,
  ): Promise<boolean> | null {
    // An async plugin (e.g. one mounted behind a dynamic import) reports
    // failure after the fact by resolving false or rejecting. Roll back so the
    // Plugins menu does not show a plugin that never mounted (e.g. when its
    // chunk fails to load after a web redeploy).
    if (!isThenable(activated)) return null;
    return Promise.resolve(activated).then(
      (result) => {
        if (result === false || this.disabled.has(id)) {
          if (this.rollbackFailedActivation(id, app, generation)) onFailure?.();
          return false;
        }
        return this.active.has(id) && this.activationGenerations.get(id) === generation;
      },
      (error) => {
        if (this.rollbackFailedActivation(id, app, generation, error)) onFailure?.();
        return false;
      },
    );
  }

  /**
   * Undo an activation whose async mount ultimately failed. No-op when the
   * plugin is no longer active, or when a newer activation has superseded this
   * one (the user deactivated and reactivated while the mount was pending).
   */
  private rollbackFailedActivation(
    id: string,
    app: GeoLibreAppAPI,
    generation: number,
    error?: unknown,
  ): boolean {
    if (!this.active.has(id) || this.activationGenerations.get(id) !== generation) {
      return false;
    }
    if (error !== undefined) {
      this.lastActivationErrors.set(id, error);
      console.warn(`Plugin '${id}' failed to activate; reverting.`, error);
    } else {
      console.warn(`Plugin '${id}' activation resolved false; reverting.`);
    }
    const plugin = this.plugins.get(id);
    this.active.delete(id);
    if (plugin) {
      try {
        // Tear down any partial mount. Plugin teardown is written to be safe to
        // run even when nothing was mounted.
        plugin.deactivate(this.scopeAppToPlugin(app, id));
      } catch (deactivateError) {
        console.warn(`Plugin '${id}' threw while reverting a failed activation.`, deactivateError);
      }
    }
    releaseOwnedRegistrations(id);
    this.clearUrlParameters(id, app, true);
    this.notify();
    if (error !== undefined) {
      this.notifyActivationError(id, error);
    }
    return true;
  }

  private trackActivationResult(id: string, result: Promise<boolean>): void {
    this.activationResults.set(id, result);
    const clear = () => {
      if (this.activationResults.get(id) === result) this.activationResults.delete(id);
    };
    void result.then(clear, clear);
  }

  deactivate(id: string, app: GeoLibreAppAPI): void {
    const plugin = this.plugins.get(id);
    if (!plugin || !this.active.has(id)) return;
    try {
      plugin.deactivate(this.scopeAppToPlugin(app, id));
    } finally {
      // Invalidate the activation before releasing owned registrations so an
      // `onClose` callback fired during panel cleanup fails `canAddControl` and
      // cannot re-register orphaned surfaces under the deactivated plugin.
      this.active.delete(id);
      if (!this.disabled.has(id)) {
        this.deferredActive.delete(id);
      }
      this.nextActivationGeneration(id);
      this.activationResults.delete(id);
      releaseOwnedRegistrations(id);
      this.clearUrlParameters(id, app);
      this.notify();
    }
  }

  /** Deactivate and return active siblings that conflict with `plugin`. */
  private deactivateExclusiveSiblings(
    id: string,
    plugin: GeoLibrePlugin,
    app: GeoLibreAppAPI,
  ): string[] {
    if (!plugin.exclusiveGroup) return [];
    const displaced: string[] = [];
    for (const [otherId, otherPlugin] of this.plugins) {
      if (
        otherId !== id &&
        this.active.has(otherId) &&
        otherPlugin.exclusiveGroup === plugin.exclusiveGroup
      ) {
        displaced.push(otherId);
        this.deactivate(otherId, app);
      }
    }
    return displaced;
  }

  toggle(id: string, app: GeoLibreAppAPI): void {
    if (this.active.has(id)) this.deactivate(id, app);
    else void this.activate(id, app);
  }

  /**
   * Apply a state patch to one registered plugin without restoring the whole
   * project. Used by cooperating plugins after the target is active.
   */
  applyPluginState(id: string, app: GeoLibreAppAPI, state: unknown): boolean {
    const plugin = this.plugins.get(id);
    if (
      this.disabled.has(id) ||
      !plugin?.applyProjectState ||
      !this.supportsEngine(id, app) ||
      !this.isApiCompatible(id, app)
    ) {
      return false;
    }
    const updated = plugin.applyProjectState(this.scopeAppToPlugin(app, id), state);
    if (updated === false) return false;
    this.notify();
    return true;
  }

  /**
   * Hands the address's parameters to the plugins that own them, once per context.
   *
   * @param params - The address's query parameters.
   * @param app - The host API.
   * @param contextKey - Identifies the context; defaults to the parameters.
   * @param onlyPluginId - Dispatch to this plugin alone, for one that was
   *   registered after the others handled the context.
   */
  async handleUrlParameters(
    params: URLSearchParams,
    app: GeoLibreAppAPI,
    contextKey?: string,
    onlyPluginId?: string,
  ): Promise<void> {
    // An empty serialization means no parameters. params.size would be more
    // direct but is unavailable in older webviews (pre-Safari 17 WKWebView).
    const serialized = params.toString();
    if (!serialized) return;
    contextKey ??= serialized;

    // Dedup state is kept per context so overlapping async calls with
    // different context keys cannot clear each other's in-flight entries.
    // Only the most recent contexts matter, so older ones are evicted to keep
    // the map bounded for the lifetime of the page. In-flight contexts are
    // never evicted, so a suspended dispatch cannot lose its dedup entries
    // and re-run plugins for the same context; the map can temporarily exceed
    // MAX_HANDLED_URL_CONTEXTS while that many dispatches overlap.
    this.inFlightUrlContexts.set(contextKey, (this.inFlightUrlContexts.get(contextKey) ?? 0) + 1);

    let handledPluginIds = this.handledUrlParametersByContext.get(contextKey);
    if (!handledPluginIds) {
      handledPluginIds = new Set();
      this.handledUrlParametersByContext.set(contextKey, handledPluginIds);
      for (const key of this.handledUrlParametersByContext.keys()) {
        if (this.handledUrlParametersByContext.size <= MAX_HANDLED_URL_CONTEXTS) {
          break;
        }
        if (this.inFlightUrlContexts.has(key)) continue;
        this.handledUrlParametersByContext.delete(key);
      }
    }

    try {
      for (const [id, plugin] of this.plugins) {
        if (onlyPluginId !== undefined && id !== onlyPluginId) continue;
        if (this.disabled.has(id) || !plugin.handleUrlParameters || !this.supportsEngine(id, app)) {
          continue;
        }

        const parameterNames = this.urlParameterNamesById.get(id) ?? [];
        if (parameterNames.length === 0 || !parameterNames.some((name) => params.has(name))) {
          continue;
        }

        // Skip before activating: a context already handled this plugin, so
        // re-running activation side-effects (e.g. after a manual deactivate)
        // would reactivate it without ever dispatching the handler again.
        if (handledPluginIds.has(id)) continue;
        // Reserve dedup before activating: activate() notifies listeners
        // synchronously, and a re-entrant URL dispatch for the same context
        // must not double-run this plugin. Rolled back on every path that
        // ends without dispatching the handler.
        handledPluginIds.add(id);

        // A deep link to a parameter a plugin owns implies the user wants that
        // plugin: activate it if it is installed (registered) but inactive, so
        // a parameter a plugin declares brings up that plugin. Only
        // already-registered (trusted) plugins are activated here; nothing is
        // loaded from the URL.
        // If activation is refused or throws, skip dispatch and isolate the
        // failure to this plugin instead of aborting the whole loop.
        if (!this.active.has(id)) {
          try {
            const activated = await this.activate(id, app);
            if (!activated) {
              handledPluginIds.delete(id);
              continue;
            }
          } catch (error) {
            handledPluginIds.delete(id);
            console.warn(
              `Plugin '${id}' could not be activated from GeoLibre URL parameters.`,
              error,
            );
            continue;
          }
          if (!this.active.has(id)) {
            handledPluginIds.delete(id);
            continue;
          }
        }

        try {
          await plugin.handleUrlParameters(
            this.scopeAppToPlugin(app, id),
            new URLSearchParams(params),
          );
        } catch (error) {
          // Unmark so a later dispatch for the same context retries the
          // plugin instead of silently skipping it after a failure.
          handledPluginIds.delete(id);
          console.warn(`Plugin '${id}' could not handle GeoLibre URL parameters.`, error);
        }
      }
    } finally {
      const inFlight = this.inFlightUrlContexts.get(contextKey) ?? 0;
      if (inFlight <= 1) this.inFlightUrlContexts.delete(contextKey);
      else this.inFlightUrlContexts.set(contextKey, inFlight - 1);
    }
  }

  setMapControlPosition(
    id: string,
    app: GeoLibreAppAPI,
    position: GeoLibreMapControlPosition,
  ): void {
    const plugin = this.plugins.get(id);
    if (plugin && !this.disabled.has(id) && !this.supportsEngine(id, app)) {
      // Kept with the state of the plugins this renderer cannot show, which
      // getProjectState saves again.
      const state = this.deferredState ?? {
        manifestUrls: [],
        activePluginIds: [],
        mapControlPositions: {},
        settings: {},
      };
      this.deferredState = {
        ...state,
        mapControlPositions: { ...state.mapControlPositions, [id]: position },
      };
      return;
    }
    if (this.disabled.has(id) || !plugin?.setMapControlPosition || !this.isApiCompatible(id, app)) {
      return;
    }
    const updated = plugin.setMapControlPosition(this.scopeAppToPlugin(app, id), position);
    if (updated === false) return;
    this.notify();
  }

  restoreProjectState(
    state: ProjectPluginState | null,
    app: GeoLibreAppAPI,
    options: {
      resetMissingSettings?: boolean;
      mapReplaced?: boolean;
      /**
       * This project was already restored onto this map, and only the map style
       * was reloaded (a basemap change). Active plugins stay on, where they are,
       * and are given their live state again, which some need to redraw what the
       * style dropped: `state` can be older, or have nothing for them.
       */
      styleReloaded?: boolean;
      /**
       * Plugins switched on or off in this project since `state` was saved.
       * Each stays as it is now, whatever `state` says, except one that was
       * still loading when the map was replaced or changed its engine under it.
       */
      keepChoices?: readonly string[];
    } = {},
  ): void {
    const restorePass = ++this.restorePass;
    const renderer = app.getMapRenderer?.() ?? "maplibre";
    const pendingSessions = new Set<string>();
    const choices = options.keepChoices ?? [];
    const switchedOff = new Set(choices.filter((id) => !this.active.has(id)));
    const switchedOn = choices.filter((id) => this.active.has(id));
    const mounted = new Set(switchedOn.filter((id) => !this.activationResults.has(id)));
    // A new map took down every live control with the old one, so reactivate
    // from scratch. A swap and back (MapLibre to Mapbox to MapLibre) before
    // the middle map restored lands on the same renderer kind, so the kind
    // alone cannot tell; the caller says when the map itself was replaced.
    if (options.mapReplaced || (this.renderer !== null && renderer !== this.renderer)) {
      for (const id of Array.from(this.active)) {
        const restartPendingSession =
          Boolean(this.plugins.get(id)?.sessionScoped) &&
          this.activationResults.has(id) &&
          this.supportsEngine(id, app);
        if (restartPendingSession) pendingSessions.add(id);
        // A session-scoped plugin owns no map controls, so the new map does
        // not need it rebuilt (and the saved project would not bring it back).
        if (restartPendingSession || !this.keepsSessionActivation(id, app)) {
          try {
            this.deactivate(id, app);
          } catch (error) {
            console.warn(
              `[GeoLibre] Plugin '${id}' threw while deactivating during renderer swap.`,
              error,
            );
          }
        }
      }
    }
    const isSameProjectState = !options.resetMissingSettings && state === this.deferredState;
    const preservedDisabledActive = new Set<string>();
    if (isSameProjectState) {
      for (const id of this.deferredActive) {
        if (this.disabled.has(id) && this.disabledSnapshots.has(id)) {
          preservedDisabledActive.add(id);
        }
      }
    } else {
      this.disabledSnapshots.clear();
    }
    this.renderer = renderer;
    this.lastHostApiVersion = this.hostApiVersion(app);
    this.deferredState = state;
    this.deferredActive.clear();
    for (const id of preservedDisabledActive) {
      this.deferredActive.add(id);
    }
    const requestedActive = [
      ...(state?.activePluginIds ??
        Array.from(this.defaultActive).filter((id) => !this.disabled.has(id))),
      ...pendingSessions,
      // Last, so the newest choice wins its exclusive group. Asked again here,
      // because the swap above drops a choice that was still loading.
      ...switchedOn.filter((id) => mounted.has(id) || this.activationResults.has(id)),
    ];
    const targetActive = new Set<string>();
    const exclusiveTargets = new Map<string, string>();
    const rejectedIncompatible = new Set<string>();
    for (const id of requestedActive) {
      if (this.disabled.has(id)) {
        // Keep a saved project's activation list intact when re-saved under a
        // deployment that disables a built-in plugin, without loading or
        // activating the plugin here.
        if (state?.activePluginIds?.includes(id)) {
          this.deferredActive.add(id);
        }
        continue;
      }
      if (switchedOff.has(id)) continue;
      if (!this.supportsEngine(id, app)) {
        this.deferredActive.add(id);
        continue;
      }
      const plugin = this.plugins.get(id);
      if (!plugin) {
        if (this.apiIncompatibleIds.has(id)) {
          // Preserve requested activation for an external plugin refused before
          // registration due to API incompatibility.
          this.deferredActive.add(id);
        }
        continue;
      }
      const apiCompatibility = this.apiCompatibility(id, app);
      if (!apiCompatibility.compatible) {
        // Preserve requested activation for future compatible hosts when this
        // host saves the project, matching unsupported-engine deferral.
        this.deferredActive.add(id);
        if (!rejectedIncompatible.has(id)) {
          rejectedIncompatible.add(id);
          const error = new PluginApiIncompatibleError({
            pluginId: plugin.id,
            pluginName: plugin.name,
            declaredApiVersion: apiCompatibility.declaredApiVersion,
            hostApiVersion: apiCompatibility.hostApiVersion,
            reason: apiCompatibility.reason,
          });
          this.lastActivationErrors.set(id, error);
          console.warn(`[GeoLibre] ${error.englishMessage}`);
          this.notifyActivationError(id, error);
        }
        continue;
      }
      const group = plugin.exclusiveGroup;
      const previous = group ? exclusiveTargets.get(group) : undefined;
      if (previous) targetActive.delete(previous);
      const pending = this.activationResults.get(id);
      if (pending && previous !== id) {
        this.restoredFallbacks.set(pending, previous ? [previous] : []);
      }
      if (group) exclusiveTargets.set(group, id);
      targetActive.add(id);
    }
    if (options.styleReloaded) {
      // A plugin can be on without the store listing it yet, such as one that
      // another plugin activated.
      for (const id of this.active) {
        const group = this.plugins.get(id)?.exclusiveGroup;
        const stored = group ? exclusiveTargets.get(group) : undefined;
        if (stored) targetActive.delete(stored);
        targetActive.add(id);
      }
    }
    let changed = false;

    // Plugins pop their control panel open when activated so a user who just
    // enabled one lands in it. On a project restore that is unwanted: a loaded
    // project (e.g. a gallery `?url=` link) would bury the map under every
    // expanded panel it carries (#952). Collapse each control added while
    // restoring so panels stay closed. This also closes a panel re-added by
    // setMapControlPosition for an already-active plugin whose saved position
    // differs, which matches the project-load intent.
    const collapseRestoredPanel = (control: IControl): void => {
      const collapsible = control as { collapse?: () => void };
      if (typeof collapsible.collapse !== "function") return;
      // Collapse now so the first paint is collapsed, then again after the
      // plugin's own auto-expand. Plugins open their panel with a setTimeout(0)
      // expand from activate(), queued after this control was added, so a single
      // deferred collapse here would run before that expand and lose; defer twice
      // so the re-collapse lands after it. Doing this per control (instead of
      // once after the activate loop) also covers controls a plugin adds
      // asynchronously while restoring, e.g. behind a dynamic-import mount.
      collapsible.collapse();
      setTimeout(() => {
        setTimeout(() => collapsible.collapse?.(), 0);
      }, 0);
    };
    // A restored plugin can keep the app it was restored with and open its panel
    // later from its own map button. Its code may load for a while, so the timing
    // alone cannot tell that apart from a plugin opening itself. Only a panel
    // opened during a click (not the one that opened the project) is the user's.
    const currentEvent = () => (globalThis as { event?: Event }).event;
    const restoreEvent = currentEvent();
    const openedByClick = (): boolean => {
      const event = currentEvent();
      return event?.type === "click" && event !== restoreEvent;
    };
    // The panel of a plugin the user just chose stays open: a restored one waits
    // in the rail instead of taking its place.
    const chosen = new Set(switchedOn);
    const chosenPanelIsOpen = (): boolean => {
      const owner = getExpandedRightPanelOwner();
      return owner !== null && chosen.has(owner);
    };
    // A plugin that persists its own collapsed state is exempt: the saved
    // project already says whether its panel should be open, and collapsing it
    // here would both override that and (since collapse() mutates the control)
    // write the collapsed state back on the next save.
    const scopeForRestore = (id: string, assistantTools = false): GeoLibreAppAPI =>
      this.plugins.get(id)?.restoresPanelCollapseState
        ? this.scopeAppToPlugin(app, id, { assistantTools }, restorePass)
        : this.scopeAppToPlugin(
            app,
            id,
            {
              assistantTools,
              onControlAdded: collapseRestoredPanel,
              onRightPanelOpened: (panelId) => {
                if (openedByClick()) chosen.add(id);
                else app.collapseRightPanel?.(panelId);
              },
              keepRightPanelInRail: () => !openedByClick() && chosenPanelIsOpen(),
            },
            restorePass,
          );

    // Deactivate first so plugins that should be inactive tear down their live
    // controls before we touch positions or settings. This keeps the order of
    // operations from rebuilding a control only to remove it on the next pass.
    // A session-scoped plugin the project does not list stays as it is.
    for (const id of Array.from(this.active)) {
      if (targetActive.has(id) || this.keepsSessionActivation(id, app)) continue;
      const plugin = this.plugins.get(id);
      if (!plugin) continue;
      try {
        this.deactivate(id, app);
      } catch (error) {
        console.warn(
          `[GeoLibre] Plugin '${id}' threw while deactivating during project restore.`,
          error,
        );
      }
      changed = true;
    }

    // Restore positions and settings. Plugins that will be (re)activated below
    // are inactive at this point, so applyProjectState only caches their state
    // for the upcoming activate() call rather than doing live DOM work.
    for (const [id, plugin] of this.plugins) {
      if (
        this.disabled.has(id) ||
        !this.supportsEngine(id, app) ||
        !this.isApiCompatible(id, app)
      ) {
        continue;
      }
      // One scoped app per plugin so any menu it (re)registers from
      // setMapControlPosition/applyProjectState is owner-tagged correctly.
      const scopedApp = scopeForRestore(id);
      const keepLive = Boolean(options.styleReloaded) && this.active.has(id);
      const defaultPosition = this.defaultMapControlPositions.get(id);
      const targetPosition = keepLive
        ? undefined
        : (state?.mapControlPositions[id] ?? defaultPosition);
      if (targetPosition && plugin.setMapControlPosition) {
        try {
          const currentPosition = plugin.getMapControlPosition?.();
          if (currentPosition !== targetPosition) {
            const updated = plugin.setMapControlPosition(scopedApp, targetPosition);
            if (updated !== false) changed = true;
          }
        } catch (error) {
          console.warn(`[GeoLibre] Plugin '${id}' threw while restoring control position.`, error);
        }
      }

      // Regular project loads apply only the settings present in the file. New
      // project resets can opt into clearing cached state for every plugin,
      // and a plugin whose state is project data (not a preference) opts into
      // being cleared by any load that does not carry it.
      // A style reload hands every live plugin its state, stored or not: a line
      // drawn since the last save has to be drawn again on the new style too.
      const hasSetting =
        Boolean(state?.settings) && Object.prototype.hasOwnProperty.call(state?.settings, id);
      if (
        plugin.applyProjectState &&
        (keepLive || hasSetting || options.resetMissingSettings || plugin.clearsStateOnProjectLoad)
      ) {
        try {
          const stored = hasSetting ? state?.settings[id] : undefined;
          const next = keepLive ? plugin.getProjectState?.() : stored;
          // Nothing to give back to a live plugin: `undefined` would clear it.
          if (!keepLive || next !== undefined) {
            const updated = keepLive
              ? plugin.applyProjectState(scopedApp, next, { styleReloaded: true })
              : plugin.applyProjectState(scopedApp, next);
            if (updated !== false) changed = true;
          }
        } catch (error) {
          console.warn(`[GeoLibre] Plugin '${id}' threw while restoring project state.`, error);
        }
      }
      // A newer project can retain this plugin's preferences without supplying
      // new settings. Retarget only after resets/current settings have won.
      this.lazyPlugins.get(id)?.retargetRestore(scopedApp);
    }

    for (const id of targetActive) {
      if (this.active.has(id)) continue;
      const plugin = this.plugins.get(id);
      if (!plugin || this.activating.has(id)) continue;
      // As `activate` does: a plugin restored straight into an active state
      // (a project opened on an engine whose map is ready at once, such as
      // the globe) still needs its lazily loaded stylesheet.
      this.lastActivationErrors.delete(id);
      this.notifyBeforeActivate(id);
      const generation = this.nextActivationGeneration(id);
      const scopedApp = scopeForRestore(id, true);
      this.activating.add(id);
      let activated: ReturnType<GeoLibrePlugin["activate"]>;
      try {
        activated = plugin.activate(scopedApp);
      } catch (error) {
        console.warn(
          `[GeoLibre] Plugin '${id}' threw while activating during project restore.`,
          error,
        );
        this.activating.delete(id);
        releaseOwnedRegistrations(id);
        this.clearUrlParameters(id, app, true);
        continue;
      } finally {
        this.activating.delete(id);
      }
      if (activated === false || this.disabled.has(id)) {
        if (activated !== false) {
          try {
            plugin.deactivate(this.scopeAppToPlugin(app, id));
          } catch (error) {
            console.warn(
              `[GeoLibre] Plugin '${id}' threw while reverting restored activation disabled by policy.`,
              error,
            );
          }
        }
        releaseOwnedRegistrations(id);
        this.clearUrlParameters(id, app, true);
        continue;
      }
      this.deferredActive.delete(id);
      this.active.add(id);
      changed = true;
      // Restoring a saved project re-activates plugins the same way the user
      // would, so an async mount that later fails (e.g. a stale chunk after a
      // redeploy) must roll back here too, not just from activate().
      const result = this.watchAsyncActivation(id, activated, app, generation);
      if (result) this.trackActivationResult(id, result);
    }

    if (changed) this.notify();
  }

  private notify(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  /**
   * Allocate the next activation generation for a plugin. Each activate (or
   * restore) attempt gets a unique, increasing id so a late async failure can
   * be matched to the attempt that started it and ignored if superseded.
   */
  private nextActivationGeneration(id: string): number {
    const next = (this.activationGenerations.get(id) ?? 0) + 1;
    this.activationGenerations.set(id, next);
    return next;
  }
}

/**
 * Return an app API scoped to `pluginId`: a shallow copy whose
 * `registerToolbarMenu` tags each menu with the registering plugin's id so the
 * toolbar can place it by owner (e.g. external plugin menus after Help). Every
 * lifecycle callback that hands a plugin the app (activate, deactivate,
 * handleUrlParameters, setMapControlPosition, applyProjectState) passes a scoped
 * app, so a menu the plugin (re)registers from any of them is tagged correctly,
 * including one registered asynchronously after the callback returns. With
 * `onControlAdded` it also intercepts `addMapControl` (used by project restore
 * to collapse newly added panels, #952). Returns the app unchanged when neither
 * applies.
 */
interface ScopeAppOptions {
  /** Host helpers can use controls supported beyond their plugin panel's engines. */
  hostHelper?: boolean;
  canAddControl?: () => boolean;
  /**
   * Called with every control a plugin adds through `addMapControl` while the
   * scope is active. Used during project restore to keep newly added panels
   * collapsed (#952).
   */
  onControlAdded?: (control: IControl) => void;
  /** Called when a plugin opens a native right panel during project restore. */
  onRightPanelOpened?: (panelId: string) => void;
  /** Whether a panel the plugin opens now goes to the rail behind the open one. */
  keepRightPanelInRail?: () => boolean;
  /**
   * Expose assistant tool registration. Only activation scopes set this: a
   * tool lives for exactly one activation, and the manager only tears down
   * registrations when a plugin it activated goes away. The other lifecycle
   * callbacks (`applyProjectState`, `setMapControlPosition`,
   * `handleUrlParameters`, `deactivate`) run for inactive plugins too, so a
   * registration from one of those would outlive every cleanup path and stay
   * callable by the assistant until the plugin is unregistered.
   */
  assistantTools?: boolean;
  /**
   * The plugin's registered name, injected into `registerMenuContribution` so
   * the host can title the plugin's submenu without a registry lookup.
   */
  pluginName?: string;
  /**
   * Whether the plugin is active or activating. Menu contributions are only
   * accepted then: a restore callback can run for a plugin that stays inactive
   * (`applyProjectState`), and its contributions would otherwise linger, since
   * cleanup runs on deactivation.
   */
  isLive?: () => boolean;
}

function scopeAppToPlugin(
  app: GeoLibreAppAPI,
  pluginId: string,
  options: ScopeAppOptions = {},
): GeoLibreAppAPI {
  const {
    onControlAdded,
    onRightPanelOpened,
    keepRightPanelInRail,
    assistantTools = false,
    canAddControl,
    pluginName,
    isLive,
  } = options;
  const register = app.registerToolbarMenu;
  const registerContribution = app.registerMenuContribution;
  const registerRightPanel = app.registerRightPanel;
  const registerFloatingPanel = app.registerFloatingPanel;
  const activatePlugin = app.activatePlugin;
  const deactivatePlugin = app.deactivatePlugin;
  const hasAssistantRegistration = Boolean(
    app.registerAssistantTool || app.registerAssistantToolSpec || app.registerAssistantGuidance,
  );
  if (
    !canAddControl &&
    !hasAssistantRegistration &&
    !register &&
    !registerContribution &&
    !registerRightPanel &&
    !registerFloatingPanel &&
    !app.unregisterMenuContribution &&
    !app.registerFileHandler &&
    !app.unregisterFileHandler &&
    !onControlAdded &&
    !onRightPanelOpened &&
    !activatePlugin &&
    !deactivatePlugin &&
    !app.credentials &&
    !app.readAllowedFile &&
    !app.onTimelineChange &&
    !app.setTimelineTime &&
    !app.setTimelinePlaying &&
    !app.setTimelineRange &&
    !app.clearTimelineRange &&
    !app.setTimelineGranularity &&
    !app.setDeckLayers &&
    !app.startMapRecording &&
    !app.registerMapProtocol
  )
    return app;

  const scoped: GeoLibreAppAPI = { ...app };
  if (!assistantTools) {
    // Registration is activation-only, so a non-activation scope does not carry
    // it at all rather than handing back the host's unscoped implementation.
    delete scoped.registerAssistantTool;
    delete scoped.registerAssistantToolSpec;
    delete scoped.registerAssistantGuidance;
  } else {
    const toolScope = getAssistantToolOwnerScope(pluginId);
    if (app.registerAssistantTool) {
      const registerTool = app.registerAssistantTool;
      scoped.registerAssistantTool = (tool) =>
        toolScope.active ? registerTool(tool, pluginId) : () => {};
    }
    if (app.registerAssistantToolSpec) {
      const registerSpec = app.registerAssistantToolSpec;
      scoped.registerAssistantToolSpec = (spec) =>
        toolScope.active ? registerSpec(spec, pluginId) : () => {};
    }
    if (app.registerAssistantGuidance) {
      const registerGuidance = app.registerAssistantGuidance;
      scoped.registerAssistantGuidance = (text) =>
        toolScope.active ? registerGuidance(text, pluginId) : () => {};
    }
  }

  // A plugin that is no longer live (say a timer it never cleared) cannot move
  // the shared timeline.
  if (app.setTimelineTime) {
    const moveTimeline = app.setTimelineTime;
    scoped.setTimelineTime = (time) => (isLive?.() === false ? false : moveTimeline(time));
  }
  if (app.setTimelinePlaying) {
    const setPlaying = app.setTimelinePlaying;
    scoped.setTimelinePlaying = (playing) => (isLive?.() === false ? false : setPlaying(playing));
  }
  if (app.setTimelineRange) {
    // Same host-side owner injection as onTimelineChange: the host holds the
    // range for this plugin and releases it when the plugin deactivates.
    const setRange = app.setTimelineRange as (
      range: Parameters<NonNullable<GeoLibreAppAPI["setTimelineRange"]>>[0],
      ownerPluginId: string,
    ) => boolean;
    scoped.setTimelineRange = (range) => (isLive?.() === false ? false : setRange(range, pluginId));
  }
  if (app.clearTimelineRange) {
    const clearRange = app.clearTimelineRange as (ownerPluginId: string) => boolean;
    scoped.clearTimelineRange = () => (isLive?.() === false ? false : clearRange(pluginId));
  }
  if (app.setTimelineGranularity) {
    const setUnit = app.setTimelineGranularity;
    scoped.setTimelineGranularity = (granularity) =>
      isLive?.() === false ? false : setUnit(granularity);
  }
  if (app.onTimelineChange) {
    // Same host-side owner injection as registerToolbarMenu, so the host can
    // drop a plugin's timeline listeners when it deactivates. A plugin that is
    // not live gets a no-op unsubscribe instead of a stale subscription. The
    // timeline is renderer-independent, so like the timeline writes this gates
    // on liveness only, not on canAddControl's engine check.
    const subscribe = app.onTimelineChange as (
      listener: (state: GeoLibreTimelineState) => void,
      ownerPluginId: string,
    ) => () => void;
    scoped.onTimelineChange = (listener) =>
      isLive?.() === false ? () => {} : subscribe(listener, pluginId);
  }

  if (app.setDeckLayers) {
    // Plugin deck layers go on the host's single shared interleaved overlay,
    // keyed by plugin id so one plugin's list never replaces another's. Same
    // host-side owner injection and liveness gate as menu contributions;
    // releaseOwnedRegistrations clears a plugin's layers when it stops.
    const setLayersWithOwner = app.setDeckLayers as (
      layers: Parameters<NonNullable<GeoLibreAppAPI["setDeckLayers"]>>[0],
      ownerPluginId: string,
    ) => void;
    scoped.setDeckLayers = (layers) => {
      if (canAddControl?.() === false || isLive?.() === false) return;
      setLayersWithOwner(layers, pluginId);
    };
  }

  if (app.startMapRecording) {
    // Same host-side owner injection. The signal ends the recording when the
    // plugin stops being active, also while it is still starting.
    const startWithOwner = app.startMapRecording as (
      options: GeoLibreMapRecordingOptions | undefined,
      owner: { id: string; name: string; signal: AbortSignal },
    ) => Promise<GeoLibreMapRecordingHandle>;
    scoped.startMapRecording = async (options) => {
      if (isLive?.() === false) {
        throw new Error("Map recordings can only be started by an active plugin.");
      }
      const controller = new AbortController();
      const release = () => void ownedMapRecordings.delete(controller);
      ownedMapRecordings.set(controller, pluginId);
      try {
        const recording = await startWithOwner(options, {
          id: pluginId,
          name: pluginName ?? pluginId,
          signal: controller.signal,
        });
        void recording.finished.then(release, release);
        return recording;
      } catch (error) {
        release();
        throw error;
      }
    };
  }

  if (app.registerMapProtocol) {
    // The protocol registry is renderer-independent, so like the timeline this
    // gates on liveness only, not on canAddControl's engine check: a plugin
    // that stays active through a renderer swap can still register.
    const registerProtocol = app.registerMapProtocol;
    scoped.registerMapProtocol = (scheme, load) => {
      if (isLive?.() === false) {
        throw new Error("Map protocols can only be registered by an active plugin.");
      }
      const release = registerProtocol(scheme, load);
      const protocols = ownedMapProtocols.get(pluginId) ?? new Set<() => void>();
      ownedMapProtocols.set(pluginId, protocols);
      const dispose = () => {
        if (!protocols.delete(dispose)) return;
        if (protocols.size === 0) ownedMapProtocols.delete(pluginId);
        release();
      };
      protocols.add(dispose);
      return dispose;
    };
  }

  if (app.credentials) {
    // The host's concrete impl takes the owner id as a trailing argument (see
    // lib/plugin-credentials.ts); plugins only ever pass `name`.
    const credentials = app.credentials as unknown as {
      get(name: string, ownerPluginId: string): string;
      set(name: string, value: string, ownerPluginId: string): boolean;
      location(): GeoLibreCredentialLocation;
    };
    scoped.credentials = {
      get: (name) => credentials.get(name, pluginId),
      set: (name, value) => credentials.set(name, value, pluginId),
      location: () => credentials.location(),
    };
  }

  if (app.readAllowedFile) {
    // Same host-side owner injection as credentials: the host impl takes the
    // owner id as a trailing argument, so a plugin reads only its own allowlist.
    const readWithOwner = app.readAllowedFile as unknown as (
      path: string,
      ownerPluginId: string,
    ) => Promise<string>;
    scoped.readAllowedFile = (path) => readWithOwner(path, pluginId);
  }

  if (register) {
    // The public `registerToolbarMenu` is single-arg; the host's concrete impl
    // accepts an owner id as a second argument (see toolbar-menu-registry). Cast
    // here so the owner stays a host-side injection that plugins never see.
    const registerWithOwner = register as (
      menu: GeoLibreToolbarMenu,
      ownerPluginId: string,
    ) => () => void;
    scoped.registerToolbarMenu = (menu) =>
      canAddControl?.() === false ? () => {} : registerWithOwner(menu, pluginId);
  }

  if (registerContribution) {
    // Same host-side owner injection as registerToolbarMenu, plus the plugin's
    // name so the host can title the submenu it nests the items under.
    const registerContributionWithOwner = registerContribution as (
      contribution: GeoLibreMenuContribution,
      ownerPluginId: string,
      ownerPluginName?: string,
    ) => () => void;
    scoped.registerMenuContribution = (contribution) =>
      canAddControl?.() === false || isLive?.() === false
        ? () => {}
        : registerContributionWithOwner(contribution, pluginId, pluginName);
  }
  if (app.unregisterMenuContribution) {
    // Scoped too, so a plugin can only remove contributions it owns.
    const unregisterContribution = app.unregisterMenuContribution as (
      id: string,
      ownerPluginId: string,
    ) => void;
    scoped.unregisterMenuContribution = (id) => unregisterContribution(id, pluginId);
  }

  if (app.registerFileHandler) {
    // Same host-side owner injection and liveness gate as menu contributions: a
    // plugin that stays inactive must not start receiving dropped files.
    const registerHandlerWithOwner = app.registerFileHandler as (
      handler: GeoLibreFileHandler,
      ownerPluginId: string,
    ) => () => void;
    scoped.registerFileHandler = (handler) =>
      canAddControl?.() === false || isLive?.() === false
        ? () => {}
        : registerHandlerWithOwner(handler, pluginId);
  }
  if (app.unregisterFileHandler) {
    // Scoped too, so a plugin can only remove handlers it owns.
    const unregisterHandler = app.unregisterFileHandler as (
      id: string,
      ownerPluginId: string,
    ) => void;
    scoped.unregisterFileHandler = (id) => unregisterHandler(id, pluginId);
  }

  if (registerRightPanel) {
    const registerRightPanelWithOwner = registerRightPanel as (
      panel: GeoLibreRightPanelRegistration,
      ownerPluginId: string,
    ) => () => void;
    scoped.registerRightPanel = (panel) =>
      canAddControl?.() === false
        ? () => {}
        : registerRightPanelWithOwner(
            panel.deactivatePluginOnClose
              ? {
                  ...panel,
                  onExplicitClose: () => {
                    try {
                      panel.onExplicitClose?.();
                    } finally {
                      // A plugin's own deactivate() closes its panel too, and a
                      // renderer swap re-activates it before this timer fires.
                      // That deactivation's scope has gone stale by then, so
                      // only a close of the live activation deactivates.
                      if (deactivatePlugin)
                        setTimeout(() => {
                          if (canAddControl?.() === false) return;
                          deactivatePlugin(pluginId);
                        }, 0);
                    }
                  },
                }
              : panel,
            pluginId,
          );
  }

  if (registerFloatingPanel) {
    const registerFloatingPanelWithOwner = registerFloatingPanel as (
      panel: GeoLibreFloatingPanelRegistration,
      ownerPluginId: string,
    ) => () => void;
    scoped.registerFloatingPanel = (panel) =>
      canAddControl?.() === false ? () => {} : registerFloatingPanelWithOwner(panel, pluginId);
  }

  if (app.addMapControl && (onControlAdded || canAddControl)) {
    const addMapControl = app.addMapControl;
    scoped.addMapControl = (control, position) => {
      if (canAddControl?.() === false) return false;
      const added = addMapControl(control, position);
      if (added !== false) onControlAdded?.(control);
      return added;
    };
  }

  if (onRightPanelOpened && app.openRightPanel) {
    const openRightPanel = app.openRightPanel;
    scoped.openRightPanel = (panelId) => {
      if (keepRightPanelInRail?.()) return addRightPanelToRail(panelId);
      const opened = openRightPanel(panelId);
      if (opened) onRightPanelOpened(panelId);
      return opened;
    };
  }

  if (activatePlugin) {
    scoped.activatePlugin = async (targetPluginId, state) =>
      targetPluginId === pluginId ? false : activatePlugin(targetPluginId, state);
  }

  if (deactivatePlugin) {
    // Same self-guard as activatePlugin, for a stronger reason: deactivating the
    // caller would run its own `deactivate` from inside whichever callback is
    // executing, unmounting the code still on the stack.
    scoped.deactivatePlugin = (targetPluginId) =>
      targetPluginId === pluginId ? false : deactivatePlugin(targetPluginId);
  }

  return scoped;
}

// Retaining several recent contexts (rather than only the latest) keeps dedup
// intact when fire-and-forget calls with different context keys overlap.
const MAX_HANDLED_URL_CONTEXTS = 8;

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function normalizeUrlParameterNames(names: string[] | undefined): string[] {
  if (!names) return [];
  return Array.from(new Set(names.map((name) => name.trim()).filter((name) => name.length > 0)));
}
