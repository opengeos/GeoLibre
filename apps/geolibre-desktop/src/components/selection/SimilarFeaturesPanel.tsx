import {
  canFindSimilarFeatures,
  defaultSimilarityFields,
  findSimilarFeatures,
  forgetSimilarFeatures,
  listSimilarityFields,
  useAppStore,
  useLayer,
  type GeoLibreLayer,
  type SimilarFeatureMatch,
  type SimilarFeaturesLayerLike,
  type SimilarFeaturesReference,
  type SimilarFeaturesResult,
  type SimilarFieldScore,
  type SimilarityFieldKind,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { Button, Label, Select } from "@geolibre/ui";
import { ChevronDown, ChevronRight, Hash, MousePointerClick, Type } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactElement, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { activateLayerPreservingSelection } from "../../lib/selection-actions";
import {
  followsMapView,
  formatSimilarValue,
  isNarrowedOnMap,
  isPartlyLoaded,
  similarFeatureExtent,
  similarFeatureName,
  similarFieldLabel,
  similarValue,
  similarityShare,
  splitSimilarityReasons,
} from "../../lib/similar-features-view";
import { SelectionFloatingPanel } from "./selection-dialog-shared";

/** The choices for how many matches to list. */
const RESULT_COUNTS = [5, 10, 25, 50];

/** A stable empty selection, so a closed panel never re-renders on a click. */
const NO_IDS: string[] = [];

/** Catalog key and icon for each way a field is compared. */
const KIND_HINT = {
  number: { key: "similarFeatures.kindNumber", Icon: Hash },
  category: { key: "similarFeatures.kindCategory", Icon: Type },
} as const satisfies Record<SimilarityFieldKind, unknown>;

/**
 * Find similar features: pick one feature, and the panel lists the features
 * of its layer most like it by the fields ticked, each with the fields that
 * make it similar, and selects them so the map highlights them.
 *
 * A floating, non-modal panel like the two Select panels, so the map and the
 * attribute table stay usable: click a match to see it on the map, select
 * another feature, and search again from that one.
 *
 * The scoring is `findSimilarFeatures` in `@geolibre/core`; this is its
 * controls and its list.
 */
export function SimilarFeaturesPanel({
  mapControllerRef,
}: {
  mapControllerRef: RefObject<MapEngine | null>;
}): ReactElement | null {
  const { t, i18n } = useTranslation();
  const open = useAppStore((s) => s.ui.similarFeaturesOpen);
  const reference = useAppStore((s) => s.ui.similarFeaturesReference);
  const setOpen = useAppStore((s) => s.setSimilarFeaturesOpen);
  // The layer and the selection are only read while the panel is open (it
  // stays mounted closed).
  const layer = useLayer(open ? reference?.layerId : null);
  const selectedLayerId = useAppStore((s) => s.selectedLayerId);
  const selectedIds = useAppStore((s) =>
    s.ui.similarFeaturesOpen ? s.selectedFeatureIds : NO_IDS,
  );

  const layerId = layer?.id ?? null;
  const geojson = layer?.geojson;
  const geoarrow = layer?.geoarrow;
  const datasetId = layer?.datasetId;
  const metadata = layer?.metadata;
  const fieldVisibility = layer?.fieldVisibility;
  // A layer that swaps its features as the map moves is not searched.
  const viewBound = useMemo(() => followsMapView({ metadata }), [metadata]);
  // Only what a search reads, so restyling the layer does not run one again.
  const source = useMemo<SimilarFeaturesLayerLike | null>(
    () =>
      layerId === null || viewBound
        ? null
        : { geojson, geoarrow, datasetId, metadata, fieldVisibility },
    [layerId, viewBound, geojson, geoarrow, datasetId, metadata, fieldVisibility],
  );
  const fields = useMemo(() => listSimilarityFields(source), [source]);

  // The fields ticked, kept per layer: another feature of the same layer is
  // compared by the same fields, another layer starts from its own defaults.
  const [choice, setChoice] = useState<{ layerId: string; fields: string[] } | null>(null);
  // The user's own ticks for this layer, or null while the defaults stand.
  const ticks = choice && choice.layerId === layerId ? choice : null;
  const chosen = useMemo(() => {
    const picked = new Set(ticks ? ticks.fields : defaultSimilarityFields(fields));
    return fields.filter((field) => picked.has(field.name)).map((field) => field.name);
  }, [ticks, fields]);
  const [limit, setLimit] = useState(10);

  const featureId = reference?.featureId ?? null;
  // The match whose details are open, by its place in the layer. It belongs to
  // one search: the store holds a new object for each pick, so every pick, an
  // earlier feature picked again included, starts with every match closed.
  const [opened, setOpened] = useState<{
    search: SimilarFeaturesReference | null;
    index: number;
  } | null>(null);
  const expanded = opened?.search === reference ? opened.index : null;
  const result = useMemo(
    () =>
      source && featureId !== null ? findSimilarFeatures(source, featureId, chosen, limit) : null,
    [source, featureId, chosen, limit],
  );
  const resultIds = useMemo(
    () => (result ? [result.reference.id, ...result.matches.map((match) => match.id)] : NO_IDS),
    [result],
  );

  // Selecting the picked feature and its matches is what highlights them, on
  // every map engine. It follows what the user asked for: a feature picked
  // (the store holds a new object for each pick, the same feature again
  // included), a field ticked, a count chosen. It does not follow the layer's
  // data. An edit re-ranks the list, and can change the fields on offer, but
  // must not take the selection away from the row being edited. A closed
  // panel has no picked feature, so no result to select.
  const selectedFor = useRef<{ reference: unknown; ticks: unknown; limit: number } | null>(null);
  useEffect(() => {
    if (!result || layerId === null) return;
    const last = selectedFor.current;
    if (last && last.reference === reference && last.ticks === ticks && last.limit === limit) {
      return;
    }
    selectedFor.current = { reference, ticks, limit };
    selectOnMap(layerId, resultIds);
  }, [result, resultIds, layerId, reference, ticks, limit]);

  // What a search works out about a layer's features is kept with them, and
  // an undo step keeps an edited layer's old features. Let go of it when the
  // search moves on to other features, and when the panel closes.
  useEffect(() => {
    if (!open) return undefined;
    const searched = { geojson, geoarrow, datasetId };
    return () => forgetSimilarFeatures(searched);
  }, [open, geojson, geoarrow, datasetId]);

  const locale = i18n.language || undefined;
  const { percent, whole } = useMemo(
    () => ({
      percent: new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }),
      whole: new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }),
    }),
    [locale],
  );

  if (!open) return null;

  const shownOnMap =
    result !== null &&
    selectedLayerId === layerId &&
    selectedIds.length === resultIds.length &&
    resultIds.every((id) => selectedIds.includes(id));
  // One selected feature that is not the picked one can take its place.
  const soleSelectedId = selectedIds.length === 1 ? selectedIds[0] : null;
  const candidate =
    selectedLayerId !== null &&
    soleSelectedId !== null &&
    !(selectedLayerId === reference?.layerId && soleSelectedId === reference.featureId)
      ? { layerId: selectedLayerId, featureId: soleSelectedId }
      : null;

  const nameOf = (properties: Record<string, unknown>, id: string): string =>
    (layer ? similarFeatureName(layer, properties) : null) ??
    t("similarFeatures.featureFallback", { id });

  const toggleField = (name: string) => {
    if (layerId === null) return;
    const next = chosen.includes(name) ? chosen.filter((n) => n !== name) : [...chosen, name];
    setChoice({ layerId, fields: next });
  };

  const searchFrom = (next: SimilarFeaturesReference) => setOpen(true, next);

  const toggleMatch = (match: SimilarFeatureMatch) => {
    if (expanded === match.index) {
      setOpened(null);
      return;
    }
    setOpened({ search: reference, index: match.index });
    const extent = source ? similarFeatureExtent(source, match.index) : null;
    if (extent) mapControllerRef.current?.fitBounds(extent);
  };

  let body: ReactElement;
  if (!reference || !layer) {
    body = <p className="text-sm text-muted-foreground">{t("similarFeatures.pickHint")}</p>;
  } else if (!source || !canFindSimilarFeatures(source)) {
    body = (
      <p className="text-sm text-muted-foreground">
        {viewBound ? t("similarFeatures.viewportLoading") : t("similarFeatures.noFeaturesHeld")}
      </p>
    );
  } else if (!result) {
    body = <p className="text-sm text-muted-foreground">{t("similarFeatures.referenceGone")}</p>;
  } else if (fields.length === 0) {
    body = <p className="text-sm text-muted-foreground">{t("similarFeatures.noFields")}</p>;
  } else {
    const skipped = new Set(result.skipped);
    body = (
      <>
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span id="similar-fields-heading" className="text-sm font-medium">
              {t("similarFeatures.compareBy")}
            </span>
            <span className="flex gap-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => setChoice(null)}
              >
                {t("similarFeatures.useNumberFields")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => setChoice({ layerId: layer.id, fields: [] })}
              >
                {t("similarFeatures.useNoFields")}
              </Button>
            </span>
          </div>
          <div
            role="group"
            aria-labelledby="similar-fields-heading"
            className="max-h-40 overflow-y-auto rounded-md border py-1"
          >
            {fields.map((field, index) => {
              const hint = KIND_HINT[field.kind];
              const value = formatSimilarValue(
                layer,
                field.name,
                similarValue(result.reference.properties, field.name),
                locale,
              );
              // A ticked field the picked feature has nothing to compare on
              // (a list, say, where the others hold text) is left out of the
              // search, and says so here.
              const shown =
                value === "" || skipped.has(field.name) ? t("similarFeatures.noValue") : value;
              const label = similarFieldLabel(layer, field.name);
              // The ids are the row's position: a field name can hold spaces.
              const id = `similar-field-${index}`;
              return (
                <label
                  key={field.name}
                  htmlFor={id}
                  className="flex cursor-pointer items-center gap-2 px-2 py-1 text-xs hover:bg-accent"
                >
                  {/* Named by the field alone, so a screen reader's list of
                      boxes reads as the field names; how the field is compared
                      and the picked feature's value follow as its description. */}
                  <input
                    id={id}
                    type="checkbox"
                    className="h-3.5 w-3.5 shrink-0 accent-primary"
                    aria-labelledby={`${id}-name`}
                    aria-describedby={`${id}-kind ${id}-value`}
                    checked={chosen.includes(field.name)}
                    onChange={() => toggleField(field.name)}
                  />
                  <span
                    id={`${id}-kind`}
                    title={t(hint.key)}
                    className="shrink-0 text-muted-foreground"
                  >
                    <hint.Icon className="h-3 w-3" aria-hidden="true" />
                    <span className="sr-only">{t(hint.key)}</span>
                  </span>
                  <span id={`${id}-name`} className="min-w-0 flex-1 truncate" title={label}>
                    {label}
                  </span>
                  <span
                    id={`${id}-value`}
                    className="max-w-[45%] shrink-0 truncate text-end tabular-nums text-muted-foreground"
                    title={shown}
                  >
                    {shown}
                  </span>
                </label>
              );
            })}
          </div>
        </div>
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor="similar-limit">{t("similarFeatures.resultsToShow")}</Label>
          <Select
            id="similar-limit"
            compact
            className="w-20"
            value={String(limit)}
            onChange={(event) => setLimit(Number(event.target.value))}
          >
            {RESULT_COUNTS.map((count) => (
              <option key={count} value={count}>
                {whole.format(count)}
              </option>
            ))}
          </Select>
        </div>
        <SimilarMatches
          layer={layer}
          result={result}
          ticked={chosen.length}
          expanded={expanded}
          locale={locale}
          percent={percent}
          whole={whole}
          nameOf={nameOf}
          onToggle={toggleMatch}
          onSearchFrom={(match) => searchFrom({ layerId: layer.id, featureId: match.id })}
        />
        {result.matches.length > 0 &&
          (shownOnMap ? (
            <p className="text-xs text-muted-foreground" role="status">
              {/* The map engines draw a selection from a layer's GeoJSON, which a
                  layer held only as a packed batch does not have. */}
              {t(
                layer.geojson ? "similarFeatures.selectedNote" : "similarFeatures.selectedNotDrawn",
              )}
            </p>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => selectOnMap(layer.id, resultIds)}
            >
              {t("similarFeatures.selectOnMap")}
            </Button>
          ))}
        {isPartlyLoaded(layer) && (
          <p className="text-xs text-muted-foreground">{t("similarFeatures.partialLayer")}</p>
        )}
        {isNarrowedOnMap(layer) && (
          <p className="text-xs text-muted-foreground">{t("similarFeatures.filteredLayer")}</p>
        )}
      </>
    );
  }

  return (
    <SelectionFloatingPanel
      open={open}
      title={t("similarFeatures.title")}
      onClose={() => setOpen(false)}
      defaultPositionClass="start-6 top-6"
    >
      <div className="space-y-3" data-testid="similar-features-panel">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="text-xs text-muted-foreground">{t("similarFeatures.picked")}</div>
            {reference && layer ? (
              <>
                <div className="truncate text-sm font-medium" data-testid="similar-reference">
                  {result
                    ? nameOf(result.reference.properties, result.reference.id)
                    : t("similarFeatures.featureFallback", { id: reference.featureId })}
                </div>
                <div className="truncate text-xs text-muted-foreground">{layer.name}</div>
              </>
            ) : (
              <div className="text-sm text-muted-foreground">{t("similarFeatures.nonePicked")}</div>
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0"
            disabled={!candidate}
            onClick={() => candidate && searchFrom(candidate)}
          >
            <MousePointerClick className="me-2 h-3.5 w-3.5" />
            {t("similarFeatures.useSelected")}
          </Button>
        </div>
        {body}
      </div>
    </SelectionFloatingPanel>
  );
}

/**
 * Make a search's features the selection: the picked feature first, as the
 * anchor, then its matches. The layer is made active first, because doing so
 * clears the selection.
 */
function selectOnMap(layerId: string, ids: string[]): void {
  activateLayerPreservingSelection(layerId);
  useAppStore.getState().selectFeatures(ids, ids[0] ?? null);
}

/** The list of matches, or the reason there is none. */
function SimilarMatches({
  layer,
  result,
  ticked,
  expanded,
  locale,
  percent,
  whole,
  nameOf,
  onToggle,
  onSearchFrom,
}: {
  layer: GeoLibreLayer;
  result: SimilarFeaturesResult;
  /** How many fields are ticked, compared or not. */
  ticked: number;
  /** The layer position of the match whose details are open. */
  expanded: number | null;
  locale: string | undefined;
  percent: Intl.NumberFormat;
  whole: Intl.NumberFormat;
  nameOf: (properties: Record<string, unknown>, id: string) => string;
  onToggle: (match: SimilarFeatureMatch) => void;
  onSearchFrom: (match: SimilarFeatureMatch) => void;
}): ReactElement {
  const { t } = useTranslation();
  if (ticked === 0) {
    return <p className="text-sm text-muted-foreground">{t("similarFeatures.tickAField")}</p>;
  }
  // A field on offer holds more than one value, so once the picked feature
  // has a value for one, some other feature has one to compare it with.
  if (result.fields.length === 0) {
    return <p className="text-sm text-muted-foreground">{t("similarFeatures.noPickedValues")}</p>;
  }

  const valueOf = (field: string, properties: Record<string, unknown>) =>
    formatSimilarValue(layer, field, similarValue(properties, field), locale);
  const reason = (score: SimilarFieldScore, match: SimilarFeatureMatch, position: number) => (
    <span key={score.field}>
      {position > 0 && <span aria-hidden="true"> · </span>}
      {similarFieldLabel(layer, score.field)}{" "}
      <span className="tabular-nums text-foreground">{valueOf(score.field, match.properties)}</span>
    </span>
  );

  return (
    <div className="space-y-1.5">
      <div className="text-sm font-medium" id="similar-matches-heading">
        {t("similarFeatures.mostSimilar")}
      </div>
      <ol className="space-y-1" aria-labelledby="similar-matches-heading">
        {result.matches.map((match, position) => {
          const open = expanded === match.index;
          const { closest, furthest } = splitSimilarityReasons(match.fields);
          const scores = new Map(match.fields.map((score) => [score.field, score]));
          return (
            <li key={match.index} className="rounded-md border" data-testid="similar-match">
              <button
                type="button"
                id={`similar-match-${position}`}
                aria-expanded={open}
                aria-controls={`similar-match-${position}-details`}
                onClick={() => onToggle(match)}
                className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-start hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="mt-0.5 shrink-0 text-muted-foreground">
                  {open ? (
                    <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 rtl:rotate-180" aria-hidden="true" />
                  )}
                </span>
                <span className="w-5 shrink-0 text-xs leading-5 tabular-nums text-muted-foreground">
                  {whole.format(position + 1)}
                </span>
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span
                    className="block truncate text-sm font-medium"
                    data-testid="similar-match-name"
                  >
                    {nameOf(match.properties, match.id)}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {t("similarFeatures.closestOn")}{" "}
                    {closest.map((score, index) => reason(score, match, index))}
                  </span>
                  {furthest && (
                    <span className="block text-xs text-muted-foreground">
                      {t("similarFeatures.furthestOn")} {reason(furthest, match, 0)}
                    </span>
                  )}
                  {match.fields.length < result.fields.length && (
                    <span className="block text-xs text-muted-foreground">
                      {/* The plural follows the fields compared by: "1 of 21 fields". */}
                      {t("similarFeatures.comparedOn", {
                        count: result.fields.length,
                        compared: match.fields.length,
                      })}
                    </span>
                  )}
                </span>
                <span
                  className="shrink-0 text-sm font-semibold tabular-nums"
                  data-testid="similar-match-share"
                >
                  {percent.format(similarityShare(match.similarity))}
                </span>
              </button>
              {open && (
                <div
                  id={`similar-match-${position}-details`}
                  className="space-y-2 border-t px-2 py-2"
                >
                  <table className="w-full table-fixed text-xs">
                    <thead>
                      <tr className="text-muted-foreground">
                        <th className="py-0.5 pe-2 text-start font-normal">
                          {t("similarFeatures.columnField")}
                        </th>
                        <th className="py-0.5 pe-2 text-end font-normal">
                          {t("similarFeatures.columnThis")}
                        </th>
                        <th className="py-0.5 pe-2 text-end font-normal">
                          {t("similarFeatures.columnPicked")}
                        </th>
                        <th className="w-12 py-0.5 text-end font-normal">
                          {t("similarFeatures.columnMatch")}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {result.fields.map((field) => {
                        const score = scores.get(field.name);
                        // A match not scored on a field holds nothing to compare there.
                        const mine = score
                          ? valueOf(field.name, match.properties)
                          : t("similarFeatures.noValue");
                        const theirs = valueOf(field.name, result.reference.properties);
                        const label = similarFieldLabel(layer, field.name);
                        return (
                          <tr key={field.name} className="border-t">
                            <th
                              scope="row"
                              className="truncate py-0.5 pe-2 text-start font-normal"
                              title={label}
                            >
                              {label}
                            </th>
                            <td className="truncate py-0.5 pe-2 text-end tabular-nums" title={mine}>
                              {mine}
                            </td>
                            <td
                              className="truncate py-0.5 pe-2 text-end tabular-nums text-muted-foreground"
                              title={theirs}
                            >
                              {theirs}
                            </td>
                            <td className="py-0.5 text-end tabular-nums">
                              {score ? percent.format(similarityShare(score.similarity)) : "–"}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onSearchFrom(match)}
                  >
                    {t("similarFeatures.searchFromThis")}
                  </Button>
                </div>
              )}
            </li>
          );
        })}
      </ol>
      <p className="text-xs text-muted-foreground">
        {t("similarFeatures.comparedWith", { count: result.candidates })}
      </p>
    </div>
  );
}
