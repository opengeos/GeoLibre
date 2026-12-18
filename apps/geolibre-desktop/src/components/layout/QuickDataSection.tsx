import { redactUrlCredentials } from "@geolibre/core";
import { Button, Input, Label } from "@geolibre/ui";
import {
  AlertCircle,
  Bookmark,
  FolderOpen,
  Globe2,
  HardDrive,
  Loader2,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { IS_MAS_BUILD } from "../../lib/build-flags";
import { pickQuickDataFilePath } from "../../lib/quick-data-picker";
import {
  classifyQuickDataLocation,
  createQuickDataEntry,
  defaultQuickDataName,
  isQuickDataLimitReached,
  MAX_QUICK_DATA_ENTRIES,
  type QuickDataEntry,
  type QuickDataValidationError,
} from "../../lib/quick-data-sources";

export interface QuickDataDraftSeed {
  location: string;
  name?: string;
  nonce: number;
}

export interface QuickDataLoadError {
  entryId?: string;
  name: string;
  message: string;
}

interface QuickDataSectionProps {
  entries: readonly QuickDataEntry[];
  visibleEntries: readonly QuickDataEntry[];
  desktopRuntime: boolean;
  masBuild?: boolean;
  busyEntryId: string | null;
  loadError: QuickDataLoadError | null;
  draftSeed: QuickDataDraftSeed | null;
  onDraftSeedConsumed?: () => void;
  onSaveEntry: (entry: QuickDataEntry) => boolean;
  onRemoveEntry: (id: string) => void;
  onOpenEntry: (entry: QuickDataEntry) => void;
  onClearLoadError: () => void;
  onPickLocalFile?: () => Promise<string | null>;
}

/**
 * Saved Quick Data section rendered inside the Add Data Hub. Allows users to
 * register, edit, remove, and open frequently used local/mounted-network file
 * paths and geospatial URLs across projects and application restarts.
 */
export function QuickDataSection({
  entries,
  visibleEntries,
  desktopRuntime,
  masBuild = IS_MAS_BUILD,
  busyEntryId,
  loadError,
  draftSeed,
  onDraftSeedConsumed,
  onSaveEntry,
  onRemoveEntry,
  onOpenEntry,
  onClearLoadError,
  onPickLocalFile = pickQuickDataFilePath,
}: QuickDataSectionProps) {
  const { t } = useTranslation();
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [locationInput, setLocationInput] = useState("");
  const [nameInput, setNameInput] = useState("");
  const [validationError, setValidationError] = useState<QuickDataValidationError | null>(null);
  const [picking, setPicking] = useState(false);
  const lastAutoNameRef = useRef<string>("");
  const lastSeedNonceRef = useRef<number | null>(null);

  useEffect(() => {
    if (!draftSeed || draftSeed.nonce === lastSeedNonceRef.current) return;
    lastSeedNonceRef.current = draftSeed.nonce;
    const derivedName = draftSeed.name ?? "";
    setEditingId(null);
    setLocationInput(draftSeed.location);
    setNameInput(derivedName);
    lastAutoNameRef.current = derivedName;
    setValidationError(null);
    setFormOpen(true);
    onDraftSeedConsumed?.();
  }, [draftSeed, onDraftSeedConsumed]);

  const previewClassification = useMemo(
    () => (locationInput.trim() ? classifyQuickDataLocation(locationInput, { masBuild }) : null),
    [locationInput, masBuild],
  );

  const suggestedName = useMemo(() => {
    if (!previewClassification || !previewClassification.ok) return "";
    return defaultQuickDataName(previewClassification.location, previewClassification.type);
  }, [previewClassification]);

  const openAddForm = () => {
    setEditingId(null);
    setLocationInput("");
    setNameInput("");
    lastAutoNameRef.current = "";
    setValidationError(null);
    setFormOpen(true);
  };

  const openEditForm = (entry: QuickDataEntry) => {
    setEditingId(entry.id);
    setLocationInput(entry.location);
    setNameInput(entry.name);
    lastAutoNameRef.current = "";
    setValidationError(null);
    setFormOpen(true);
  };

  const closeForm = () => {
    setFormOpen(false);
    setEditingId(null);
    setLocationInput("");
    setNameInput("");
    lastAutoNameRef.current = "";
    setValidationError(null);
  };

  const handleBrowse = async () => {
    if (!desktopRuntime || picking) return;
    setPicking(true);
    try {
      const picked = await onPickLocalFile();
      if (!picked) return;
      setLocationInput(picked);
      setValidationError(null);
      const nextAutoName = defaultQuickDataName(picked, "file");
      const trimmedName = nameInput.trim();
      if (!trimmedName || trimmedName === lastAutoNameRef.current) {
        setNameInput(nextAutoName);
        lastAutoNameRef.current = nextAutoName;
      }
    } catch {
      // Native dialog failure is already surfaced by pickNativeDataFiles.
    } finally {
      setPicking(false);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (isQuickDataLimitReached(entries, editingId)) {
      setValidationError("limitReached");
      return;
    }
    const classified = classifyQuickDataLocation(locationInput, { masBuild });
    if (!classified.ok) {
      setValidationError(classified.error);
      return;
    }
    const entry = createQuickDataEntry({
      id: editingId ?? undefined,
      name: nameInput,
      type: classified.type,
      location: classified.location,
    });
    if (!onSaveEntry(entry)) {
      setValidationError("limitReached");
      return;
    }
    closeForm();
  };

  const handleRemove = (id: string) => {
    onRemoveEntry(id);
    if (editingId === id) closeForm();
    if (loadError?.entryId === id) onClearLoadError();
  };

  const errorEntry = loadError?.entryId
    ? entries.find((candidate) => candidate.id === loadError.entryId)
    : undefined;

  const validationMessage = validationError
    ? validationError === "limitReached"
      ? t("addDataHub.quickData.validation.limitReached", { max: MAX_QUICK_DATA_ENTRIES })
      : t(`addDataHub.quickData.validation.${validationError}`)
    : null;

  return (
    <div className="space-y-2" data-testid="quick-data-section">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Bookmark className="h-3.5 w-3.5 text-primary" />
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            {t("addDataHub.quickData.heading")}
          </h4>
          {entries.length > 0 && (
            <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
              {entries.length}
            </span>
          )}
        </div>
        {!formOpen && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 gap-1 px-2 text-[11px]"
            onClick={openAddForm}
          >
            <Plus className="h-3 w-3" />
            <span>{t("addDataHub.quickData.addButton")}</span>
          </Button>
        )}
      </div>

      {loadError && (
        <div
          role="alert"
          className="flex items-start justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive"
        >
          <div className="flex min-w-0 items-start gap-2">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div className="min-w-0 space-y-1">
              <div className="font-medium">
                {t("addDataHub.quickData.loadError.heading", { name: loadError.name })}
              </div>
              <p className="text-[11px] text-destructive/90">{loadError.message}</p>
              {errorEntry && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-1 h-6 border-destructive/40 bg-background/80 px-2 text-[11px] text-foreground hover:bg-background"
                  onClick={() => {
                    onClearLoadError();
                    openEditForm(errorEntry);
                  }}
                >
                  {t("addDataHub.quickData.editSourceAction")}
                </Button>
              )}
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-5 w-5 shrink-0 text-destructive hover:text-destructive"
            onClick={onClearLoadError}
            aria-label={t("common.close")}
          >
            <X className="h-3 w-3" />
          </Button>
        </div>
      )}

      {formOpen && (
        <form
          onSubmit={handleSubmit}
          className="space-y-2.5 rounded-lg border border-border bg-muted/30 p-3"
          data-testid="quick-data-form"
        >
          <div className="text-xs font-medium text-foreground">
            {editingId
              ? t("addDataHub.quickData.editFormTitle")
              : t("addDataHub.quickData.addFormTitle")}
          </div>

          <div className="space-y-1">
            <Label htmlFor="quick-data-location" className="text-[11px]">
              {t("addDataHub.quickData.locationLabel")}
            </Label>
            <div className="flex items-center gap-1.5">
              <Input
                id="quick-data-location"
                value={locationInput}
                onChange={(event) => {
                  setLocationInput(event.target.value);
                  if (validationError) setValidationError(null);
                }}
                placeholder={t("addDataHub.quickData.locationPlaceholder")}
                className="h-8 flex-1 font-mono text-xs"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 shrink-0 gap-1.5 px-2.5 text-xs"
                disabled={!desktopRuntime || picking}
                title={
                  desktopRuntime ? undefined : t("addDataHub.quickData.browseDesktopOnlyTitle")
                }
                onClick={() => void handleBrowse()}
              >
                <FolderOpen className="h-3.5 w-3.5" />
                <span>{t("addDataHub.quickData.browseButton")}</span>
              </Button>
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor="quick-data-name" className="text-[11px]">
              {t("addDataHub.quickData.nameLabel")}
            </Label>
            <Input
              id="quick-data-name"
              value={nameInput}
              onChange={(event) => setNameInput(event.target.value)}
              placeholder={suggestedName || t("addDataHub.quickData.namePlaceholder")}
              className="h-8 text-xs"
            />
          </div>

          {!desktopRuntime &&
            previewClassification?.ok &&
            previewClassification.type === "file" && (
              <p className="text-[11px] text-muted-foreground">
                {t("addDataHub.quickData.browserPathHint")}
              </p>
            )}

          {validationMessage && (
            <p role="alert" className="text-[11px] text-destructive">
              {validationMessage}
            </p>
          )}

          <div className="flex items-center justify-end gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={closeForm}
            >
              {t("addDataHub.quickData.cancelButton")}
            </Button>
            <Button type="submit" size="sm" className="h-7 px-3 text-xs">
              {editingId
                ? t("addDataHub.quickData.updateButton")
                : t("addDataHub.quickData.saveButton")}
            </Button>
          </div>
        </form>
      )}

      {entries.length === 0 && !formOpen ? (
        <p className="rounded-md border border-dashed border-border/70 px-3 py-2 text-[11px] text-muted-foreground">
          {t("addDataHub.quickData.emptyHint")}
        </p>
      ) : visibleEntries.length > 0 ? (
        <div className="space-y-1.5">
          {visibleEntries.map((entry) => {
            const isFile = entry.type === "file";
            const isBusy = busyEntryId === entry.id;
            const displayLocation = isFile ? entry.location : redactUrlCredentials(entry.location);
            const badgeLabel = isFile
              ? t("addDataHub.quickData.badgeLocalFile")
              : t("addDataHub.quickData.badgeUrl");

            return (
              <div
                key={entry.id}
                className="flex items-center gap-1.5 rounded-md border border-border/70 bg-card px-2 py-1.5 transition-colors hover:border-primary/50 hover:bg-accent/50"
              >
                <button
                  type="button"
                  disabled={busyEntryId !== null}
                  onClick={() => onOpenEntry(entry)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-wait disabled:opacity-60"
                >
                  {isBusy ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
                  ) : isFile ? (
                    <HardDrive className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <Globe2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-xs font-medium text-card-foreground">
                        {entry.name}
                      </span>
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        {badgeLabel}
                      </span>
                    </div>
                    <div
                      className="truncate font-mono text-[11px] text-muted-foreground"
                      title={displayLocation}
                    >
                      {displayLocation}
                    </div>
                  </div>
                </button>
                <div className="ms-auto flex shrink-0 items-center gap-0.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6 text-muted-foreground hover:text-foreground"
                    disabled={busyEntryId !== null}
                    onClick={() => openEditForm(entry)}
                    aria-label={t("addDataHub.quickData.editAria", { name: entry.name })}
                    title={t("addDataHub.quickData.editAria", { name: entry.name })}
                  >
                    <Pencil className="h-3 w-3" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6 text-muted-foreground hover:text-destructive"
                    disabled={busyEntryId !== null}
                    onClick={() => handleRemove(entry.id)}
                    aria-label={t("addDataHub.quickData.removeAria", { name: entry.name })}
                    title={t("addDataHub.quickData.removeAria", { name: entry.name })}
                  >
                    <Trash2 className="h-3 w-3" />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
