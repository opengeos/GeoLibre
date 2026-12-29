import { Lock, ShieldAlert, ShieldCheck, Unlock } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { PluginTrustLevel, PluginTrustRecord } from "../../lib/plugin-trust-level";

interface PluginTrustBadgesProps {
  /** The loaded plugin's record; absent when the plugin is not loaded. */
  record?: PluginTrustRecord;
  /** Trust level to show before the plugin loads (a registry entry's). */
  predictedTrust?: PluginTrustLevel;
}

const TRUST_STYLE: Record<PluginTrustLevel, string> = {
  "first-party-bundled":
    "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  "registry-reviewed": "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-400",
  "local-unsigned": "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400",
};

const TRUST_KEY: Record<PluginTrustLevel, "firstParty" | "registryReviewed" | "localUnsigned"> = {
  "first-party-bundled": "firstParty",
  "registry-reviewed": "registryReviewed",
  "local-unsigned": "localUnsigned",
};

/**
 * Trust level and runtime badges for one external plugin (GeoStudio GS-013,
 * SEC-01): where the code came from and what vouches for it, and whether it
 * runs in the host or inside the capability sandbox, with the capabilities it
 * was granted in the tooltip.
 */
export function PluginTrustBadges({ record, predictedTrust }: PluginTrustBadgesProps) {
  const { t } = useTranslation();
  const trust = record?.trust ?? predictedTrust;
  if (!trust && !record) return null;
  const badge = "inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5";
  return (
    <>
      {trust ? (
        <span
          className={`${badge} ${TRUST_STYLE[trust]}`}
          title={t(`managePlugins.trustBadge.${TRUST_KEY[trust]}Hint`)}
          data-testid="plugin-trust-badge"
          data-trust={trust}
        >
          {trust === "local-unsigned" ? (
            <ShieldAlert className="h-3 w-3" aria-hidden="true" />
          ) : (
            <ShieldCheck className="h-3 w-3" aria-hidden="true" />
          )}
          {t(`managePlugins.trustBadge.${TRUST_KEY[trust]}`)}
        </span>
      ) : null}
      {record ? (
        <span
          className={`${badge} ${
            record.runtime === "host"
              ? "border-muted-foreground/40 text-muted-foreground"
              : "border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-400"
          }`}
          title={
            record.runtime === "host"
              ? t("managePlugins.trustBadge.runtimeHostHint")
              : record.permissions.length > 0
                ? t("managePlugins.trustBadge.permissionsHint", {
                    list: record.permissions.join(", "),
                  })
                : t("managePlugins.trustBadge.noPermissionsHint")
          }
          data-testid="plugin-runtime-badge"
          data-runtime={record.runtime}
          data-sandbox-forced={record.sandboxForced ? "true" : undefined}
        >
          {record.runtime === "host" ? (
            <Unlock className="h-3 w-3" aria-hidden="true" />
          ) : (
            <Lock className="h-3 w-3" aria-hidden="true" />
          )}
          {record.runtime === "host"
            ? t("managePlugins.trustBadge.runtimeHost")
            : record.sandboxForced
              ? t("managePlugins.trustBadge.runtimeSandboxForced", { mode: record.runtime })
              : t("managePlugins.trustBadge.runtimeSandboxed", { mode: record.runtime })}
        </span>
      ) : null}
    </>
  );
}
