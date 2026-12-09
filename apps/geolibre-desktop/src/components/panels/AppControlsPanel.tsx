import {
  compareDateEndpoints,
  getEffectiveLayerDerivation,
  isValidAppParameterId,
  useAppStore,
  type AppParameter,
  type AppParameterType,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { Button, Input } from "@geolibre/ui";
import type { Polygon } from "geojson";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Crosshair,
  Loader2,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import {
  useEffect,
  useId,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import { getReactiveStatusSnapshot, subscribeReactiveStatus } from "../../lib/reactive-executor";

interface AppControlsPanelProps {
  mapControllerRef: RefObject<MapEngine | null>;
  /** When true (authoring mode), allows creating and removing parameters. */
  editable?: boolean;
  className?: string;
}

function boundsToPolygon(bounds: [number, number, number, number]): Polygon {
  const [west, south, east, north] = bounds;
  return {
    type: "Polygon",
    coordinates: [
      [
        [west, south],
        [east, south],
        [east, north],
        [west, north],
        [west, south],
      ],
    ],
  };
}

function slugifyParameterId(label: string): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!slug) return "param_1";
  return (/^[0-9]/.test(slug) ? `p_${slug}` : slug).slice(0, 48);
}

function isValidTimestampEndpoint(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const normalized = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(trimmed)
    ? `${trimmed.replace(" ", "T")}Z`
    : trimmed;
  return Number.isFinite(Date.parse(normalized));
}

/**
 * A compact form field for the add-parameter form: a small caption above the
 * control that stays visible once the box is filled (a placeholder does not).
 * The caption is a `<label>` tied to the control by id, so it is also the
 * control's accessible name. `children` receives that id for the control.
 */
function FormField({
  label,
  className = "",
  children,
}: {
  label: string;
  className?: string;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className={`flex min-w-0 flex-col gap-0.5 ${className}`}>
      <label
        htmlFor={id}
        className="truncate text-start text-[10px] font-medium text-muted-foreground"
        title={label}
      >
        {label}
      </label>
      {children(id)}
    </div>
  );
}

function TimestampRangeInputs({
  param,
  startLabel,
  endLabel,
  onCommit,
}: {
  param: Extract<AppParameter, { type: "date-range" }>;
  startLabel: string;
  endLabel: string;
  onCommit: (next: [string, string]) => void;
}) {
  const [draftStart, setDraftStart] = useState(param.value[0]);
  const [draftEnd, setDraftEnd] = useState(param.value[1]);

  useEffect(() => {
    setDraftStart(param.value[0]);
    setDraftEnd(param.value[1]);
  }, [param.value]);

  const commitDraft = () => {
    const s = draftStart.trim();
    const e = draftEnd.trim();
    if (
      isValidTimestampEndpoint(s) &&
      isValidTimestampEndpoint(e) &&
      compareDateEndpoints(s, e) <= 0
    ) {
      if (s !== param.value[0] || e !== param.value[1]) {
        onCommit([s, e]);
      }
    } else {
      // Revert invalid or reversed draft edits back to the last valid stored pair.
      setDraftStart(param.value[0]);
      setDraftEnd(param.value[1]);
    }
  };

  return (
    <div className="grid grid-cols-2 gap-1.5">
      <input
        id={`app-param-${param.id}`}
        type="text"
        value={draftStart}
        aria-label={startLabel}
        onChange={(event) => setDraftStart(event.target.value)}
        onBlur={commitDraft}
        onKeyDown={(event) => {
          if (event.key === "Enter") commitDraft();
        }}
        className="h-7 rounded border bg-background px-1.5 text-[11px] text-foreground"
      />
      <input
        type="text"
        value={draftEnd}
        aria-label={endLabel}
        onChange={(event) => setDraftEnd(event.target.value)}
        onBlur={commitDraft}
        onKeyDown={(event) => {
          if (event.key === "Enter") commitDraft();
        }}
        className="h-7 rounded border bg-background px-1.5 text-[11px] text-foreground"
      />
    </div>
  );
}

/**
 * Interactive reactive controls panel for parameterized geospatial apps.
 *
 * Renders project `appParameters` (sliders, dropdowns, toggles, date ranges,
 * and AOI bounds capture) in both the authoring `LayerPanel` and the published
 * `ViewerLayerPanel` (`layout=viewer` / `share.geolibre.app`). Updating any
 * control triggers `useReactiveDataflow` to recompute downstream derived layers
 * and live-update the map and Dashboard widgets.
 */
export function AppControlsPanel({
  mapControllerRef,
  editable = false,
  className = "",
}: AppControlsPanelProps) {
  const { t } = useTranslation();
  const appParameters = useAppStore((s) => s.appParameters);
  const layers = useAppStore((s) => s.layers);
  const setAppParameterValue = useAppStore((s) => s.setAppParameterValue);
  const addAppParameter = useAppStore((s) => s.addAppParameter);
  const removeAppParameter = useAppStore((s) => s.removeAppParameter);
  const resetAppParameters = useAppStore((s) => s.resetAppParameters);

  const statuses = useSyncExternalStore(
    subscribeReactiveStatus,
    getReactiveStatusSnapshot,
    getReactiveStatusSnapshot,
  );

  // Only inspect each layer's derivation metadata rather than rebuilding the
  // full SQL/model dependency graph on every style/opacity render.
  const derivedLayerIds = useMemo(() => {
    const ids: string[] = [];
    for (const layer of layers) {
      const derivation = getEffectiveLayerDerivation(layer);
      if (derivation && derivation.autoUpdate !== false) {
        ids.push(layer.id);
      }
    }
    return ids;
  }, [layers]);
  const derivedCount = derivedLayerIds.length;

  const isComputing = useMemo(() => {
    for (const id of derivedLayerIds) {
      if (statuses.get(id)?.status === "computing") return true;
    }
    return false;
  }, [derivedLayerIds, statuses]);

  const errorMessages = useMemo(() => {
    const errs: string[] = [];
    for (const id of derivedLayerIds) {
      const st = statuses.get(id);
      if (st?.status === "error") {
        const localized = st.errorKey
          ? t(st.errorKey, { defaultValue: st.error ?? "", ...(st.errorParams ?? {}) })
          : st.error;
        if (localized) errs.push(localized);
      }
    }
    return errs;
  }, [derivedLayerIds, statuses, t]);

  const [expanded, setExpanded] = useState(true);
  const [adding, setAdding] = useState(false);
  const [draftType, setDraftType] = useState<AppParameterType>("number");
  const [draftLabel, setDraftLabel] = useState("");
  const [draftId, setDraftId] = useState("");
  const [draftMin, setDraftMin] = useState("1");
  const [draftMax, setDraftMax] = useState("100");
  const [draftStep, setDraftStep] = useState("1");
  const [draftValue, setDraftValue] = useState("10");
  const [draftUnit, setDraftUnit] = useState("km");
  const [draftOptions, setDraftOptions] = useState("option_a, option_b");
  const [draftStartDate, setDraftStartDate] = useState("2024-01-01");
  const [draftEndDate, setDraftEndDate] = useState("2025-12-31");
  const [formError, setFormError] = useState<string | null>(null);

  // In published viewer mode, render nothing when the project defines no controls.
  if (!editable && appParameters.length === 0) {
    return null;
  }

  const handleCaptureViewAoi = (paramId: string) => {
    const bounds = mapControllerRef.current?.getViewBounds();
    if (!bounds) return;
    setAppParameterValue(paramId, boundsToPolygon(bounds));
  };

  const handleCreateParameter = () => {
    const label = draftLabel.trim() || draftId.trim();
    if (!label) {
      setFormError(t("appControls.errorLabelRequired"));
      return;
    }
    const id = (draftId.trim() || slugifyParameterId(label)).trim();
    if (!isValidAppParameterId(id)) {
      setFormError(t("appControls.errorInvalidId"));
      return;
    }
    if (appParameters.some((p) => p.id === id)) {
      setFormError(t("appControls.errorDuplicateId", { id }));
      return;
    }

    let next: AppParameter | null = null;
    if (draftType === "number") {
      const min = Number(draftMin);
      const max = Number(draftMax);
      const step = Number(draftStep);
      const val = Number(draftValue);
      if (!Number.isFinite(min) || !Number.isFinite(max) || max < min) {
        setFormError(t("appControls.errorInvalidRange"));
        return;
      }
      const clamped = Number.isFinite(val) ? Math.min(max, Math.max(min, val)) : min;
      next = {
        id,
        label,
        type: "number",
        min,
        max,
        value: clamped,
        defaultValue: clamped,
        ...(Number.isFinite(step) && step > 0 ? { step } : {}),
        ...(draftUnit.trim() ? { unit: draftUnit.trim() } : {}),
      };
    } else if (draftType === "select") {
      const opts = draftOptions
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (opts.length === 0) {
        setFormError(t("appControls.errorOptionsRequired"));
        return;
      }
      next = {
        id,
        label,
        type: "select",
        options: opts.map((value) => ({ value })),
        value: opts[0],
        defaultValue: opts[0],
      };
    } else if (draftType === "boolean") {
      next = {
        id,
        label,
        type: "boolean",
        value: false,
        defaultValue: false,
      };
    } else if (draftType === "date-range") {
      const start = draftStartDate.trim();
      const end = draftEndDate.trim();
      if (!start || !end) {
        setFormError(t("appControls.errorDatesRequired"));
        return;
      }
      if (compareDateEndpoints(start, end) > 0) {
        setFormError(t("appControls.errorDateOrder"));
        return;
      }
      next = {
        id,
        label,
        type: "date-range",
        value: [start, end],
        defaultValue: [start, end],
      };
    } else if (draftType === "aoi") {
      next = {
        id,
        label,
        type: "aoi",
        value: null,
        defaultValue: null,
      };
    }

    if (!next) return;
    addAppParameter(next);
    setAdding(false);
    setExpanded(true);
    setFormError(null);
    setDraftLabel("");
    setDraftId("");
  };

  return (
    <section
      data-app-controls=""
      aria-label={t("appControls.title")}
      className={`border-t bg-card/60 px-3 py-2 ${className}`}
    >
      {/* Wraps in a narrow panel so the badge and actions drop to their own
          line instead of truncating the title to a letter. */}
      <div className="flex flex-wrap items-center justify-between gap-1">
        <button
          type="button"
          className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-foreground hover:text-primary"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
        >
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0" />
          )}
          <SlidersHorizontal className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="truncate">{t("appControls.title")}</span>
          {appParameters.length > 0 && (
            <span className="rounded bg-muted px-1 text-[10px] font-medium text-muted-foreground">
              {appParameters.length}
            </span>
          )}
        </button>

        <div className="ms-auto flex shrink-0 items-center gap-1">
          {isComputing && (
            <span
              className="flex items-center gap-1 text-[10px] text-primary"
              title={t("appControls.updating")}
            >
              <Loader2 className="h-3 w-3 animate-spin" />
            </span>
          )}
          {!isComputing && derivedCount > 0 && (
            <span
              className="whitespace-nowrap rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary"
              title={t("appControls.liveLayersHint", { count: derivedCount })}
            >
              {t("appControls.liveBadge", { count: derivedCount })}
            </span>
          )}
          {appParameters.length > 0 && (
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6"
              title={t("appControls.resetDefaults")}
              aria-label={t("appControls.resetDefaults")}
              onClick={resetAppParameters}
            >
              <RotateCcw className="h-3 w-3" />
            </Button>
          )}
          {editable && (
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6"
              title={t("appControls.addParameter")}
              aria-label={t("appControls.addParameter")}
              onClick={() => {
                setAdding((prev) => !prev);
                setExpanded(true);
                setFormError(null);
              }}
            >
              {adding ? <X className="h-3 w-3" /> : <Plus className="h-3.5 w-3.5" />}
            </Button>
          )}
        </div>
      </div>

      {errorMessages.length > 0 && (
        <div
          role="alert"
          className="mt-1.5 flex items-start gap-1.5 rounded bg-destructive/10 px-2 py-1 text-[11px] text-destructive"
        >
          <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" />
          <span className="line-clamp-2">{errorMessages[0]}</span>
        </div>
      )}

      {expanded && (
        <div className="mt-2 space-y-2.5">
          {appParameters.map((param) => (
            <div
              key={param.id}
              data-app-param-id={param.id}
              className="space-y-1 rounded-md border bg-background/70 p-2"
            >
              <div className="flex items-center justify-between gap-1">
                <label
                  htmlFor={`app-param-${param.id}`}
                  className="truncate text-xs font-medium text-foreground"
                  title={`{{${param.id}}}`}
                >
                  {param.label}
                </label>
                <div className="flex items-center gap-1">
                  {param.type === "number" && (
                    <span className="font-mono text-[11px] font-semibold text-primary">
                      {param.value}
                      {param.unit ? ` ${param.unit}` : ""}
                    </span>
                  )}
                  {editable && (
                    <button
                      type="button"
                      className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-destructive"
                      title={t("appControls.removeParameter")}
                      aria-label={t("appControls.removeParameter")}
                      onClick={() => removeAppParameter(param.id)}
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>

              {param.description && (
                <p className="text-[11px] text-muted-foreground">{param.description}</p>
              )}

              {param.type === "number" && (
                <div className="space-y-0.5">
                  <input
                    id={`app-param-${param.id}`}
                    type="range"
                    min={param.min}
                    max={param.max}
                    step={param.step ?? "any"}
                    value={param.value}
                    onChange={(event) => {
                      const next = Number(event.target.value);
                      if (Number.isFinite(next)) setAppParameterValue(param.id, next);
                    }}
                    className="h-1.5 w-full cursor-pointer accent-primary"
                  />
                  <div className="flex justify-between text-[10px] text-muted-foreground">
                    <span>
                      {param.min}
                      {param.unit ? ` ${param.unit}` : ""}
                    </span>
                    <span>
                      {param.max}
                      {param.unit ? ` ${param.unit}` : ""}
                    </span>
                  </div>
                </div>
              )}

              {param.type === "select" && (
                <select
                  id={`app-param-${param.id}`}
                  value={param.value}
                  onChange={(event) => setAppParameterValue(param.id, event.target.value)}
                  className="h-7 w-full rounded border bg-background px-2 text-xs text-foreground"
                >
                  {param.options.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label ?? opt.value}
                    </option>
                  ))}
                </select>
              )}

              {param.type === "boolean" && (
                <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                  <input
                    id={`app-param-${param.id}`}
                    type="checkbox"
                    checked={param.value}
                    onChange={(event) => setAppParameterValue(param.id, event.target.checked)}
                    className="h-3.5 w-3.5 accent-primary"
                  />
                  <span>{param.value ? t("appControls.enabled") : t("appControls.disabled")}</span>
                </label>
              )}

              {param.type === "date-range" &&
                (() => {
                  // Full ISO timestamps (e.g. `2025-01-01T12:00:00Z`) cannot be
                  // rendered by `<input type="date">` without displaying blank or
                  // dropping the time/offset, so use draft-buffered text inputs for
                  // timestamps and native date pickers for date-only `YYYY-MM-DD` values.
                  const isDateOnly = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);
                  const useDatePicker = isDateOnly(param.value[0]) && isDateOnly(param.value[1]);
                  const startLabel = t("appControls.dateStartLabel", { label: param.label });
                  const endLabel = t("appControls.dateEndLabel", { label: param.label });
                  if (!useDatePicker) {
                    return (
                      <TimestampRangeInputs
                        param={param}
                        startLabel={startLabel}
                        endLabel={endLabel}
                        onCommit={(pair) => setAppParameterValue(param.id, pair)}
                      />
                    );
                  }
                  return (
                    <div className="grid grid-cols-2 gap-1.5">
                      <input
                        id={`app-param-${param.id}`}
                        type="date"
                        value={param.value[0]}
                        min={param.minDate}
                        max={param.value[1]}
                        aria-label={startLabel}
                        onChange={(event) => {
                          const nextStart = event.target.value;
                          if (nextStart && compareDateEndpoints(nextStart, param.value[1]) <= 0) {
                            setAppParameterValue(param.id, [nextStart, param.value[1]]);
                          }
                        }}
                        className="h-7 rounded border bg-background px-1.5 text-[11px] text-foreground"
                      />
                      <input
                        type="date"
                        value={param.value[1]}
                        min={param.value[0]}
                        max={param.maxDate}
                        aria-label={endLabel}
                        onChange={(event) => {
                          const nextEnd = event.target.value;
                          if (nextEnd && compareDateEndpoints(param.value[0], nextEnd) <= 0) {
                            setAppParameterValue(param.id, [param.value[0], nextEnd]);
                          }
                        }}
                        className="h-7 rounded border bg-background px-1.5 text-[11px] text-foreground"
                      />
                    </div>
                  );
                })()}

              {param.type === "aoi" && (
                <div className="flex items-center gap-1.5">
                  <Button
                    id={`app-param-${param.id}`}
                    variant="outline"
                    size="sm"
                    className="h-7 flex-1 gap-1 text-[11px]"
                    onClick={() => handleCaptureViewAoi(param.id)}
                  >
                    <Crosshair className="h-3 w-3" />
                    {param.value ? t("appControls.updateAoiView") : t("appControls.captureAoiView")}
                  </Button>
                  {param.value && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-[11px]"
                      onClick={() => setAppParameterValue(param.id, null)}
                    >
                      {t("appControls.clearAoi")}
                    </Button>
                  )}
                </div>
              )}
            </div>
          ))}

          {editable && adding && (
            <div
              data-app-controls-form=""
              className="space-y-2 rounded-md border border-dashed border-primary/50 bg-background p-2"
            >
              <div className="grid grid-cols-2 gap-1.5">
                <FormField label={t("appControls.fields.label")}>
                  {(id) => (
                    <Input
                      id={id}
                      value={draftLabel}
                      onChange={(e) => setDraftLabel(e.target.value)}
                      placeholder={t("appControls.labelPlaceholder")}
                      className="h-7 text-xs"
                    />
                  )}
                </FormField>
                <FormField label={t("appControls.typeLabel")}>
                  {(id) => (
                    <select
                      id={id}
                      value={draftType}
                      onChange={(e) => setDraftType(e.target.value as AppParameterType)}
                      className="h-7 rounded border bg-background px-1.5 text-xs text-foreground"
                    >
                      <option value="number">{t("appControls.types.number")}</option>
                      <option value="select">{t("appControls.types.select")}</option>
                      <option value="boolean">{t("appControls.types.boolean")}</option>
                      <option value="date-range">{t("appControls.types.dateRange")}</option>
                      <option value="aoi">{t("appControls.types.aoi")}</option>
                    </select>
                  )}
                </FormField>
              </div>
              <FormField label={t("appControls.fields.id")}>
                {(id) => (
                  <Input
                    id={id}
                    value={draftId}
                    onChange={(e) => setDraftId(e.target.value)}
                    placeholder={t("appControls.idPlaceholder")}
                    className="h-7 font-mono text-[11px]"
                  />
                )}
              </FormField>

              {draftType === "number" && (
                <div className="grid grid-cols-4 gap-1">
                  <FormField label={t("appControls.fields.min")}>
                    {(id) => (
                      <Input
                        id={id}
                        value={draftMin}
                        onChange={(e) => setDraftMin(e.target.value)}
                        className="h-7 px-1.5 text-[11px]"
                      />
                    )}
                  </FormField>
                  <FormField label={t("appControls.fields.max")}>
                    {(id) => (
                      <Input
                        id={id}
                        value={draftMax}
                        onChange={(e) => setDraftMax(e.target.value)}
                        className="h-7 px-1.5 text-[11px]"
                      />
                    )}
                  </FormField>
                  <FormField label={t("appControls.fields.step")}>
                    {(id) => (
                      <Input
                        id={id}
                        value={draftStep}
                        onChange={(e) => setDraftStep(e.target.value)}
                        className="h-7 px-1.5 text-[11px]"
                      />
                    )}
                  </FormField>
                  <FormField label={t("appControls.fields.unit")}>
                    {(id) => (
                      <Input
                        id={id}
                        value={draftUnit}
                        onChange={(e) => setDraftUnit(e.target.value)}
                        className="h-7 px-1.5 text-[11px]"
                      />
                    )}
                  </FormField>
                  <FormField label={t("appControls.fields.default")} className="col-span-4">
                    {(id) => (
                      <Input
                        id={id}
                        value={draftValue}
                        onChange={(e) => setDraftValue(e.target.value)}
                        className="h-7 px-1.5 text-[11px]"
                      />
                    )}
                  </FormField>
                </div>
              )}

              {draftType === "select" && (
                <FormField label={t("appControls.fields.options")}>
                  {(id) => (
                    <Input
                      id={id}
                      value={draftOptions}
                      onChange={(e) => setDraftOptions(e.target.value)}
                      placeholder={t("appControls.optionsPlaceholder")}
                      className="h-7 text-[11px]"
                    />
                  )}
                </FormField>
              )}

              {draftType === "date-range" && (
                <div className="grid grid-cols-2 gap-1.5">
                  <FormField label={t("appControls.startDateLabel")}>
                    {(id) => (
                      <input
                        id={id}
                        type="date"
                        value={draftStartDate}
                        onChange={(e) => setDraftStartDate(e.target.value)}
                        className="h-7 rounded border bg-background px-1.5 text-[11px]"
                      />
                    )}
                  </FormField>
                  <FormField label={t("appControls.endDateLabel")}>
                    {(id) => (
                      <input
                        id={id}
                        type="date"
                        value={draftEndDate}
                        onChange={(e) => setDraftEndDate(e.target.value)}
                        className="h-7 rounded border bg-background px-1.5 text-[11px]"
                      />
                    )}
                  </FormField>
                </div>
              )}

              {formError && <p className="text-[11px] text-destructive">{formError}</p>}

              <div className="flex justify-end gap-1.5">
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-xs"
                  onClick={() => {
                    setAdding(false);
                    setFormError(null);
                  }}
                >
                  {t("common.cancel")}
                </Button>
                <Button size="sm" className="h-6 px-2.5 text-xs" onClick={handleCreateParameter}>
                  {t("appControls.create")}
                </Button>
              </div>
            </div>
          )}

          {editable && appParameters.length === 0 && !adding && (
            <p className="text-[11px] text-muted-foreground">{t("appControls.emptyHint")}</p>
          )}
        </div>
      )}
    </section>
  );
}
