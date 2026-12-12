import { CloudStorageSection } from "../CloudStorageSection";
import { CredentialStorageNotice } from "../CredentialStorageNotice";
import { useSettingsDraft } from "./SettingsDraftContext";
import { WorkspaceCacheCard } from "./WorkspaceCacheCard";

/**
 * The Cloud Storage section: S3-compatible connections, default location, and
 * the local browser OPFS workspace cache.
 *
 * Returns:
 *   The section content.
 */
export function CloudStorageSettingsSection() {
  const { draftDesktopSettings, setDraftDesktopSettings } = useSettingsDraft();

  return (
    <div className="space-y-5">
      <WorkspaceCacheCard />
      <CredentialStorageNotice />
      <CloudStorageSection
        connections={draftDesktopSettings.s3Connections}
        onChange={(s3Connections) =>
          setDraftDesktopSettings((current) => ({ ...current, s3Connections }))
        }
        defaultLocation={draftDesktopSettings.s3DefaultLocation}
        onDefaultLocationChange={(s3DefaultLocation) =>
          setDraftDesktopSettings((current) => ({ ...current, s3DefaultLocation }))
        }
      />
    </div>
  );
}
