/**
 * Lightweight registry for active transient style-preview cleanups
 * (`BlendModeControl` and `VectorSymbologySection` hover/focus previews).
 *
 * Project save/share builders call {@link flushActiveStylePreviews} before
 * reading `useAppStore.getState()` so an uncommitted focused or hovered
 * preview can never leak into a saved `.geolibre.json` file.
 */

const activePreviewCleanups = new Set<() => void>();

/** Register a cleanup callback for an active style preview; returns an unregister handle. */
export function registerActiveStylePreviewCleanup(cleanup: () => void): () => void {
  activePreviewCleanups.add(cleanup);
  return () => {
    activePreviewCleanups.delete(cleanup);
  };
}

/** Synchronously restore and clear all currently active transient style previews. */
export function flushActiveStylePreviews(): void {
  const pending = [...activePreviewCleanups];
  activePreviewCleanups.clear();
  for (const cleanup of pending) {
    cleanup();
  }
}
