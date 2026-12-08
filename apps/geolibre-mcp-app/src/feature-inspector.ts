import {
  documentLocale,
  inlineImageList,
  isInlineImageValue,
  isPopupClickEnabled,
  isSafePopupUrl,
  resolvePopupBody,
  resolvePopupRows,
  resolvePopupTitle,
  stringifyPopupValue,
  type GeoLibreLayer,
  type PopupRow,
} from "@geolibre/core";
import { identifyStyleLayerIds } from "@geolibre/map/headless";
import type { Feature } from "geojson";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  createElement,
  ExternalLink,
  MessageSquare,
  Share2,
} from "lucide";
import type * as maplibregl from "maplibre-gl";
import { previewPMTilesStyleLayerIds } from "./pmtiles-preview";
import { previewI18n } from "./preview-i18n";

const t = previewI18n.getFixedT(null, "translation", "mcpPreview.feature");

export const MAX_IDENTIFIED_FEATURES = 25;

export interface IdentifiedFeatureItem {
  layer: GeoLibreLayer;
  feature: Feature;
  properties: Record<string, unknown>;
  featureId?: string | number;
}

/** Downgrade configured remote image popup fields so popups never bypass network consent. */
export function sanitizePreviewPopup(layer: GeoLibreLayer): GeoLibreLayer["popup"] {
  const popup = layer.popup;
  if (!popup?.fields?.some((field) => field.kind === "image")) return popup;
  return {
    ...popup,
    fields: popup.fields.map((field) =>
      field.kind === "image" ? { ...field, kind: "text" } : field,
    ),
  };
}

function featureDedupKey(layerId: string, feature: maplibregl.MapGeoJSONFeature): string {
  if (feature.id !== undefined && feature.id !== null) {
    return `${layerId}::id::${String(feature.id)}::${feature.sourceLayer ?? ""}`;
  }
  const props = feature.properties ?? {};
  const entries = Object.entries(props)
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, 12);
  const geometryFingerprint = JSON.stringify(feature.geometry ?? null);
  return `${layerId}::props::${geometryFingerprint}::${JSON.stringify(entries)}`;
}

/**
 * Collect overlapping rendered features at `point` across all visible,
 * click-enabled layers in top-to-bottom display order, deduplicating hits from
 * multi-style-layer sources (e.g. polygon fill + outline).
 */
export function collectClickedFeatures(
  map: Pick<maplibregl.Map, "getLayer" | "queryRenderedFeatures">,
  point: maplibregl.PointLike,
  layers: readonly GeoLibreLayer[],
  visibilityById: ReadonlyMap<string, boolean>,
  discoveredLayers: ReadonlyMap<string, GeoLibreLayer>,
  maxFeatures = MAX_IDENTIFIED_FEATURES,
): IdentifiedFeatureItem[] {
  const items: IdentifiedFeatureItem[] = [];
  const seen = new Set<string>();

  for (let index = layers.length - 1; index >= 0; index -= 1) {
    if (items.length >= maxFeatures) break;
    const base = layers[index];
    const layer = discoveredLayers.get(base.id) ?? base;
    const visible = visibilityById.has(layer.id)
      ? visibilityById.get(layer.id) === true
      : layer.visible;
    if (!visible || !isPopupClickEnabled(layer.popup)) continue;

    const styleIds = [
      ...new Set([...identifyStyleLayerIds(layer), ...previewPMTilesStyleLayerIds(layer)]),
    ].filter((id) => Boolean(map.getLayer(id)));
    if (styleIds.length === 0) continue;

    const hits = map.queryRenderedFeatures(point, { layers: styleIds });
    for (const hit of hits) {
      if (items.length >= maxFeatures) break;
      const key = featureDedupKey(layer.id, hit);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        layer,
        feature: hit as unknown as Feature,
        properties: (hit.properties ?? {}) as Record<string, unknown>,
        featureId: hit.id,
      });
    }
  }
  return items;
}

export type FormattedCellKind =
  | "empty"
  | "boolean"
  | "number"
  | "link"
  | "code"
  | "inline-image"
  | "inline-images"
  | "text";

export interface FormattedCell {
  kind: FormattedCellKind;
  text: string;
  href?: string;
  images?: string[];
}

/** Format one popup row value safely for presentation in the property table. */
export function formatFeatureCellValue(row: PopupRow, locale?: string): FormattedCell {
  if (row.value === null || row.value === undefined) {
    return { kind: "empty", text: t("emptyValue") };
  }
  if (row.kind === "auto" && row.text === "") {
    return { kind: "empty", text: t("emptyString") };
  }

  if (row.kind === "link") {
    if (isSafePopupUrl(row.value)) {
      const href = String(row.value).trim();
      return { kind: "link", text: row.linkLabel ?? row.text, href };
    }
    return { kind: "text", text: row.text };
  }

  if (row.kind === "auto") {
    if (isInlineImageValue(row.value)) {
      return { kind: "inline-image", text: row.field, images: [row.value] };
    }
    const gallery = inlineImageList(row.value);
    if (gallery) {
      return { kind: "inline-images", text: row.field, images: gallery };
    }
    if (typeof row.value === "boolean") {
      return { kind: "boolean", text: row.value ? t("trueValue") : t("falseValue") };
    }
    if (typeof row.value === "number" && Number.isFinite(row.value)) {
      return {
        kind: "number",
        text: new Intl.NumberFormat(locale, { maximumFractionDigits: 6 }).format(row.value),
      };
    }
    if (typeof row.value === "string" && isSafePopupUrl(row.value)) {
      const href = row.value.trim();
      return { kind: "link", text: href, href };
    }
    if (typeof row.value === "object") {
      return { kind: "code", text: JSON.stringify(row.value) };
    }
  }

  return { kind: "text", text: row.text || t("emptyValue") };
}

function appendFormattedCell(cell: HTMLElement, formatted: FormattedCell, label: string): void {
  switch (formatted.kind) {
    case "empty": {
      const badge = document.createElement("span");
      badge.className = "feature-val-empty";
      badge.textContent = formatted.text;
      cell.append(badge);
      return;
    }
    case "boolean": {
      const badge = document.createElement("span");
      badge.className = "feature-val-bool";
      badge.textContent = formatted.text;
      cell.append(badge);
      return;
    }
    case "number": {
      const span = document.createElement("span");
      span.className = "feature-val-number";
      span.textContent = formatted.text;
      cell.append(span);
      return;
    }
    case "link": {
      if (formatted.href) {
        const link = document.createElement("a");
        link.className = "feature-val-link";
        link.href = formatted.href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        const text = document.createElement("span");
        text.textContent = formatted.text;
        const icon = createElement(ExternalLink, {
          width: 11,
          height: 11,
          "aria-hidden": "true",
        });
        link.append(text, icon);
        cell.append(link);
        return;
      }
      cell.textContent = formatted.text;
      return;
    }
    case "code": {
      const code = document.createElement("code");
      code.className = "feature-val-code";
      code.textContent = formatted.text;
      cell.append(code);
      return;
    }
    case "inline-image":
    case "inline-images": {
      const gallery = document.createElement("div");
      gallery.className = "feature-val-images";
      (formatted.images ?? []).forEach((src, index) => {
        const img = document.createElement("img");
        img.src = src;
        img.alt = (formatted.images?.length ?? 0) > 1 ? `${label} ${index + 1}` : label;
        img.loading = "lazy";
        img.className = "feature-val-thumb";
        gallery.append(img);
      });
      cell.append(gallery);
      return;
    }
    default:
      cell.textContent = formatted.text;
  }
}

export interface FeatureInspectorOptions {
  lngLat?: { lng: number; lat: number };
  zoom?: number;
  locale?: string;
  initialIndex?: number;
  canShareContext?: boolean;
  canSendMessage?: boolean;
  onShareFeature?(
    item: IdentifiedFeatureItem,
    title: string,
    mode: "context" | "message",
  ): Promise<boolean> | boolean | void;
  onAnnounce?(message: string): void;
  onClose?(): void;
}

/**
 * Create a structured, accessible feature-property inspector DOM element
 * supporting multi-feature paging across overlapping hits.
 */
export function createFeatureInspectorElement(
  items: readonly IdentifiedFeatureItem[],
  options: FeatureInspectorOptions = {},
): HTMLElement {
  const root = document.createElement("div");
  root.className = "feature-inspector";
  root.setAttribute("role", "region");
  root.setAttribute("aria-label", t("regionLabel"));

  if (items.length === 0) return root;

  const rawIndex = options.initialIndex;
  const normalizedIndex =
    typeof rawIndex === "number" && Number.isFinite(rawIndex) ? Math.trunc(rawIndex) : 0;
  let activeIndex = Math.max(0, Math.min(items.length - 1, normalizedIndex));

  const renderActive = (announce: boolean): void => {
    const item = items[activeIndex];
    const locale = options.locale ?? documentLocale();
    const popup = sanitizePreviewPopup(item.layer);
    const titleText = resolvePopupTitle(item.layer.name, item.properties, popup, {
      feature: item.feature,
      zoom: options.zoom,
      fieldVisibility: item.layer.fieldVisibility,
    });

    root.replaceChildren();

    const header = document.createElement("div");
    header.className = "feature-inspector-header";

    const titleWrap = document.createElement("div");
    titleWrap.className = "feature-inspector-title-wrap";

    if (titleText !== item.layer.name) {
      const layerTag = document.createElement("span");
      layerTag.className = "feature-inspector-layer-tag";
      layerTag.textContent = item.layer.name;
      titleWrap.append(layerTag);
    }

    const title = document.createElement("h3");
    title.className = "feature-inspector-title";
    title.textContent = titleText;
    titleWrap.append(title);
    header.append(titleWrap);

    if (items.length > 1) {
      const pager = document.createElement("div");
      pager.className = "feature-inspector-pager";
      pager.setAttribute("role", "group");
      pager.setAttribute(
        "aria-label",
        t("pager", { current: activeIndex + 1, total: items.length }),
      );

      const prevBtn = document.createElement("button");
      prevBtn.type = "button";
      prevBtn.className = "preview-icon-btn";
      prevBtn.dataset.featureNav = "prev";
      prevBtn.setAttribute("aria-label", t("previous"));
      prevBtn.title = t("previous");
      prevBtn.append(createElement(ChevronLeft, { width: 14, height: 14, "aria-hidden": "true" }));
      prevBtn.addEventListener("click", () => {
        activeIndex = (activeIndex - 1 + items.length) % items.length;
        renderActive(true);
        root.querySelector<HTMLButtonElement>('button[data-feature-nav="prev"]')?.focus();
      });

      const counter = document.createElement("span");
      counter.className = "feature-inspector-counter";
      counter.textContent = t("pager", { current: activeIndex + 1, total: items.length });

      const nextBtn = document.createElement("button");
      nextBtn.type = "button";
      nextBtn.className = "preview-icon-btn";
      nextBtn.dataset.featureNav = "next";
      nextBtn.setAttribute("aria-label", t("next"));
      nextBtn.title = t("next");
      nextBtn.append(createElement(ChevronRight, { width: 14, height: 14, "aria-hidden": "true" }));
      nextBtn.addEventListener("click", () => {
        activeIndex = (activeIndex + 1) % items.length;
        renderActive(true);
        root.querySelector<HTMLButtonElement>('button[data-feature-nav="next"]')?.focus();
      });

      pager.append(prevBtn, counter, nextBtn);
      header.append(pager);
    }

    root.append(header);

    const bodyWrap = document.createElement("div");
    bodyWrap.className = "feature-inspector-body";

    const customBody = resolvePopupBody(item.properties, popup, {
      feature: item.feature,
      zoom: options.zoom,
      fieldVisibility: item.layer.fieldVisibility,
    });

    if (customBody !== null) {
      const paragraph = document.createElement("div");
      paragraph.className = "feature-inspector-custom-body";
      paragraph.textContent = customBody;
      bodyWrap.append(paragraph);
    } else {
      const rows: PopupRow[] = [];
      const showFeatureId = item.featureId != null && popup?.showFeatureId !== false;
      if (showFeatureId) {
        rows.push({
          field: "id",
          label: t("idLabel"),
          value: item.featureId,
          text: stringifyPopupValue(item.featureId),
          kind: "auto",
        });
      }
      rows.push(
        ...resolvePopupRows(item.properties, {
          popup,
          fieldVisibility: item.layer.fieldVisibility,
          locale,
        }),
      );

      if (rows.length === 0) {
        const empty = document.createElement("p");
        empty.className = "feature-inspector-empty";
        empty.textContent = t("noAttributes");
        bodyWrap.append(empty);
      } else {
        const table = document.createElement("table");
        table.className = "feature-prop-table";

        const thead = document.createElement("thead");
        thead.className = "sr-only";
        const headRow = document.createElement("tr");
        const fieldTh = document.createElement("th");
        fieldTh.scope = "col";
        fieldTh.textContent = t("fieldColumn");
        const valueTh = document.createElement("th");
        valueTh.scope = "col";
        valueTh.textContent = t("valueColumn");
        headRow.append(fieldTh, valueTh);
        thead.append(headRow);
        table.append(thead);

        const tbody = document.createElement("tbody");
        for (const row of rows) {
          const tr = document.createElement("tr");
          const th = document.createElement("th");
          th.scope = "row";
          th.className = "feature-prop-key";
          th.textContent = row.label;

          const td = document.createElement("td");
          td.className = "feature-prop-val";
          appendFormattedCell(td, formatFeatureCellValue(row, locale), row.label);

          tr.append(th, td);
          tbody.append(tr);
        }
        table.append(tbody);
        bodyWrap.append(table);
      }
    }

    root.append(bodyWrap);

    if (
      options.lngLat &&
      Number.isFinite(options.lngLat.lat) &&
      Number.isFinite(options.lngLat.lng)
    ) {
      const footer = document.createElement("div");
      footer.className = "feature-inspector-footer";
      const coordLabel = document.createElement("span");
      coordLabel.className = "feature-coord-label";
      coordLabel.textContent = t("coordinates");
      const coordVal = document.createElement("code");
      coordVal.className = "feature-coord-value";
      coordVal.dir = "ltr";
      coordVal.textContent = `${options.lngLat.lat.toFixed(5)}, ${options.lngLat.lng.toFixed(5)}`;
      footer.append(coordLabel, coordVal);
      root.append(footer);
    }

    if ((options.canShareContext || options.canSendMessage) && options.onShareFeature) {
      const actionBar = document.createElement("div");
      actionBar.className = "feature-inspector-actions";

      if (options.canShareContext) {
        const shareBtn = document.createElement("button");
        shareBtn.type = "button";
        shareBtn.className = "feature-action-btn";
        shareBtn.dataset.featureAction = "share-context";
        shareBtn.append(
          createElement(Share2, { width: 12, height: 12, "aria-hidden": "true" }),
          document.createTextNode(t("shareWithAi")),
        );
        shareBtn.addEventListener("click", () => {
          shareBtn.disabled = true;
          void new Promise<boolean | void>((resolve) =>
            resolve(options.onShareFeature?.(item, titleText, "context")),
          )
            .then((ok) => {
              if (ok !== false) {
                shareBtn.replaceChildren(
                  createElement(Check, { width: 12, height: 12, "aria-hidden": "true" }),
                  document.createTextNode(t("sharedWithAi")),
                );
                shareBtn.classList.add("feature-action-btn-done");
                options.onAnnounce?.(
                  t("announcedShared", { layer: item.layer.name, title: titleText }),
                );
              }
            })
            .catch(() => {})
            .finally(() => {
              shareBtn.disabled = false;
            });
        });
        actionBar.append(shareBtn);
      }

      if (options.canSendMessage) {
        const askBtn = document.createElement("button");
        askBtn.type = "button";
        askBtn.className = "feature-action-btn feature-action-btn-primary";
        askBtn.dataset.featureAction = "ask-ai";
        askBtn.append(
          createElement(MessageSquare, { width: 12, height: 12, "aria-hidden": "true" }),
          document.createTextNode(t("askAi")),
        );
        askBtn.addEventListener("click", () => {
          askBtn.disabled = true;
          void new Promise<boolean | void>((resolve) =>
            resolve(options.onShareFeature?.(item, titleText, "message")),
          )
            .then((ok) => {
              if (ok !== false) {
                options.onAnnounce?.(
                  t("announcedAsked", { layer: item.layer.name, title: titleText }),
                );
              }
            })
            .catch(() => {})
            .finally(() => {
              askBtn.disabled = false;
            });
        });
        actionBar.append(askBtn);
      }

      root.append(actionBar);
    }

    if (announce) {
      options.onAnnounce?.(
        t("announced", {
          current: activeIndex + 1,
          total: items.length,
          layer: item.layer.name,
          title: titleText,
        }),
      );
    }
  };

  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      options.onClose?.();
      return;
    }
    if (items.length > 1 && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      const navTarget = event.key === "ArrowRight" ? "next" : "prev";
      const delta = navTarget === "next" ? 1 : -1;
      activeIndex = (activeIndex + delta + items.length) % items.length;
      renderActive(true);
      root.querySelector<HTMLButtonElement>(`button[data-feature-nav="${navTarget}"]`)?.focus();
    }
  });

  renderActive(true);
  return root;
}
