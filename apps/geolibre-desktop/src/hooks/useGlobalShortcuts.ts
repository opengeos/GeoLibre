import { useEffect, useMemo, useRef } from "react";
import {
  type Command,
  PALETTE_SHORTCUT,
  SHORTCUTS_HELP_SHORTCUT,
  isEditableTarget,
  isMacPlatform,
  matchesShortcut,
} from "../lib/commands";
import { isEditingSpaceTarget } from "../lib/assistant/voice-policy";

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
 * text field. Bare-letter shortcuts (e.g. "N"/"R" for the camera resets) only
 * use keys MapLibre does not bind, so its own arrow/zoom key handling on the
 * focused canvas is left untouched.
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
      // Outside text entry, select-all would highlight the whole UI like a web
      // page (checkboxes and selects included). Checked before `repeat` so
      // holding the keys stays blocked.
      if (
        !isEditingSpaceTarget(event.target) &&
        matchesShortcut(event, { key: "a", mod: true, shift: false }, isMac)
      ) {
        event.preventDefault();
        return;
      }
      if (isEditableTarget(event.target)) return;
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
