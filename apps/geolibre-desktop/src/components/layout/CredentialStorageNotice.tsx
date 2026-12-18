import { useId } from "react";
import { useTranslation } from "react-i18next";
import { switchBrowserCredentialStorageMode } from "../../lib/browser-credential-mode";
import {
  useBrowserCredentialStorageMode,
  useCredentialStorageLocation,
  useCredentialStorageStatus,
} from "../../lib/credential-store";
import {
  projectCredentialsInKeychain,
  useProjectCredentialStore,
} from "../../lib/project-credentials";

/**
 * Says where saved tokens and API keys live, whether that store failed this
 * session, and in browser builds lets the user choose session-only memory
 * storage for all supported service credentials (issue #4183).
 */
export function CredentialStorageNotice() {
  const { t } = useTranslation();
  const groupName = useId();
  const location = useCredentialStorageLocation();
  const purgeFailed = useBrowserCredentialStorageMode((s) => s.purgeFailed);
  const modePersistError = useBrowserCredentialStorageMode((s) => s.modePersistError);
  const flushFailed = useBrowserCredentialStorageMode((s) => s.flushFailed);
  const error = useCredentialStorageStatus((s) => s.error);
  const failedAccounts = useProjectCredentialStore((s) => s.failedAccounts);
  const browserWritable = useProjectCredentialStore((s) => s.browserWritable);
  const hasFailedWrite = Object.keys(failedAccounts).length > 0;
  const isKeychain = location === "keychain";
  const isSessionOnly = location === "session";
  const showBrowserUnavailable =
    location === "browser" && (!browserWritable || hasFailedWrite || flushFailed);

  if (isKeychain) {
    return (
      <div className="space-y-1">
        <p className="text-xs text-muted-foreground">
          {t(
            projectCredentialsInKeychain()
              ? "settings.credentials.keychain"
              : "settings.credentials.projectKeychainUnavailable",
          )}
        </p>
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {t("settings.credentials.unavailable", { error })}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <fieldset className="space-y-2 rounded-md border border-border/70 bg-muted/20 p-3">
        <legend className="text-xs font-medium text-foreground">
          {t("settings.credentials.browserModeTitle")}
        </legend>
        <div className="space-y-2">
          <label className="flex cursor-pointer items-start gap-2 text-start text-xs">
            <input
              type="radio"
              name={groupName}
              value="browser"
              checked={!isSessionOnly}
              onChange={() => {
                switchBrowserCredentialStorageMode("browser");
              }}
              className="mt-0.5 h-3.5 w-3.5 shrink-0"
            />
            <span className="space-y-0.5">
              <span className="block font-medium text-foreground">
                {t("settings.credentials.browserModePersistentLabel")}
              </span>
              <span className="block text-muted-foreground">
                {t("settings.credentials.browserModePersistentDescription")}
              </span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-2 text-start text-xs">
            <input
              type="radio"
              name={groupName}
              value="session"
              checked={isSessionOnly}
              onChange={() => {
                switchBrowserCredentialStorageMode("session");
              }}
              className="mt-0.5 h-3.5 w-3.5 shrink-0"
            />
            <span className="space-y-0.5">
              <span className="block font-medium text-foreground">
                {t("settings.credentials.browserModeSessionLabel")}
              </span>
              <span className="block text-muted-foreground">
                {t("settings.credentials.browserModeSessionDescription")}
              </span>
            </span>
          </label>
        </div>
        <p className="text-xs text-muted-foreground">
          {t("settings.credentials.browserModeScopeNote")}
        </p>
      </fieldset>
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {t("settings.credentials.unavailable", { error })}
        </p>
      ) : null}
      {purgeFailed ? (
        <p role="alert" className="text-xs text-destructive">
          {t("settings.credentials.browserPurgeFailed")}
        </p>
      ) : null}
      {modePersistError ? (
        <p role="alert" className="text-xs text-destructive">
          {t(
            modePersistError === "browser"
              ? "settings.credentials.browserModeSwitchBackFailed"
              : "settings.credentials.browserModePersistFailed",
          )}
        </p>
      ) : null}
      {showBrowserUnavailable ? (
        <p role="alert" className="text-xs text-destructive">
          {t("settings.credentials.browserUnavailable")}
        </p>
      ) : null}
    </div>
  );
}
