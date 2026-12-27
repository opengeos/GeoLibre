import type { DesktopSettings, UiProfileSettings } from "../hooks/useDesktopSettings";
import type { AssistantProfile } from "./assistant/provider";
import { PROVIDER_FIELDS, type ProviderField } from "./assistant/provider-fields";
import {
  aiProfileSecretAccount,
  isSecretAssistantField,
  mergeDesktopSettingsSecrets,
  s3ConnectionSecretAccount,
  splitDesktopSettingsSecrets,
} from "./desktop-settings-secrets";
import { S3_CONNECTION_SECRET_FIELDS, type S3Connection } from "./s3-connections";

export interface DeferredAiProfilesBaseline {
  aiProfiles: DesktopSettings["aiProfiles"];
  defaultAiProfileId: DesktopSettings["defaultAiProfileId"];
}

export interface DesktopSettingsSyncBaselines {
  aiProfiles: DeferredAiProfilesBaseline | null;
  s3Connections: DesktopSettings["s3Connections"] | null;
}

/**
 * Three-way ID merge of this window's intentional edits (relative to `previous`)
 * onto `baseline` (the latest persisted list from localStorage):
 *
 * - Items edited locally (`itemSignature(next) !== itemSignature(prev)`) are
 *   merged into the baseline entry via `mergeEditedItem` (or replace it when no
 *   field-level merger is provided).
 * - Items left untouched locally keep their baseline value (preserving edits or
 *   deletions made by another window).
 * - Items deleted locally (present in `previous`, absent from `next`) are dropped.
 * - Deferred items added by another window (present in `baseline`, absent from
 *   `previous`) are preserved untouched.
 * - Items newly added locally (present in `next`, absent from `previous`) are
 *   appended.
 */
export function mergeDeferredListById<T extends { id: string }>(
  baseline: readonly T[],
  previous: readonly T[],
  next: readonly T[],
  itemSignature: (item: T) => string,
  mergeEditedItem?: (baseItem: T, prevItem: T, nextItem: T) => T,
): T[] {
  const prevById = new Map(previous.map((item) => [item.id, item]));
  const nextById = new Map(next.map((item) => [item.id, item]));
  const result: T[] = [];
  const seen = new Set<string>();

  for (const baseItem of baseline) {
    const prevItem = prevById.get(baseItem.id);
    const nextItem = nextById.get(baseItem.id);
    if (nextItem) {
      const editedHere = !prevItem || itemSignature(nextItem) !== itemSignature(prevItem);
      if (!editedHere) {
        result.push(baseItem);
      } else if (prevItem && mergeEditedItem) {
        result.push(mergeEditedItem(baseItem, prevItem, nextItem));
      } else {
        result.push(nextItem);
      }
      seen.add(baseItem.id);
    } else if (!prevItem) {
      // Deferred item from another window that was never in this window's list.
      result.push(baseItem);
      seen.add(baseItem.id);
    }
    // Otherwise it existed in `previous` and was deleted in `next`: drop it.
  }

  for (const nextItem of next) {
    if (seen.has(nextItem.id)) continue;
    const prevItem = prevById.get(nextItem.id);
    // Only keep items not in `baseline` if this window newly added or explicitly
    // edited them; do not resurrect an unchanged item another window deleted.
    if (!prevItem || itemSignature(nextItem) !== itemSignature(prevItem)) {
      result.push(nextItem);
      seen.add(nextItem.id);
    }
  }

  return result;
}

function aiProfileSignature(profile: AssistantProfile): string {
  return JSON.stringify(profile);
}

function s3ConnectionSignature(conn: S3Connection): string {
  return JSON.stringify(conn);
}

/**
 * Apply only the fields this window changed (`prevProfile` -> `nextProfile`)
 * onto the persisted `baseProfile` so editing a public field like `name` does
 * not clobber a deferred provider switch or rotated credential marker from
 * another window.
 */
export function mergeEditedAiProfile(
  baseProfile: AssistantProfile,
  prevProfile: AssistantProfile,
  nextProfile: AssistantProfile,
): AssistantProfile {
  if (nextProfile.provider !== prevProfile.provider) {
    return nextProfile;
  }

  if (baseProfile.provider !== prevProfile.provider) {
    // Another window switched this profile's provider (e.g. Ollama -> Anthropic)
    // and we deferred it. Only carry over an explicit rename so we do not erase
    // the remote provider, model, or credential-presence metadata.
    return nextProfile.name !== prevProfile.name
      ? { ...baseProfile, name: nextProfile.name }
      : baseProfile;
  }

  const mergedFieldValues = { ...baseProfile.fieldValues };
  const localCredentialsChanged = didLocalAiProfileCredentialsChange(prevProfile, nextProfile);
  const secretKeys = new Set<string>(
    localCredentialsChanged ? [] : (baseProfile.configuredSecretKeys ?? []),
  );

  if (localCredentialsChanged) {
    // Selecting the local credential tuple (paired with the forced keychain
    // rewrite): derive secret values and configuredSecretKeys from `nextProfile`,
    // while preserving any untouched unresolved markers (missed startup
    // hydration) so clearing one field never deletes another unhydrated secret.
    const untouchedUnresolvedKeys = unresolvedSecretKeysOf(nextProfile);
    for (const key of aiProfileSecretKeysForProvider(nextProfile.provider)) {
      const nextVal = nextProfile.fieldValues[key];
      if (nextVal && nextVal.trim()) {
        mergedFieldValues[key] = nextVal;
        secretKeys.add(key);
      } else if (untouchedUnresolvedKeys.has(key)) {
        delete mergedFieldValues[key];
        secretKeys.add(key);
      } else {
        delete mergedFieldValues[key];
      }
    }
    if (nextProfile.provider === "custom") {
      const localBaseUrl = nextProfile.fieldValues.OPENAI_COMPATIBLE_BASE_URL;
      if (localBaseUrl !== undefined) {
        mergedFieldValues.OPENAI_COMPATIBLE_BASE_URL = localBaseUrl;
      } else {
        delete mergedFieldValues.OPENAI_COMPATIBLE_BASE_URL;
      }
    }
  }

  const allFieldKeys = new Set([
    ...Object.keys(prevProfile.fieldValues),
    ...Object.keys(nextProfile.fieldValues),
  ]);

  for (const key of allFieldKeys) {
    if (isSecretAssistantField(nextProfile.provider, key)) continue;
    const prevVal = prevProfile.fieldValues[key];
    const nextVal = nextProfile.fieldValues[key];
    if (nextVal === prevVal) continue;
    if (nextVal !== undefined) {
      mergedFieldValues[key] = nextVal;
    } else {
      delete mergedFieldValues[key];
    }
  }

  const { configuredSecretKeys: _ignored, ...baseRest } = baseProfile;
  const sortedSecretKeys = [...secretKeys].sort();
  return {
    ...baseRest,
    ...(nextProfile.name !== prevProfile.name ? { name: nextProfile.name } : {}),
    ...(nextProfile.modelId !== prevProfile.modelId ? { modelId: nextProfile.modelId } : {}),
    // Undefined (back to the model default) is dropped when settings are saved.
    ...(nextProfile.reasoningEffort !== prevProfile.reasoningEffort
      ? { reasoningEffort: nextProfile.reasoningEffort }
      : {}),
    fieldValues: mergedFieldValues,
    ...(sortedSecretKeys.length > 0 ? { configuredSecretKeys: sortedSecretKeys } : {}),
  };
}

/**
 * Apply only the public fields this window changed (`prevConn` -> `nextConn`)
 * onto the persisted `baseConn` so a non-credential edit (e.g. renaming a
 * connection) preserves a rotated `accessKeyId` and its matching keychain
 * secret written by another window.
 */
export function mergeEditedS3Connection(
  baseConn: S3Connection,
  prevConn: S3Connection,
  nextConn: S3Connection,
): S3Connection {
  const merged: S3Connection = { ...baseConn };

  if (nextConn.name !== prevConn.name) merged.name = nextConn.name;
  if (nextConn.source !== prevConn.source) merged.source = nextConn.source;
  if (JSON.stringify(nextConn.buckets) !== JSON.stringify(prevConn.buckets)) {
    merged.buckets = nextConn.buckets;
  }
  if (nextConn.region !== prevConn.region) merged.region = nextConn.region;
  if (nextConn.endpoint !== prevConn.endpoint) merged.endpoint = nextConn.endpoint;
  if (nextConn.pathStyle !== prevConn.pathStyle) merged.pathStyle = nextConn.pathStyle;
  if (nextConn.profile !== prevConn.profile) merged.profile = nextConn.profile;
  if (nextConn.roleArn !== prevConn.roleArn) merged.roleArn = nextConn.roleArn;
  if (nextConn.externalId !== prevConn.externalId) merged.externalId = nextConn.externalId;
  if (nextConn.publicUrlBase !== prevConn.publicUrlBase) {
    merged.publicUrlBase = nextConn.publicUrlBase;
  }
  if (nextConn.allowAmbientCustomEndpoint !== prevConn.allowAmbientCustomEndpoint) {
    if (nextConn.allowAmbientCustomEndpoint === undefined) {
      delete merged.allowAmbientCustomEndpoint;
    } else {
      merged.allowAmbientCustomEndpoint = nextConn.allowAmbientCustomEndpoint;
    }
  }

  // Only overwrite the baseline `accessKeyId` (and credential-bound endpoint)
  // when this window actually changed credential identity/secrets, changed the
  // endpoint of a key-based connection, or switched the connection onto `"keys"`.
  const localCredentialsChanged = didLocalS3CredentialsChange(prevConn, nextConn);
  if (localCredentialsChanged) {
    merged.accessKeyId = nextConn.accessKeyId;
    merged.endpoint = nextConn.endpoint;
    merged.region = nextConn.region;
    merged.pathStyle = nextConn.pathStyle;
    merged.roleArn = nextConn.roleArn;
    merged.externalId = nextConn.externalId;
  }

  return merged;
}

/**
 * True when `profile` has every required secret field hydrated in `fieldValues`,
 * AND every optional secret field reported as configured on disk
 * (`configuredSecretKeys`) is also hydrated in `fieldValues`.
 */
export function hasHydratedAiProfileSecret(
  profile: AssistantProfile,
  configuredSecretKeys?: readonly string[],
): boolean {
  const fields: readonly ProviderField[] = PROVIDER_FIELDS[profile.provider] ?? [];
  const requiredSecretFields = fields.filter((field) => field.secret && field.required);
  const hasAllRequired = requiredSecretFields.every((field) => {
    const keys = [field.envKey, ...(field.aliases ?? [])];
    return keys.some((key) => Boolean(profile.fieldValues[key]?.trim()));
  });
  if (!hasAllRequired) return false;

  const expectedSecretKeys = configuredSecretKeys ?? profile.configuredSecretKeys ?? [];
  if (expectedSecretKeys.length === 0) return true;
  return expectedSecretKeys.every((key) => Boolean(profile.fieldValues[key]?.trim()));
}

function aiProfileSecretKeysForProvider(provider: AssistantProfile["provider"]): string[] {
  const fields: readonly ProviderField[] = PROVIDER_FIELDS[provider] ?? [];
  return fields
    .filter((field) => field.secret)
    .flatMap((field) => [field.envKey, ...(field.aliases ?? [])]);
}

function unresolvedSecretKeysOf(profile: AssistantProfile): Set<string> {
  return new Set(
    (profile.configuredSecretKeys ?? []).filter(
      (key) => isSecretAssistantField(profile.provider, key) && !profile.fieldValues[key]?.trim(),
    ),
  );
}

function didLocalAiProfileCredentialsChange(
  prevProfile: AssistantProfile,
  nextProfile: AssistantProfile,
): boolean {
  if (nextProfile.provider !== prevProfile.provider) return true;
  if (
    JSON.stringify(prevProfile.configuredSecretKeys ?? []) !==
    JSON.stringify(nextProfile.configuredSecretKeys ?? [])
  ) {
    return true;
  }
  if (
    nextProfile.provider === "custom" &&
    (prevProfile.fieldValues.OPENAI_COMPATIBLE_BASE_URL ?? "") !==
      (nextProfile.fieldValues.OPENAI_COMPATIBLE_BASE_URL ?? "") &&
    hasHydratedAiProfileSecret(prevProfile) &&
    hasHydratedAiProfileSecret(nextProfile)
  ) {
    return true;
  }
  const allKeys = new Set([
    ...Object.keys(prevProfile.fieldValues),
    ...Object.keys(nextProfile.fieldValues),
  ]);
  for (const key of allKeys) {
    if (!isSecretAssistantField(nextProfile.provider, key)) continue;
    if ((prevProfile.fieldValues[key] ?? "") !== (nextProfile.fieldValues[key] ?? "")) {
      return true;
    }
  }
  return false;
}

function didLocalS3CredentialsChange(prevConn: S3Connection, nextConn: S3Connection): boolean {
  return (
    nextConn.accessKeyId !== prevConn.accessKeyId ||
    nextConn.secretAccessKey !== prevConn.secretAccessKey ||
    nextConn.sessionToken !== prevConn.sessionToken ||
    (nextConn.source === "keys" && prevConn.source !== "keys") ||
    (nextConn.source === "keys" &&
      prevConn.endpoint !== nextConn.endpoint &&
      Boolean(prevConn.secretAccessKey) &&
      Boolean(nextConn.secretAccessKey))
  );
}

/**
 * Reconcile a local `DesktopSettings` save against any deferred cross-window
 * baselines so local edits merge onto the persisted lists without clobbering
 * deferred items or rotated credential identities from other windows.
 *
 * Returns `forceRewriteSecretAccounts` for any deferred item whose local
 * credential identity was explicitly selected over the remote baseline, so the
 * caller persists the complete secret/token tuple instead of only the locally
 * diffed secret field.
 */
export function reconcileOutgoingDesktopSettingsPersist(
  previous: DesktopSettings,
  next: DesktopSettings,
  baselines: DesktopSettingsSyncBaselines,
): {
  toPersist: DesktopSettings;
  baselines: DesktopSettingsSyncBaselines;
  forceRewriteSecretAccounts: string[];
} {
  let toPersist = next;
  let aiBaseline = baselines.aiProfiles;
  let s3Baseline = baselines.s3Connections;
  const forceAccounts = new Set<string>();

  if (aiBaseline !== null) {
    const aiProfilesChanged =
      JSON.stringify(next.aiProfiles) !== JSON.stringify(previous.aiProfiles);
    const defaultChanged = next.defaultAiProfileId !== previous.defaultAiProfileId;
    if (aiProfilesChanged || defaultChanged) {
      const mergedProfiles = aiProfilesChanged
        ? mergeDeferredListById(
            aiBaseline.aiProfiles,
            previous.aiProfiles,
            next.aiProfiles,
            aiProfileSignature,
            (baseProfile, prevProfile, nextProfile) => {
              const merged = mergeEditedAiProfile(baseProfile, prevProfile, nextProfile);
              // Only force-rewrite credentials when the merge actually selected
              // this window's provider identity; never delete secrets belonging
              // to a remote provider retained by `mergeEditedAiProfile`.
              if (
                merged.provider === nextProfile.provider &&
                didLocalAiProfileCredentialsChange(prevProfile, nextProfile)
              ) {
                const untouchedUnresolvedKeys = unresolvedSecretKeysOf(nextProfile);
                for (const key of aiProfileSecretKeysForProvider(merged.provider)) {
                  // Never force-delete an untouched unresolved secret account
                  // whose marker was retained from missed startup hydration.
                  if (untouchedUnresolvedKeys.has(key)) continue;
                  forceAccounts.add(aiProfileSecretAccount(nextProfile.id, key));
                }
              }
              return merged;
            },
          )
        : aiBaseline.aiProfiles;
      const mergedDefaultId = defaultChanged
        ? next.defaultAiProfileId
        : aiBaseline.defaultAiProfileId;
      aiBaseline = {
        aiProfiles: mergedProfiles,
        defaultAiProfileId: mergedDefaultId,
      };
    }
    toPersist = {
      ...toPersist,
      aiProfiles: aiBaseline.aiProfiles,
      defaultAiProfileId: aiBaseline.defaultAiProfileId,
    };
  }

  if (s3Baseline !== null) {
    const s3Changed = JSON.stringify(next.s3Connections) !== JSON.stringify(previous.s3Connections);
    if (s3Changed) {
      s3Baseline = mergeDeferredListById(
        s3Baseline,
        previous.s3Connections,
        next.s3Connections,
        s3ConnectionSignature,
        (baseConn, prevConn, nextConn) => {
          if (didLocalS3CredentialsChange(prevConn, nextConn)) {
            const remoteIdentityDeferred =
              baseConn.source !== prevConn.source || baseConn.accessKeyId !== prevConn.accessKeyId;
            // Re-persist the complete local secret/token tuple when overriding
            // a deferred remote identity or changing hydrated credentials,
            // without force-deleting an untouched unhydrated secret field.
            for (const field of S3_CONNECTION_SECRET_FIELDS) {
              if (
                remoteIdentityDeferred ||
                Boolean(nextConn[field]) ||
                Boolean(prevConn[field]) ||
                nextConn.accessKeyId !== prevConn.accessKeyId
              ) {
                forceAccounts.add(s3ConnectionSecretAccount(nextConn.id, field));
              }
            }
          }
          return mergeEditedS3Connection(baseConn, prevConn, nextConn);
        },
      );
    }
    toPersist = {
      ...toPersist,
      s3Connections: s3Baseline,
    };
  }

  return {
    toPersist,
    baselines: {
      aiProfiles: aiBaseline,
      s3Connections: s3Baseline,
    },
    forceRewriteSecretAccounts: [...forceAccounts],
  };
}

/**
 * Exclude cached AI profile secrets that the incoming cross-window update
 * explicitly cleared (absent from `incomingProfile.configuredSecretKeys`) so a
 * replacement endpoint URL can never be paired with a removed credential.
 * Startup and legacy hydration use `mergeDesktopSettingsSecrets` directly and
 * are unaffected.
 */
function filterCachedSecretsForIncomingSync(
  cachedSecrets: Readonly<Record<string, string>>,
  incomingProfiles: readonly AssistantProfile[],
): Record<string, string> {
  const filtered: Record<string, string> = { ...cachedSecrets };
  for (const profile of incomingProfiles) {
    const allowedSecretKeys = new Set(profile.configuredSecretKeys ?? []);
    for (const key of aiProfileSecretKeysForProvider(profile.provider)) {
      if (!allowedSecretKeys.has(key)) {
        delete filtered[aiProfileSecretAccount(profile.id, key)];
      }
    }
  }
  return filtered;
}

/**
 * Filter cached session-only secrets before merging them onto an incoming
 * cross-tab `storage` update in browser session-only mode. Preserves this
 * tab's in-memory credentials across unrelated settings edits while never
 * pairing a cached secret with a changed provider, custom AI endpoint, or S3
 * credential identity.
 */
function filterSessionSecretsForIncomingSync(
  current: DesktopSettings,
  incoming: DesktopSettings,
): Record<string, string> {
  const cached = { ...splitDesktopSettingsSecrets(current).secrets };
  const currentProfilesById = new Map(current.aiProfiles.map((profile) => [profile.id, profile]));
  for (const profile of incoming.aiProfiles) {
    const previousLocal = currentProfilesById.get(profile.id);
    if (!previousLocal) continue;
    const providerChanged = previousLocal.provider !== profile.provider;
    const customEndpointChanged =
      profile.provider === "custom" &&
      (previousLocal.fieldValues.OPENAI_COMPATIBLE_BASE_URL ?? "") !==
        (profile.fieldValues.OPENAI_COMPATIBLE_BASE_URL ?? "");
    if (providerChanged || customEndpointChanged) {
      for (const key of aiProfileSecretKeysForProvider(profile.provider)) {
        delete cached[aiProfileSecretAccount(profile.id, key)];
      }
    }
  }
  const currentS3ById = new Map(current.s3Connections.map((conn) => [conn.id, conn]));
  for (const conn of incoming.s3Connections) {
    const previousLocal = currentS3ById.get(conn.id);
    if (!previousLocal) continue;
    if (
      previousLocal.source !== conn.source ||
      previousLocal.accessKeyId !== conn.accessKeyId ||
      previousLocal.endpoint !== conn.endpoint
    ) {
      for (const field of S3_CONNECTION_SECRET_FIELDS) {
        delete cached[s3ConnectionSecretAccount(conn.id, field)];
      }
    }
  }
  return cached;
}

/**
 * Reconcile an incoming `storage` event payload from another window with this
 * window's hydrated keychain (or session-only in-memory) secrets and optional
 * group-policy UI override.
 */
export function reconcileIncomingDesktopSettingsSync(options: {
  current: DesktopSettings;
  incoming: DesktopSettings;
  storageLocation: "browser" | "keychain" | "session";
  persistedUiProfileBaseline: UiProfileSettings | null;
}): {
  merged: DesktopSettings;
  baselines: DesktopSettingsSyncBaselines;
  nextPersistedUiProfileBaseline: UiProfileSettings | null;
} {
  const { current, incoming, storageLocation, persistedUiProfileBaseline } = options;
  let withSecrets =
    storageLocation === "keychain"
      ? mergeDesktopSettingsSecrets(
          incoming,
          filterCachedSecretsForIncomingSync(
            splitDesktopSettingsSecrets(current).secrets,
            incoming.aiProfiles,
          ),
        )
      : storageLocation === "session"
        ? mergeDesktopSettingsSecrets(
            incoming,
            filterSessionSecretsForIncomingSync(current, incoming),
          )
        : incoming;
  let aiBaseline: DeferredAiProfilesBaseline | null = null;
  let s3Baseline: DesktopSettings["s3Connections"] | null = null;

  if (storageLocation === "keychain") {
    const currentProfilesById = new Map(current.aiProfiles.map((profile) => [profile.id, profile]));
    const incomingConfiguredSecretsById = new Map(
      incoming.aiProfiles.map((profile) => [profile.id, profile.configuredSecretKeys]),
    );
    const deferredProfileIds = new Set<string>();
    const visibleProfiles: DesktopSettings["aiProfiles"] = [];
    for (const profile of withSecrets.aiProfiles) {
      const configuredKeys = incomingConfiguredSecretsById.get(profile.id);
      const previousLocal = currentProfilesById.get(profile.id);
      // If another window changed a custom profile's endpoint URL while a key
      // is still configured, defer the update so this window never sends its
      // cached old key to a replacement endpoint whose key may have rotated.
      const customEndpointChangedWithSecret =
        profile.provider === "custom" &&
        previousLocal?.provider === "custom" &&
        (configuredKeys?.length ?? 0) > 0 &&
        (previousLocal.fieldValues.OPENAI_COMPATIBLE_BASE_URL ?? "") !==
          (profile.fieldValues.OPENAI_COMPATIBLE_BASE_URL ?? "");
      if (customEndpointChangedWithSecret || !hasHydratedAiProfileSecret(profile, configuredKeys)) {
        // Defer any new, provider-switched, endpoint-changed-with-secret, or
        // newly authenticated profile whose secret is not hydrated in this
        // window; preserve this window's prior readable copy if one existed.
        if (!previousLocal || hasHydratedAiProfileSecret(previousLocal)) {
          deferredProfileIds.add(profile.id);
          if (previousLocal) visibleProfiles.push(previousLocal);
          continue;
        }
      }
      visibleProfiles.push(profile);
    }
    if (deferredProfileIds.size > 0) {
      aiBaseline = {
        aiProfiles: incoming.aiProfiles,
        defaultAiProfileId: incoming.defaultAiProfileId,
      };
      const visibleDefaultId =
        withSecrets.defaultAiProfileId &&
        deferredProfileIds.has(withSecrets.defaultAiProfileId) &&
        !visibleProfiles.some((p) => p.id === withSecrets.defaultAiProfileId)
          ? visibleProfiles.some((p) => p.id === current.defaultAiProfileId)
            ? current.defaultAiProfileId
            : (visibleProfiles[0]?.id ?? null)
          : withSecrets.defaultAiProfileId;
      withSecrets = {
        ...withSecrets,
        aiProfiles: visibleProfiles,
        defaultAiProfileId: visibleDefaultId,
      };
    }

    const currentS3ById = new Map(current.s3Connections.map((conn) => [conn.id, conn]));
    const deferredS3Ids = new Set<string>();
    const visibleS3Connections: DesktopSettings["s3Connections"] = [];
    for (const conn of withSecrets.s3Connections) {
      const previousLocal = currentS3ById.get(conn.id);
      const accessKeyOrEndpointChanged =
        conn.source === "keys" &&
        previousLocal?.source === "keys" &&
        (previousLocal.accessKeyId !== conn.accessKeyId ||
          previousLocal.endpoint !== conn.endpoint);
      if (conn.source === "keys" && (!conn.secretAccessKey || accessKeyOrEndpointChanged)) {
        if (!previousLocal || previousLocal.source !== "keys" || previousLocal.secretAccessKey) {
          deferredS3Ids.add(conn.id);
          if (previousLocal) visibleS3Connections.push(previousLocal);
          continue;
        }
      }
      visibleS3Connections.push(conn);
    }
    if (deferredS3Ids.size > 0) {
      s3Baseline = incoming.s3Connections;
      withSecrets = {
        ...withSecrets,
        s3Connections: visibleS3Connections,
      };
    }
  }

  const merged =
    persistedUiProfileBaseline !== null
      ? { ...withSecrets, uiProfile: current.uiProfile }
      : withSecrets;
  const nextPersistedUiProfileBaseline =
    persistedUiProfileBaseline !== null ? incoming.uiProfile : null;

  return {
    merged,
    baselines: {
      aiProfiles: aiBaseline,
      s3Connections: s3Baseline,
    },
    nextPersistedUiProfileBaseline,
  };
}
