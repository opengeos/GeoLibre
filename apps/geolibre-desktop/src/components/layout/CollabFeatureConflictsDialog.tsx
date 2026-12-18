import { useAppStore } from "@geolibre/core";
import type { FeatureConflict, FeatureRevision } from "@geolibre/collab-core";
import type { MapEngine } from "@geolibre/map";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@geolibre/ui";
import { AlertTriangle, Check, Clock, CopyPlus, Crosshair, Trash2 } from "lucide-react";
import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { CollaborationApi } from "../../hooks/useCollaboration";
import {
  computeConflictBounds,
  computeFeatureVersionComparison,
  formatConflictIsoTimestamp,
  formatConflictTimestamp,
  formatPropertyPreview,
  getFeatureConflictLabel,
  summarizeFeatureGeometry,
} from "../../lib/collab-feature-conflicts";

const MAX_DISPLAYED_PROPERTIES = 6;

interface CollabFeatureConflictsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  api: CollaborationApi;
  mapControllerRef: RefObject<MapEngine | null>;
}

/**
 * Dialog that lists active feature-level concurrent-edit conflicts in a live
 * collaboration session and requires an explicit choice before replacing the
 * shared feature value (#4184).
 */
export function CollabFeatureConflictsDialog({
  open,
  onOpenChange,
  api,
  mapControllerRef,
}: CollabFeatureConflictsDialogProps) {
  const { t, i18n } = useTranslation();
  const selfClientId = useAppStore((s) => s.collaboration.clientId) ?? "";
  const conflicts = api.featureConflicts ?? [];

  const handleZoomToConflict = (conflict: FeatureConflict) => {
    const bounds = computeConflictBounds(conflict);
    if (!bounds) return;
    mapControllerRef.current?.fitBounds(bounds);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl" data-testid="collab-conflicts-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-500" aria-hidden="true" />
            <span>{t("collaborate.conflictsTitle")}</span>
            {conflicts.length > 0 && (
              <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300">
                {conflicts.length}
              </span>
            )}
          </DialogTitle>
          <DialogDescription>{t("collaborate.conflictsDescription")}</DialogDescription>
        </DialogHeader>

        {conflicts.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
            <Check className="h-5 w-5 text-green-600 dark:text-green-400" aria-hidden="true" />
            <p>{t("collaborate.conflictsEmpty")}</p>
          </div>
        ) : (
          <div className="max-h-[65vh] space-y-4 overflow-y-auto pe-1">
            {conflicts.map((conflict) => {
              const label = getFeatureConflictLabel(conflict);
              const comparison = computeFeatureVersionComparison(conflict.versions);
              const bounds = computeConflictBounds(conflict);
              const canResolve = api.canEditLayer(conflict.layerId);
              const nonDeleted = conflict.versions.filter((v) => v.feature !== null);
              const observedVersionIds = conflict.versions.map((v) => v.versionId);
              // Only offer Keep both when there are exactly two competing non-deleted
              // versions so a third version is never silently discarded.
              const canKeepBoth =
                canResolve && conflict.versions.length === 2 && nonDeleted.length === 2;
              const visibleKeys = comparison.changedPropertyKeys.slice(0, MAX_DISPLAYED_PROPERTIES);
              const hiddenKeyCount = Math.max(
                0,
                comparison.changedPropertyKeys.length - visibleKeys.length,
              );

              return (
                <section
                  key={conflict.id}
                  data-testid={`collab-conflict-card-${conflict.featureKey}`}
                  className="space-y-3 rounded-md border bg-muted/20 p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2">
                    <div className="min-w-0 text-start">
                      <p className="truncate text-sm font-medium text-foreground">{label}</p>
                      <p className="truncate text-xs text-muted-foreground">{conflict.layerName}</p>
                    </div>
                    {bounds && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        onClick={() => handleZoomToConflict(conflict)}
                      >
                        <Crosshair className="me-1.5 h-3.5 w-3.5" aria-hidden="true" />
                        {t("collaborate.conflictsZoomToFeature")}
                      </Button>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {conflict.versions.map((version) => (
                      <ConflictVersionCard
                        key={version.versionId}
                        version={version}
                        isSelf={version.author.clientId === selfClientId}
                        locale={i18n.language}
                        geometryChanged={comparison.geometryChanged}
                        visiblePropertyKeys={visibleKeys}
                        hiddenPropertyCount={hiddenKeyCount}
                        canResolve={canResolve}
                        onChoose={() =>
                          api.resolveFeatureConflict?.(conflict.layerId, conflict.featureKey, {
                            mode: "choose",
                            versionId: version.versionId,
                            observedVersionIds,
                            observedCurrentFeature: conflict.currentFeature,
                          })
                        }
                      />
                    ))}
                  </div>

                  {!canResolve ? (
                    <p className="text-xs text-muted-foreground">
                      {t("collaborate.conflictsReadOnlyHint")}
                    </p>
                  ) : (
                    canKeepBoth && (
                      <div className="flex justify-end border-t pt-2">
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          className="h-7 text-xs"
                          onClick={() =>
                            api.resolveFeatureConflict?.(conflict.layerId, conflict.featureKey, {
                              mode: "keep-both",
                              primaryVersionId: nonDeleted[0].versionId,
                              duplicateVersionId: nonDeleted[1].versionId,
                              observedVersionIds,
                              observedCurrentFeature: conflict.currentFeature,
                            })
                          }
                        >
                          <CopyPlus className="me-1.5 h-3.5 w-3.5" aria-hidden="true" />
                          {t("collaborate.conflictsKeepBoth")}
                        </Button>
                      </div>
                    )
                  )}
                </section>
              );
            })}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

interface ConflictVersionCardProps {
  version: FeatureRevision;
  isSelf: boolean;
  locale: string;
  geometryChanged: boolean;
  visiblePropertyKeys: string[];
  hiddenPropertyCount: number;
  canResolve: boolean;
  onChoose: () => void;
}

function ConflictVersionCard({
  version,
  isSelf,
  locale,
  geometryChanged,
  visiblePropertyKeys,
  hiddenPropertyCount,
  canResolve,
  onChoose,
}: ConflictVersionCardProps) {
  const { t } = useTranslation();
  const isDeleted = version.feature === null;
  const geomSummary = summarizeFeatureGeometry(version.feature);
  const formattedTime = formatConflictTimestamp(version.timestamp, locale);
  const isoTime = formatConflictIsoTimestamp(version.timestamp);
  const authorName =
    version.author.displayName.trim() ||
    (isSelf ? t("collaborate.you") : t("collaborate.unknownParticipant"));
  const props =
    version.feature &&
    typeof version.feature.properties === "object" &&
    version.feature.properties !== null &&
    !Array.isArray(version.feature.properties)
      ? (version.feature.properties as Record<string, unknown>)
      : {};

  const chooseLabel = isDeleted
    ? t("collaborate.conflictsChooseDelete")
    : isSelf
      ? t("collaborate.conflictsKeepMine")
      : t("collaborate.conflictsKeepTheirs", { name: authorName });

  return (
    <div
      data-testid={`collab-conflict-version-${version.versionId}`}
      className="flex flex-col justify-between gap-2.5 rounded-md border bg-background p-2.5 text-start"
    >
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: version.author.color }}
                aria-hidden="true"
              />
              <span className="truncate text-xs font-semibold text-foreground">{authorName}</span>
              {isSelf && (
                <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
                  {t("collaborate.you")}
                </span>
              )}
            </div>
            {formattedTime && (
              <div className="mt-0.5 flex items-center gap-1 text-[11px] text-muted-foreground">
                <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
                <time dateTime={isoTime}>{formattedTime}</time>
              </div>
            )}
          </div>
          <span
            className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
              isDeleted ? "bg-destructive/15 text-destructive" : "bg-primary/10 text-primary"
            }`}
          >
            {isDeleted
              ? t("collaborate.conflictsVersionDeleted")
              : t("collaborate.conflictsVersionEdited")}
          </span>
        </div>

        {isDeleted ? (
          <p className="rounded bg-destructive/5 px-2 py-1.5 text-xs text-destructive">
            {t("collaborate.conflictsDeletedSummary")}
          </p>
        ) : (
          <div className="space-y-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5 rounded bg-muted/50 px-2 py-1">
              <span className="font-medium text-muted-foreground">
                {t("collaborate.conflictsGeometryLabel")}:
              </span>
              <span className="font-mono text-[11px] text-foreground">
                {geomSummary.type ?? t("collaborate.conflictsNoGeometry")}
              </span>
              {geomSummary.vertexCount > 0 && (
                <span className="text-[11px] text-muted-foreground">
                  ({t("collaborate.conflictsVertexCount", { count: geomSummary.vertexCount })})
                </span>
              )}
              {geometryChanged && (
                <span className="rounded bg-amber-500/15 px-1 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                  {t("collaborate.conflictsGeometryChanged")}
                </span>
              )}
            </div>

            {visiblePropertyKeys.length > 0 ? (
              <div className="space-y-1">
                <p className="text-[11px] font-medium text-muted-foreground">
                  {t("collaborate.conflictsPropertiesHeading")}
                </p>
                <dl className="space-y-0.5">
                  {visiblePropertyKeys.map((key) => (
                    <div
                      key={key}
                      className="flex items-baseline justify-between gap-2 text-[11px]"
                    >
                      <dt className="shrink-0 font-mono text-muted-foreground">{key}</dt>
                      <dd className="truncate font-mono text-end text-foreground">
                        {formatPropertyPreview(props[key])}
                      </dd>
                    </div>
                  ))}
                </dl>
                {hiddenPropertyCount > 0 && (
                  <p className="text-[10px] text-muted-foreground">
                    {t("collaborate.conflictsMoreProperties", { count: hiddenPropertyCount })}
                  </p>
                )}
              </div>
            ) : (
              <p className="text-[11px] text-muted-foreground">
                {t("collaborate.conflictsNoPropertyChanges")}
              </p>
            )}
          </div>
        )}
      </div>

      <Button
        type="button"
        variant={isDeleted ? "destructive" : "default"}
        size="sm"
        className="w-full text-xs"
        disabled={!canResolve}
        onClick={onChoose}
      >
        {isDeleted ? (
          <Trash2 className="me-1.5 h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <Check className="me-1.5 h-3.5 w-3.5" aria-hidden="true" />
        )}
        {chooseLabel}
      </Button>
    </div>
  );
}
