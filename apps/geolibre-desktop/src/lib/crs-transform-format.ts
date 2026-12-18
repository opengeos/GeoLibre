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

/** Format an accuracy threshold setting (`0`, positive metres, `null` = off, `undefined` = unknown). */
export function formatCrsTransformThreshold(
  thresholdMeters: number | null | undefined,
  t: TFunction,
  locale?: string,
): string {
  if (thresholdMeters === undefined) {
    return t("crsTransform.threshold.unknown");
  }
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
 * Multi-leg evaluations that carry combined explanations from both legs keep
 * their full combined limitation text so neither leg's missing grid is dropped.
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
  const isMultiLegCombined =
    Boolean(info.limitation) &&
    (Boolean(info.missingGrid?.includes(",")) || Boolean(info.operationName?.includes(" -> ")));
  switch (info.reasonCode) {
    case "same-crs":
    case "exact-wgs84-projection":
      return null;
    case "grid-unavailable-helmert-fallback":
      if (isMultiLegCombined && info.limitation) {
        return info.limitation;
      }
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
      if (isMultiLegCombined && info.limitation) {
        return info.limitation;
      }
      return meters !== undefined
        ? t("crsTransform.limitation.helmert7Param", { meters })
        : t("crsTransform.limitation.helmert7ParamUnknown");
    case "helmert-3param":
      if (isMultiLegCombined && info.limitation) {
        return info.limitation;
      }
      return meters !== undefined
        ? t("crsTransform.limitation.helmert3Param", { meters })
        : t("crsTransform.limitation.helmert3ParamUnknown");
    case "geocentric-null-shift":
      if (isMultiLegCombined && info.limitation) {
        return info.limitation;
      }
      return meters !== undefined
        ? t("crsTransform.limitation.geocentricNullShift", { meters })
        : t("crsTransform.limitation.geocentricNullShiftUnknown");
    case "ballpark-no-datum-shift":
      if (isMultiLegCombined && info.limitation) {
        return info.limitation;
      }
      return t("crsTransform.limitation.ballparkNoDatumShift");
    case "missing-grid-ballpark":
      if (isMultiLegCombined && info.limitation) {
        return info.limitation;
      }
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
  if (record.thresholdMeters === undefined) {
    return t("crsTransform.decision.automaticUnknownThreshold");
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

function translateGenericOperation(segment: string, t: TFunction): string | null {
  switch (segment) {
    case "Inverse map projection on WGS 84":
      return t("crsTransform.operation.inverseProjectionWgs84");
    case "Map projection on WGS 84":
      return t("crsTransform.operation.forwardProjectionWgs84");
    case "Inverse Pseudo-Mercator on WGS 84":
      return t("crsTransform.operation.inversePseudoMercatorWgs84");
    case "Pseudo-Mercator on WGS 84":
      return t("crsTransform.operation.forwardPseudoMercatorWgs84");
    case "Prime meridian shift on WGS 84":
      return t("crsTransform.operation.primeMeridianShiftWgs84");
    case "Ballpark ellipsoid-only transformation (no datum shift)":
      return t("crsTransform.operation.ballparkEllipsoidOnly");
    case "Ballpark fallback (optional grid unavailable)":
      return t("crsTransform.operation.ballparkGridFallback");
    case "7-parameter Helmert transformation":
      return t("crsTransform.operation.helmert7Param");
    case "3-parameter geocentric translation":
      return t("crsTransform.operation.helmert3Param");
    default:
      return null;
  }
}

function localizeOperationSegment(segment: string, t: TFunction): string {
  const exact = translateGenericOperation(segment, t);
  if (exact !== null) return exact;
  if (segment.startsWith("Inverse ")) {
    const inner = segment.slice("Inverse ".length);
    return t("crsTransform.operation.inverseOf", {
      operation: translateGenericOperation(inner, t) ?? inner,
    });
  }
  return segment;
}

/** Format an operation name + optional EPSG operation code, localizing generic core labels. */
export function formatCrsTransformOperation(
  info: Pick<CrsTransformEvaluation, "operationName" | "operationCode">,
  t: TFunction,
): string {
  if (!info.operationName) {
    return t("crsTransform.operation.none");
  }
  const localized = info.operationName
    .split(" -> ")
    .map((part) => localizeOperationSegment(part, t))
    .join(" -> ");
  return info.operationCode ? `${localized} (${info.operationCode})` : localized;
}
