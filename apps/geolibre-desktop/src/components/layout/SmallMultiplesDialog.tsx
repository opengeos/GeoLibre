import {
  controlRendersLayer,
  hasLayerVectorData,
  hiddenLayerGroups,
  useAppStore,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Label,
  Select,
} from "@geolibre/ui";
import { useMemo, useState, type FormEvent, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useQuickFilterProfiles } from "../../hooks/useQuickFilterProfiles";
import { isVectorTileLayer } from "../../hooks/useVectorTileGeometryBackfill";
import { quickFilterTitle } from "../../lib/quick-filter-title";
import {
  hasDatesAndValues,
  MAX_SMALL_MULTIPLE_VALUES,
  shownSmallMultiples,
  smallMultiplesOf,
  suggestedSmallMultiples,
} from "../../lib/small-multiples";
import { supportsQuickFilters } from "../panels/style-panel/layer-capabilities";

interface SmallMultiplesFormProps {
  mapControllerRef: RefObject<MapEngine | null>;
  /** Bumped when the map (re)initializes; see {@link useQuickFilterProfiles}. */
  mapReadyGeneration: number;
  onDone: () => void;
}

interface SmallMultiplesDialogProps extends Omit<SmallMultiplesFormProps, "onDone"> {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Splits a layer into small maps, one per value of a field: the main map keeps
 * every feature, and each other map shows one category, year or month.
 */
export function SmallMultiplesDialog({ open, onOpenChange, ...form }: SmallMultiplesDialogProps) {
  const { t } = useTranslation();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("smallMultiples.title")}</DialogTitle>
          <DialogDescription>{t("smallMultiples.description")}</DialogDescription>
        </DialogHeader>
        {/* Mounted only while the dialog is open, so it starts from what the
            maps show now and profiles nothing while closed. */}
        <SmallMultiplesForm {...form} onDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function SmallMultiplesForm({
  mapControllerRef,
  mapReadyGeneration,
  onDone,
}: SmallMultiplesFormProps) {
  const { t, i18n } = useTranslation();
  const layers = useAppStore((s) => s.layers);
  const setSmallMultiples = useAppStore((s) => s.setSmallMultiples);
  const setLayerVisibility = useAppStore((s) => s.setLayerVisibility);
  const setLayerGroupVisibility = useAppStore((s) => s.setLayerGroupVisibility);

  const [shown] = useState(() => shownSmallMultiples(useAppStore.getState().secondaryMapViews));
  const [layerId, setLayerId] = useState(
    () => shown?.layerId ?? useAppStore.getState().selectedLayerId,
  );
  // Null until a field is picked: the one the layer is colored by is the default.
  const [pickedField, setPickedField] = useState<string | null>(shown?.field ?? null);
  // Only matters for a field that has dates: those are the default.
  const [byValue, setByValue] = useState(shown?.byValue ?? false);
  // Null until a box is changed: the suggestion follows the values as they load.
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(shown?.keys ?? null);

  // Layers with fields to read, except those a plugin's control creates on the
  // main map: the extra maps do not draw them.
  const offered = layers.filter(
    (layer) =>
      supportsQuickFilters(layer) &&
      (hasLayerVectorData(layer) || isVectorTileLayer(layer)) &&
      layer.metadata.tileType !== "raster" &&
      !controlRendersLayer(layer),
  );
  const layer = offered.find((candidate) => candidate.id === layerId) ?? offered[0];
  const wantedField =
    pickedField ??
    (layer?.style.vectorStyleMode === "categorized" ? layer.style.vectorStyleProperty : "");

  // The hook profiles the fields a layer has quick filters on, so the wanted
  // field stands in for them.
  const profiledLayer = useMemo(
    () =>
      layer && {
        ...layer,
        quickFilters: wantedField
          ? [{ id: wantedField, field: wantedField, kind: "categorical" as const }]
          : [],
      },
    [layer, wantedField],
  );
  const {
    fields: foundFields,
    fieldsLoading,
    byField,
    loadingFields,
    sampledFromViewport,
    empty,
  } = useQuickFilterProfiles(profiledLayer, mapControllerRef, mapReadyGeneration, {
    listFields: true,
    everyFeature: true,
  });
  // The field the maps show stays, though no feature in the loaded tiles has it.
  const fields =
    shown && shown.layerId === layer?.id && !fieldsLoading && !foundFields.includes(shown.field)
      ? [...foundFields, shown.field]
      : foundFields;
  const field = fields.includes(wantedField) ? wantedField : "";
  const profile = byField.get(field);

  const multiples = useMemo(
    () =>
      profile
        ? smallMultiplesOf(
            profile,
            byValue,
            shown?.layerId === layer?.id ? shown?.filters : undefined,
          )
        : [],
    [byValue, layer?.id, profile, shown],
  );
  const chosenKeys = picked ?? suggestedSmallMultiples(multiples);
  const chosen = multiples.filter(({ key }) => chosenKeys.has(key));
  const allFit = multiples.length <= MAX_SMALL_MULTIPLE_VALUES;
  const full = chosen.length >= MAX_SMALL_MULTIPLE_VALUES;

  const pickField = (name: string | null): void => {
    setPickedField(name);
    setByValue(false);
    setPicked(null);
  };

  const toggle = (key: string): void => {
    const next = new Set(chosen.map((multiple) => multiple.key));
    if (!next.delete(key)) next.add(key);
    setPicked(next);
  };

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (!layer || chosen.length === 0) return;
    const { rows, cols } = useAppStore.getState().mapLayout;
    const mainMap = mapControllerRef.current?.getRenderSurface()?.getContainer();
    const portrait = !!mainMap && mainMap.clientHeight * rows > mainMap.clientWidth * cols;
    if (!layer.visible) setLayerVisibility(layer.id, true);
    for (const group of hiddenLayerGroups(layer, useAppStore.getState().layerGroups)) {
      setLayerGroupVisibility(group.id, true);
    }
    setSmallMultiples(
      layer.id,
      chosen.map(({ filter }) => filter),
      portrait,
    );
    onDone();
  };

  const number = (value: number): string => value.toLocaleString(i18n.language);
  const message = !layer
    ? t("smallMultiples.noLayers")
    : empty
      ? t(sampledFromViewport ? "quickFilters.noTileFeatures" : "quickFilters.noFields")
      : fieldsLoading || loadingFields.has(wantedField)
        ? t("quickFilters.loadingValues")
        : profile && multiples.length === 0
          ? t(profile.valuesTruncated ? "smallMultiples.tooManyValues" : "quickFilters.noValues")
          : null;

  return (
    <form className="space-y-4" onSubmit={submit}>
      <div className="space-y-1.5">
        <Label htmlFor="small-multiples-layer">{t("smallMultiples.layer")}</Label>
        <Select
          id="small-multiples-layer"
          value={layer?.id ?? ""}
          disabled={!layer}
          onChange={(event) => {
            setLayerId(event.target.value);
            pickField(null);
          }}
        >
          {offered.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </Select>
      </div>

      <div className="flex gap-2">
        <div className="min-w-0 flex-1 space-y-1.5">
          <Label htmlFor="small-multiples-field">{t("smallMultiples.field")}</Label>
          <Select
            id="small-multiples-field"
            value={field}
            disabled={fields.length === 0}
            aria-busy={fieldsLoading || undefined}
            onChange={(event) => pickField(event.target.value)}
          >
            <option value="" disabled>
              {t("smallMultiples.chooseField")}
            </option>
            {fields.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </Select>
        </div>
        {profile && hasDatesAndValues(profile) && (
          <div className="w-32 shrink-0 space-y-1.5">
            <Label htmlFor="small-multiples-by">{t("smallMultiples.splitBy")}</Label>
            <Select
              id="small-multiples-by"
              value={byValue ? "categorical" : "date"}
              onChange={(event) => {
                setByValue(event.target.value === "categorical");
                setPicked(null);
              }}
            >
              <option value="date">{t("quickFilters.kind.date")}</option>
              <option value="categorical">{t("quickFilters.kind.categorical")}</option>
            </Select>
          </div>
        )}
      </div>

      {message && <p className="text-xs text-muted-foreground">{message}</p>}

      {layer && multiples.length > 0 && (
        <fieldset className="space-y-1.5">
          <legend className="text-sm font-medium leading-none">{t("smallMultiples.maps")}</legend>
          <div
            className="max-h-64 space-y-0.5 overflow-y-auto rounded-md border border-input p-1.5"
            data-testid="small-multiples-values"
          >
            {multiples.map(({ key, filter, count }) => {
              const checked = chosenKeys.has(key);
              const title = quickFilterTitle(
                filter,
                layer.style,
                t("quickFilters.blankValue"),
                i18n.language,
              );
              return (
                <label
                  key={key}
                  className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-sm hover:bg-muted has-disabled:cursor-default has-disabled:opacity-50"
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={full && !checked}
                    onChange={() => toggle(key)}
                  />
                  <span className="min-w-0 flex-1 truncate" title={title}>
                    {title}
                  </span>
                  {count > 0 && (
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                      {number(count)}
                    </span>
                  )}
                </label>
              );
            })}
          </div>
          <div className="flex items-center gap-2 text-xs">
            {allFit && (
              <button
                type="button"
                className="text-primary hover:underline"
                onClick={() => setPicked(new Set(multiples.map(({ key }) => key)))}
              >
                {t("quickFilters.selectAll")}
              </button>
            )}
            <button
              type="button"
              className="text-primary hover:underline"
              onClick={() => setPicked(new Set())}
            >
              {t("quickFilters.selectNone")}
            </button>
          </div>
          <p className="text-xs text-muted-foreground">
            {t("smallMultiples.mainMapHint")}
            {!allFit &&
              ` ${t("smallMultiples.limit", {
                max: number(MAX_SMALL_MULTIPLE_VALUES),
                total: multiples.length,
              })}`}
          </p>
          {sampledFromViewport && (
            <p className="text-xs text-muted-foreground">{t("quickFilters.viewportSampleHint")}</p>
          )}
        </fieldset>
      )}

      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onDone}>
          {t("common.cancel")}
        </Button>
        <Button type="submit" disabled={chosen.length === 0}>
          {t("smallMultiples.show", { count: chosen.length + 1 })}
        </Button>
      </div>
    </form>
  );
}
