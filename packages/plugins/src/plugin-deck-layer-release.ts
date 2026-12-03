/**
 * Lets the plugin manager drop a plugin's shared-overlay deck layers when the
 * plugin stops, without importing the overlay implementation (the manager is
 * on the startup path, which must not load `plugins/*` modules; see
 * tests/builtin-plugin-loader.test.ts). The overlay module installs its
 * releaser when it loads; until then no plugin can hold deck layers, so there
 * is nothing to release.
 */

let releaser: ((pluginId: string) => void) | null = null;

/**
 * Installs the function that clears one plugin's deck layers.
 *
 * @param release - Clears every deck layer the given plugin contributed.
 */
export function setPluginDeckLayerReleaser(release: (pluginId: string) => void): void {
  releaser = release;
}

/**
 * Clears a plugin's deck layers, if the overlay module has loaded.
 *
 * @param pluginId - The plugin that stopped.
 */
export function releasePluginDeckLayers(pluginId: string): void {
  releaser?.(pluginId);
}
