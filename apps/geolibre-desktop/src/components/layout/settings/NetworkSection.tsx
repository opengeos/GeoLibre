import { Button } from "@geolibre/ui";
import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import {
  clearBlockedRequests,
  getBlockedRequests,
  getNetworkPolicy,
  subscribeBlockedRequests,
  subscribeNetworkPolicy,
} from "../../../lib/network-policy";
import { useSettingsDraft } from "./SettingsDraftContext";

const SHOWN_BLOCKED = 20;

/**
 * Settings ▸ Network: the strict offline toggle (read-only when the deployment
 * decides), the institutional-mode notice, the origins and remote
 * dataset hosts the deployment still allows, and the requests the policy
 * refused in this session so a blank map has an explanation.
 */
export function NetworkSection() {
  const { t } = useTranslation();
  const { draftDesktopSettings, setDraftDesktopSettings, setError } = useSettingsDraft();
  const policy = useSyncExternalStore(subscribeNetworkPolicy, getNetworkPolicy, getNetworkPolicy);
  const blocked = useSyncExternalStore(
    subscribeBlockedRequests,
    getBlockedRequests,
    getBlockedRequests,
  );
  const forced = policy.source === "deployment";
  const institutional = policy.mode === "institutional";
  const draftStrict = draftDesktopSettings.network.strictOffline;
  const recent = blocked.slice(-SHOWN_BLOCKED).reverse();
  const remoteDatasetHosts = policy.remoteDatasetHosts ?? [];

  return (
    <div className="space-y-5">
      <div>
        <h3 className="text-sm font-semibold">{t("settings.network.title")}</h3>
        <p className="text-xs text-muted-foreground">{t("settings.network.description")}</p>
      </div>
      {forced ? (
        <p className="rounded-md border p-3 text-xs" role="status">
          {t("settings.network.forcedByDeployment", {
            mode: t(`settings.network.mode.${policy.mode}`),
          })}
        </p>
      ) : null}
      <label className="flex items-start gap-3 rounded-md border p-3 text-sm">
        <input
          className="mt-0.5 h-4 w-4"
          type="checkbox"
          disabled={forced}
          checked={forced ? policy.mode === "strict-offline" : draftStrict}
          onChange={(event) => {
            setDraftDesktopSettings((current) => ({
              ...current,
              network: { ...current.network, strictOffline: event.target.checked },
            }));
            setError(null);
          }}
        />
        <span className="space-y-1">
          <span className="block">{t("settings.network.strictOffline")}</span>
          <span className="block text-xs text-muted-foreground">
            {t("settings.network.strictOfflineHint")}
          </span>
        </span>
      </label>
      {policy.mode === "strict-offline" && !forced && !draftStrict ? (
        <p className="text-xs text-muted-foreground">{t("settings.network.reloadHint")}</p>
      ) : null}
      {institutional ? (
        <p className="text-xs text-muted-foreground">{t("settings.network.institutionalHint")}</p>
      ) : null}
      {policy.allowedOrigins.length > 0 ? (
        <div className="space-y-1.5">
          <p className="text-xs font-medium">
            {institutional
              ? t("settings.network.allowedOriginsInstitutional")
              : t("settings.network.allowedOrigins")}
          </p>
          <ul className="list-disc ps-5 text-xs font-mono" dir="ltr">
            {policy.allowedOrigins.map((origin) => (
              <li key={origin}>{origin}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {remoteDatasetHosts.length > 0 ? (
        <div className="space-y-1.5">
          <p className="text-xs font-medium">{t("settings.network.remoteDatasetHosts")}</p>
          <ul className="list-disc ps-5 text-xs font-mono" dir="ltr">
            {remoteDatasetHosts.map((host) => (
              <li key={host}>{host}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs font-medium">
            {blocked.length === 0
              ? t("settings.network.blockedEmpty")
              : t("settings.network.blockedCount", { count: blocked.length })}
          </p>
          {blocked.length > 0 ? (
            <Button type="button" size="sm" variant="outline" onClick={clearBlockedRequests}>
              {t("settings.network.clearBlocked")}
            </Button>
          ) : null}
        </div>
        {recent.length > 0 ? (
          <ul className="max-h-48 space-y-1 overflow-auto rounded-md border p-2 text-xs" dir="ltr">
            {recent.map((entry) => (
              <li key={`${entry.at}-${entry.url}`} className="flex gap-2">
                <span className="shrink-0 text-muted-foreground">
                  {t(`settings.network.kind.${entry.kind}`)}
                </span>
                <span className="truncate font-mono" title={entry.url}>
                  {entry.url}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}
