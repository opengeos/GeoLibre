import { useSyncExternalStore } from "react";
import {
  getDeploymentPolicy,
  getDeploymentPolicyRevision,
  subscribeDeploymentPolicy,
} from "../lib/deployment-env";
import type { DeploymentPolicy } from "../lib/deployment-policy";

/** Reactive read of the active deployment policy (base or signed-in group policy). */
export function useDeploymentPolicy(): DeploymentPolicy | null {
  return useSyncExternalStore(
    subscribeDeploymentPolicy,
    getDeploymentPolicy,
    getDeploymentPolicy,
  );
}

/** Reactive revision counter that increments whenever the active deployment policy changes. */
export function useDeploymentPolicyRevision(): number {
  return useSyncExternalStore(
    subscribeDeploymentPolicy,
    getDeploymentPolicyRevision,
    getDeploymentPolicyRevision,
  );
}
