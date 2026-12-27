import {
  ASSISTANT_PROVIDER_IDS,
  PROVIDER_LABELS,
  PROVIDER_MODELS,
  configForProvider,
  defaultModelFor,
  getApiKey,
  hasManagedAssistantProxy,
  type AssistantProfile,
  type AssistantProviderId,
} from "../../lib/assistant/provider";
import {
  MCP_DOCS_URL,
  PROVIDER_DOCS_URL,
  PROVIDER_FIELDS,
  type ProviderField,
} from "../../lib/assistant/provider-fields";
import { Button, Input, Label, Select, cn } from "@geolibre/ui";
import {
  Bot,
  Check,
  ExternalLink,
  Eye,
  EyeOff,
  Info,
  Plus,
  RefreshCw,
  Star,
  Terminal,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { DraftDesktopSettings as SettingsDraft } from "./settings/settings-draft";
import {
  DEFAULT_OLLAMA_BASE_URL,
  discoverOllamaModels,
  reconcileOllamaModel,
  withOllamaOriginHint,
} from "../../lib/assistant/ollama";
import { classifyFetchFailure } from "../../lib/fetch-error";
import {
  SESSION_CREDENTIALS_CLEARED_EVENT,
  useCredentialStorageLocation,
} from "../../lib/credential-store";
import { bedrockAuthFromConfig, hasModelPicker } from "../../lib/assistant/model-discovery";
import { ProviderModelPicker } from "../ProviderModelPicker";
import { ReasoningEffortField } from "../ReasoningEffortField";
import {
  supportsReasoningEffort,
  type ReasoningEffort,
} from "../../lib/assistant/reasoning-effort";
import { ChatGptAccount } from "../ChatGptAccount";
import { isChatGptSignInAvailable } from "../../lib/assistant/chatgpt";
import { isDesktopRuntime } from "../../lib/is-mobile";
import { effectiveDefaultProfileId } from "../../lib/assistant/profiles";

/**
 * The providers a profile can choose. "ChatGPT (sign in)" needs the desktop
 * app; a profile that already uses it keeps it listed.
 */
function selectableProviders(current: AssistantProviderId): AssistantProviderId[] {
  return ASSISTANT_PROVIDER_IDS.filter(
    (id) => id !== "chatgpt" || current === "chatgpt" || isChatGptSignInAvailable(),
  );
}

interface AiSectionContentProps {
  draftDesktopSettings: SettingsDraft;
  /** The draft project Environment variables (enabled rows only). */
  draftEnv: Record<string, string>;
  setDraftDesktopSettings: React.Dispatch<React.SetStateAction<SettingsDraft>>;
  editingProfileId: string | null;
  setEditingProfileId: (id: string | null) => void;
  isCreatingProfile: boolean;
  setIsCreatingProfile: (v: boolean) => void;
  editingProfile: AssistantProfile | null;
  defaultAiProfileId: string | null;
  scopedOsEnv: Record<string, string>;
  modelEnv: Record<string, string>;
  revealedValueIds: Set<string>;
  toggleValueVisibility: (id: string) => void;
  getProviderField: (field: ProviderField) => string;
  setProviderField: (field: ProviderField, value: string) => void;
  osFieldEnvName: (field: ProviderField) => string | null;
  onOpenStartupSettings?: () => void;
}

/**
 * Note shown on Anthropic profiles explaining why a Claude Pro/Max plan cannot
 * sign in directly and pointing subscribers to GeoLibre's Live MCP workflow.
 */
function AnthropicPlanNote({ onOpenStartupSettings }: { onOpenStartupSettings?: () => void }) {
  const { t } = useTranslation();
  const desktop = isDesktopRuntime();
  return (
    <div className="flex items-start gap-2 rounded-md border border-sky-500/40 bg-sky-500/10 p-3 text-xs text-sky-700 dark:text-sky-300">
      <Info className="mt-0.5 h-4 w-4 shrink-0" />
      <div className="space-y-1.5">
        <p className="font-medium text-foreground">{t("settings.ai.anthropic.planTitle")}</p>
        <p>{t(desktop ? "settings.ai.anthropic.planDesktop" : "settings.ai.anthropic.planWeb")}</p>
        <div className="flex flex-wrap items-center gap-3 pt-0.5">
          {desktop && onOpenStartupSettings ? (
            <button
              type="button"
              className="inline-flex items-center gap-1 font-medium text-primary underline"
              onClick={onOpenStartupSettings}
            >
              {t("settings.ai.anthropic.openStartupSettings")}
            </button>
          ) : null}
          <a
            className="inline-flex items-center gap-1 text-primary underline"
            href={MCP_DOCS_URL}
            target="_blank"
            rel="noreferrer noopener"
          >
            <ExternalLink className="h-3 w-3" />
            {t("settings.ai.anthropic.mcpDocs")}
          </a>
        </div>
      </div>
    </div>
  );
}

/**
 * Trim draft field values and drop blank ones, so a field the user cleared does
 * not override a value from the environment when overlaid on it.
 */
function nonBlankValues(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values)
      .map(([key, value]) => [key, value.trim()])
      .filter(([, value]) => value),
  );
}

/** Shared Ollama discovery state for profile editors. */
function useOllamaModels() {
  const { t } = useTranslation();
  const [models, setModels] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestGeneration = useRef(0);
  const inFlight = useRef<AbortController | null>(null);

  /**
   * Discover the models installed at `baseUrl`. Resolves to the discovered list,
   * or `null` when the request failed or was superseded — so a caller can
   * reconcile its selection without having to re-check staleness itself.
   */
  const refresh = async (baseUrl: string): Promise<string[] | null> => {
    const generation = ++requestGeneration.current;
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    setLoading(true);
    setError(null);
    try {
      const discovered = await discoverOllamaModels(baseUrl, controller.signal);
      if (generation !== requestGeneration.current) return null;
      setModels(discovered);
      return discovered;
    } catch (cause) {
      if (generation !== requestGeneration.current) return null;
      if (controller.signal.aborted) return null;
      // Route through the repo's fetch-failure classification: the browser
      // collapses a CORS rejection (Ollama needs OLLAMA_ORIGINS to allow this
      // origin) and an unreachable host into the same opaque "Failed to fetch",
      // so surfacing that message verbatim tells the user nothing actionable.
      const { kind } = classifyFetchFailure(cause);
      // The classified messages are complete sentences, so only the unclassified
      // fallback (an HTTP status, a parse error) gets the "Could not load
      // models:" prefix — prefixing all three would read redundantly.
      setError(
        kind === "network"
          ? withOllamaOriginHint(t("settings.ai.ollamaNetworkFailure"))
          : kind === "timeout"
            ? t("settings.ai.ollamaTimedOut")
            : t("settings.ai.modelsFailedToLoad", {
                message: cause instanceof Error ? cause.message : String(cause),
              }),
      );
      console.error("[GeoLibre] Could not load Ollama models", cause);
      return null;
    } finally {
      if (generation === requestGeneration.current) setLoading(false);
    }
  };

  // Cancel a pending discovery when the editor unmounts (a profile switch or
  // "back" mid-refresh), for the same reason `reset` aborts rather than only
  // invalidating: an orphaned request otherwise runs on to the deadline.
  useEffect(() => () => inFlight.current?.abort(), []);

  const reset = () => {
    requestGeneration.current += 1;
    // Abort rather than only invalidating, so a discarded request stops
    // immediately instead of running on to the discovery deadline.
    inFlight.current?.abort();
    inFlight.current = null;
    setModels([]);
    setError(null);
    setLoading(false);
  };

  return { models, loading, error, refresh, reset };
}

/**
 * The model an Ollama profile with a blank model box runs, using the same
 * precedence as request resolution: the global assistant override, then
 * `OLLAMA_MODEL`, then the provider default.
 */
function blankOllamaModel(modelEnv: Record<string, string>): string {
  return modelEnv.GEOLIBRE_ASSISTANT_MODEL?.trim() || defaultModelFor("ollama", modelEnv);
}

interface OllamaModelFieldProps {
  /** DOM id for the text input, so its label can point at it. */
  inputId: string;
  /** The profile's model id. */
  value: string;
  /** Store a new model id (typed, picked, or reconciled after discovery). */
  onChange: (modelId: string) => void;
  /** Discovery state shared with the rest of the editor. */
  discovery: ReturnType<typeof useOllamaModels>;
  /** The Ollama host to query when the user refreshes the list. */
  baseUrl: () => string;
  /** The model the assistant falls back to while the box is blank. */
  fallbackModel: string;
}

/**
 * Ollama's model control: a free-text box so any installed model, tag
 * included, can be entered, with the presets (or the models discovered on the
 * server) offered as suggestions. It is the profile's only model input, so
 * what it shows is exactly what the assistant runs.
 */
function OllamaModelField({
  inputId,
  value,
  onChange,
  discovery,
  baseUrl,
  fallbackModel,
}: OllamaModelFieldProps) {
  const { t } = useTranslation();
  const listId = `${inputId}-suggestions`;
  const suggestions = discovery.models.length > 0 ? discovery.models : PROVIDER_MODELS.ollama;
  // Discovery can take seconds, and the user may keep typing meanwhile, so
  // reconcile against the value at the time the list arrives, not at the click.
  const valueRef = useRef(value);
  useEffect(() => {
    valueRef.current = value;
  }, [value]);

  const refresh = async () => {
    const discovered = await discovery.refresh(baseUrl());
    if (!discovered) return;
    const current = valueRef.current;
    const next = reconcileOllamaModel(current, discovered, PROVIDER_MODELS.ollama, fallbackModel);
    if (next !== current) onChange(next);
  };

  return (
    <>
      <div className="flex items-center gap-2">
        <Input
          id={inputId}
          list={listId}
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={(e) => {
            const trimmed = e.target.value.trim();
            if (trimmed !== e.target.value) onChange(trimmed);
          }}
          placeholder={fallbackModel}
        />
        <datalist id={listId}>
          {suggestions.map((id) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
        </datalist>
        <Button
          type="button"
          size="icon"
          variant="outline"
          disabled={discovery.loading}
          aria-label={t("settings.ai.refreshModels")}
          title={t("settings.ai.refreshModels")}
          onClick={() => void refresh()}
        >
          <RefreshCw className={cn("h-3.5 w-3.5", discovery.loading && "animate-spin")} />
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{t("settings.ai.ollamaModelHint")}</p>
      {discovery.error ? <p className="text-xs text-destructive">{discovery.error}</p> : null}
    </>
  );
}

/**
 * The "AI Providers" section content inside Settings. Shows a profile list when
 * no profile is being edited, and a profile editor when one is selected.
 */
export function AiSectionContent({
  draftDesktopSettings,
  draftEnv,
  setDraftDesktopSettings,
  editingProfileId,
  setEditingProfileId,
  isCreatingProfile,
  setIsCreatingProfile,
  editingProfile,
  defaultAiProfileId,
  scopedOsEnv,
  modelEnv,
  revealedValueIds,
  toggleValueVisibility,
  getProviderField,
  setProviderField,
  osFieldEnvName,
  onOpenStartupSettings,
}: AiSectionContentProps) {
  const { t } = useTranslation();
  const credentialLocation = useCredentialStorageLocation();

  // ── New profile form state (includes credential fields) ──
  const [newProfileName, setNewProfileName] = useState("");
  const [newProfileProvider, setNewProfileProvider] = useState<AssistantProviderId>("google");
  const [newProfileModel, setNewProfileModel] = useState(() => defaultModelFor("google"));
  const [newProfileEffort, setNewProfileEffort] = useState<ReasoningEffort | undefined>();
  /** Draft field values keyed by env var name for the new profile. */
  const [newProfileFieldValues, setNewProfileFieldValues] = useState<Record<string, string>>({});
  const ollamaDiscovery = useOllamaModels();

  // Clear child-owned new-profile credential drafts when session-only
  // credentials expire on `pagehide` so a bfcache restore cannot commit them.
  useEffect(() => {
    const handleSessionCleared = () => {
      setNewProfileFieldValues({});
      setNewProfileName("");
      setEditingProfileId(null);
      setIsCreatingProfile(false);
    };
    window.addEventListener(SESSION_CREDENTIALS_CLEARED_EVENT, handleSessionCleared);
    return () =>
      window.removeEventListener(SESSION_CREDENTIALS_CLEARED_EVENT, handleSessionCleared);
  }, [setEditingProfileId, setIsCreatingProfile]);

  /** Update a single credential field value in the new-profile draft. */
  const updateNewFieldValue = (envKey: string, value: string) => {
    setNewProfileFieldValues((prev) => {
      const next = { ...prev };
      if (value) {
        next[envKey] = value;
      } else {
        delete next[envKey];
      }
      return next;
    });
  };

  /** Start editing an existing profile. */
  const editProfile = (id: string) => {
    setEditingProfileId(id);
    setIsCreatingProfile(false);
  };

  /**
   * The credential values a freshly-selected provider starts with. Ollama's base
   * URL is required but has a well-known default, so it is prefilled rather than
   * left blank — unless the OS environment already supplies one, which the field
   * surfaces on its own and must not be shadowed by the default.
   */
  const initialFieldValues = (provider: AssistantProviderId): Record<string, string> =>
    provider === "ollama" && !scopedOsEnv.OLLAMA_BASE_URL && !scopedOsEnv.OLLAMA_HOST
      ? { OLLAMA_BASE_URL: DEFAULT_OLLAMA_BASE_URL }
      : {};

  /** Start creating a new profile (shows full editor with credential fields). */
  const startCreating = () => {
    setNewProfileName("");
    setNewProfileProvider("google");
    setNewProfileModel(defaultModelFor("google"));
    setNewProfileEffort(undefined);
    setNewProfileFieldValues(initialFieldValues("google"));
    ollamaDiscovery.reset();
    setIsCreatingProfile(true);
    setEditingProfileId(null);
  };

  /** Cancel editing/creating and return to the profile list. */
  const cancelEditing = () => {
    setEditingProfileId(null);
    setIsCreatingProfile(false);
  };

  /** Delete a profile by id. */
  const deleteProfile = (id: string) => {
    setDraftDesktopSettings((current) => ({
      ...current,
      aiProfiles: current.aiProfiles.filter((p) => p.id !== id),
      // Clear default if the deleted profile was the default.
      defaultAiProfileId: current.defaultAiProfileId === id ? null : current.defaultAiProfileId,
    }));
    if (editingProfileId === id) {
      setEditingProfileId(null);
    }
  };

  /** Set a profile as the default. */
  const setAsDefault = (id: string) => {
    setDraftDesktopSettings((current) => ({
      ...current,
      defaultAiProfileId: id,
    }));
  };

  /** Commit a newly-created profile. */
  const commitNewProfile = () => {
    const name = newProfileName.trim() || PROVIDER_LABELS[newProfileProvider];
    const id = `prof_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const profile: AssistantProfile = {
      id,
      name,
      provider: newProfileProvider,
      // A blank box saves the model its placeholder showed.
      modelId:
        newProfileModel.trim() ||
        (newProfileProvider === "ollama"
          ? blankOllamaModel(modelEnv)
          : defaultModelFor(newProfileProvider, modelEnv)),
      ...(newProfileEffort && supportsReasoningEffort(newProfileProvider)
        ? { reasoningEffort: newProfileEffort }
        : {}),
      fieldValues: { ...newProfileFieldValues },
    };
    setDraftDesktopSettings((current) => ({
      ...current,
      aiProfiles: [...current.aiProfiles, profile],
    }));
    setIsCreatingProfile(false);
    setEditingProfileId(null);
  };

  // The badge marks the profile the assistant actually starts on. Without a
  // saved default that is the first profile (or the deployment proxy), so
  // comparing against the saved id alone left every row unmarked.
  const proxyConfigured = hasManagedAssistantProxy();
  const defaultProfileId = effectiveDefaultProfileId(
    draftDesktopSettings.aiProfiles,
    defaultAiProfileId,
    proxyConfigured,
  );
  const isDefault = (profileId: string) => defaultProfileId === profileId;

  return (
    <div className="space-y-5">
      <div className="space-y-1">
        <h3 className="text-sm font-semibold">{t("settings.ai.title")}</h3>
        <p className="text-xs text-muted-foreground">{t("settings.ai.description")}</p>
      </div>

      {editingProfileId && editingProfile ? (
        // ── Profile editor ──
        <ProfileEditor
          key={editingProfile.id}
          profile={editingProfile}
          setDraftDesktopSettings={setDraftDesktopSettings}
          onBack={cancelEditing}
          onDelete={() => deleteProfile(editingProfile.id)}
          scopedOsEnv={scopedOsEnv}
          modelEnv={modelEnv}
          revealedValueIds={revealedValueIds}
          toggleValueVisibility={toggleValueVisibility}
          getProviderField={getProviderField}
          setProviderField={setProviderField}
          osFieldEnvName={osFieldEnvName}
          onOpenStartupSettings={onOpenStartupSettings}
        />
      ) : isCreatingProfile ? (
        // ── New profile form (includes credential fields) ──
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-sm font-medium">{t("settings.ai.newProfile")}</h4>
            <Button size="sm" variant="ghost" onClick={cancelEditing}>
              {t("settings.ai.cancel")}
            </Button>
          </div>

          {/* Profile name */}
          <div className="space-y-1.5">
            <Label className="text-xs">{t("settings.ai.profileName")}</Label>
            <Input
              value={newProfileName}
              onChange={(e) => setNewProfileName(e.target.value)}
              placeholder={t("settings.ai.profileNamePlaceholder")}
            />
          </div>

          {/* Provider selector */}
          <div className="space-y-1.5">
            <Label className="text-xs" htmlFor="new-profile-provider">
              {t("settings.ai.providerLabel")}
            </Label>
            <Select
              id="new-profile-provider"
              value={newProfileProvider}
              onChange={(e) => {
                const provider = e.target.value as AssistantProviderId;
                setNewProfileProvider(provider);
                setNewProfileModel(defaultModelFor(provider, modelEnv));
                setNewProfileFieldValues(initialFieldValues(provider));
                ollamaDiscovery.reset();
              }}
            >
              {selectableProviders(newProfileProvider).map((id) => (
                <option key={id} value={id}>
                  {PROVIDER_LABELS[id]}
                </option>
              ))}
            </Select>
          </div>

          {/* Model selector for providers with preset or live model lists */}
          {PROVIDER_MODELS[newProfileProvider].length > 0 ? (
            <div className="space-y-1.5">
              <Label
                className="text-xs"
                htmlFor={newProfileProvider === "ollama" ? "new-profile-model" : undefined}
              >
                {t("assistant.model")}
              </Label>
              {newProfileProvider === "ollama" ? (
                <OllamaModelField
                  inputId="new-profile-model"
                  value={newProfileModel}
                  onChange={setNewProfileModel}
                  discovery={ollamaDiscovery}
                  baseUrl={() =>
                    newProfileFieldValues.OLLAMA_BASE_URL ||
                    draftEnv.OLLAMA_BASE_URL ||
                    draftEnv.OLLAMA_HOST ||
                    scopedOsEnv.OLLAMA_BASE_URL ||
                    scopedOsEnv.OLLAMA_HOST ||
                    ""
                  }
                  fallbackModel={blankOllamaModel(modelEnv)}
                />
              ) : hasModelPicker(newProfileProvider) ? (
                <ProviderModelPicker
                  key={newProfileProvider}
                  provider={newProfileProvider}
                  apiKey={getApiKey(newProfileProvider, {
                    ...scopedOsEnv,
                    ...draftEnv,
                    ...nonBlankValues(newProfileFieldValues),
                  })}
                  bedrockAuth={
                    newProfileProvider === "bedrock"
                      ? bedrockAuthFromConfig(
                          configForProvider("bedrock", undefined, {
                            ...scopedOsEnv,
                            ...draftEnv,
                            ...nonBlankValues(newProfileFieldValues),
                          }),
                        )
                      : null
                  }
                  value={newProfileModel}
                  onChange={setNewProfileModel}
                />
              ) : (
                <Select
                  value={newProfileModel}
                  onChange={(e) => setNewProfileModel(e.target.value)}
                >
                  {PROVIDER_MODELS[newProfileProvider].map((id) => (
                    <option key={id} value={id}>
                      {id}
                    </option>
                  ))}
                </Select>
              )}
            </div>
          ) : null}

          {supportsReasoningEffort(newProfileProvider) ? (
            <ReasoningEffortField
              id="new-profile-reasoning-effort"
              value={newProfileEffort}
              onChange={setNewProfileEffort}
            />
          ) : null}

          {/* ChatGPT sign-in instead of a key; otherwise the secrets note */}
          {newProfileProvider === "chatgpt" ? (
            <ChatGptAccount />
          ) : (
            <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-300">
              <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                {t(
                  credentialLocation === "keychain"
                    ? "settings.ai.secretsNoteKeychain"
                    : credentialLocation === "session"
                      ? "settings.ai.secretsNoteSession"
                      : "settings.ai.secretsNote",
                )}
              </span>
            </div>
          )}

          {/* Credential fields for the selected provider */}
          <div className="space-y-4">
            {PROVIDER_FIELDS[newProfileProvider].map((field) => (
              <div key={field.envKey} className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label className="text-xs" htmlFor={`new-profile-${field.envKey}`}>
                    {t(field.labelKey)}
                    {field.required ? null : (
                      <span className="ms-1 font-normal text-muted-foreground">
                        {t("settings.ai.optionalMark")}
                      </span>
                    )}
                  </Label>
                  <code className="font-mono text-[11px] text-muted-foreground">
                    {field.envKey}
                  </code>
                </div>
                <Input
                  id={`new-profile-${field.envKey}`}
                  type={field.secret ? "password" : "text"}
                  autoComplete="off"
                  spellCheck={false}
                  value={newProfileFieldValues[field.envKey] ?? ""}
                  onChange={(e) => updateNewFieldValue(field.envKey, e.target.value)}
                  placeholder={t(field.placeholderKey)}
                />
              </div>
            ))}
          </div>

          {/* Help link — wrapped so the inline-flex anchor is its own row and
              the container's vertical rhythm separates it from Save, rather
              than the two inline boxes sharing a line with nothing between. */}
          {PROVIDER_DOCS_URL[newProfileProvider] ? (
            <div>
              <a
                className="inline-flex items-center gap-1 text-xs text-primary underline"
                href={PROVIDER_DOCS_URL[newProfileProvider]}
                target="_blank"
                rel="noreferrer noopener"
              >
                <ExternalLink className="h-3 w-3" />
                {t("settings.ai.getCredentials", {
                  provider: PROVIDER_LABELS[newProfileProvider],
                })}
              </a>
            </div>
          ) : null}

          {newProfileProvider === "anthropic" ? (
            <AnthropicPlanNote onOpenStartupSettings={onOpenStartupSettings} />
          ) : null}

          <div>
            <Button size="sm" onClick={commitNewProfile}>
              {t("settings.ai.saveProfile")}
            </Button>
          </div>
        </div>
      ) : (
        // ── Profile list ──
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <p className="text-xs text-muted-foreground">
              {t("settings.ai.profileCount", { count: draftDesktopSettings.aiProfiles.length })}
            </p>
            <Button size="sm" variant="outline" onClick={startCreating}>
              <Plus className="me-1 h-3.5 w-3.5" />
              {t("settings.ai.addProfile")}
            </Button>
          </div>

          {draftDesktopSettings.aiProfiles.length > 0 && defaultProfileId === null ? (
            <p className="text-xs text-muted-foreground">{t("settings.ai.proxyIsDefault")}</p>
          ) : null}

          {draftDesktopSettings.aiProfiles.length === 0 ? (
            <div className="rounded-md border border-dashed p-4 text-center text-xs text-muted-foreground">
              {t("settings.ai.noProfiles")}
            </div>
          ) : (
            <div className="space-y-2">
              {draftDesktopSettings.aiProfiles.map((profile) => {
                const isDefaultProfile = isDefault(profile.id);
                return (
                  <div
                    key={profile.id}
                    className={cn(
                      "flex items-center gap-3 rounded-md border p-2.5",
                      isDefaultProfile && "border-primary/40 bg-primary/5",
                    )}
                  >
                    <Bot className="h-4 w-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-sm font-medium">
                        <span className="truncate">{profile.name}</span>
                        {isDefaultProfile ? (
                          <span className="inline-flex items-center gap-0.5 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                            <Star className="h-3 w-3" />
                            {t("settings.ai.defaultProfile")}
                          </span>
                        ) : null}
                        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          {PROVIDER_LABELS[profile.provider]}
                        </span>
                      </div>
                      <p className="truncate text-xs text-muted-foreground">{profile.modelId}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {/* Hidden on the saved default. An implicit default (the
                          first profile, with none saved) still needs it, since
                          a profile picked in the panel or a deployment proxy
                          overrides it until a default is saved; there it reads
                          "Keep as default" so it does not contradict the
                          Default badge beside it (#3492). */}
                      {defaultAiProfileId !== profile.id ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-xs"
                          onClick={() => setAsDefault(profile.id)}
                        >
                          {isDefaultProfile
                            ? t("settings.ai.keepDefault")
                            : t("settings.ai.setDefault")}
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs"
                        onClick={() => editProfile(profile.id)}
                      >
                        {t("settings.ai.edit")}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 w-7 p-0 text-destructive"
                        onClick={() => deleteProfile(profile.id)}
                        title={t("settings.ai.deleteProfile")}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── Profile editor sub-component ──

interface ProfileEditorProps {
  profile: AssistantProfile;
  setDraftDesktopSettings: React.Dispatch<React.SetStateAction<SettingsDraft>>;
  onBack: () => void;
  onDelete: () => void;
  scopedOsEnv: Record<string, string>;
  modelEnv: Record<string, string>;
  revealedValueIds: Set<string>;
  toggleValueVisibility: (id: string) => void;
  getProviderField: (field: ProviderField) => string;
  setProviderField: (field: ProviderField, value: string) => void;
  osFieldEnvName: (field: ProviderField) => string | null;
  onOpenStartupSettings?: () => void;
}

function ProfileEditor({
  profile,
  setDraftDesktopSettings,
  onBack,
  onDelete,
  scopedOsEnv,
  modelEnv,
  revealedValueIds,
  toggleValueVisibility,
  getProviderField,
  setProviderField,
  osFieldEnvName,
  onOpenStartupSettings,
}: ProfileEditorProps) {
  const { t } = useTranslation();
  const credentialLocation = useCredentialStorageLocation();
  const ollamaDiscovery = useOllamaModels();

  const updateName = (name: string) => {
    setDraftDesktopSettings((current) => ({
      ...current,
      aiProfiles: current.aiProfiles.map((p) => (p.id === profile.id ? { ...p, name } : p)),
    }));
  };

  const updateProvider = (provider: AssistantProviderId) => {
    ollamaDiscovery.reset();
    // Ollama's base URL is required but has a well-known default, so prefill it
    // rather than leaving the profile reading "incomplete" on the stock install.
    // An OS-supplied value wins: the field surfaces that on its own.
    const seedBaseUrl =
      provider === "ollama" && !scopedOsEnv.OLLAMA_BASE_URL && !scopedOsEnv.OLLAMA_HOST;
    setDraftDesktopSettings((current) => ({
      ...current,
      aiProfiles: current.aiProfiles.map((p) =>
        p.id === profile.id
          ? {
              ...p,
              provider,
              modelId: defaultModelFor(provider, modelEnv),
              // `getProviderField` resolves OLLAMA_BASE_URL before its
              // OLLAMA_HOST alias, so seeding the default over a profile that
              // only carries the alias would shadow a real custom value.
              fieldValues:
                seedBaseUrl && !p.fieldValues?.OLLAMA_BASE_URL && !p.fieldValues?.OLLAMA_HOST
                  ? { ...p.fieldValues, OLLAMA_BASE_URL: DEFAULT_OLLAMA_BASE_URL }
                  : p.fieldValues,
            }
          : p,
      ),
    }));
  };

  const updateModel = (modelId: string) => {
    setDraftDesktopSettings((current) => ({
      ...current,
      aiProfiles: current.aiProfiles.map((p) => (p.id === profile.id ? { ...p, modelId } : p)),
    }));
  };

  const updateReasoningEffort = (reasoningEffort: ReasoningEffort | undefined) => {
    setDraftDesktopSettings((current) => ({
      ...current,
      aiProfiles: current.aiProfiles.map((p) =>
        p.id === profile.id ? { ...p, reasoningEffort } : p,
      ),
    }));
  };

  const providerFields = PROVIDER_FIELDS[profile.provider];
  const hasOsEnvNote = providerFields.some((field) => osFieldEnvName(field) !== null);
  const models = PROVIDER_MODELS[profile.provider];
  const selectableModels = [...new Set([profile.modelId, ...models].filter(Boolean))];
  const docsUrl = PROVIDER_DOCS_URL[profile.provider];
  // Bedrock discovery signs with the same credentials the profile would chat
  // with: the fields shown here (profile, then project env), then the OS env.
  const bedrockAuth =
    profile.provider === "bedrock"
      ? bedrockAuthFromConfig(
          configForProvider("bedrock", undefined, {
            ...scopedOsEnv,
            ...Object.fromEntries(
              providerFields
                .map((field) => [field.envKey, getProviderField(field).trim()])
                .filter(([, value]) => value),
            ),
          }),
        )
      : null;

  const ollamaBaseUrl = () => {
    const baseUrlField = PROVIDER_FIELDS.ollama.find((field) => field.envKey === "OLLAMA_BASE_URL");
    return (
      (baseUrlField ? getProviderField(baseUrlField) : "") ||
      scopedOsEnv.OLLAMA_BASE_URL ||
      scopedOsEnv.OLLAMA_HOST ||
      ""
    );
  };

  return (
    <div className="space-y-4">
      {/* Header with back/delete */}
      {/* Header — just navigation */}
      <div className="flex items-center justify-between gap-2">
        <Button size="sm" variant="ghost" onClick={onBack} className="gap-1 text-xs">
          {t("settings.ai.backToProfiles")}
        </Button>
      </div>

      {/* Profile name */}
      <div className="space-y-1.5">
        <Label className="text-xs" htmlFor="settings-ai-profile-name">
          {t("settings.ai.profileName")}
        </Label>
        <Input
          id="settings-ai-profile-name"
          value={profile.name}
          onChange={(e) => updateName(e.target.value)}
        />
      </div>

      {/* Provider selector */}
      <div className="space-y-1.5">
        <Label className="text-xs" htmlFor="settings-ai-profile-provider">
          {t("settings.ai.providerLabel")}
        </Label>
        <Select
          id="settings-ai-profile-provider"
          value={profile.provider}
          onChange={(e) => updateProvider(e.target.value as AssistantProviderId)}
        >
          {selectableProviders(profile.provider).map((id) => (
            <option key={id} value={id}>
              {PROVIDER_LABELS[id]}
            </option>
          ))}
        </Select>
      </div>

      {/* Model selector */}
      {models.length > 0 ? (
        <div className="space-y-1.5">
          <Label
            className="text-xs"
            htmlFor={profile.provider === "ollama" ? "settings-ai-model" : undefined}
          >
            {t("assistant.model")}
          </Label>
          {profile.provider === "ollama" ? (
            <OllamaModelField
              inputId="settings-ai-model"
              value={profile.modelId}
              onChange={updateModel}
              discovery={ollamaDiscovery}
              baseUrl={ollamaBaseUrl}
              fallbackModel={blankOllamaModel(modelEnv)}
            />
          ) : hasModelPicker(profile.provider) ? (
            <ProviderModelPicker
              key={profile.provider}
              provider={profile.provider}
              apiKey={
                (providerFields[0] ? getProviderField(providerFields[0]).trim() : "") ||
                getApiKey(profile.provider, scopedOsEnv)
              }
              bedrockAuth={bedrockAuth}
              value={profile.modelId || defaultModelFor(profile.provider, modelEnv)}
              onChange={updateModel}
            />
          ) : (
            <Select
              value={profile.modelId || defaultModelFor(profile.provider)}
              onChange={(e) => updateModel(e.target.value)}
            >
              {selectableModels.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </Select>
          )}
        </div>
      ) : null}

      {supportsReasoningEffort(profile.provider) ? (
        <ReasoningEffortField
          id="settings-ai-reasoning-effort"
          value={profile.reasoningEffort}
          onChange={updateReasoningEffort}
        />
      ) : null}

      {/* ChatGPT sign-in instead of a key; otherwise the secrets note */}
      {profile.provider === "chatgpt" ? (
        <ChatGptAccount />
      ) : (
        <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-300">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            {t(
              credentialLocation === "keychain"
                ? "settings.ai.secretsNoteKeychain"
                : credentialLocation === "session"
                  ? "settings.ai.secretsNoteSession"
                  : "settings.ai.secretsNote",
            )}
          </span>
        </div>
      )}

      {/* OS env note */}
      {hasOsEnvNote ? (
        <div className="flex items-start gap-2 rounded-md border border-sky-500/40 bg-sky-500/10 p-3 text-xs text-sky-700 dark:text-sky-300">
          <Terminal className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{t("settings.ai.osEnvNote")}</span>
        </div>
      ) : null}

      {/* Credential fields */}
      <div className="space-y-4">
        {providerFields.map((field) => {
          const revealed = revealedValueIds.has(field.envKey);
          const osEnvName = osFieldEnvName(field);
          const fromOsEnv = getProviderField(field) === "" && osEnvName !== null;
          return (
            <div key={field.envKey} className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label className="text-xs" htmlFor={`settings-ai-${field.envKey}`}>
                  {t(field.labelKey)}
                  {field.required ? null : (
                    <span className="ms-1 font-normal text-muted-foreground">
                      {t("settings.ai.optionalMark")}
                    </span>
                  )}
                </Label>
                <code className="font-mono text-[11px] text-muted-foreground">{field.envKey}</code>
              </div>
              <div className="flex items-center gap-2">
                <Input
                  id={`settings-ai-${field.envKey}`}
                  type={field.secret && !revealed ? "password" : "text"}
                  autoComplete="off"
                  spellCheck={false}
                  value={getProviderField(field)}
                  onChange={(event) => setProviderField(field, event.target.value)}
                  placeholder={
                    fromOsEnv ? t("settings.ai.osEnvPlaceholder") : t(field.placeholderKey)
                  }
                />
                {field.secret ? (
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    onClick={() => toggleValueVisibility(field.envKey)}
                    aria-label={
                      revealed
                        ? t("settings.ai.hideValue", { name: t(field.labelKey) })
                        : t("settings.ai.showValue", { name: t(field.labelKey) })
                    }
                  >
                    {revealed ? (
                      <EyeOff className="h-3.5 w-3.5" />
                    ) : (
                      <Eye className="h-3.5 w-3.5" />
                    )}
                  </Button>
                ) : null}
              </div>
              {fromOsEnv ? (
                <p className="flex items-center gap-1.5 text-[11px] text-sky-700 dark:text-sky-300">
                  <Terminal className="h-3 w-3 shrink-0" />
                  <span>{t("settings.ai.osEnvField", { name: osEnvName })}</span>
                </p>
              ) : null}
            </div>
          );
        })}
      </div>

      {/* Help link */}
      {docsUrl ? (
        <a
          className="inline-flex items-center gap-1 text-xs text-primary underline"
          href={docsUrl}
          target="_blank"
          rel="noreferrer noopener"
        >
          <ExternalLink className="h-3 w-3" />
          {t("settings.ai.getCredentials", { provider: PROVIDER_LABELS[profile.provider] })}
        </a>
      ) : null}

      {profile.provider === "anthropic" ? (
        <AnthropicPlanNote onOpenStartupSettings={onOpenStartupSettings} />
      ) : null}

      {/* Footer — save and delete */}
      <div className="flex items-center justify-between gap-2 border-t pt-4">
        <Button size="sm" variant="ghost" className="text-xs text-destructive" onClick={onDelete}>
          <Trash2 className="me-1 h-3.5 w-3.5" />
          {t("settings.ai.deleteProfile")}
        </Button>
        <Button size="sm" onClick={onBack}>
          {t("settings.ai.saveProfile")}
        </Button>
      </div>
    </div>
  );
}
