import type { BuiltInPluginMetadata } from "./builtin-plugin-metadata";
import type {
  GeoLibreAppAPI,
  GeoLibreApplyStateOptions,
  GeoLibreMapControlPosition,
  GeoLibrePlugin,
} from "./types";

/** Expected cancellation when a newer project, renderer, or registration replaces an operation. */
export class PluginOperationSupersededError extends Error {
  override name = "PluginOperationSupersededError";
}

export interface LazyPluginRegistration {
  metadata: BuiltInPluginMetadata;
  load: () => Promise<GeoLibrePlugin>;
  peek: () => GeoLibrePlugin | undefined;
  deactivatePendingState?: (state: unknown) => unknown;
}

export interface LazyPluginContext {
  restoreGeneration: () => number;
  isRegistered: () => boolean;
  isDisabled?: () => boolean;
  changed: () => void;
  reportError: (error: unknown) => void;
}

/** Retain serializable settings while the implementation is unavailable. */
export function createLazyPlugin(registration: LazyPluginRegistration, context: LazyPluginContext) {
  const { metadata } = registration;
  const hooks = new Set(metadata.hooks);
  if (hooks.has("getMapControlPosition") && !metadata.defaultMapControlPosition)
    throw new Error(`Plugin '${metadata.id}' has no default control position.`);
  let activationGeneration = 0;
  let restoreTicket = 0;
  let cancelGeneration = 0;
  let lastRestoreGeneration = -1;
  let statePending = false;
  let state: unknown;
  let position: GeoLibreMapControlPosition | undefined;
  let activationTask: Promise<boolean | void> | undefined;
  let loadedImplementation: GeoLibrePlugin | undefined;
  const currentImplementation = (): GeoLibrePlugin | undefined => {
    loadedImplementation = registration.peek() ?? loadedImplementation;
    return loadedImplementation;
  };

  const applyPending = (
    implementation: GeoLibrePlugin,
    app: GeoLibreAppAPI,
    options?: GeoLibreApplyStateOptions,
  ): boolean | void => {
    if (position) {
      const target = position;
      if (!implementation.setMapControlPosition)
        throw new Error(`Plugin '${metadata.id}' cannot restore its control position.`);
      const updated = implementation.setMapControlPosition(app, target);
      if (updated !== false && position === target) position = undefined;
    }
    if (!statePending) return;
    if (!implementation.applyProjectState)
      throw new Error(`Plugin '${metadata.id}' cannot restore its saved settings.`);
    const ticket = restoreTicket;
    const updated = implementation.applyProjectState(app, state, options);
    if (ticket === restoreTicket) statePending = false;
    return updated;
  };

  const queueRestore = (app: GeoLibreAppAPI): void => {
    const ticket = ++restoreTicket;
    const generation = context.restoreGeneration();
    const activation = activationGeneration;
    const renderer = app.getMapRenderer?.() ?? "maplibre";
    lastRestoreGeneration = generation;
    // An untouched/reset plugin needs no implementation until it is used.
    if (!statePending || state === undefined || context.isDisabled?.()) return;
    void registration.load().then(
      (implementation) => {
        if (
          !context.isRegistered() ||
          context.isDisabled?.() ||
          ticket !== restoreTicket ||
          generation !== context.restoreGeneration() ||
          activation !== activationGeneration ||
          renderer !== (app.getMapRenderer?.() ?? "maplibre")
        )
          return;
        loadedImplementation = implementation;
        try {
          applyPending(implementation, app);
          context.changed();
        } catch (error) {
          context.reportError(error);
        }
      },
      (error: unknown) => {
        if (
          context.isRegistered() &&
          !context.isDisabled?.() &&
          ticket === restoreTicket &&
          generation === context.restoreGeneration() &&
          activation === activationGeneration &&
          renderer === (app.getMapRenderer?.() ?? "maplibre")
        )
          context.reportError(error);
      },
    );
  };

  const prepare = async (
    app: GeoLibreAppAPI,
    isCurrent: () => boolean = () => true,
  ): Promise<GeoLibrePlugin> => {
    if (context.isDisabled?.())
      throw new PluginOperationSupersededError(
        `Plugin '${metadata.id}' preparation was superseded.`,
      );
    const generation = context.restoreGeneration();
    const cancel = cancelGeneration;
    const renderer = app.getMapRenderer?.() ?? "maplibre";
    const implementation = await registration.load();
    if (
      !context.isRegistered() ||
      context.isDisabled?.() ||
      cancel !== cancelGeneration ||
      !isCurrent() ||
      generation !== context.restoreGeneration() ||
      renderer !== (app.getMapRenderer?.() ?? "maplibre")
    )
      throw new PluginOperationSupersededError(
        `Plugin '${metadata.id}' preparation was superseded.`,
      );
    loadedImplementation = implementation;
    applyPending(implementation, app);
    return implementation;
  };

  const plugin: GeoLibrePlugin = {
    id: metadata.id,
    name: metadata.name,
    version: metadata.version,
    activeByDefault: metadata.activeByDefault,
    engines: metadata.engines ? [...metadata.engines] : undefined,
    exclusiveGroup: metadata.exclusiveGroup,
    assistant: metadata.assistant ? { ...metadata.assistant } : undefined,
    urlParameterNames: metadata.urlParameterNames ? [...metadata.urlParameterNames] : undefined,
    restoresPanelCollapseState: metadata.restoresPanelCollapseState,
    clearsStateOnProjectLoad: metadata.clearsStateOnProjectLoad,
    sessionScoped: metadata.sessionScoped,
    activate: async (app) => {
      if (context.isDisabled?.()) return false;
      const generation = ++activationGeneration;
      const renderer = app.getMapRenderer?.() ?? "maplibre";
      const task = (async () => {
        const implementation = await registration.load();
        if (
          !context.isRegistered() ||
          context.isDisabled?.() ||
          generation !== activationGeneration ||
          renderer !== (app.getMapRenderer?.() ?? "maplibre")
        )
          return false;
        loadedImplementation = implementation;
        applyPending(implementation, app);
        const result = await implementation.activate(app);
        return generation === activationGeneration &&
          context.isRegistered() &&
          !context.isDisabled?.() &&
          renderer === (app.getMapRenderer?.() ?? "maplibre")
          ? result
          : false;
      })();
      activationTask = task;
      try {
        return await task;
      } finally {
        if (activationTask === task) activationTask = undefined;
      }
    },
    deactivate: (app) => {
      activationGeneration++;
      restoreTicket++;
      if (statePending && registration.deactivatePendingState)
        state = registration.deactivatePendingState(state);
      currentImplementation()?.deactivate(app);
    },
  };

  if (hooks.has("getMapControlPosition"))
    plugin.getMapControlPosition = () =>
      position ??
      currentImplementation()?.getMapControlPosition?.() ??
      metadata.defaultMapControlPosition ??
      "top-right";
  if (hooks.has("setMapControlPosition"))
    plugin.setMapControlPosition = (app, target) => {
      const implementation = currentImplementation();
      if (implementation) {
        if (!implementation.setMapControlPosition)
          throw new Error(`Plugin '${metadata.id}' cannot restore its control position.`);
        const updated = implementation.setMapControlPosition(app, target);
        if (updated !== false) position = undefined;
        return updated;
      }
      position = target;
      return true;
    };
  if (hooks.has("getProjectState"))
    plugin.getProjectState = () =>
      statePending ? state : currentImplementation()?.getProjectState?.();
  if (hooks.has("applyProjectState"))
    plugin.applyProjectState = (app, value, options) => {
      // A state that never reached the implementation is not its live one.
      const live = !statePending;
      state = value;
      statePending = true;
      const implementation = currentImplementation();
      if (implementation) {
        restoreTicket++;
        return applyPending(implementation, app, live ? options : undefined);
      }
      queueRestore(app);
      return true;
    };
  if (hooks.has("handleUrlParameters"))
    plugin.handleUrlParameters = async (app, parameters) => {
      const generation = activationGeneration;
      if (activationTask && (await activationTask) === false)
        throw new Error(`Plugin '${metadata.id}' did not activate.`);
      const implementation = await prepare(app, () => generation === activationGeneration);
      if (!implementation.handleUrlParameters)
        throw new Error(`Plugin '${metadata.id}' cannot handle its URL parameters.`);
      await implementation.handleUrlParameters(app, parameters);
    };

  return {
    plugin,
    prepare: (app: GeoLibreAppAPI) => prepare(app),
    cancelPending: (): void => {
      activationGeneration++;
      restoreTicket++;
      cancelGeneration++;
    },
    teardownLoaded: (app: GeoLibreAppAPI): void => {
      currentImplementation()?.deactivate(app);
    },
    retargetRestore: (app: GeoLibreAppAPI): void => {
      if (statePending && lastRestoreGeneration !== context.restoreGeneration()) queueRestore(app);
    },
  };
}
