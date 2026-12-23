import {
  canRankLayerFeatures,
  getLayerFeatureCount,
  POPUP_IMAGE_HEIGHT_RANGE,
  POPUP_MAX_WIDTH_RANGE,
  popupFieldLabel,
  popupRankOrder,
  useAppStore,
  validateMapExpression,
  visiblePopupFields,
  type GeoLibreLayer,
  type LayerPopupConfig,
  type PopupDateFormat,
  type PopupFieldConfig,
  type PopupFieldKind,
  type PopupRankOrder,
} from "@geolibre/core";
import { Button, Input, Label, Select } from "@geolibre/ui";
import type { Feature } from "geojson";
import { ChevronDown, ChevronUp, GripVertical, Plus, SquareFunction, Trash2 } from "lucide-react";
import { useMemo, useState, type DragEvent as ReactDragEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  getAttributePropertyNames,
  getExpressionPreviewFeatures,
  standardExpressionVariables,
} from "../../lib/expression-inputs";
import { ExpressionBuilderDialog } from "../expressions/ExpressionBuilderDialog";

interface PopupSectionProps {
  layer: GeoLibreLayer;
}

const KINDS: PopupFieldKind[] = ["auto", "text", "number", "date", "link", "image"];
const DATE_FORMATS: PopupDateFormat[] = ["date", "datetime", "time", "iso", "year"];
const RANK_ORDERS: PopupRankOrder[] = ["highest", "lowest"];

/** The kinds whose rendered value `formatPopupValue` wraps in prefix/suffix. */
const AFFIX_KINDS = new Set<PopupFieldKind>(["text", "number", "date"]);

/**
 * The `format` keys each kind actually reads, so switching a field's kind can
 * drop the ones that no longer mean anything. `formatPopupValue` ignores a
 * stale `decimals` on a text field, but it would still be written into the
 * saved project and the layer-library entry, where the next person to open the
 * JSON has to work out that it does nothing.
 */
const FORMAT_KEYS_BY_KIND: Record<PopupFieldKind, readonly string[]> = {
  auto: [],
  text: ["prefix", "suffix"],
  number: ["decimals", "thousands", "prefix", "suffix"],
  date: ["dateFormat", "prefix", "suffix"],
  link: ["linkLabel"],
  image: [],
};

/** Keep only the format entries the given kind reads. */
function formatForKind(
  format: PopupFieldConfig["format"],
  kind: PopupFieldKind,
): PopupFieldConfig["format"] {
  if (!format) return undefined;
  const allowed = FORMAT_KEYS_BY_KIND[kind];
  const kept = Object.fromEntries(
    Object.entries(format).filter(([key, value]) => allowed.includes(key) && value !== undefined),
  );
  return Object.keys(kept).length ? (kept as PopupFieldConfig["format"]) : undefined;
}

/** Which expression slot the modal builder is editing, if any. */
type BuilderTarget = "title" | "body";

/** The builder's preview features while it is closed. */
const NO_FEATURES: Feature[] = [];

/**
 * Coerce the decimals input to what the formatter will actually honor: a whole
 * number of places in `Intl.NumberFormat`'s 0-20 range. Storing the raw entry
 * instead would let the control show `2.5` (or `-1`) while the popup rendered
 * 2 (or 0) places, so the setting and the rendering would disagree.
 */
function decimalsFromInput(raw: string): number | undefined {
  const parsed = Number(raw.trim());
  if (raw.trim() === "" || !Number.isFinite(parsed)) return undefined;
  return Math.max(0, Math.min(20, Math.round(parsed)));
}

/**
 * Coerce a pixel-size entry to what the renderer will honor, for the same
 * reason as {@link decimalsFromInput}: `resolvePopupMaxWidth` /
 * `resolvePopupImageHeight` clamp and round, so storing the raw entry would
 * let the control read 2000 while the popup drew 1200. An empty or unusable
 * entry clears the setting back to the default.
 */
function pixelSizeFromInput(
  raw: string,
  range: { readonly min: number; readonly max: number },
): number | undefined {
  const parsed = Number(raw.trim());
  if (raw.trim() === "" || !Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.round(Math.max(range.min, Math.min(range.max, parsed)));
}

/**
 * A pixel-size entry that only clamps once the author is done typing.
 *
 * Both sizes have a floor well above one digit (a 288px minimum width), so
 * clamping on every keystroke the way the decimals control does would rewrite
 * "4" to "288" mid-entry and the next digit would land on the clamp rather
 * than on what was typed. The draft holds the raw text until blur or Enter.
 */
function PixelSizeInput({
  id,
  value,
  range,
  placeholder,
  onCommit,
}: {
  id: string;
  value: number | undefined;
  range: { readonly min: number; readonly max: number };
  placeholder: string;
  onCommit: (size: number | undefined) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const size = pixelSizeFromInput(draft, range);
    setDraft(null);
    if (size !== value) onCommit(size);
  };
  return (
    <Input
      id={id}
      type="number"
      min={range.min}
      max={range.max}
      step={10}
      placeholder={placeholder}
      value={draft ?? value ?? ""}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
    />
  );
}

/**
 * The Popup section of the layer style panel (issue #2113): design what a
 * viewer sees when they click or hover a feature — which fields appear, in
 * what order, under what labels and value formatting, with an optional title
 * field or expression, an optional sentence-style body expression, and a
 * hover tooltip built from a short subset of the same fields.
 *
 * The configuration is applied by `MapCanvas`'s Identify popup and hover
 * tooltip and persists with the project, so it travels to shared projects,
 * `layout=viewer` embeds and story-map chapters.
 *
 * A layer with nothing configured keeps the historical behavior (the layer
 * name over every property), which is why "Use every field" is the empty
 * state rather than a mode the author has to pick.
 */
export function PopupSection({ layer }: PopupSectionProps) {
  const { t } = useTranslation();
  const projectName = useAppStore((s) => s.projectName);
  const setLayerPopup = useAppStore((s) => s.setLayerPopup);

  const popup = layer.popup;
  const configs = useMemo(() => popup?.fields ?? [], [popup]);
  const [builderTarget, setBuilderTarget] = useState<BuilderTarget | null>(null);
  const [draggedField, setDraggedField] = useState<string | null>(null);

  // The layer's features are in the store (`geojson`) or, for a large import,
  // held out of it as a GeoArrow batch (`datasetId` / `geoarrow`). Everything
  // below reads them through whichever of the three the layer carries.
  const {
    metadata: layerMetadata,
    geojson: layerGeojson,
    datasetId: layerDatasetId,
    geoarrow: layerGeoarrow,
  } = layer;

  // The builder's preview features, read only while it is open: for a layer
  // held out of the store they are copied out of its batch, and the section is
  // on screen far more often than the builder is.
  const builderOpen = builderTarget !== null;
  const features = useMemo(
    () =>
      builderOpen
        ? getExpressionPreviewFeatures({
            geojson: layerGeojson,
            datasetId: layerDatasetId,
            geoarrow: layerGeoarrow,
          })
        : NO_FEATURES,
    [builderOpen, layerGeojson, layerDatasetId, layerGeoarrow],
  );

  // The fields an author may put in a popup: the layer's own attribute columns
  // minus anything fieldVisibility hides or excludes. Sampling the first
  // feature keeps the internal-column filter (`__geolibre_*`, the photo twin)
  // in one place — `visiblePopupFields` — rather than restated here.
  const fieldNames = useMemo(() => {
    const names = getAttributePropertyNames({
      metadata: layerMetadata,
      geojson: layerGeojson,
      datasetId: layerDatasetId,
      geoarrow: layerGeoarrow,
    });
    const asProperties = Object.fromEntries(names.map((name) => [name, null]));
    return visiblePopupFields(asProperties, layer.fieldVisibility);
  }, [layerMetadata, layerGeojson, layerDatasetId, layerGeoarrow, layer.fieldVisibility]);

  // Camera snapshot for the modal Expression Builder, retaken each time the
  // builder opens rather than via a mapView subscription, so a pan or zoom
  // between two openings is reflected in `zoom` and the `@map_*` values. See
  // the equivalent comment in SelectByExpressionDialog.
  const { zoom, variables, featureCount } = useMemo(() => {
    const { zoom: mapZoom, center } = useAppStore.getState().mapView;
    // The layer's own count, not the preview's: applying an expression writes
    // this number in place of `@feature_count`, and the builder notes when its
    // preview holds fewer features than this.
    const count = getLayerFeatureCount({
      geojson: layerGeojson,
      datasetId: layerDatasetId,
      geoarrow: layerGeoarrow,
    });
    return {
      zoom: mapZoom,
      featureCount: count,
      variables: standardExpressionVariables({
        projectName,
        layerName: layer.name,
        featureCount: count,
        zoom: mapZoom,
        centerLat: center[1],
      }),
    };
    // `builderOpen` is a dependency only so the snapshot is retaken on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [builderOpen, projectName, layer.name, layerGeojson, layerDatasetId, layerGeoarrow]);

  // Validated WITHOUT the `@` variable set, for the same reason as the
  // Attribute Form designer: the popup evaluates these at render time with no
  // variables, so a hand-typed `@token` must fail here rather than at runtime.
  const titleValidation = useMemo(
    () => (popup?.titleExpression ? validateMapExpression(popup.titleExpression) : null),
    [popup?.titleExpression],
  );
  const bodyValidation = useMemo(
    () => (popup?.bodyExpression ? validateMapExpression(popup.bodyExpression) : null),
    [popup?.bodyExpression],
  );

  const fieldsInUse = useMemo(() => new Set(configs.map((entry) => entry.field)), [configs]);
  const availableFields = useMemo(
    () => fieldNames.filter((name) => !fieldsInUse.has(name)),
    [fieldNames, fieldsInUse],
  );

  /**
   * Write a patch onto the layer's popup block, dropping the block entirely
   * when nothing is left — so turning every option back off restores the
   * default rendering instead of persisting an empty object.
   */
  const patchPopup = (patch: Partial<LayerPopupConfig>) => {
    const next: LayerPopupConfig = { ...popup, ...patch };
    for (const key of Object.keys(next) as (keyof LayerPopupConfig)[]) {
      const value = next[key];
      if (value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) {
        delete next[key];
      }
    }
    setLayerPopup(layer.id, Object.keys(next).length > 0 ? next : undefined);
  };

  const patchField = (field: string, patch: Partial<PopupFieldConfig>) => {
    patchPopup({
      fields: configs.map((entry) => {
        if (entry.field !== field) return entry;
        const merged: PopupFieldConfig = { ...entry, ...patch };
        // A kind change drops the format entries the new kind does not read,
        // so switching number -> text does not leave `decimals` behind in the
        // saved project as debris that renders nothing.
        const format =
          patch.kind !== undefined
            ? formatForKind(merged.format, merged.kind ?? "auto")
            : merged.format;
        // Drop the format block once it holds nothing, so a config that was
        // fiddled with and reset does not persist an empty object.
        if (format && Object.values(format).some((value) => value !== undefined)) {
          merged.format = format;
        } else {
          delete merged.format;
        }
        // Only a number field ranks, so a kind change away from it drops the
        // rank the way it drops the number format. So does an order this
        // version does not know (a hand-edited project): the control shows it
        // as "No rank", and saving anything else would keep a key that reads
        // as set and does nothing.
        if (!popupRankOrder(merged)) delete merged.rank;
        return merged;
      }),
    });
  };

  const patchFormat = (config: PopupFieldConfig, patch: Partial<PopupFieldConfig["format"]>) => {
    const format = { ...config.format, ...patch };
    for (const key of Object.keys(format) as (keyof typeof format)[]) {
      if (format[key] === undefined || format[key] === "") delete format[key];
    }
    patchField(config.field, {
      format: Object.keys(format).length ? format : undefined,
    });
  };

  const addField = (field: string) => {
    if (!field || fieldsInUse.has(field)) return;
    patchPopup({ fields: [...configs, { field }] });
  };

  const removeField = (field: string) => {
    patchPopup({ fields: configs.filter((entry) => entry.field !== field) });
  };

  /** Move a field to a new index, clamped to the list. */
  const moveField = (field: string, to: number) => {
    const from = configs.findIndex((entry) => entry.field === field);
    const target = Math.max(0, Math.min(configs.length - 1, to));
    if (from < 0 || from === target) return;
    const next = [...configs];
    const [moved] = next.splice(from, 1);
    next.splice(target, 0, moved);
    patchPopup({ fields: next });
  };

  const handleDrop = (event: ReactDragEvent<HTMLDivElement>, field: string) => {
    event.preventDefault();
    if (!draggedField || draggedField === field) return;
    const from = configs.findIndex((entry) => entry.field === draggedField);
    const target = configs.findIndex((entry) => entry.field === field);
    // `moveField` splices the dragged entry out before inserting, so every
    // index after it shifts down by one. Dragging forward therefore has to aim
    // one short of the target to land before it — without that correction a
    // forward drag drops *after* the target while a backward drag drops
    // *before* it, and the same gesture means two different things.
    moveField(draggedField, from < target ? target - 1 : target);
    setDraggedField(null);
  };

  const titleSource = popup?.titleExpression ?? "";

  return (
    <div className="space-y-3" data-testid="popup-section">
      <p className="text-sm font-semibold">{t("style.popup.heading")}</p>

      <label className="flex items-center gap-2 text-xs">
        <input
          type="checkbox"
          checked={popup?.click !== false}
          onChange={(event) => patchPopup({ click: event.target.checked ? undefined : false })}
        />
        <span>{t("style.popup.showOnClick")}</span>
      </label>
      <label className="flex items-center gap-2 text-xs">
        <input
          type="checkbox"
          data-testid="popup-hover-toggle"
          checked={popup?.hover === true}
          onChange={(event) => patchPopup({ hover: event.target.checked ? true : undefined })}
        />
        <span>{t("style.popup.showOnHover")}</span>
      </label>
      {popup?.hover === true && (
        <p className="text-xs text-muted-foreground">{t("style.popup.hoverHint")}</p>
      )}

      <div className="space-y-1">
        <Label htmlFor={`popup-title-field-${layer.id}`}>{t("style.popup.titleField")}</Label>
        <Select
          id={`popup-title-field-${layer.id}`}
          value={popup?.titleField ?? ""}
          onChange={(event) => patchPopup({ titleField: event.target.value || undefined })}
        >
          <option value="">{t("style.popup.titleFieldDefault")}</option>
          {fieldNames.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </Select>
      </div>

      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor={`popup-title-expr-${layer.id}`}>{t("style.popup.titleExpression")}</Label>
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 shrink-0"
            title={t("style.popup.openBuilder")}
            aria-label={t("style.popup.openBuilder")}
            onClick={() => setBuilderTarget("title")}
          >
            <SquareFunction className="h-3.5 w-3.5" />
          </Button>
        </div>
        <Input
          id={`popup-title-expr-${layer.id}`}
          className="font-mono text-xs"
          value={titleSource}
          placeholder={t("style.popup.titleExpressionPlaceholder")}
          onChange={(event) => patchPopup({ titleExpression: event.target.value || undefined })}
        />
        {titleValidation && !titleValidation.ok && (
          <p className="text-xs text-destructive">
            {titleValidation.errors[0] ?? t("style.popup.invalidExpression")}
          </p>
        )}
      </div>

      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor={`popup-body-expr-${layer.id}`}>{t("style.popup.bodyExpression")}</Label>
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 shrink-0"
            title={t("style.popup.openBuilder")}
            aria-label={t("style.popup.openBuilder")}
            onClick={() => setBuilderTarget("body")}
          >
            <SquareFunction className="h-3.5 w-3.5" />
          </Button>
        </div>
        <Input
          id={`popup-body-expr-${layer.id}`}
          className="font-mono text-xs"
          value={popup?.bodyExpression ?? ""}
          placeholder={t("style.popup.bodyExpressionPlaceholder")}
          onChange={(event) => patchPopup({ bodyExpression: event.target.value || undefined })}
        />
        <p className="text-xs text-muted-foreground">{t("style.popup.bodyExpressionHint")}</p>
        {bodyValidation && !bodyValidation.ok && (
          <p className="text-xs text-destructive">
            {bodyValidation.errors[0] ?? t("style.popup.invalidExpression")}
          </p>
        )}
      </div>

      {/* A body expression replaces the whole popup body, the id row with it,
          so the checkbox would silently do nothing while one is set. */}
      <label className="flex items-center gap-2 text-xs">
        <input
          type="checkbox"
          checked={popup?.showFeatureId !== false}
          disabled={Boolean(popup?.bodyExpression)}
          aria-describedby={popup?.bodyExpression ? `popup-body-replaces-${layer.id}` : undefined}
          onChange={(event) =>
            patchPopup({
              showFeatureId: event.target.checked ? undefined : false,
            })
          }
        />
        <span className={popup?.bodyExpression ? "text-muted-foreground" : undefined}>
          {t("style.popup.showFeatureId")}
        </span>
      </label>
      {popup?.bodyExpression ? (
        <p id={`popup-body-replaces-${layer.id}`} className="text-xs text-muted-foreground">
          {t("style.popup.bodyReplacesRows")}
        </p>
      ) : null}

      {/* Size. Both are plain caps on the rendered popup, so an empty entry is
          the default rather than a mode: clearing either restores it. */}
      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <Label htmlFor={`popup-max-width-${layer.id}`}>{t("style.popup.maxWidth")}</Label>
          <PixelSizeInput
            id={`popup-max-width-${layer.id}`}
            value={popup?.maxWidth}
            range={POPUP_MAX_WIDTH_RANGE}
            placeholder={t("style.popup.maxWidthPlaceholder")}
            onCommit={(maxWidth) => patchPopup({ maxWidth })}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`popup-image-height-${layer.id}`}>{t("style.popup.imageHeight")}</Label>
          <PixelSizeInput
            id={`popup-image-height-${layer.id}`}
            value={popup?.imageHeight}
            range={POPUP_IMAGE_HEIGHT_RANGE}
            placeholder={t("style.popup.imageHeightPlaceholder")}
            onCommit={(imageHeight) => patchPopup({ imageHeight })}
          />
        </div>
      </div>
      <p className="text-xs text-muted-foreground">{t("style.popup.sizeHint")}</p>

      <div className="space-y-2">
        <Label>{t("style.popup.fields")}</Label>
        {configs.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("style.popup.allFields")}</p>
        ) : (
          configs.map((config, index) => (
            // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- drag-and-drop reorder target; move up/down buttons provide keyboard reordering
            <div
              key={config.field}
              data-testid="popup-field-item"
              className="space-y-2 rounded-md border border-input p-2"
              onDragOver={(event) => {
                if (draggedField && draggedField !== config.field) event.preventDefault();
              }}
              onDrop={(event) => handleDrop(event, config.field)}
            >
              <div className="flex items-center gap-1">
                {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions -- pointer drag handle paired with adjacent keyboard move up/down buttons */}
                <span
                  draggable
                  title={t("style.popup.dragToReorder")}
                  aria-label={t("style.popup.dragNamedToReorder", {
                    name: config.field,
                  })}
                  className="cursor-grab rounded p-0.5 text-muted-foreground active:cursor-grabbing"
                  onDragStart={(event) => {
                    event.dataTransfer.effectAllowed = "move";
                    setDraggedField(config.field);
                  }}
                  onDragEnd={() => setDraggedField(null)}
                >
                  <GripVertical className="h-3.5 w-3.5" />
                </span>
                <span className="min-w-0 flex-1 truncate text-sm" title={config.field}>
                  {popupFieldLabel(config)}
                </span>
                {/* Keyboard-reachable equivalents of the drag handle: pointer
                    drag alone would leave the order unreachable without a
                    mouse. */}
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-6 w-6 shrink-0"
                  title={t("style.popup.moveUp")}
                  aria-label={t("style.popup.moveUp")}
                  disabled={index === 0}
                  onClick={() => moveField(config.field, index - 1)}
                >
                  <ChevronUp className="h-3.5 w-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-6 w-6 shrink-0"
                  title={t("style.popup.moveDown")}
                  aria-label={t("style.popup.moveDown")}
                  disabled={index === configs.length - 1}
                  onClick={() => moveField(config.field, index + 1)}
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-6 w-6 shrink-0"
                  title={t("style.popup.removeField")}
                  aria-label={t("style.popup.removeField")}
                  onClick={() => removeField(config.field)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <Label htmlFor={`popup-label-${layer.id}-${config.field}`}>
                    {t("style.popup.label")}
                  </Label>
                  <Input
                    id={`popup-label-${layer.id}-${config.field}`}
                    value={config.label ?? ""}
                    placeholder={config.field}
                    onChange={(event) =>
                      patchField(config.field, {
                        label: event.target.value || undefined,
                      })
                    }
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`popup-kind-${layer.id}-${config.field}`}>
                    {t("style.popup.kind")}
                  </Label>
                  <Select
                    id={`popup-kind-${layer.id}-${config.field}`}
                    value={config.kind ?? "auto"}
                    onChange={(event) =>
                      patchField(config.field, {
                        kind:
                          event.target.value === "auto"
                            ? undefined
                            : (event.target.value as PopupFieldKind),
                      })
                    }
                  >
                    {KINDS.map((kind) => (
                      <option key={kind} value={kind}>
                        {t(`style.popup.kinds.${kind}`)}
                      </option>
                    ))}
                  </Select>
                </div>
              </div>

              {config.kind === "number" && (
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label htmlFor={`popup-decimals-${layer.id}-${config.field}`}>
                      {t("style.popup.decimals")}
                    </Label>
                    <Input
                      id={`popup-decimals-${layer.id}-${config.field}`}
                      type="number"
                      min={0}
                      max={20}
                      value={config.format?.decimals ?? ""}
                      onChange={(event) =>
                        patchFormat(config, {
                          decimals: decimalsFromInput(event.target.value),
                        })
                      }
                    />
                  </div>
                  <label className="flex items-end gap-2 pb-2 text-xs">
                    <input
                      type="checkbox"
                      checked={config.format?.thousands === true}
                      onChange={(event) =>
                        patchFormat(config, {
                          thousands: event.target.checked ? true : undefined,
                        })
                      }
                    />
                    <span>{t("style.popup.thousands")}</span>
                  </label>
                </div>
              )}

              {/* A value is ranked among the layer's own features. This
                  section is only drawn for a layer that holds them, in the
                  store or out of it, and a layer that loads by viewport
                  holds only the ones in view, so the control never sits on a
                  layer it cannot rank. */}
              {config.kind === "number" && canRankLayerFeatures(layer) && (
                <div className="space-y-1">
                  <Label htmlFor={`popup-rank-${layer.id}-${config.field}`}>
                    {t("style.popup.rank")}
                  </Label>
                  <Select
                    id={`popup-rank-${layer.id}-${config.field}`}
                    value={popupRankOrder(config) ?? ""}
                    aria-describedby={
                      popupRankOrder(config) ? `popup-rank-hint-${layer.id}-${index}` : undefined
                    }
                    onChange={(event) =>
                      patchField(config.field, {
                        rank: (event.target.value || undefined) as PopupRankOrder | undefined,
                      })
                    }
                  >
                    <option value="">{t("style.popup.rankOrders.off")}</option>
                    {RANK_ORDERS.map((order) => (
                      <option key={order} value={order}>
                        {t(`style.popup.rankOrders.${order}`)}
                      </option>
                    ))}
                  </Select>
                  {popupRankOrder(config) ? (
                    <p
                      id={`popup-rank-hint-${layer.id}-${index}`}
                      className="text-xs text-muted-foreground"
                    >
                      {t("style.popup.rankHint")}
                    </p>
                  ) : null}
                </div>
              )}

              {config.kind === "date" && (
                <div className="space-y-1">
                  <Label htmlFor={`popup-dateformat-${layer.id}-${config.field}`}>
                    {t("style.popup.dateFormat")}
                  </Label>
                  <Select
                    id={`popup-dateformat-${layer.id}-${config.field}`}
                    value={config.format?.dateFormat ?? "date"}
                    onChange={(event) =>
                      patchFormat(config, {
                        dateFormat: event.target.value as PopupDateFormat,
                      })
                    }
                  >
                    {DATE_FORMATS.map((format) => (
                      <option key={format} value={format}>
                        {t(`style.popup.dateFormats.${format}`)}
                      </option>
                    ))}
                  </Select>
                </div>
              )}

              {config.kind === "link" && (
                <div className="space-y-1">
                  <Label htmlFor={`popup-linklabel-${layer.id}-${config.field}`}>
                    {t("style.popup.linkLabel")}
                  </Label>
                  <Input
                    id={`popup-linklabel-${layer.id}-${config.field}`}
                    value={config.format?.linkLabel ?? ""}
                    placeholder={t("style.popup.linkLabelPlaceholder")}
                    onChange={(event) =>
                      patchFormat(config, {
                        linkLabel: event.target.value || undefined,
                      })
                    }
                  />
                </div>
              )}

              {/* Only the typed text kinds. `formatPopupValue` returns an
                  "auto" value verbatim — the point of "auto" is the rendering
                  the popup always did, and a prefix on a sanitized KML block
                  or an inline thumbnail is meaningless — so offering the
                  inputs there would be offering a control that does nothing.
                  `link` and `image` draw their own element and skip the text
                  path entirely. */}
              {AFFIX_KINDS.has(config.kind ?? "auto") && (
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label htmlFor={`popup-prefix-${layer.id}-${config.field}`}>
                      {t("style.popup.prefix")}
                    </Label>
                    <Input
                      id={`popup-prefix-${layer.id}-${config.field}`}
                      value={config.format?.prefix ?? ""}
                      onChange={(event) =>
                        patchFormat(config, {
                          prefix: event.target.value || undefined,
                        })
                      }
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`popup-suffix-${layer.id}-${config.field}`}>
                      {t("style.popup.suffix")}
                    </Label>
                    <Input
                      id={`popup-suffix-${layer.id}-${config.field}`}
                      value={config.format?.suffix ?? ""}
                      onChange={(event) =>
                        patchFormat(config, {
                          suffix: event.target.value || undefined,
                        })
                      }
                    />
                  </div>
                </div>
              )}

              {/* An image row is dropped from the hover subset by
                  `resolvePopupRows` — a tip has no useful text form for a data
                  URL — so the checkbox would tick and do nothing here. */}
              <label className="flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={config.hover === true && config.kind !== "image"}
                  disabled={config.kind === "image"}
                  aria-describedby={
                    config.kind === "image"
                      ? `popup-hover-image-${layer.id}-${config.field}`
                      : undefined
                  }
                  onChange={(event) =>
                    patchField(config.field, {
                      hover: event.target.checked ? true : undefined,
                    })
                  }
                />
                <span className={config.kind === "image" ? "text-muted-foreground" : undefined}>
                  {t("style.popup.inHover")}
                </span>
              </label>
              {config.kind === "image" ? (
                <p
                  id={`popup-hover-image-${layer.id}-${config.field}`}
                  className="text-xs text-muted-foreground"
                >
                  {t("style.popup.imageNotInHover")}
                </p>
              ) : null}
            </div>
          ))
        )}

        <div className="flex items-center gap-2">
          <Select
            aria-label={t("style.popup.addField")}
            value=""
            disabled={availableFields.length === 0}
            onChange={(event) => addField(event.target.value)}
          >
            <option value="">
              {availableFields.length === 0
                ? t("style.popup.noFieldsLeft")
                : t("style.popup.addField")}
            </option>
            {availableFields.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </Select>
          {configs.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              className="shrink-0"
              onClick={() => patchPopup({ fields: undefined })}
            >
              {t("style.popup.resetFields")}
            </Button>
          )}
        </div>
        {configs.length === 0 && fieldNames.length > 0 && (
          <Button variant="outline" size="sm" onClick={() => addField(fieldNames[0])}>
            <Plus className="me-1 h-3.5 w-3.5" />
            {t("style.popup.chooseFields")}
          </Button>
        )}
      </div>

      {builderTarget && (
        <ExpressionBuilderDialog
          open
          onOpenChange={(next) => {
            if (!next) setBuilderTarget(null);
          }}
          targetLabel={t(
            builderTarget === "title"
              ? "style.popup.titleExpression"
              : "style.popup.bodyExpression",
          )}
          context="value"
          initialExpression={
            builderTarget === "title" ? titleSource : (popup?.bodyExpression ?? "")
          }
          features={features}
          featureTotal={featureCount}
          fieldNames={fieldNames}
          zoom={zoom}
          variables={variables}
          onApply={(expression) =>
            patchPopup(
              builderTarget === "title"
                ? { titleExpression: expression || undefined }
                : { bodyExpression: expression || undefined },
            )
          }
        />
      )}
    </div>
  );
}
