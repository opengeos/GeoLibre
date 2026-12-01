// Reconciles the live desktop UI profile with the active deployment policy
// (signed-in group deployment policy, startup deployment.json, or legacy
// admin-profile.json). Kept free of React and plugin-bundle imports so startup
// bootstrap, group policy transitions, and Node unit tests all share one path.

import { loadAdminProfile, resolveAdminProfile } from "./admin-profile";
import { getDeploymentPolicyRevision, getGroupDeploymentPolicy } from "./deployment-env";
import {
  DEFAULT_UI_PROFILE_SETTINGS,
  applyGroupPolicyUiProfile,
  isGroupPolicyUiProfileActive,
  useDesktopSettingsStore,
  type UiProfileSettings,
} from "../hooks/useDesktopSettings";

let baseAdminApplied = false;
let baseAdminProfileActive = false;
let preAdminUserUiProfile: UiProfileSettings | null = null;
let uiProfileReconcileGeneration = 0;
let inFlightReconcileGeneration: number | null = null;
let uiProfilePolicyRevision = 0;
let lastReconciledDeploymentPolicyRevision: number | null = null;
const uiProfilePolicyListeners = new Set<() => void>();
const uiProfilePendingListeners = new Set<() => void>();

/** Monotonic revision incremented after each policy-driven UI profile write. */
export function getUiProfilePolicyRevision(): number {
  return uiProfilePolicyRevision;
}

/** Deployment policy revision last reconciled into the live UI profile, or null before first reconcile. */
export function getLastReconciledDeploymentPolicyRevision(): number | null {
  return lastReconciledDeploymentPolicyRevision;
}

/** True while an asynchronous policy UI profile reconciliation is in flight. */
export function isUiProfileReconcilePending(): boolean {
  return inFlightReconcileGeneration !== null;
}

/** Subscribe to policy-driven UI profile reconciliation completions. */
export function subscribeUiProfilePolicyRevision(listener: () => void): () => void {
  uiProfilePolicyListeners.add(listener);
  return () => {
    uiProfilePolicyListeners.delete(listener);
  };
}

/** Subscribe to changes in {@link isUiProfileReconcilePending}. */
export function subscribeUiProfileReconcilePending(listener: () => void): () => void {
  uiProfilePendingListeners.add(listener);
  return () => {
    uiProfilePendingListeners.delete(listener);
  };
}

function notifyPendingListeners(): void {
  for (const listener of uiProfilePendingListeners) {
    try {
      listener();
    } catch (error) {
      console.error("[ui-profile-reconcile] pending listener failed", error);
    }
  }
}

function setInFlightGeneration(next: number | null): void {
  const wasPending = inFlightReconcileGeneration !== null;
  inFlightReconcileGeneration = next;
  const isPending = inFlightReconcileGeneration !== null;
  if (wasPending !== isPending) {
    notifyPendingListeners();
  }
}

function finishReconcile(generation: number, policyRevision: number): void {
  if (inFlightReconcileGeneration === generation) {
    setInFlightGeneration(null);
  }
  lastReconciledDeploymentPolicyRevision = policyRevision;
  uiProfilePolicyRevision += 1;
  for (const listener of uiProfilePolicyListeners) {
    try {
      listener();
    } catch (error) {
      console.error("[ui-profile-reconcile] listener failed", error);
    }
  }
}

function readCurrentUserUiProfile(): UiProfileSettings {
  // When neither a base admin profile nor a group policy override is active,
  // the store holds the user's latest UI profile edits; keep the snapshot fresh.
  if (!isGroupPolicyUiProfileActive() && !baseAdminProfileActive) {
    preAdminUserUiProfile = useDesktopSettingsStore.getState().desktopSettings.uiProfile;
  }
  preAdminUserUiProfile ??= useDesktopSettingsStore.getState().desktopSettings.uiProfile;
  return preAdminUserUiProfile;
}

/**
 * Reconcile the live UI profile with the currently active deployment policy
 * (signed-in group policy if matched, otherwise the base deployment.json or
 * legacy admin-profile.json). Generations prevent stale async reads from
 * overwriting newer identity state.
 */
export async function reconcileUiProfileForActivePolicy(
  pluginIds: readonly string[],
): Promise<void> {
  const generation = ++uiProfileReconcileGeneration;
  const policyRevision = getDeploymentPolicyRevision();
  setInFlightGeneration(generation);
  try {
    const userBaseline = readCurrentUserUiProfile();
    const groupPolicy = getGroupDeploymentPolicy();

    if (groupPolicy !== null) {
      const groupInterface = groupPolicy.interface;
      if (groupInterface && Object.keys(groupInterface).length > 0) {
        const patch = resolveAdminProfile(groupInterface, pluginIds);
        applyGroupPolicyUiProfile({
          ...DEFAULT_UI_PROFILE_SETTINGS,
          onboarded: true,
          ...patch,
        });
        finishReconcile(generation, policyRevision);
        return;
      }
      // Complete group policy with no `interface` section: do not retain base
      // deployment.json's interface settings. Fall back to legacy admin-profile
      // if present, otherwise the user's current pre-policy profile unlocked.
      const legacyPatch = await loadAdminProfile(pluginIds);
      if (
        generation !== uiProfileReconcileGeneration ||
        getGroupDeploymentPolicy() !== groupPolicy
      ) {
        return;
      }
      const latestUserBaseline = readCurrentUserUiProfile();
      if (legacyPatch) {
        applyGroupPolicyUiProfile({ ...latestUserBaseline, ...legacyPatch });
      } else {
        applyGroupPolicyUiProfile({ ...latestUserBaseline, locked: false });
      }
      finishReconcile(generation, policyRevision);
      return;
    }

    // Returning to (or starting on) the base deployment policy.
    applyGroupPolicyUiProfile(null);
    if (baseAdminApplied) {
      finishReconcile(generation, policyRevision);
      return;
    }

    const patch = await loadAdminProfile(pluginIds);
    if (generation !== uiProfileReconcileGeneration || getGroupDeploymentPolicy() !== null) {
      return;
    }
    baseAdminApplied = true;
    const current = useDesktopSettingsStore.getState().desktopSettings;
    if (patch) {
      baseAdminProfileActive = true;
      preAdminUserUiProfile = userBaseline;
      useDesktopSettingsStore.getState().setDesktopSettings({
        ...current,
        uiProfile: { ...current.uiProfile, ...patch },
      });
    } else {
      baseAdminProfileActive = false;
      if (current.uiProfile.locked) {
        // The admin file is gone: release a lock a previous deployment left behind
        // so the machine is not stuck locked forever (docs/ui-profiles.md).
        const unlocked = { ...current.uiProfile, locked: false };
        preAdminUserUiProfile = unlocked;
        useDesktopSettingsStore.getState().setDesktopSettings({
          ...current,
          uiProfile: unlocked,
        });
      } else {
        preAdminUserUiProfile = current.uiProfile;
      }
    }
    finishReconcile(generation, policyRevision);
  } finally {
    if (inFlightReconcileGeneration === generation) {
      setInFlightGeneration(null);
    }
  }
}

/** Reset module-level reconcile state for unit tests. */
export function resetUiProfileReconcileForTests(): void {
  baseAdminApplied = false;
  baseAdminProfileActive = false;
  preAdminUserUiProfile = null;
  uiProfileReconcileGeneration = 0;
  inFlightReconcileGeneration = null;
  uiProfilePolicyRevision = 0;
  lastReconciledDeploymentPolicyRevision = null;
  uiProfilePolicyListeners.clear();
  uiProfilePendingListeners.clear();
  applyGroupPolicyUiProfile(null);
}
