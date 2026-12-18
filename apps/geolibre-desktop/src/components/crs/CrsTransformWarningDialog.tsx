import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@geolibre/ui";
import { OctagonAlert, TriangleAlert } from "lucide-react";
import { useEffect } from "react";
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
  const setMounted = useCrsTransformWarning((state) => state.setMounted);
  const confirm = useCrsTransformWarning((state) => state.confirm);
  const cancel = useCrsTransformWarning((state) => state.cancel);

  useEffect(() => {
    setMounted(true);
    return () => setMounted(false);
  }, [setMounted]);

  const evaluation = request?.evaluation ?? null;
  const isUnavailable = evaluation?.status === "unavailable";
  const canContinue =
    evaluation !== null && (!isUnavailable || request?.allowContinueOnUnavailable === true);
  const limitation = evaluation ? formatCrsTransformLimitation(evaluation, t, i18n.language) : null;

  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open: boolean) => {
        if (!open) cancel();
      }}
    >
      <DialogContent className="max-w-lg">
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
              {canContinue ? (
                <Button
                  type="button"
                  variant={isUnavailable ? "destructive" : "default"}
                  onClick={() => confirm()}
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
  );
}
