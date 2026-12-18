import type { CrsTransformEvaluation, CrsTransformMetadataRecord } from "@geolibre/core";
import type { TFunction } from "i18next";

/** Format a metre value locale-aware without trailing noise. */
export function formatMetersValue(value: number, locale?: string): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 3 }).format(value);
}

/**
 * Format the known accuracy of a CRS transformation for display in the warning
 * dialog and Layer Metadata dialog.
 */
export function formatCrsTransformAccuracy(
  info: Pick<CrsTransformEvaluation, "status" | "accuracyMeters" | "isBallpark">,
  t: TFunction,
  locale?: string,
): string {
  if (info.status === "unavailable") {
    return t("crsTransform.accuracy.unavailable");
  }
  if (info.status === "exact" || info.accuracyMeters === 0) {
    return t("crsTransform.accuracy.exact");
  }
  if (info.accuracyMeters !== null) {
    return t("crsTransform.accuracy.approxMeters", {
      meters: formatMetersValue(info.accuracyMeters, locale),
    });
  }
  if (info.isBallpark) {
    return t("crsTransform.accuracy.ballpark");
  }
  return t("crsTransform.accuracy.unknown");
}

/** Format an accuracy threshold setting (`0`, positive metres, or `null` = off). */
export function formatCrsTransformThreshold(
  thresholdMeters: number | null,
  t: TFunction,
  locale?: string,
): string {
  if (thresholdMeters === null) {
    return t("crsTransform.threshold.off");
  }
  if (thresholdMeters === 0) {
    return t("crsTransform.threshold.exactOnly");
  }
  return t("crsTransform.threshold.meters", {
    meters: formatMetersValue(thresholdMeters, locale),
  });
}

/**
 * Produce a translated explanation of a transformation's limitation based on
 * its structured `reasonCode`, falling back to any English `limitation` text.
 */
export function formatCrsTransformLimitation(
  info: Pick<
    CrsTransformEvaluation,
    "reasonCode" | "accuracyMeters" | "missingGrid" | "operationName" | "limitation"
  >,
  t: TFunction,
  locale?: string,
): string | null {
  const meters =
    info.accuracyMeters !== null ? formatMetersValue(info.accuracyMeters, locale) : undefined;
  switch (info.reasonCode) {
    case "same-crs":
    case "exact-wgs84-projection":
      return null;
    case "grid-unavailable-helmert-fallback":
      return meters !== undefined
        ? t("crsTransform.limitation.gridUnavailableHelmert", {
            grid: info.missingGrid ?? "",
            operation: info.operationName ?? "",
            meters,
          })
        : t("crsTransform.limitation.gridUnavailableHelmertUnknown", {
            grid: info.missingGrid ?? "",
            operation: info.operationName ?? "",
          });
    case "helmert-7param":
      return meters !== undefined
        ? t("crsTransform.limitation.helmert7Param", { meters })
        : t("crsTransform.limitation.helmert7ParamUnknown");
    case "helmert-3param":
      return meters !== undefined
        ? t("crsTransform.limitation.helmert3Param", { meters })
        : t("crsTransform.limitation.helmert3ParamUnknown");
    case "geocentric-null-shift":
      return t("crsTransform.limitation.geocentricNullShift", { meters: meters ?? "1" });
    case "ballpark-no-datum-shift":
      return t("crsTransform.limitation.ballparkNoDatumShift");
    case "missing-grid-ballpark":
      return t("crsTransform.limitation.missingGridBallpark", {
        grid: info.missingGrid ?? "",
      });
    case "grid-required-unavailable":
      return info.missingGrid
        ? t("crsTransform.limitation.gridRequiredUnavailableNamed", {
            grid: info.missingGrid,
          })
        : t("crsTransform.limitation.gridRequiredUnavailable");
    case "crs-not-found":
      return t("crsTransform.limitation.crsNotFound");
    case "projection-unsupported":
      return t("crsTransform.limitation.projectionUnsupported");
    case "planetary-body-mismatch":
      return t("crsTransform.limitation.planetaryBodyMismatch");
    case "invalid-crs-definition":
      return t("crsTransform.limitation.invalidCrsDefinition");
  }
}

/** Format the recorded placement decision for Layer Metadata. */
export function formatCrsTransformDecision(
  record: Pick<CrsTransformMetadataRecord, "status" | "decision" | "thresholdMeters"> & {
    accuracyMeters?: number | null;
  },
  t: TFunction,
): string {
  if (record.decision === "continued-approximate") {
    return t("crsTransform.decision.continuedApproximate");
  }
  if (record.decision === "continued-unavailable") {
    return t("crsTransform.decision.continuedUnavailable");
  }
  if (record.status === "exact") {
    return t("crsTransform.decision.automaticExact");
  }
  if (record.thresholdMeters === null) {
    return t("crsTransform.decision.automaticWarningsOff");
  }
  if (
    record.accuracyMeters === null ||
    (record.accuracyMeters !== undefined && record.accuracyMeters > record.thresholdMeters)
  ) {
    return t("crsTransform.decision.automaticUnprompted");
  }
  return t("crsTransform.decision.automaticWithinThreshold");
}

/** Format an operation name + optional EPSG operation code. */
export function formatCrsTransformOperation(
  info: Pick<CrsTransformEvaluation, "operationName" | "operationCode">,
  t: TFunction,
): string {
  if (!info.operationName) {
    return t("crsTransform.operation.none");
  }
  return info.operationCode ? `${info.operationName} (${info.operationCode})` : info.operationName;
}
