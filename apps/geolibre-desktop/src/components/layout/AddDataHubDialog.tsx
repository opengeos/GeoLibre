import { redactUrlCredentials, urlHasCredentials, useAppStore } from "@geolibre/core";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  ScrollArea,
} from "@geolibre/ui";
import {
  ArrowRight,
  BookmarkPlus,
  Database,
  Globe2,
  HardDrive,
  Link2,
  Loader2,
  Network,
  Search,
  Sparkles,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMapCapabilities } from "../../hooks/useMapCapabilities";
import {
  supportsAddDataRenderer,
  unsupportedAddDataTitleKey,
  unsupportedDetectedUrlTitleKey,
} from "../../lib/add-data-renderer";
import { IS_MAS_BUILD } from "../../lib/build-flags";
import { isTauri } from "../../lib/is-tauri";
import { masHidesDataSource } from "../../lib/mas-build";
import { notify } from "../../lib/notify";
import {
  classifyLocalFileLoadError,
  defaultQuickDataName,
  detectLocalFilePathInput,
  filterQuickDataEntries,
  isUncNetworkPath,
  QUICK_DATA_CHANGED_EVENT,
  QUICK_DATA_STORAGE_KEY,
  readQuickDataEntries,
  removeQuickDataEntry,
  syncQuickDataFromStorageEvent,
  tryUpsertQuickDataEntry,
  writeQuickDataEntries,
  type QuickDataEntry,
} from "../../lib/quick-data-sources";
import {
  DATA_SOURCE_CATALOG,
  DATA_SOURCE_SECTION_LABEL_KEYS,
  DATA_SOURCE_SECTION_ORDER,
} from "../../lib/ui-profile";
import { sniffDataUrl, type SniffedTargetKind } from "../../lib/url-sniffer";
import {
  OPEN_ADD_DATA_HUB_EVENT,
  openAddData,
  type OpenAddDataHubDetail,
} from "./add-data/open-add-data";
import type { AddDataKind } from "./add-data/types";
import {
  QuickDataSection,
  type QuickDataDraftSeed,
  type QuickDataLoadError,
} from "./QuickDataSection";
import type { AddLayerHandlers } from "./toolbar/constants";

/**
 * Catalog entries the URL sniffer never returns, which the hub still opens from
 * its list of sources.
 */
type CatalogOnlyTarget = "geoparquet" | "flatgeobuf" | "spaceborne-lidar" | "duckdb";

/** Add Data dialog forms that open empty, with no way to hand them a URL. */
const FORMS_OPEN_EMPTY: readonly AddDataKind[] = [
  "gpx",
  "georss",
  "delimited-text",
  "video",
  "cityjson",
];

export type AddLocalFilePathHandler = (
  path: string,
  options?: { layerName?: string },
) => Promise<string | null>;

interface AddDataHubDialogProps {
  addLayer: AddLayerHandlers;
  disabled?: boolean;
  onSelectAddDataKind: (kind: AddDataKind) => void;
  onAddGltfModel: () => void;
  onOpenOsmPbfDialog: () => void;
  onOpenTilePackageDialog: () => void;
  /** Desktop local/network file loader shared with the shell's import pipeline. */
  onAddFilePath?: AddLocalFilePathHandler;
  /** Optional override for the native file picker (used in tests). */
  onPickLocalFile?: () => Promise<string | null>;
  /** Optional override for desktop-runtime detection (defaults to `isTauri()`). */
  desktopRuntime?: boolean;
  /** Optional override for Mac App Store build detection (defaults to `IS_MAS_BUILD`). */
  masBuild?: boolean;
}

/**
 * Universal URL/path-sniffing and searchable Add Data Hub modal.
 * Lets users paste any geospatial URL or local/mounted-network file path for
 * instant client-side detection, save recurring URLs and file paths as Quick
 * Data entries across projects, or search across all supported data sources.
 */
export function AddDataHubDialog({
  addLayer,
  disabled = false,
  onSelectAddDataKind,
  onAddGltfModel,
  onOpenOsmPbfDialog,
  onOpenTilePackageDialog,
  onAddFilePath,
  onPickLocalFile,
  desktopRuntime,
  masBuild,
}: AddDataHubDialogProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [quickEntries, setQuickEntries] = useState<QuickDataEntry[]>(() => readQuickDataEntries());
  const [busyEntryId, setBusyEntryId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<QuickDataLoadError | null>(null);
  const [draftSeed, setDraftSeed] = useState<QuickDataDraftSeed | null>(null);
  const busyRef = useRef<string | null>(null);
  const seedNonceRef = useRef(0);
  const dialogSessionRef = useRef(0);
  const quickEntriesRef = useRef<QuickDataEntry[]>(quickEntries);
  quickEntriesRef.current = quickEntries;
  const layerCount = useAppStore((s) => s.layers.length);
  const renderer = useAppStore((s) => s.primaryRenderer);
  const canAddData = useAppStore((s) => s.deploymentCapabilities.has("data:add"));
  const capabilities = useMapCapabilities();
  const effectivelyDisabled = disabled || !canAddData;
  const isDesktop = desktopRuntime ?? isTauri();
  const isMas = masBuild ?? IS_MAS_BUILD;

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    dialogSessionRef.current += 1;
    if (!nextOpen) {
      setDraftSeed(null);
    }
    setOpen(nextOpen);
  }, []);

  useEffect(() => {
    if (effectivelyDisabled) return;
    const handleOpen = (event: Event) => {
      const detail = (event as CustomEvent<OpenAddDataHubDetail>).detail;
      dialogSessionRef.current += 1;
      setQuery(detail?.initialQuery ?? "");
      setLoadError(null);
      setDraftSeed(null);
      const latestEntries = readQuickDataEntries();
      quickEntriesRef.current = latestEntries;
      setQuickEntries(latestEntries);
      setOpen(true);
    };
    window.addEventListener(OPEN_ADD_DATA_HUB_EVENT, handleOpen);
    return () => window.removeEventListener(OPEN_ADD_DATA_HUB_EVENT, handleOpen);
  }, [effectivelyDisabled]);

  useEffect(() => {
    const syncEntries = () => {
      const latestEntries = readQuickDataEntries();
      quickEntriesRef.current = latestEntries;
      setQuickEntries(latestEntries);
    };
    const handleStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === QUICK_DATA_STORAGE_KEY) {
        const reconciled = syncQuickDataFromStorageEvent();
        quickEntriesRef.current = reconciled;
        setQuickEntries(reconciled);
      }
    };
    window.addEventListener(QUICK_DATA_CHANGED_EVENT, syncEntries);
    window.addEventListener("storage", handleStorage);
    return () => {
      window.removeEventListener(QUICK_DATA_CHANGED_EVENT, syncEntries);
      window.removeEventListener("storage", handleStorage);
    };
  }, []);

  const sniffed = useMemo(() => sniffDataUrl(query), [query]);
  const detectedLocalFile = useMemo(
    () => (sniffed ? null : detectLocalFilePathInput(query, { masBuild: isMas })),
    [isMas, query, sniffed],
  );
  // Why the active engine can't open the detected source, or null when it can.
  const sniffedUnsupportedKey =
    sniffed && unsupportedDetectedUrlTitleKey(sniffed, renderer, capabilities.deckOverlay);

  // The URL is copied whole, keys and tokens included, as it always was for the
  // vector and STAC panels: the panel loads the source from it. The copy toast
  // shows it without its credentials and says they were copied, since they stay
  // on the clipboard. The manual-copy toast shows it whole, since it's where the
  // URL is copied from when the clipboard write fails, and says when that puts
  // credentials on screen.
  const copyUrlForManualPanel = useCallback(
    async (url: string) => {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(url);
          notify.info(
            t(
              urlHasCredentials(url)
                ? "addDataHub.urlCopiedWithCredentialsForPanel"
                : "addDataHub.urlCopiedForPanel",
            ),
            { description: redactUrlCredentials(url), dedupeKey: "add-data-hub-url-copied" },
          );
          return;
        } catch {
          // Fall through to manual-copy notice below when clipboard write fails.
        }
      }
      notify.warning(
        t(
          urlHasCredentials(url)
            ? "addDataHub.urlManualCopyWithCredentialsForPanel"
            : "addDataHub.urlManualCopyForPanel",
        ),
        { description: url, dedupeKey: "add-data-hub-url-copied" },
      );
    },
    [t],
  );

  const labelForAlternative = useCallback(
    (alt: SniffedTargetKind): string => {
      const entry = DATA_SOURCE_CATALOG.find((item) => item.id === alt);
      return entry ? t(entry.labelKey) : alt;
    },
    [t],
  );

  // `token` is the one an ArcGIS match took out of the URL (`sniffed.token`),
  // for the ArcGIS form's Authentication field.
  const dispatchTarget = useCallback(
    (target: SniffedTargetKind | string, url?: string, token?: string) => {
      if (effectivelyDisabled) return;
      handleOpenChange(false);
      // Everything that opens empty: the panels and dialogs the hub opens
      // itself, and the Add Data dialog forms that take no URL. A detected URL
      // goes on the clipboard instead, for pasting there. The table is built
      // per click, not memoized: the toolbar passes new openers on every render.
      // Its keys are typed, so a misspelled one doesn't compile; `target` stays
      // a string, as the catalog's ids are.
      const openers: [SniffedTargetKind | CatalogOnlyTarget, () => void][] = [
        ["vector", addLayer.vector],
        ["geoparquet", addLayer.vector],
        ["stac", addLayer.stac],
        ["flatgeobuf", addLayer.flatGeobuf],
        ["lidar", addLayer.lidar],
        ["splatting", addLayer.splatting],
        ["3d-tiles", addLayer.threeDTiles],
        ["netcdf", addLayer.netcdf],
        ["spaceborne-lidar", addLayer.spaceborneLidar],
        ["duckdb", addLayer.duckdb],
        ["gltf-model", onAddGltfModel],
        ["osm-pbf", onOpenOsmPbfDialog],
        ["vtpk", onOpenTilePackageDialog],
        ...FORMS_OPEN_EMPTY.map((kind): [AddDataKind, () => void] => [
          kind,
          () => onSelectAddDataKind(kind),
        ]),
      ];
      const openEmpty = new Map<string, () => void>(openers).get(target);
      if (openEmpty) {
        if (url) void copyUrlForManualPanel(url);
        openEmpty();
        return;
      }
      if (target === "cog" || target === "raster") {
        if (url) {
          openAddData("raster", { url });
        } else {
          addLayer.raster();
        }
        return;
      }
      if (url) {
        openAddData(target as AddDataKind, { url, token });
      } else {
        onSelectAddDataKind(target as AddDataKind);
      }
    },
    [
      effectivelyDisabled,
      handleOpenChange,
      copyUrlForManualPanel,
      addLayer,
      onAddGltfModel,
      onOpenOsmPbfDialog,
      onOpenTilePackageDialog,
      onSelectAddDataKind,
    ],
  );

  const formatLocalFileError = useCallback(
    (error: unknown, path: string): string => {
      const { kind, detail } = classifyLocalFileLoadError(error, path, {
        isDesktop,
        isNetworkPath: isUncNetworkPath(path),
      });
      switch (kind) {
        case "desktopOnly":
          return t("addDataHub.quickData.loadError.desktopOnly");
        case "notFound":
          return t("addDataHub.quickData.loadError.notFound", { path });
        case "networkPathBlocked":
          return t("addDataHub.quickData.loadError.networkPathBlocked", { path });
        case "permissionDenied":
          return t("addDataHub.quickData.loadError.permissionDenied", { path });
        case "notAFile":
          return t("addDataHub.quickData.loadError.notAFile", { path });
        case "unsupportedFormat":
          return t("addDataHub.quickData.loadError.unsupportedFormat", { path });
        case "generic":
          return detail
            ? t("addDataHub.quickData.loadError.generic", { path, detail })
            : t("addDataHub.quickData.loadError.genericFallback", { path });
      }
    },
    [isDesktop, t],
  );

  const openLocalFilePath = useCallback(
    async (path: string, displayName: string, entryId?: string) => {
      if (effectivelyDisabled || busyRef.current !== null) return;
      setLoadError(null);
      if (!isDesktop || !onAddFilePath) {
        setLoadError({
          entryId,
          name: displayName,
          message: t("addDataHub.quickData.loadError.desktopOnly"),
        });
        return;
      }
      const tokenId = entryId ?? "__detected_local__";
      const sessionId = dialogSessionRef.current;
      const startedProjectGen = useAppStore.getState().projectGeneration;
      const isCurrentSession = () =>
        dialogSessionRef.current === sessionId &&
        useAppStore.getState().projectGeneration === startedProjectGen;
      busyRef.current = tokenId;
      setBusyEntryId(tokenId);
      try {
        const resultError = await onAddFilePath(path, { layerName: displayName });
        if (!isCurrentSession()) return;
        if (resultError) {
          setLoadError({
            entryId,
            name: displayName,
            message: formatLocalFileError(resultError, path),
          });
          return;
        }
        handleOpenChange(false);
      } catch (error) {
        if (!isCurrentSession()) return;
        setLoadError({
          entryId,
          name: displayName,
          message: formatLocalFileError(error, path),
        });
      } finally {
        if (busyRef.current === tokenId) {
          busyRef.current = null;
          setBusyEntryId(null);
        }
      }
    },
    [effectivelyDisabled, formatLocalFileError, handleOpenChange, isDesktop, onAddFilePath, t],
  );

  const handleSaveQuickEntry = useCallback(
    (entry: QuickDataEntry): boolean => {
      const result = tryUpsertQuickDataEntry(quickEntriesRef.current, entry);
      if (!result.ok) {
        return false;
      }
      quickEntriesRef.current = result.entries;
      setQuickEntries(result.entries);
      if (!writeQuickDataEntries(result.entries)) {
        notify.warning(t("addDataHub.quickData.storageSaveFailed"), {
          dedupeKey: "quick-data-storage-failed",
        });
      }
      setLoadError((current) => (current?.entryId === entry.id ? null : current));
      return true;
    },
    [t],
  );

  const handleRemoveQuickEntry = useCallback(
    (id: string) => {
      const next = removeQuickDataEntry(quickEntriesRef.current, id);
      quickEntriesRef.current = next;
      setQuickEntries(next);
      if (!writeQuickDataEntries(next)) {
        notify.warning(t("addDataHub.quickData.storageSaveFailed"), {
          dedupeKey: "quick-data-storage-failed",
        });
      }
    },
    [t],
  );

  const handleOpenQuickEntry = useCallback(
    (entry: QuickDataEntry) => {
      if (entry.type === "file") {
        void openLocalFilePath(entry.location, entry.name, entry.id);
        return;
      }
      setLoadError(null);
      const matched = sniffDataUrl(entry.location);
      if (!matched) {
        setLoadError({
          entryId: entry.id,
          name: entry.name,
          message: t("addDataHub.quickData.loadError.urlInvalid", {
            location: redactUrlCredentials(entry.location),
          }),
        });
        return;
      }
      const unsupportedKey = unsupportedDetectedUrlTitleKey(
        matched,
        renderer,
        capabilities.deckOverlay,
      );
      if (unsupportedKey) {
        setLoadError({
          entryId: entry.id,
          name: entry.name,
          message: t(unsupportedKey),
        });
        return;
      }
      dispatchTarget(matched.kind, matched.normalizedUrl, matched.token);
    },
    [capabilities.deckOverlay, dispatchTarget, openLocalFilePath, renderer, t],
  );

  const seedQuickDataForm = useCallback((location: string, name?: string) => {
    seedNonceRef.current += 1;
    setDraftSeed({ location, name, nonce: seedNonceRef.current });
  }, []);

  const isDirectInput = sniffed !== null || detectedLocalFile !== null;

  const visibleQuickEntries = useMemo(
    () => (isDirectInput ? quickEntries : filterQuickDataEntries(quickEntries, query)),
    [isDirectInput, quickEntries, query],
  );

  const visibleSections = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return DATA_SOURCE_SECTION_ORDER.map((sectionId) => {
      const items = DATA_SOURCE_CATALOG.filter((entry) => {
        if (entry.section !== sectionId) return false;
        if (masHidesDataSource(entry.id)) return false;
        if (!normalized || isDirectInput) return true;
        const label = t(entry.labelKey).toLowerCase();
        return label.includes(normalized) || entry.id.toLowerCase().includes(normalized);
      });
      return { sectionId, items };
    }).filter((section) => section.items.length > 0);
  }, [isDirectInput, query, t]);

  if (effectivelyDisabled) return null;

  const localFileBusy = busyEntryId === "__detected_local__";
  const canOpenDetectedLocal = Boolean(
    detectedLocalFile && detectedLocalFile.supported && isDesktop && onAddFilePath,
  );
  const localFileLabelKey = detectedLocalFile
    ? detectedLocalFile.blockedReason === "uncPathBlocked"
      ? "addDataHub.localFile.uncBlockedLabel"
      : detectedLocalFile.blockedReason === "masMultiFileDataset"
        ? "addDataHub.localFile.masMultiFileLabel"
        : !detectedLocalFile.supported
          ? "addDataHub.localFile.unsupportedLabel"
          : detectedLocalFile.kind === "raster"
            ? "addDataHub.localFile.rasterLabel"
            : "addDataHub.localFile.vectorLabel"
    : null;
  const localFileBlockedHintKey =
    detectedLocalFile?.blockedReason === "uncPathBlocked"
      ? "addDataHub.localFile.uncBlockedHint"
      : detectedLocalFile?.blockedReason === "masMultiFileDataset"
        ? "addDataHub.localFile.masMultiFileHint"
        : "addDataHub.localFile.unsupportedHint";

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Database className="h-4 w-4 text-primary" />
            {t("addDataHub.title")}
          </DialogTitle>
          <DialogDescription>
            {layerCount === 0 ? t("addDataHub.descriptionEmpty") : t("addDataHub.description")}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="relative">
            <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  !event.nativeEvent.isComposing &&
                  event.keyCode !== 229
                ) {
                  if (sniffed && !sniffedUnsupportedKey) {
                    event.preventDefault();
                    dispatchTarget(sniffed.kind, sniffed.normalizedUrl, sniffed.token);
                  } else if (detectedLocalFile && canOpenDetectedLocal) {
                    event.preventDefault();
                    void openLocalFilePath(
                      detectedLocalFile.path,
                      defaultQuickDataName(detectedLocalFile.path, "file"),
                    );
                  }
                }
              }}
              placeholder={t("addDataHub.searchOrPastePlaceholder")}
              className="h-10 ps-9 pe-3 text-sm"
              aria-label={t("addDataHub.searchOrPastePlaceholder")}
            />
          </div>

          {sniffed && (
            <div className="rounded-lg border border-primary/40 bg-primary/5 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <Sparkles className="h-4 w-4 shrink-0 text-primary" />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-sm font-medium">
                      <span>{t(`addDataHub.reason.${sniffed.reasonKey}`)}</span>
                      <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[10px] font-medium text-primary">
                        {t(`addDataHub.confidence.${sniffed.confidence}`)}
                      </span>
                    </div>
                    <div className="truncate font-mono text-[11px] text-muted-foreground">
                      {sniffed.normalizedUrl}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="gap-1.5"
                    onClick={() => {
                      const cleanUrl = redactUrlCredentials(sniffed.normalizedUrl);
                      seedQuickDataForm(cleanUrl, defaultQuickDataName(cleanUrl, "url"));
                    }}
                  >
                    <BookmarkPlus className="h-3.5 w-3.5" />
                    <span>{t("addDataHub.localFile.saveToQuickData")}</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    className="gap-1.5"
                    disabled={Boolean(sniffedUnsupportedKey)}
                    title={sniffedUnsupportedKey ? t(sniffedUnsupportedKey) : undefined}
                    onClick={() =>
                      dispatchTarget(sniffed.kind, sniffed.normalizedUrl, sniffed.token)
                    }
                  >
                    <span>{t("addDataHub.openDetected")}</span>
                    <ArrowRight className="h-3.5 w-3.5 rtl:rotate-180" />
                  </Button>
                </div>
              </div>
              {sniffed.noticeKey && (
                // Lined up with the text beside the icon (h-4 plus gap-2).
                <p className="mt-1 ps-6 text-[11px] text-muted-foreground">
                  {t(`addDataHub.notice.${sniffed.noticeKey}`)}
                </p>
              )}
              {sniffed.alternatives.length > 0 && (
                <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
                  <span className="text-[11px] text-muted-foreground">
                    {t("addDataHub.orOpenAs")}
                  </span>
                  {sniffed.alternatives.map((alt) => {
                    // Whether the engine renders the source this choice opens.
                    // The main button also refuses some URLs by the reason they
                    // matched (Google and I3S tiles in the ArcGIS view), which
                    // belongs to the detected source, not to the other choices.
                    const supported = supportsAddDataRenderer(
                      alt,
                      renderer,
                      capabilities.deckOverlay,
                    );
                    return (
                      <Button
                        key={alt}
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-6 px-2 text-[11px]"
                        disabled={!supported}
                        title={supported ? undefined : t(unsupportedAddDataTitleKey(renderer, alt))}
                        // `normalizedUrl` may be cut to fit the main target's
                        // form, so the other forms get the URL as pasted.
                        onClick={() =>
                          dispatchTarget(alt, sniffed.pastedUrl ?? sniffed.normalizedUrl)
                        }
                      >
                        {labelForAlternative(alt)}
                      </Button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {detectedLocalFile && localFileLabelKey && (
            <div className="rounded-lg border border-primary/40 bg-primary/5 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  {detectedLocalFile.isNetworkPath ? (
                    <Network className="h-4 w-4 shrink-0 text-primary" />
                  ) : (
                    <HardDrive className="h-4 w-4 shrink-0 text-primary" />
                  )}
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-sm font-medium">
                      <span>{t(localFileLabelKey)}</span>
                    </div>
                    <div
                      className="truncate font-mono text-[11px] text-muted-foreground"
                      title={detectedLocalFile.path}
                    >
                      {detectedLocalFile.path}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  {detectedLocalFile.supported && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="gap-1.5"
                      onClick={() =>
                        seedQuickDataForm(
                          detectedLocalFile.path,
                          defaultQuickDataName(detectedLocalFile.path, "file"),
                        )
                      }
                    >
                      <BookmarkPlus className="h-3.5 w-3.5" />
                      <span>{t("addDataHub.localFile.saveToQuickData")}</span>
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    className="gap-1.5"
                    disabled={!canOpenDetectedLocal || busyEntryId !== null}
                    title={
                      !detectedLocalFile.supported
                        ? t(localFileBlockedHintKey)
                        : !isDesktop
                          ? t("addDataHub.localFile.desktopOnlyHint")
                          : undefined
                    }
                    onClick={() =>
                      void openLocalFilePath(
                        detectedLocalFile.path,
                        defaultQuickDataName(detectedLocalFile.path, "file"),
                      )
                    }
                  >
                    {localFileBusy ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>{t("addDataHub.localFile.adding")}</span>
                      </>
                    ) : (
                      <>
                        <span>{t("addDataHub.localFile.addFile")}</span>
                        <ArrowRight className="h-3.5 w-3.5 rtl:rotate-180" />
                      </>
                    )}
                  </Button>
                </div>
              </div>
              {!detectedLocalFile.supported ? (
                <p className="mt-1.5 ps-6 text-[11px] text-muted-foreground">
                  {t(localFileBlockedHintKey)}
                </p>
              ) : !isDesktop ? (
                <p className="mt-1.5 ps-6 text-[11px] text-muted-foreground">
                  {t("addDataHub.localFile.desktopOnlyHint")}
                </p>
              ) : null}
            </div>
          )}

          <ScrollArea className="h-80 pe-2">
            <div className="space-y-4">
              <QuickDataSection
                entries={quickEntries}
                visibleEntries={visibleQuickEntries}
                desktopRuntime={isDesktop}
                masBuild={isMas}
                busyEntryId={busyEntryId}
                loadError={loadError}
                draftSeed={draftSeed}
                onDraftSeedConsumed={() => setDraftSeed(null)}
                onSaveEntry={handleSaveQuickEntry}
                onRemoveEntry={handleRemoveQuickEntry}
                onOpenEntry={handleOpenQuickEntry}
                onClearLoadError={() => setLoadError(null)}
                onPickLocalFile={onPickLocalFile}
              />

              {visibleSections.length === 0 && visibleQuickEntries.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 py-10 text-center text-sm text-muted-foreground">
                  <Globe2 className="h-6 w-6 opacity-50" />
                  <p>{t("addDataHub.noMatchingSources")}</p>
                </div>
              ) : (
                visibleSections.map(({ sectionId, items }) => (
                  <div key={sectionId} className="space-y-2">
                    <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                      {t(DATA_SOURCE_SECTION_LABEL_KEYS[sectionId])}
                    </h4>
                    <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                      {items.map((entry) => {
                        const supported = supportsAddDataRenderer(
                          entry.id,
                          renderer,
                          capabilities.deckOverlay,
                        );
                        return (
                          <button
                            key={entry.id}
                            type="button"
                            disabled={!supported}
                            title={
                              supported
                                ? undefined
                                : t(unsupportedAddDataTitleKey(renderer, entry.id))
                            }
                            onClick={() => dispatchTarget(entry.id)}
                            className="flex items-center gap-2 rounded-md border border-border/70 bg-card px-2.5 py-2 text-start text-xs font-medium text-card-foreground transition-colors hover:border-primary/50 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <Link2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                            <span className="truncate">{t(entry.labelKey)}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))
              )}
            </div>
          </ScrollArea>
        </div>
      </DialogContent>
    </Dialog>
  );
}
