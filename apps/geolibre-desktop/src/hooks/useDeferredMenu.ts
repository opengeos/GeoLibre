import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { notify } from "../lib/notify";

/** Keys a Radix dropdown trigger opens its menu with. */
const OPEN_KEYS = new Set(["Enter", " ", "ArrowDown"]);

interface DeferredMenuOptions<P> {
  /** The component's name, for the console error. */
  name: string;
  /** Imports the component's chunk. */
  load: () => Promise<ComponentType<P>>;
  /** Called when the user asked for the component and its chunk did not load. */
  onLoadFailed?: () => void;
}

/**
 * Loads a toolbar menu's implementation behind a lightweight stand-in trigger.
 *
 * Hover and focus only download the chunk. The stand-in is swapped for the real
 * component when the user activates it, never earlier: replacing the button
 * between a press and its release loses the click, and replacing it while it is
 * focused drops keyboard focus to the page.
 *
 * The trigger opens on press (or Enter, Space, ArrowDown) as a Radix dropdown
 * trigger does, so the real menu takes over mid-gesture without a second click.
 *
 * @param options - See {@link DeferredMenuOptions}.
 * @returns The loaded component (null until activated), `activate` to load and
 *   mount it, and the props for the stand-in button. `triggerProps` takes the
 *   callback that records what to open once the component mounts.
 */
export function useDeferredMenu<P>({ name, load, onLoadFailed }: DeferredMenuOptions<P>) {
  const { t } = useTranslation();
  const [Component, setComponent] = useState<ComponentType<P> | null>(null);
  const [pending, setPending] = useState(false);
  const loadRef = useRef<Promise<ComponentType<P>> | null>(null);
  const activatingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchChunk = useCallback(() => {
    loadRef.current ??= load().catch((error: unknown) => {
      // Forget the failure so the next attempt imports again.
      loadRef.current = null;
      throw error;
    });
    return loadRef.current;
  }, [load]);

  // A failed preload stays quiet: activating the trigger retries and reports.
  const preload = useCallback(() => void fetchChunk().catch(() => undefined), [fetchChunk]);

  const activate = useCallback(async () => {
    if (activatingRef.current) return;
    activatingRef.current = true;
    setPending(true);
    try {
      const loaded = await fetchChunk();
      if (mountedRef.current) setComponent(() => loaded);
    } catch (error) {
      console.error(`Failed to load ${name}`, error);
      if (!mountedRef.current) return;
      onLoadFailed?.();
      notify.warning(t("notifications.dialogLoadFailed"));
    } finally {
      activatingRef.current = false;
      if (mountedRef.current) setPending(false);
    }
  }, [fetchChunk, name, onLoadFailed, t]);

  const triggerProps = (requestOpen: () => void) => {
    const open = () => {
      requestOpen();
      void activate();
    };
    return {
      "aria-haspopup": "menu" as const,
      "aria-expanded": false,
      "aria-busy": pending || undefined,
      onPointerEnter: preload,
      onFocus: preload,
      onPointerDown: (event: PointerEvent) => {
        if (event.button !== 0 || event.ctrlKey) return;
        // As Radix does: keep the press from focusing the trigger, so the menu
        // can take focus when it mounts.
        event.preventDefault();
        open();
      },
      onKeyDown: (event: KeyboardEvent) => {
        if (!OPEN_KEYS.has(event.key)) return;
        event.preventDefault();
        open();
      },
      onClick: (event: MouseEvent) => {
        // Assistive tech and scripts click without a press; a pointer click
        // (detail > 0) was already handled by onPointerDown.
        if (event.detail === 0) open();
      },
    };
  };

  return { Component, activate, triggerProps };
}
