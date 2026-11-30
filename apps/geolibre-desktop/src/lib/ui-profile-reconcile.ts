// Reconciles the live desktop UI profile with the active deployment policy
// (signed-in group deployment policy, startup deployment.json, or legacy
// admin-profile.json). Kept free of React and plugin-bundle imports so startup
// bootstrap, group policy transitions, and Node unit tests all share one path.

import { loadAdminProfile, resolveAdminProfile } from "./admin-profile";
import { getGroupDeploymentPolicy } from "./deployment-env";
import {
  DEFAULT_UI_PROFILE_SETTINGS,
  applyGroupPolicyUiProfile,
  useDesktopSettingsStore,
  type UiProfileSettings,
} from "../hooks/useDesktopSettings";

let baseAdminApplied = false;
let preAdminUserUiProfile: UiProfileSettings | null = null;
let uiProfileReconcileGeneration = 0;

function snapshotPreAdminUiProfile(): UiProfileSettings {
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
  const userBaseline = snapshotPreAdminUiProfile();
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
      return;
    }
    // Complete group policy with no `interface` section: do not retain base
    // deployment.json's interface settings. Fall back to legacy admin-profile
    // if present, otherwise the user's pre-policy profile unlocked.
    const legacyPatch = await loadAdminProfile(pluginIds);
    if (generation !== uiProfileReconcileGeneration || getGroupDeploymentPolicy() !== groupPolicy) {
      return;
    }
    if (legacyPatch) {
      applyGroupPolicyUiProfile({ ...userBaseline, ...legacyPatch });
    } else {
      applyGroupPolicyUiProfile({ ...userBaseline, locked: false });
    }
    return;
  }

  // Returning to (or starting on) the base deployment policy.
  applyGroupPolicyUiProfile(null);
  if (baseAdminApplied) return;

  const patch = await loadAdminProfile(pluginIds);
  if (generation !== uiProfileReconcileGeneration || getGroupDeploymentPolicy() !== null) {
    return;
  }
  baseAdminApplied = true;
  const current = useDesktopSettingsStore.getState().desktopSettings;
  if (patch) {
    useDesktopSettingsStore.getState().setDesktopSettings({
      ...current,
      uiProfile: { ...current.uiProfile, ...patch },
    });
  } else if (current.uiProfile.locked) {
    // The admin file is gone: release a lock a previous deployment left behind
    // so the machine is not stuck locked forever (docs/ui-profiles.md).
    useDesktopSettingsStore.getState().setDesktopSettings({
      ...current,
      uiProfile: { ...current.uiProfile, locked: false },
    });
  }
}

/** Reset module-level reconcile state for unit tests. */
export function resetUiProfileReconcileForTests(): void {
  baseAdminApplied = false;
  preAdminUserUiProfile = null;
  uiProfileReconcileGeneration = 0;
  applyGroupPolicyUiProfile(null);
}
