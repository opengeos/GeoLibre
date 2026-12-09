/**
 * Turns map-engine errors and tile responses into at most one toast per layer
 * per session (issue #2858). A broken tile source errors on every pan, so the
 * first notice is enough; the rest stay in Diagnostics.
 *
 * Two inputs feed it, for every renderer:
 * - engine error events (`MapDiagnosticEvent`): MapLibre/Mapbox name the layer
 *   by source id, Cesium and ArcGIS by store layer id;
 * - completed `fetch` responses from the Diagnostics capture, which is the only
 *   place a tile 404 is visible on MapLibre (it drops 404 tile errors as
 *   "empty tile" before they become error events).
 */
import type { GeoLibreLayer } from "@geolibre/core";
import type { MapDiagnosticEvent } from "@geolibre/map";
import { parseBrokerResponseStatus } from "./credential-broker";
import type { DiagnosticRecord, NetworkResponseObservation } from "./diagnostics";
import {
  EMPTY_TILE_STATUSES,
  layerForTileUrl,
  mapErrorNotice,
  tilesLookBroken,
  type LayerFailureNotice,
} from "./map-error-notification";
import { notify } from "./notify";

/** Translates a key with interpolation values (react-i18next's `t`). */
export type Translate = (key: string, options?: Record<string, unknown>) => string;

export interface LayerFailureNotifierOptions {
  /** Reads the store's current layers. */
  getLayers: () => readonly GeoLibreLayer[];
  t: Translate;
}

export interface LayerFailureNotifier {
  /**
   * Handles an engine error event that was already recorded in Diagnostics.
   *
   * @param event - The engine's error event.
   * @param diagnostic - The Diagnostics record written for it, which an error
   *   toast links to rather than writing a second one.
   */
  handleMapEvent(event: MapDiagnosticEvent, diagnostic?: DiagnosticRecord): void;
  /**
   * Counts a completed tile response toward its layer's health.
   *
   * @param response - A response the Diagnostics capture observed.
   */
  handleNetworkResponse(response: NetworkResponseObservation): void;
}

/**
 * Creates a notifier. One instance lives as long as the shell, so "once per
 * layer" spans renderer swaps too.
 *
 * @param options - How to read layers and translate messages.
 * @returns The notifier.
 */
export function createLayerFailureNotifier(
  options: LayerFailureNotifierOptions,
): LayerFailureNotifier {
  const notified = new Set<string>();
  // Per-layer tile tallies from the network capture. A layer that has loaded
  // even one tile is a sparse set, never a broken one, so it stops counting.
  const tallies = new Map<string, { loaded: number; failed: number }>();

  const show = (notice: LayerFailureNotice, diagnostic?: DiagnosticRecord) => {
    const { layer } = notice;
    // A throttled burst is transient, so it is tracked apart from the layer's
    // one failure notice: a real failure later still gets its own toast.
    const key = notice.kind === "rateLimited" ? `${layer.id}:rateLimited` : layer.id;
    if (notified.has(key)) return;
    notified.add(key);
    const dedupeKey = `map-layer:${key}`;
    const { t } = options;
    // The warnings stay up like the error does: the layer stays broken until
    // its URL or key is fixed, so the notice should not time out unread.
    if (notice.kind === "brokerCapReached") {
      notify.warning(t("notifications.layerBrokerCapReached", { name: layer.name }), {
        description: t("notifications.layerBrokerCapReachedHint"),
        dedupeKey,
        durationMs: null,
      });
    } else if (notice.kind === "brokerUnavailable") {
      const hintKey =
        notice.brokerStatus === "expired"
          ? "notifications.layerBrokerExpiredHint"
          : notice.brokerStatus === "origin-denied"
            ? "notifications.layerBrokerOriginDeniedHint"
            : "notifications.layerBrokerRevokedHint";
      notify.warning(t("notifications.layerBrokerUnavailable", { name: layer.name }), {
        description: t(hintKey),
        dedupeKey,
        durationMs: null,
      });
    } else if (notice.kind === "accessDenied") {
      notify.warning(t("notifications.layerAccessDenied", { name: layer.name }), {
        description: t("notifications.layerAccessDeniedHint", { status: notice.status ?? 403 }),
        dedupeKey,
        durationMs: null,
      });
    } else if (notice.kind === "rateLimited") {
      // Transient and not a GeoLibre bug: no "Report issue", and it times out.
      notify.warning(t("notifications.layerRateLimited", { name: layer.name }), {
        description: t("notifications.layerRateLimitedHint"),
        dedupeKey,
      });
    } else if (notice.kind === "tilesMissing") {
      notify.warning(t("notifications.layerTilesMissing", { name: layer.name }), {
        description: t("notifications.layerTilesMissingHint"),
        dedupeKey,
        durationMs: null,
      });
    } else {
      notify.error(t("notifications.layerLoadFailed", { name: layer.name }), {
        description: t("notifications.layerLoadFailedHint"),
        dedupeKey,
        diagnostic,
      });
    }
  };

  return {
    handleMapEvent(event, diagnostic) {
      const notice = mapErrorNotice(event, options.getLayers());
      if (notice) show(notice, diagnostic);
    },
    handleNetworkResponse({ url, status, brokerStatus: rawBrokerStatus }) {
      const brokerStatus = parseBrokerResponseStatus(rawBrokerStatus);
      const ok = status >= 200 && status < 300 && status !== 204;
      const denied = status === 401 || status === 403;
      const isBrokerSignal =
        brokerStatus === "cap-reached" ||
        brokerStatus === "rate-limited" ||
        brokerStatus === "revoked" ||
        brokerStatus === "expired" ||
        brokerStatus === "origin-denied";
      if (!ok && !denied && !EMPTY_TILE_STATUSES.has(status) && !isBrokerSignal) return;
      const layer = layerForTileUrl(url, options.getLayers());
      if (!layer || notified.has(layer.id)) return;
      if (brokerStatus === "cap-reached") {
        show({ layer, kind: "brokerCapReached", status, brokerStatus });
        return;
      }
      if (
        brokerStatus === "revoked" ||
        brokerStatus === "expired" ||
        brokerStatus === "origin-denied"
      ) {
        show({ layer, kind: "brokerUnavailable", status, brokerStatus });
        return;
      }
      if (brokerStatus === "rate-limited") {
        show({ layer, kind: "rateLimited", status, brokerStatus });
        return;
      }
      if (denied) {
        show({ layer, kind: "accessDenied", status });
        return;
      }
      const tally = tallies.get(layer.id) ?? { loaded: 0, failed: 0 };
      if (tally.loaded > 0) return;
      if (ok) tally.loaded += 1;
      else tally.failed += 1;
      tallies.set(layer.id, tally);
      if (tilesLookBroken(tally)) show({ layer, kind: "tilesMissing" });
    },
  };
}
