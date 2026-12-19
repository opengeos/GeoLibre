import {
  ARCGIS_PROJECTION_PRESETS,
  CRS_TRANSFORM_THRESHOLD_PRESETS,
  DEFAULT_CRS_TRANSFORM_ACCURACY_THRESHOLD_METERS,
  DEFAULT_PROJECT_PREFERENCES,
  effectiveCrsTransformAccuracyThreshold,
  ELLIPSOIDS,
  getMapCrsPreset,
  mapCrsPreferencePatch,
  MAP_CRS_PRESETS,
  normalizeArcgisWkid,
  parseArcgisWkidText,
  normalizeMapCrs,
  parseMapCrsEpsgCode,
  useAppStore,
  type MapCrsPreset,
  type MapPreferences,
  type MapProjection,
  type MapScaleUnit,
} from "@geolibre/core";
import { resolveMapCrs, type MapEngine } from "@geolibre/map";
import { Button, Input, Label, Select } from "@geolibre/ui";
import { Crosshair, RotateCcw, TriangleAlert } from "lucide-react";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  COORDINATE_FORMATS,
  createProjectedReadout,
  normalizeCoordinateEpsgCode,
  normalizeCoordinateFormat,
  parseEpsgCodeInput,
} from "../../../lib/coordinate-format";
import {
  collectLayerRelationFields,
  selectActiveOffscreenLayer,
} from "../../../lib/offscreen-indicators";
import { CrsField } from "../../crs/CrsField";
import { useTouchUi } from "../../../hooks/useTouchUi";
import { roundCoordinate } from "./settings-draft";
import { useSettingsDraft } from "./SettingsDraftContext";

/** The settings picker's groups of map CRS presets, by the body they map. */
const MAP_CRS_GROUPS = ["earth", "moon", "mars", "other"] as const;

function mapCrsGroup(preset: MapCrsPreset): (typeof MAP_CRS_GROUPS)[number] {
  const body = preset.ellipsoidId;
  return body === "earth" || body === "moon" || body === "mars" ? body : "other";
}

interface MapSectionProps {
  mapControllerRef: RefObject<MapEngine | null>;
  /**
   * Live map projection, captured when the dialog opens. The Globe projection
   * lets the map drift slightly past restricted bounds, so we warn users to
   * switch to Mercator before capturing the current view (see #505).
   */
  liveProjection: MapProjection | null;
}

/** Whether the text is a positive whole number, the only shape a WKID takes. */
const isWkidText = (text: string): boolean => parseArcgisWkidText(text) !== undefined;

/**
 * The Map section: bounds, zoom and pitch constraints and display preferences.
 *
 * Args:
 *   props: The section props.
 *
 * Returns:
 *   The section content.
 */
export function MapSection({ mapControllerRef, liveProjection }: MapSectionProps) {
  const { t } = useTranslation();
  const { mobileShell } = useTouchUi();
  const { draftPreferences, setDraftPreferences, setError } = useSettingsDraft();
  const activeLayerFeatures = useAppStore((s) => selectActiveOffscreenLayer(s)?.geojson?.features);
  const suggestedRelationFields = useMemo(
    () => (activeLayerFeatures ? collectLayerRelationFields(activeLayerFeatures) : []),
    [activeLayerFeatures],
  );
  const coordinateFormat = normalizeCoordinateFormat(draftPreferences.map.coordinateFormat);
  const coordinateEpsgCode = normalizeCoordinateEpsgCode(draftPreferences.map.coordinateEpsgCode);
  // The EPSG field's own text, so a half-typed or cleared code stays editable;
  // only a well-formed code is written to the draft.
  const [epsgText, setEpsgText] = useState(() => String(coordinateEpsgCode));
  // Follow a code changed from outside the field (a settings reset).
  useEffect(() => {
    setEpsgText((text) =>
      parseEpsgCodeInput(text) === coordinateEpsgCode ? text : String(coordinateEpsgCode),
    );
  }, [coordinateEpsgCode]);
  // Whether the bundled EPSG tables know the draft code; null while checking.
  const [epsgKnown, setEpsgKnown] = useState<boolean | null>(null);
  useEffect(() => {
    if (coordinateFormat !== "epsg") return;
    let cancelled = false;
    setEpsgKnown(null);
    void createProjectedReadout(coordinateEpsgCode).then((readout) => {
      if (!cancelled) setEpsgKnown(readout !== null);
    });
    return () => {
      cancelled = true;
    };
  }, [coordinateFormat, coordinateEpsgCode]);

  // The ArcGIS projection picker: a preset WKID, "" for Web Mercator, or
  // "custom" with the WKID typed in its own field (issue #2708).
  const arcgisWkid = normalizeArcgisWkid(draftPreferences.map.arcgisWkid);
  const isPresetWkid = ARCGIS_PROJECTION_PRESETS.some((preset) => preset.wkid === arcgisWkid);
  const [customWkid, setCustomWkid] = useState(() => arcgisWkid !== undefined && !isPresetWkid);
  const [wkidText, setWkidText] = useState(() => (arcgisWkid ? String(arcgisWkid) : ""));
  const projectionChoice =
    customWkid || (arcgisWkid !== undefined && !isPresetWkid)
      ? "custom"
      : arcgisWkid === undefined
        ? ""
        : String(arcgisWkid);
  // The map CRS picker: a preset id, "" for the default map, or "custom" with
  // an EPSG code typed in its own field (issue #1128).
  const mapCrs = normalizeMapCrs(draftPreferences.map.mapCrs);
  const mapCrsEpsg = parseMapCrsEpsgCode(mapCrs);
  const [customCrs, setCustomCrs] = useState(() => mapCrsEpsg !== null);
  const [crsEpsgText, setCrsEpsgText] = useState(() =>
    mapCrsEpsg === null ? "" : String(mapCrsEpsg),
  );
  // Set when the user picks "Custom EPSG code…": the first code written after
  // that moves the body to Earth (the EPSG tables describe Earth), and later
  // edits keep whatever body the user has chosen since.
  const enteringCustomCrs = useRef(false);
  // Whether the typed code resolves to a drawable CRS; null while checking.
  const [crsEpsgKnown, setCrsEpsgKnown] = useState<boolean | null>(null);
  const crsChoice = customCrs || mapCrsEpsg !== null ? "custom" : (mapCrs ?? "");
  const updateMapPreferences = (patch: Partial<MapPreferences>) => {
    setDraftPreferences((current) => ({
      ...current,
      map: { ...current.map, ...patch },
    }));
    setError(null);
  };

  // A projection only shows on the flat ArcGIS map, so choosing one turns the
  // globe off; going back to Web Mercator leaves the globe setting alone.
  const setArcgisWkid = (wkid: number | undefined) =>
    updateMapPreferences(
      wkid === undefined ? { arcgisWkid: undefined } : { arcgisWkid: wkid, projection: "mercator" },
    );

  // Write a typed EPSG code to the draft only once it resolves, so the map
  // keeps its current CRS while the code is half typed or unknown.
  const typedCrsCode = customCrs ? parseEpsgCodeInput(crsEpsgText) : null;
  useEffect(() => {
    if (typedCrsCode === null) {
      setCrsEpsgKnown(null);
      return;
    }
    let cancelled = false;
    setCrsEpsgKnown(null);
    void resolveMapCrs(`EPSG:${typedCrsCode}`).then((crs) => {
      if (cancelled) return;
      setCrsEpsgKnown(crs !== null);
      if (!crs) return;
      // A code a preset uses (3413, 3031, 4326) resolves to that preset: show
      // the preset in the picker, as if it had been chosen there.
      if (!crs.id.startsWith("EPSG:")) setCustomCrs(false);
      const resetBody = enteringCustomCrs.current;
      enteringCustomCrs.current = false;
      // Opening the dialog on a saved code resolves it too: leave that draft
      // (and the body it pairs with) alone, and write only a new code.
      setDraftPreferences((current) =>
        normalizeMapCrs(current.map.mapCrs) === crs.id
          ? current
          : {
              ...current,
              map: {
                ...current.map,
                mapCrs: crs.id,
                ...(resetBody ? { ellipsoidId: "earth" } : {}),
              },
            },
      );
      setError(null);
    });
    return () => {
      cancelled = true;
    };
  }, [typedCrsCode, setDraftPreferences, setError]);

  const updateBoundsValue = (index: number, value: number) => {
    // Ignore a cleared field (valueAsNumber is NaN) so it does not silently
    // become an edge-of-range value on save; the last valid value is kept.
    if (!Number.isFinite(value)) return;
    setDraftPreferences((current) => {
      const bounds: MapPreferences["bounds"] = [...current.map.bounds];
      bounds[index] = value;
      return {
        ...current,
        map: { ...current.map, bounds },
      };
    });
    setError(null);
  };

  const applyCurrentViewBounds = () => {
    const bounds = mapControllerRef.current?.readView().bbox;
    if (!bounds) {
      setError(t("settings.map.errorBoundsUnavailable"));
      return;
    }
    updateMapPreferences({
      restrictBounds: true,
      bounds: [
        roundCoordinate(bounds[0]),
        roundCoordinate(bounds[1]),
        roundCoordinate(bounds[2]),
        roundCoordinate(bounds[3]),
      ],
    });
  };

  // CRS transform warning accuracy threshold (issue #4169).
  const crsThreshold = effectiveCrsTransformAccuracyThreshold(draftPreferences.map);
  const isPresetThreshold =
    crsThreshold !== null &&
    (CRS_TRANSFORM_THRESHOLD_PRESETS as readonly number[]).includes(crsThreshold);
  const [customThreshold, setCustomThreshold] = useState(
    () => crsThreshold !== null && !isPresetThreshold,
  );
  const [thresholdText, setThresholdText] = useState(() =>
    crsThreshold === null ? "" : String(crsThreshold),
  );
  const thresholdChoice =
    customThreshold || (crsThreshold !== null && !isPresetThreshold)
      ? "custom"
      : crsThreshold === null
        ? "off"
        : String(crsThreshold);

  const resetMapPreferences = () => {
    // The defaults carry no `arcgisWkid`, `mapCrs`, threshold, or relation field, so clear them explicitly.
    updateMapPreferences({
      ...DEFAULT_PROJECT_PREFERENCES.map,
      arcgisWkid: undefined,
      mapCrs: undefined,
      crsTransformAccuracyThresholdMeters: undefined,
      offscreenFeatureRelationField: undefined,
    });
    setCustomWkid(false);
    setWkidText("");
    setCustomCrs(false);
    setCrsEpsgText("");
    setCustomThreshold(false);
    setThresholdText(String(DEFAULT_CRS_TRANSFORM_ACCURACY_THRESHOLD_METERS));
  };

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold">{t("settings.map.constraintsTitle")}</h3>
        </div>
        <Button type="button" size="sm" variant="outline" onClick={resetMapPreferences}>
          <RotateCcw className="h-3.5 w-3.5" />
          {t("common.reset")}
        </Button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input
            className="h-4 w-4"
            type="checkbox"
            checked={draftPreferences.map.restrictBounds}
            onChange={(event) =>
              updateMapPreferences({
                restrictBounds: event.target.checked,
              })
            }
          />
          {t("settings.map.restrictBounds")}
        </label>
        <Button
          type="button"
          size="sm"
          variant="outline"
          title={t("settings.map.useCurrentViewHint")}
          onClick={applyCurrentViewBounds}
        >
          <Crosshair className="h-3.5 w-3.5" />
          {t("settings.map.useCurrentView")}
        </Button>
      </div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {(
          [
            ["settings.map.west", 0, -180, 180],
            ["settings.map.south", 1, -85, 85],
            ["settings.map.east", 2, -180, 180],
            ["settings.map.north", 3, -85, 85],
          ] as const
        ).map(([labelKey, index, min, max]) => (
          <div key={labelKey} className="space-y-1.5">
            <Label
              htmlFor={`settings-bounds-${index}`}
              className={
                draftPreferences.map.restrictBounds ? undefined : "cursor-not-allowed opacity-50"
              }
            >
              {t(labelKey)}
            </Label>
            <Input
              id={`settings-bounds-${index}`}
              type="number"
              min={min}
              max={max}
              step="0.000001"
              disabled={!draftPreferences.map.restrictBounds}
              value={draftPreferences.map.bounds[index as number]}
              onChange={(event) => updateBoundsValue(index as number, event.target.valueAsNumber)}
            />
          </div>
        ))}
      </div>
      {liveProjection === "globe" ? (
        <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
          <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <span>{t("settings.map.useCurrentViewGlobeHint")}</span>
        </p>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="space-y-1.5">
          <Label htmlFor="settings-min-zoom">{t("settings.map.minZoom")}</Label>
          <Input
            id="settings-min-zoom"
            type="number"
            min={0}
            max={24}
            step={0.25}
            value={draftPreferences.map.minZoom}
            onChange={(event) =>
              updateMapPreferences({
                minZoom: event.target.valueAsNumber,
              })
            }
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="settings-max-zoom">{t("settings.map.maxZoom")}</Label>
          <Input
            id="settings-max-zoom"
            type="number"
            min={0}
            max={24}
            step={0.25}
            value={draftPreferences.map.maxZoom}
            onChange={(event) =>
              updateMapPreferences({
                maxZoom: event.target.valueAsNumber,
              })
            }
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="settings-max-pitch">{t("settings.map.maxPitch")}</Label>
          <Input
            id="settings-max-pitch"
            type="number"
            min={0}
            max={85}
            step={1}
            value={draftPreferences.map.maxPitch}
            onChange={(event) =>
              updateMapPreferences({
                maxPitch: event.target.valueAsNumber,
              })
            }
          />
        </div>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input
          className="h-4 w-4"
          type="checkbox"
          checked={draftPreferences.map.renderWorldCopies}
          onChange={(event) =>
            updateMapPreferences({
              renderWorldCopies: event.target.checked,
            })
          }
        />
        {t("settings.map.renderWorldCopies")}
      </label>
      <div className="space-y-1">
        <label className="flex items-center gap-2 text-sm">
          <input
            className="h-4 w-4"
            type="checkbox"
            checked={draftPreferences.map.zoomToNewLayers}
            onChange={(event) =>
              updateMapPreferences({
                zoomToNewLayers: event.target.checked,
              })
            }
          />
          {t("settings.map.zoomToNewLayers")}
        </label>
        <p className="ps-6 text-xs text-muted-foreground">
          {t("settings.map.zoomToNewLayersHint")}
        </p>
      </div>
      <div className="space-y-2">
        <div className="space-y-1">
          <label className="flex items-center gap-2 text-sm">
            <input
              className="h-4 w-4"
              type="checkbox"
              checked={draftPreferences.map.offscreenFeatureArrows}
              onChange={(event) =>
                updateMapPreferences({
                  offscreenFeatureArrows: event.target.checked,
                })
              }
            />
            {t("settings.map.offscreenFeatureArrows")}
          </label>
          <p className="ps-6 text-xs text-muted-foreground">
            {t("settings.map.offscreenFeatureArrowsHint")}
          </p>
        </div>
        {draftPreferences.map.offscreenFeatureArrows ? (
          <div className="space-y-1.5 ps-6">
            <Label htmlFor="settings-offscreen-relation-field">
              {t("settings.map.offscreenFeatureRelationField")}
            </Label>
            <Input
              id="settings-offscreen-relation-field"
              list="settings-offscreen-relation-fields"
              placeholder={t("settings.map.offscreenFeatureRelationFieldPlaceholder")}
              value={draftPreferences.map.offscreenFeatureRelationField ?? ""}
              onChange={(event) =>
                updateMapPreferences({
                  offscreenFeatureRelationField: event.target.value || undefined,
                })
              }
            />
            {suggestedRelationFields.length > 0 ? (
              <datalist id="settings-offscreen-relation-fields">
                {suggestedRelationFields.map((field) => (
                  <option key={field} value={field}>
                    {field}
                  </option>
                ))}
              </datalist>
            ) : null}
            <p className="text-xs text-muted-foreground">
              {t("settings.map.offscreenFeatureRelationFieldHint")}
            </p>
          </div>
        ) : null}
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="settings-ellipsoid">{t("settings.map.ellipsoid")}</Label>
        <Select
          id="settings-ellipsoid"
          value={draftPreferences.map.ellipsoidId}
          onChange={(event) =>
            updateMapPreferences({
              ellipsoidId: event.target.value,
            })
          }
        >
          {ELLIPSOIDS.map((ellipsoid) => (
            <option key={ellipsoid.id} value={ellipsoid.id}>
              {ellipsoid.name}
            </option>
          ))}
        </Select>
        <p className="text-xs text-muted-foreground">{t("settings.map.ellipsoidHint")}</p>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="settings-scale-unit">{t("settings.map.scaleUnit")}</Label>
        <Select
          id="settings-scale-unit"
          value={draftPreferences.map.scaleUnit}
          onChange={(event) =>
            updateMapPreferences({
              scaleUnit: event.target.value as MapScaleUnit,
            })
          }
        >
          <option value="metric">{t("settings.map.scaleUnitMetric")}</option>
          <option value="imperial">{t("settings.map.scaleUnitImperial")}</option>
          <option value="nautical">{t("settings.map.scaleUnitNautical")}</option>
        </Select>
        <p className="text-xs text-muted-foreground">{t("settings.map.scaleUnitHint")}</p>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="settings-map-crs">{t("settings.map.mapCrs")}</Label>
        <Select
          id="settings-map-crs"
          value={crsChoice}
          onChange={(event) => {
            const value = event.target.value;
            if (value === "custom") {
              enteringCustomCrs.current = !customCrs;
              setCustomCrs(true);
              return;
            }
            setCustomCrs(false);
            const preset = getMapCrsPreset(value);
            // A preset maps one body, so measurements follow it there.
            updateMapPreferences(mapCrsPreferencePatch(preset ? preset.id : null));
          }}
        >
          <option value="">{t("settings.map.mapCrsDefault")}</option>
          {MAP_CRS_GROUPS.map((group) => (
            <optgroup key={group} label={t(`settings.map.mapCrsGroups.${group}`)}>
              {MAP_CRS_PRESETS.filter((preset) => mapCrsGroup(preset) === group).map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {`${t(`settings.map.mapCrsPresets.${preset.id}`, { defaultValue: preset.name })} (${preset.code})`}
                </option>
              ))}
            </optgroup>
          ))}
          <option value="custom">{t("settings.map.mapCrsCustom")}</option>
        </Select>
        <p className="text-xs text-muted-foreground">{t("settings.map.mapCrsHint")}</p>
      </div>
      {crsChoice === "custom" ? (
        <div className="space-y-1.5">
          <Label htmlFor="settings-map-crs-epsg">{t("settings.map.mapCrsEpsg")}</Label>
          <CrsField
            id="settings-map-crs-epsg"
            value={crsEpsgText}
            onChange={(text) => {
              const code = parseEpsgCodeInput(text);
              // Web Mercator is the default map, not a custom code. A complete code typed or
              // chosen returns to the default and hides this box: keeping it would send the
              // code to the resolver below, which reports it as unknown.
              if (code !== null && normalizeMapCrs(`EPSG:${code}`) === undefined) {
                setCustomCrs(false);
                setCrsEpsgText("");
                updateMapPreferences(mapCrsPreferencePatch(null));
                return;
              }
              setCrsEpsgText(text);
            }}
            title={t("crsExplorer.title.mapCrs")}
            valueFormat="code"
            inputMode="numeric"
          />
          {crsEpsgKnown === false || (crsEpsgText.trim() !== "" && typedCrsCode === null) ? (
            <p className="flex items-center gap-1 text-xs text-destructive">
              <TriangleAlert className="h-3.5 w-3.5 shrink-0" />
              {t("settings.map.mapCrsEpsgUnknown")}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">{t("settings.map.mapCrsEpsgHint")}</p>
          )}
        </div>
      ) : null}
      <div className="space-y-1.5">
        <Label htmlFor="settings-crs-transform-threshold">
          {t("settings.map.crsTransformThreshold")}
        </Label>
        <Select
          id="settings-crs-transform-threshold"
          value={thresholdChoice}
          onChange={(event) => {
            const value = event.target.value;
            if (value === "custom") {
              setCustomThreshold(true);
              const parsed = thresholdText.trim() === "" ? Number.NaN : Number(thresholdText);
              if (Number.isFinite(parsed) && parsed >= 0) {
                updateMapPreferences({ crsTransformAccuracyThresholdMeters: parsed });
              } else {
                // Seed with the default threshold (never 0) so the displayed Custom
                // choice and the stored threshold value immediately agree.
                setThresholdText(String(DEFAULT_CRS_TRANSFORM_ACCURACY_THRESHOLD_METERS));
                updateMapPreferences({ crsTransformAccuracyThresholdMeters: undefined });
              }
              return;
            }
            setCustomThreshold(false);
            if (value === "off") {
              setThresholdText("");
              updateMapPreferences({ crsTransformAccuracyThresholdMeters: null });
              return;
            }
            const numeric = Number(value);
            if (Number.isFinite(numeric) && numeric >= 0) {
              setThresholdText(String(numeric));
              updateMapPreferences({
                crsTransformAccuracyThresholdMeters:
                  numeric === DEFAULT_CRS_TRANSFORM_ACCURACY_THRESHOLD_METERS ? undefined : numeric,
              });
            }
          }}
        >
          <option value="0">{t("settings.map.crsTransformThresholdExact")}</option>
          <option value="0.5">
            {t("settings.map.crsTransformThresholdMeters", { meters: 0.5 })}
          </option>
          <option value="1">{t("settings.map.crsTransformThresholdDefault", { meters: 1 })}</option>
          <option value="2">{t("settings.map.crsTransformThresholdMeters", { meters: 2 })}</option>
          <option value="5">{t("settings.map.crsTransformThresholdMeters", { meters: 5 })}</option>
          <option value="10">
            {t("settings.map.crsTransformThresholdMeters", { meters: 10 })}
          </option>
          <option value="custom">{t("settings.map.crsTransformThresholdCustom")}</option>
          <option value="off">{t("settings.map.crsTransformThresholdOff")}</option>
        </Select>
        <p className="text-xs text-muted-foreground">
          {t("settings.map.crsTransformThresholdHint")}
        </p>
      </div>
      {thresholdChoice === "custom" ? (
        <div className="space-y-1.5">
          <Label htmlFor="settings-crs-transform-threshold-custom">
            {t("settings.map.crsTransformThresholdCustomLabel")}
          </Label>
          <Input
            id="settings-crs-transform-threshold-custom"
            type="number"
            min={0}
            step="0.1"
            value={thresholdText}
            onChange={(event) => {
              const text = event.target.value;
              setThresholdText(text);
              if (text.trim() === "") {
                updateMapPreferences({ crsTransformAccuracyThresholdMeters: undefined });
                return;
              }
              const numeric = Number(text);
              if (Number.isFinite(numeric) && numeric >= 0) {
                updateMapPreferences({ crsTransformAccuracyThresholdMeters: numeric });
              }
            }}
          />
          <p className="text-xs text-muted-foreground">
            {t("settings.map.crsTransformThresholdCustomHint")}
          </p>
        </div>
      ) : null}
      <div className="space-y-1.5">
        <Label htmlFor="settings-arcgis-projection">{t("settings.map.arcgisProjection")}</Label>
        <Select
          id="settings-arcgis-projection"
          value={projectionChoice}
          onChange={(event) => {
            const value = event.target.value;
            if (value === "custom") {
              setCustomWkid(true);
              const wkid = normalizeArcgisWkid(wkidText);
              if (wkid !== undefined) setArcgisWkid(wkid);
              return;
            }
            setCustomWkid(false);
            const wkid = normalizeArcgisWkid(value);
            if (wkid !== undefined) setWkidText(String(wkid));
            setArcgisWkid(wkid);
          }}
        >
          <option value="">{t("settings.map.arcgisProjectionWebMercator")}</option>
          {ARCGIS_PROJECTION_PRESETS.map((preset) => (
            <option key={preset.id} value={String(preset.wkid)}>
              {`${t(`settings.map.arcgisProjections.${preset.id}`, { defaultValue: preset.name })} (${preset.wkid})`}
            </option>
          ))}
          <option value="custom">{t("settings.map.arcgisProjectionCustom")}</option>
        </Select>
        <p className="text-xs text-muted-foreground">{t("settings.map.arcgisProjectionHint")}</p>
      </div>
      {projectionChoice === "custom" ? (
        <div className="space-y-1.5">
          <Label htmlFor="settings-arcgis-wkid">{t("settings.map.arcgisProjectionWkid")}</Label>
          <CrsField
            id="settings-arcgis-wkid"
            title={t("crsExplorer.title.arcgisProjection")}
            valueFormat="wkid"
            inputMode="numeric"
            value={wkidText}
            onChange={(text) => {
              setWkidText(text);
              // A Web Mercator code is valid and means the default map.
              if (isWkidText(text)) setArcgisWkid(normalizeArcgisWkid(text));
            }}
          />
          {!isWkidText(wkidText) ? (
            // The draft keeps the last valid projection until a usable code is
            // typed; an unknown WKID is reported by the map when it loads.
            <p className="flex items-center gap-1 text-xs text-destructive">
              <TriangleAlert className="h-3.5 w-3.5 shrink-0" />
              {t("settings.map.arcgisProjectionWkidInvalid")}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              {t("settings.map.arcgisProjectionWkidHint")}
            </p>
          )}
        </div>
      ) : null}
      <div className="space-y-1.5">
        <Label htmlFor="settings-coordinate-format">{t("settings.map.coordinateFormat")}</Label>
        <Select
          id="settings-coordinate-format"
          value={coordinateFormat}
          onChange={(event) => updateMapPreferences({ coordinateFormat: event.target.value })}
        >
          {COORDINATE_FORMATS.map((format) => (
            <option key={format} value={format}>
              {t(`statusBar.coordinateFormat.${format}`, { code: coordinateEpsgCode })}
            </option>
          ))}
        </Select>
        <p className="text-xs text-muted-foreground">
          {t(
            mobileShell
              ? "settings.map.coordinateFormatHint"
              : "settings.map.coordinateFormatHintDesktop",
          )}
        </p>
      </div>
      {coordinateFormat === "epsg" ? (
        <div className="space-y-1.5">
          <Label htmlFor="settings-coordinate-epsg">{t("settings.map.coordinateEpsg")}</Label>
          <CrsField
            id="settings-coordinate-epsg"
            title={t("crsExplorer.title.coordinateReadout")}
            valueFormat="code"
            inputMode="numeric"
            value={epsgText}
            onChange={(text) => {
              setEpsgText(text);
              const code = parseEpsgCodeInput(text);
              if (code !== null) updateMapPreferences({ coordinateEpsgCode: code });
            }}
          />
          {epsgKnown === false || parseEpsgCodeInput(epsgText) === null ? (
            <p className="flex items-center gap-1 text-xs text-destructive">
              <TriangleAlert className="h-3.5 w-3.5 shrink-0" />
              {t("settings.map.coordinateEpsgUnknown")}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">{t("settings.map.coordinateEpsgHint")}</p>
          )}
        </div>
      ) : null}
    </div>
  );
}
