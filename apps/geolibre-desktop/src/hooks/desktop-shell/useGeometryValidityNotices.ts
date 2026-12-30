import {
  getGeometryValidityReport,
  subscribeGeometryValidity,
  type FeatureValidityIssue,
  type GeometryValidityReport,
} from "@geolibre/plugins/geo-editor-state";
import type { TFunction } from "i18next";
import { useEffect, useRef } from "react";
import { dismissNotification, notify } from "../../lib/notify";

const VALIDITY_DEDUPE_KEY = "geometry-validity";

const ISSUE_KEYS = {
  "self-intersection": "geometryValidity.issue.selfIntersection",
  "ring-not-closed": "geometryValidity.issue.ringNotClosed",
  "too-few-points": "geometryValidity.issue.tooFewPoints",
  "duplicate-vertex": "geometryValidity.issue.duplicateVertex",
  "invalid-coordinate": "geometryValidity.issue.invalidCoordinate",
  "ring-crossing": "geometryValidity.issue.ringCrossing",
} as const satisfies Record<FeatureValidityIssue["code"], string>;

/** One translated line for an issue: "Feature 12: self-intersection near 42.55, 16.90". */
export function describeValidityIssue(
  t: TFunction<"translation", undefined>,
  issue: FeatureValidityIssue,
): string {
  const where =
    issue.location && issue.code !== "invalid-coordinate"
      ? t("geometryValidity.near", {
          lng: issue.location[0].toFixed(5),
          lat: issue.location[1].toFixed(5),
        })
      : "";
  const what = t(ISSUE_KEYS[issue.code]);
  return t("geometryValidity.featureIssue", {
    id: issue.featureKey,
    // Joined here so neither catalog string has to carry a leading space.
    issue: where ? `${what} ${where}` : what,
  });
}

/** Translated summary of a report: the count line plus up to three issue lines. */
export function describeValidityReport(
  t: TFunction<"translation", undefined>,
  report: GeometryValidityReport,
): { message: string; description: string } {
  const shown = report.issues.slice(0, 3).map((issue) => describeValidityIssue(t, issue));
  const more = report.issues.length - shown.length;
  if (more > 0) shown.push(t("geometryValidity.more", { count: more }));
  return {
    message: t("geometryValidity.flagged", { count: report.invalidFeatures.length }),
    description: shown.join("\n"),
  };
}

/**
 * Shows one warning toast while the geo editor holds invalid geometry
 * (self-intersecting rings, open rings, repeated vertices …) and
 * dismisses it when the last problem is fixed. The report is recomputed by
 * the editor after every draw/edit operation.
 */
export function useGeometryValidityNotices(t: TFunction<"translation", undefined>): void {
  const toastIdRef = useRef<string | null>(null);
  useEffect(() => {
    const apply = (report: GeometryValidityReport) => {
      if (report.issues.length === 0) {
        if (toastIdRef.current) dismissNotification(toastIdRef.current);
        toastIdRef.current = null;
        return;
      }
      const { message, description } = describeValidityReport(t, report);
      toastIdRef.current = notify.warning(message, {
        description,
        dedupeKey: VALIDITY_DEDUPE_KEY,
        // Stays until fixed or dismissed; the problem does not go away by itself.
        durationMs: null,
      });
    };
    apply(getGeometryValidityReport());
    return subscribeGeometryValidity(() => apply(getGeometryValidityReport()));
  }, [t]);
}
