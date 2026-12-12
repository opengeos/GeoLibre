import { parseHexColorList } from "@geolibre/core";
import { Input, Label, Select, Textarea } from "@geolibre/ui";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { MIN_CUSTOM_COLORS, type RasterStateRecord } from "./raster-state";

export function RescaleControls({
  rescale,
  onChange,
}: {
  rescale: [number, number][] | null;
  onChange: (rescale: [number, number][] | null) => void;
}) {
  const { t } = useTranslation();
  const range = rescale?.[0];
  // The rescale data model is all-or-nothing ([min, max] or null = auto), so
  // clearing either bound drops back to auto-stretch on both; a single bound
  // can't be pinned independently.
  return (
    <div className="grid grid-cols-2 gap-3">
      <NumberField
        label={t("rasterSymbology.min")}
        value={range?.[0] ?? ""}
        placeholder={t("rasterSymbology.autoPlaceholder")}
        step={0.1}
        onCommit={(value, empty) => {
          if (empty) return onChange(null);
          onChange([[value, range?.[1] ?? value]]);
        }}
      />
      <NumberField
        label={t("rasterSymbology.max")}
        value={range?.[1] ?? ""}
        placeholder={t("rasterSymbology.autoPlaceholder")}
        step={0.1}
        onCommit={(value, empty) => {
          if (empty) return onChange(null);
          onChange([[range?.[0] ?? value, value]]);
        }}
      />
    </div>
  );
}

export function NodataControl({
  state,
  onChange,
}: {
  state: RasterStateRecord;
  onChange: (nodata: number | "auto" | "off") => void;
}) {
  const { t } = useTranslation();
  const mode =
    state.nodata === "off" ? "off" : typeof state.nodata === "number" ? "custom" : "auto";
  return (
    <div className="grid grid-cols-2 gap-3">
      <div className="space-y-2">
        <Label htmlFor="rasterNodata">{t("rasterSymbology.noData")}</Label>
        <Select
          id="rasterNodata"
          value={mode}
          onChange={(event) => {
            const value = event.target.value;
            if (value === "off") onChange("off");
            else if (value === "custom") onChange(0);
            else onChange("auto");
          }}
        >
          <option value="auto">{t("rasterSymbology.nodataAuto")}</option>
          <option value="off">{t("rasterSymbology.nodataOff")}</option>
          <option value="custom">{t("rasterSymbology.nodataCustom")}</option>
        </Select>
      </div>
      {mode === "custom" && (
        <NumberField
          label={t("rasterSymbology.value")}
          value={typeof state.nodata === "number" ? state.nodata : 0}
          step={1}
          onCommit={(value) => onChange(value)}
        />
      )}
    </div>
  );
}

/**
 * Free-text editor for a user-defined color ramp: a list of hex codes parsed
 * into the ramp's anchor colors. Edits are committed on blur, and only when
 * they yield a usable ramp (>= 2 valid colors) so the layer never lands in an
 * invalid state; an unusable draft is reverted to the last good list.
 */
export function CustomColorsField({
  colors,
  onCommit,
}: {
  colors: string[];
  onCommit: (colors: string[]) => void;
}) {
  const { t } = useTranslation();
  // `colors` is a fresh array each parent render, so sync the draft off its content
  // (the joined string), not its reference. Otherwise an unrelated re-render would
  // wipe what the user is typing.
  const committed = colors.join(", ");
  const [draft, setDraft] = useState(committed);
  useEffect(() => {
    setDraft(committed);
  }, [committed]);
  const parsed = useMemo(() => parseHexColorList(draft), [draft]);
  const valid = parsed.length >= MIN_CUSTOM_COLORS;
  return (
    <div className="space-y-1">
      <Label htmlFor="rasterCustomColors" className="text-xs">
        {t("rasterSymbology.customColors")}
      </Label>
      <Textarea
        id="rasterCustomColors"
        rows={2}
        value={draft}
        placeholder="#440154, #21908c, #fde725"
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          // Only commit a usable, actually-changed ramp; otherwise restore.
          if (valid && parsed.join(",") !== colors.join(",")) onCommit(parsed);
          else setDraft(committed);
        }}
      />
      <p className="text-[10px] text-muted-foreground">
        {valid
          ? t("rasterSymbology.customColorsValid", { count: parsed.length })
          : t("rasterSymbology.customColorsHint")}
      </p>
    </div>
  );
}

export function NumberField({
  label,
  value,
  step,
  min,
  disabled,
  placeholder,
  onCommit,
}: {
  label: string;
  value: number | "";
  step: number;
  min?: number;
  disabled?: boolean;
  placeholder?: string;
  onCommit: (value: number, empty: boolean) => void;
}) {
  // Local draft so the user can clear / retype freely; committed on blur (one
  // store write / setRasterState per edit, instead of one per keystroke).
  const [draft, setDraft] = useState<string>(value === "" ? "" : String(value));
  useEffect(() => {
    setDraft(value === "" ? "" : String(value));
  }, [value]);
  const commitDraft = () => {
    if (draft.trim() === "") {
      onCommit(0, true);
      return;
    }
    const parsed = Number(draft);
    if (Number.isFinite(parsed)) onCommit(parsed, false);
  };
  return (
    <div className="space-y-2">
      <Label className="text-xs">{label}</Label>
      <Input
        type="number"
        inputMode="decimal"
        step={step}
        min={min}
        disabled={disabled}
        placeholder={placeholder}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commitDraft}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
      />
    </div>
  );
}
