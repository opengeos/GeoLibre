/**
 * "Locate folder…" prompt for project files that moved.
 *
 * `resolveProjectLocalReferences` already handles a project folder that moved
 * as a whole. This covers the rest: data that moved somewhere else. The shell
 * shows one toast per opened project listing the files it could not find; its
 * button opens the native folder picker through Rust's
 * `pick_and_authorize_folder` (the same command the folder re-authorization
 * prompt uses, so the picked folder is granted to the filesystem scope and
 * nothing is widened before the user confirms). Each missing file is then
 * looked for under the picked folder at its recorded relative path and at
 * ever shorter tails of its old path, and the layers that reference it are
 * repointed through the store.
 */
import { invoke } from "@tauri-apps/api/core";
import i18next from "i18next";
import { isTauri } from "../is-tauri";
import type { LocalPathsInvokeFn } from "../local-archive-reauth";
import { notify } from "../notify";
import {
  basenameOf,
  dirnameOf,
  relocationCandidates,
  type LocalPathRelocation,
  type PathExists,
  type ProjectLocalReferences,
} from "./project-local-references";

export interface RelocateLocalFilesOptions {
  /** Returns true once the project this prompt belongs to has been replaced. */
  isCancelled?: () => boolean;
  invokeFn?: LocalPathsInvokeFn;
  exists: PathExists;
}

/**
 * Find each missing file under `pickedDir`. Pure apart from `exists`, so the
 * prompt's matching is unit-testable without a picker.
 */
export async function matchMissingFilesInFolder(
  missing: readonly string[],
  references: ProjectLocalReferences | null,
  pickedDir: string,
  exists: PathExists,
): Promise<{ found: LocalPathRelocation[]; stillMissing: string[] }> {
  const found: LocalPathRelocation[] = [];
  const stillMissing: string[] = [];
  for (const path of missing) {
    let match: string | null = null;
    for (const candidate of relocationCandidates(path, references, pickedDir)) {
      if ((await exists(candidate)) === true) {
        match = candidate;
        break;
      }
    }
    if (match) found.push({ from: path, to: match });
    else stillMissing.push(path);
  }
  return { found, stillMissing };
}

/**
 * Show the prompt. `onRelocated` receives the files that were found so the
 * caller can repoint the layers and replay their restore.
 */
export function promptRelocateLocalFiles(
  missing: readonly string[],
  references: ProjectLocalReferences | null,
  onRelocated: (relocations: LocalPathRelocation[]) => void,
  options: RelocateLocalFilesOptions,
): void {
  if (!isTauri() || missing.length === 0 || options.isCancelled?.()) return;
  const preview = missing.slice(0, 3).map(basenameOf).join(", ");
  const extraCount = missing.length - 3;
  const description =
    extraCount > 0
      ? i18next.t("notifications.localArchiveReauthMore", { files: preview, count: extraCount })
      : preview;
  notify.warning(i18next.t("notifications.localFilesMoved", { count: missing.length }), {
    description,
    durationMs: null,
    pinned: true,
    dedupeKey: "local-files-moved",
    action: {
      label: i18next.t("notifications.localFilesMovedAction"),
      onClick: () => {
        void relocateLocalFiles(missing, references, onRelocated, options).catch(() => {});
      },
    },
  });
}

async function relocateLocalFiles(
  missing: readonly string[],
  references: ProjectLocalReferences | null,
  onRelocated: (relocations: LocalPathRelocation[]) => void,
  options: RelocateLocalFilesOptions,
): Promise<void> {
  const invokeFn = options.invokeFn ?? invoke;
  let pickedDir: string | null = null;
  try {
    const res = await invokeFn<{ path?: string | null; cancelled?: boolean }>(
      "pick_and_authorize_folder",
      {
        defaultPath: dirnameOf(missing[0]),
        title: i18next.t("notifications.localFilesMovedDialogTitle"),
      },
    );
    if (options.isCancelled?.()) return;
    if (res.cancelled || !res.path) {
      promptRelocateLocalFiles(missing, references, onRelocated, options);
      return;
    }
    pickedDir = res.path;
  } catch (error) {
    console.warn("[GeoLibre] Folder picker for moved project files failed", error);
    notify.error(i18next.t("notifications.localArchiveReauthPickerFailed"));
    return;
  }
  const { found, stillMissing } = await matchMissingFilesInFolder(
    missing,
    references,
    pickedDir,
    options.exists,
  );
  if (options.isCancelled?.()) return;
  if (found.length > 0) {
    onRelocated(found);
    notify.success(i18next.t("notifications.localFilesRelocated", { count: found.length }));
  }
  if (stillMissing.length > 0) {
    if (found.length === 0) {
      notify.warning(i18next.t("notifications.localFilesNotInFolder"), {
        description: i18next.t("notifications.localArchiveReauthMismatchHint", {
          file: basenameOf(stillMissing[0]),
        }),
      });
    }
    promptRelocateLocalFiles(stillMissing, references, onRelocated, options);
  }
}
