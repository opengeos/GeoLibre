import { useEffect, useState, type ComponentType } from "react";

/**
 * Code-splits a component whose failed import can be retried in place.
 *
 * `React.lazy` caches a rejected import for the life of the page, so an error
 * boundary's Retry button would throw the same error forever. Here the failure
 * lives in component state: the boundary remounts the component on Retry, which
 * imports the chunk again. Renders nothing while loading, and renders at once
 * when the chunk is already here.
 *
 * @param load - Imports the chunk and picks the component from it.
 * @returns A component that loads the implementation when it first mounts.
 */
export function deferredComponent<P extends object>(
  load: () => Promise<ComponentType<P>>,
): ComponentType<P> {
  let cached: ComponentType<P> | null = null;
  return function DeferredComponent(props: P) {
    const [Component, setComponent] = useState<ComponentType<P> | null>(() => cached);
    const [failure, setFailure] = useState<{ error: unknown } | null>(null);
    useEffect(() => {
      if (Component) return;
      let cancelled = false;
      load().then(
        (loaded) => {
          cached = loaded;
          if (!cancelled) setComponent(() => loaded);
        },
        (error: unknown) => {
          if (!cancelled) setFailure({ error });
        },
      );
      return () => {
        cancelled = true;
      };
    }, [Component]);
    if (failure) throw failure.error;
    return Component ? <Component {...props} /> : null;
  };
}
