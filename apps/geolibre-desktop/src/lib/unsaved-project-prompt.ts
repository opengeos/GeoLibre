/** How the user answered the unsaved-changes prompt before opening another project. */
export type UnsavedProjectChoice = "save" | "discard" | "cancel";

/** Dependencies for settling an unsaved-project confirmation choice. */
export interface ResolveUnsavedChoiceDeps {
  /** The user's selection in the confirmation dialog. */
  choice: UnsavedProjectChoice;
  /** Store `projectGeneration` captured when the prompt was opened. */
  promptGeneration: number;
  /** Returns the current store `projectGeneration`. */
  getGeneration: () => number;
  /** Returns whether the current project still has unsaved changes. */
  isDirty: () => boolean;
  /** Saves the current project; resolves `true` only when the save succeeded. */
  saveProject: () => Promise<boolean>;
  /** Optional error hook when `saveProject` throws unexpectedly. */
  onSaveError?: (error: unknown) => void;
}

/**
 * Resolves a Save / Discard / Cancel decision for replacing an unsaved project.
 *
 * Returns `true` only when it is safe to proceed with opening the replacement
 * project. When the user picks Save, saving must succeed, the project
 * generation must not have changed, and `isDirty()` must be `false` afterward
 * (so a failed save, cancelled save dialog, or edit made while saving keeps
 * the current project open).
 *
 * @param deps - Choice, generation/dirty accessors, and save callback.
 * @returns Whether the caller may replace the active project.
 */
export async function resolveUnsavedProjectChoice({
  choice,
  promptGeneration,
  getGeneration,
  isDirty,
  saveProject,
  onSaveError,
}: ResolveUnsavedChoiceDeps): Promise<boolean> {
  if (choice === "cancel") return false;
  if (getGeneration() !== promptGeneration) return false;
  if (choice === "discard") return true;

  let saved = false;
  try {
    saved = await saveProject();
  } catch (error) {
    onSaveError?.(error);
    return false;
  }
  if (!saved) return false;
  if (getGeneration() !== promptGeneration) return false;
  if (isDirty()) return false;
  return true;
}

type UnsavedProjectConfirmHandler = () => Promise<boolean>;

let registeredConfirmHandler: UnsavedProjectConfirmHandler | null = null;

/**
 * Registers the active shell's unsaved-changes confirmation handler so
 * non-hook callers (such as plugin project-open helpers) share the same
 * Save / Do not save / Cancel dialog.
 *
 * @param handler - The handler to register, or `null` to clear on unmount.
 * @returns Cleanup function that clears the registration if still current.
 */
export function registerUnsavedProjectConfirmHandler(
  handler: UnsavedProjectConfirmHandler | null,
): () => void {
  registeredConfirmHandler = handler;
  return () => {
    if (registeredConfirmHandler === handler) {
      registeredConfirmHandler = null;
    }
  };
}

/**
 * Runs the registered unsaved-changes confirmation handler when present.
 * Returns `true` when no handler is registered (e.g. headless/test contexts).
 */
export async function confirmUnsavedProjectBeforeOpen(): Promise<boolean> {
  if (!registeredConfirmHandler) return true;
  return registeredConfirmHandler();
}
