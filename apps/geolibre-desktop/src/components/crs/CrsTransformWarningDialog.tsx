import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@geolibre/ui";
import { OctagonAlert, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCrsTransformWarning } from "../../hooks/useCrsTransformWarning";
import {
  formatCrsTransformAccuracy,
  formatCrsTransformLimitation,
  formatCrsTransformOperation,
  formatCrsTransformThreshold,
} from "../../lib/crs-transform-format";

/**
 * App-wide warning dialog shown before placing data whose CRS transformation
 * is unavailable or below the selected accuracy threshold (issue #4169).
 *
 * Displays source and target CRS, the selected operation, its known accuracy
 * and limitations, and lets the user cancel or explicitly continue with the
 * approximation.
 */
export function CrsTransformWarningDialog() {
  const { t, i18n } = useTranslation();
  const request = useCrsTransformWarning((state) => state.request);
  const tableSelectRequest = useCrsTransformWarning((state) => state.tableSelectRequest);
  const setMounted = useCrsTransformWarning((state) => state.setMounted);
  const confirm = useCrsTransformWarning((state) => state.confirm);
  const cancel = useCrsTransformWarning((state) => state.cancel);
  const confirmGeoPackageTables = useCrsTransformWarning((state) => state.confirmGeoPackageTables);
  const cancelGeoPackageTables = useCrsTransformWarning((state) => state.cancelGeoPackageTables);
  const [selectedTables, setSelectedTables] = useState<string[]>([]);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const warningContentRef = useRef<HTMLDivElement | null>(null);
  const tableSelectContentRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setMounted(true);
    return () => setMounted(false);
  }, [setMounted]);

  const isAnyOpen = request !== null || tableSelectRequest !== null;
  useEffect(() => {
    if (isAnyOpen && !wasOpenRef.current) {
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    } else if (!isAnyOpen && wasOpenRef.current) {
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (target && target.isConnected) {
        queueMicrotask(() => {
          if (target.isConnected) target.focus();
        });
      }
    } else if (isAnyOpen) {
      const activeContainer =
        request !== null ? warningContentRef.current : tableSelectContentRef.current;
      if (activeContainer) {
        queueMicrotask(() => {
          if (activeContainer.isConnected && !activeContainer.contains(document.activeElement)) {
            activeContainer.focus();
          }
        });
      }
    }
    wasOpenRef.current = isAnyOpen;
  }, [isAnyOpen, request, tableSelectRequest]);

  useEffect(() => {
    if (tableSelectRequest) {
      setSelectedTables(tableSelectRequest.tables.map((entry) => entry.tableName));
    } else {
      setSelectedTables([]);
    }
  }, [tableSelectRequest]);

  const evaluation = request?.evaluation ?? null;
  const isUnavailable = evaluation?.status === "unavailable";
  const canContinue =
    evaluation !== null && (!isUnavailable || request?.allowContinueOnUnavailable === true);
  const limitation = evaluation ? formatCrsTransformLimitation(evaluation, t, i18n.language) : null;

  const toggleTable = (tableName: string) => {
    setSelectedTables((prev) =>
      prev.includes(tableName) ? prev.filter((name) => name !== tableName) : [...prev, tableName],
    );
  };

  return (
    <>
      <Dialog
        open={request !== null}
        onOpenChange={(open: boolean) => {
          if (!open) cancel();
        }}
      >
        <DialogContent ref={warningContentRef} tabIndex={-1} className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-start">
              {isUnavailable ? (
                <OctagonAlert className="h-5 w-5 shrink-0 text-destructive" aria-hidden="true" />
              ) : (
                <TriangleAlert
                  className="h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400"
                  aria-hidden="true"
                />
              )}
              <span>
                {isUnavailable
                  ? t("crsTransform.warning.titleUnavailable")
                  : t("crsTransform.warning.titleApproximate")}
              </span>
            </DialogTitle>
            <DialogDescription className="text-start">
              {request
                ? isUnavailable
                  ? t("crsTransform.warning.descriptionUnavailable", { name: request.layerName })
                  : t("crsTransform.warning.descriptionApproximate", { name: request.layerName })
                : null}
            </DialogDescription>
          </DialogHeader>

          {evaluation ? (
            <div className="space-y-4">
              <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2 rounded-md border bg-muted/40 p-3 text-xs">
                <dt className="font-medium text-muted-foreground">
                  {t("crsTransform.fields.sourceCrs")}
                </dt>
                <dd className="break-words text-start font-medium">
                  {evaluation.sourceCrsLabel ?? evaluation.sourceCrs}
                </dd>

                <dt className="font-medium text-muted-foreground">
                  {t("crsTransform.fields.targetCrs")}
                </dt>
                <dd className="break-words text-start font-medium">
                  {evaluation.targetCrsLabel ?? evaluation.targetCrs}
                </dd>

                <dt className="font-medium text-muted-foreground">
                  {t("crsTransform.fields.operation")}
                </dt>
                <dd className="break-words text-start">
                  {formatCrsTransformOperation(evaluation, t)}
                </dd>

                <dt className="font-medium text-muted-foreground">
                  {t("crsTransform.fields.accuracy")}
                </dt>
                <dd className="text-start">
                  {formatCrsTransformAccuracy(evaluation, t, i18n.language)}
                </dd>

                {evaluation.missingGrid ? (
                  <>
                    <dt className="font-medium text-muted-foreground">
                      {t("crsTransform.fields.missingGrid")}
                    </dt>
                    <dd className="break-words text-start">{evaluation.missingGrid}</dd>
                  </>
                ) : null}

                <dt className="font-medium text-muted-foreground">
                  {t("crsTransform.fields.threshold")}
                </dt>
                <dd className="text-start">
                  {formatCrsTransformThreshold(evaluation.thresholdMeters, t, i18n.language)}
                </dd>
              </dl>

              {limitation ? (
                <p
                  className={
                    isUnavailable
                      ? "rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-start"
                      : "rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-start"
                  }
                >
                  {limitation}
                </p>
              ) : null}

              {canContinue ? (
                <p className="text-xs text-muted-foreground text-start">
                  {t("crsTransform.warning.retainChoiceNote")}
                </p>
              ) : null}

              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  type="button"
                  variant={canContinue ? "outline" : "default"}
                  onClick={() => cancel()}
                >
                  {t("common.cancel")}
                </Button>
                {canContinue && request ? (
                  <Button
                    type="button"
                    variant={isUnavailable ? "destructive" : "default"}
                    onClick={() => confirm(request)}
                  >
                    {isUnavailable
                      ? t("crsTransform.warning.continueAnyway")
                      : t("crsTransform.warning.continueWithApproximation")}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog
        open={tableSelectRequest !== null}
        onOpenChange={(open: boolean) => {
          if (!open) cancelGeoPackageTables();
        }}
      >
        <DialogContent ref={tableSelectContentRef} tabIndex={-1} className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-start">{t("crsTransform.gpkgSelect.title")}</DialogTitle>
            <DialogDescription className="text-start">
              {tableSelectRequest
                ? t("crsTransform.gpkgSelect.description", {
                    name: tableSelectRequest.fileName,
                  })
                : null}
            </DialogDescription>
          </DialogHeader>

          {tableSelectRequest ? (
            <div className="space-y-3">
              <div className="flex items-center justify-end gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    setSelectedTables(tableSelectRequest.tables.map((entry) => entry.tableName))
                  }
                >
                  {t("crsTransform.gpkgSelect.selectAll")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setSelectedTables([])}
                >
                  {t("crsTransform.gpkgSelect.selectNone")}
                </Button>
              </div>

              <div className="max-h-60 space-y-1.5 overflow-y-auto rounded-md border p-2">
                {tableSelectRequest.tables.map((entry) => {
                  const checked = selectedTables.includes(entry.tableName);
                  return (
                    <label
                      key={entry.tableName}
                      className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 text-xs hover:bg-muted/60"
                    >
                      <span className="flex items-center gap-2 text-start">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleTable(entry.tableName)}
                          className="h-3.5 w-3.5 accent-primary"
                        />
                        <span className="font-medium break-all">{entry.tableName}</span>
                      </span>
                      {entry.crsLabel ? (
                        <span className="shrink-0 text-muted-foreground">{entry.crsLabel}</span>
                      ) : null}
                    </label>
                  );
                })}
              </div>

              <div className="flex flex-wrap justify-end gap-2">
                <Button type="button" variant="outline" onClick={() => cancelGeoPackageTables()}>
                  {t("common.cancel")}
                </Button>
                <Button
                  type="button"
                  disabled={selectedTables.length === 0}
                  onClick={() => confirmGeoPackageTables(selectedTables, tableSelectRequest)}
                >
                  {t("crsTransform.gpkgSelect.importSelected", {
                    count: selectedTables.length,
                  })}
                </Button>
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
