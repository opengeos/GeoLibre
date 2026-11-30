import { useEffect, useRef } from "react";
import i18n from "../i18n";
import {
  createGroupDeploymentPolicyController,
  resolveBaseShareUrl,
  syncRuntimeForActivePolicy,
  type GroupPolicyController,
} from "../lib/group-deployment-policy";
import { notify } from "../lib/notify";
import { resolveShareRequestToken, useShareOAuthStore } from "../lib/share-oauth";
import { toggleablePluginIds } from "../lib/ui-profile";
import { useDesktopSettingsStore } from "./useDesktopSettings";
import {
  getRegisteredPluginIds,
  initGeoLensDefaultUrl,
  initOverpassEndpoint,
} from "./usePlugins";
import { reconcileUiProfileForActivePolicy } from "../lib/ui-profile-reconcile";

/**
 * Watches projects-service authentication (OAuth sessions and personal API
 * tokens) on both web and desktop and applies the signed-in user's effective
 * group deployment policy from `GET /api/deployment-policy/effective`.
 *
 * On sign-out, account switch, or fetch/validation failure, restores the normal
 * startup deployment policy cleanly with no stale policy or layout state.
 */
export function useGroupDeploymentPolicy(): void {
  const oauthIssuer = useShareOAuthStore((s) => s.issuer);
  const oauthSessionRevision = useShareOAuthStore((s) => s.sessionRevision);
  const shareToken = useDesktopSettingsStore((s) => s.desktopSettings.shareToken);
  const controllerRef = useRef<GroupPolicyController | null>(null);

  useEffect(() => {
    const controller = createGroupDeploymentPolicyController({
      syncRuntime: async () => {
        await syncRuntimeForActivePolicy({
          onPolicyApplied: async () => {
            initGeoLensDefaultUrl();
            initOverpassEndpoint();
            const pluginIds = toggleablePluginIds(
              getRegisteredPluginIds().map((id) => ({ id })),
            );
            await reconcileUiProfileForActivePolicy(pluginIds);
          },
        });
      },
      onWarning: (reason) => {
        notify.warning(
          i18n.t(
            reason === "invalid-policy"
              ? "notifications.groupPolicyInvalid"
              : "notifications.groupPolicyLoadFailed",
          ),
          { dedupeKey: "group-deployment-policy" },
        );
      },
    });
    controllerRef.current = controller;
    return () => {
      controller.dispose();
      controllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;

    const trimmedPat = shareToken.trim();
    const baseUrl = resolveBaseShareUrl();
    const identityKey = oauthIssuer
      ? `oauth:${oauthIssuer}#${oauthSessionRevision}`
      : trimmedPat
        ? `pat:${baseUrl ?? ""}#${trimmedPat}`
        : null;

    void controller.syncAuthState({
      identityKey,
      baseUrl,
      resolveToken: () => resolveShareRequestToken(trimmedPat, baseUrl ?? undefined),
    });
  }, [oauthIssuer, oauthSessionRevision, shareToken]);
}
