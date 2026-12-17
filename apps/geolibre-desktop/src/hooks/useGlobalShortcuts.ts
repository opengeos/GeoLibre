import { useEffect, useMemo, useRef } from "react";
import {
  type Command,
  PALETTE_SHORTCUT,
  SHORTCUTS_HELP_SHORTCUT,
  isEditableTarget,
  isMacPlatform,
  isSelectAllTarget,
  matchesShortcut,
} from "../lib/commands";

interface UseGlobalShortcutsOptions {
  /** The current command registry; commands with a `shortcut` are bound. */
  commands: Command[];
  /**
   * Opens the command palette (Cmd/Ctrl-K). Omit to leave the key unbound —
   * what the viewer preset does, since it does not mount the palette.
   */
  onOpenPalette?: () => void;
  /** Opens the keyboard shortcuts cheat sheet (?). Omit to leave it unbound. */
  onOpenShortcuts?: () => void;
  /** When false, no listener is attached. */
  enabled?: boolean;
}

/**
 * Centralized global hotkey layer. Attaches a single window keydown listener
 * that opens the command palette, opens the cheat sheet, and runs any command
 * whose `shortcut` matches. Shortcuts are ignored while the user is typing in a
 * text field. Cmd/Ctrl-A is cancelled unless the target has its own select-all.
 * Bare-letter shortcuts (e.g. "N"/"R" for the camera resets) only use keys
 * MapLibre does not bind, so its own arrow/zoom key handling on the focused
 * canvas is left untouched.
 */
export function useGlobalShortcuts({
  commands,
  onOpenPalette,
  onOpenShortcuts,
  enabled = true,
}: UseGlobalShortcutsOptions): void {
  const isMac = useMemo(() => isMacPlatform(), []);
  // Keep the latest values in refs so the listener can stay attached without
  // re-binding on every render (the command array is rebuilt frequently).
  const commandsRef = useRef(commands);
  const onOpenPaletteRef = useRef(onOpenPalette);
  const onOpenShortcutsRef = useRef(onOpenShortcuts);
  commandsRef.current = commands;
  onOpenPaletteRef.current = onOpenPalette;
  onOpenShortcutsRef.current = onOpenShortcuts;

  useEffect(() => {
    if (!enabled) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      // Respect anything that already handled the event (e.g. an open dialog's
      // own key handling) and skip while typing in inputs.
      if (event.defaultPrevented) return;
      // Without its own select-all, the target would let the whole UI highlight
      // like a web page. Checked before `repeat` so holding the keys stays blocked.
      // Non-Latin layouts report their own letter (e.g. "ф") for the physical A,
      // yet the browser still selects all. Latin layouts go by `key` (AZERTY).
      const nonLatinA = event.code === "KeyA" && event.key.charCodeAt(0) > 127;
      const selectAll = { key: nonLatinA ? event.key : "a", mod: true, shift: false };
      // A window listener sees a shadow-DOM field retargeted to its host, so
      // test the innermost target. That works for open shadow roots only; a
      // closed root reports its host here.
      const target = event.composedPath()[0] ?? event.target;
      if (!isSelectAllTarget(target) && matchesShortcut(event, selectAll, isMac)) {
        event.preventDefault();
        return;
      }
      if (isEditableTarget(target)) return;
      if (event.repeat) return;

      if (onOpenPaletteRef.current && matchesShortcut(event, PALETTE_SHORTCUT, isMac)) {
        event.preventDefault();
        onOpenPaletteRef.current();
        return;
      }
      if (onOpenShortcutsRef.current && matchesShortcut(event, SHORTCUTS_HELP_SHORTCUT, isMac)) {
        event.preventDefault();
        onOpenShortcutsRef.current();
        return;
      }
      for (const command of commandsRef.current) {
        if (command.shortcut && matchesShortcut(event, command.shortcut, isMac)) {
          event.preventDefault();
          if (!command.disabledReason) command.run();
          return;
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [enabled, isMac]);
}
