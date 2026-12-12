import type { RasterBandStats } from "@geolibre/plugins";
import { Label, Select } from "@geolibre/ui";
import { useTranslation } from "react-i18next";
import {
  effectiveChannelRange,
  roundForDomain,
  setChannelRange,
  type ValueRange,
} from "../../../lib/raster-histogram";
import {
  CUSTOM_NORMALIZED_DIFFERENCE,
  indexById,
  NORMALIZED_DIFFERENCE_INDICES,
} from "../../../lib/raster-picker-mirror";
import { RasterHistogram } from "../RasterHistogram";
import { NumberField } from "./RasterFieldControls";
import type { RasterStateRecord } from "./raster-state";

export function RgbControls({
  state,
  bandOptions,
  histogramStats,
  histogramLoading,
  onChange,
}: {
  state: RasterStateRecord;
  bandOptions: { value: number; label: string }[];
  histogramStats: Map<number, RasterBandStats>;
  histogramLoading: boolean;
  onChange: (patch: Partial<RasterStateRecord>) => void;
}) {
  const { t } = useTranslation();
  const bands = state.bands.length >= 3 ? state.bands : [1, 2, 3];
  const statsFor = (index: number) => histogramStats.get(bands[index] ?? index + 1) ?? null;
  const effective = (index: number): ValueRange | null =>
    effectiveChannelRange(state.rescale, index, statsFor(index));
  // Each channel's window today, so editing one channel pins the other two where
  // they already render instead of letting them jump.
  const commitChannel = (index: number, range: ValueRange) => {
    const fallbacks = [0, 1, 2].map((channel): ValueRange => {
      const current = effective(channel) ?? range;
      const stats = statsFor(channel);
      // An auto window is an interpolated percentile: round it as it gets pinned
      // so the other channels' Min/Max inputs don't show float noise.
      if (state.rescale !== null || !stats) return current;
      const domain: ValueRange = [stats.min, stats.max];
      return [roundForDomain(current[0], domain), roundForDomain(current[1], domain)];
    });
    onChange({ rescale: setChannelRange(state.rescale, index, range, fallbacks) });
  };
  const channels: { key: "R" | "G" | "B"; index: number }[] = [
    { key: "R", index: 0 },
    { key: "G", index: 1 },
    { key: "B", index: 2 },
  ];
  return (
    <div className="space-y-2">
      {channels.map(({ key, index }) => (
        <div key={key} className="grid grid-cols-[1.5rem_1fr] items-center gap-2">
          <Label className="text-xs">{key}</Label>
          <Select
            value={String(bands[index] ?? index + 1)}
            disabled={bandOptions.length === 0}
            onChange={(event) => {
              const next = [...bands];
              next[index] = Number(event.target.value);
              onChange({ bands: next });
            }}
          >
            {bandOptions.length === 0 ? (
              <option value={String(bands[index] ?? index + 1)}>
                {`Band ${bands[index] ?? index + 1}`}
              </option>
            ) : (
              bandOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))
            )}
          </Select>
          <div className="col-start-2 space-y-2">
            <RasterHistogram
              stats={statsFor(index)}
              range={effective(index)}
              isAuto={state.rescale === null}
              loading={histogramLoading}
              bandLabel={`${key}: ${
                bandOptions.find((option) => option.value === bands[index])?.label ??
                `Band ${bands[index] ?? index + 1}`
              }`}
              onCommit={(range) => commitChannel(index, range)}
            />
            <div className="grid grid-cols-2 gap-2">
              <NumberField
                label={t("rasterSymbology.min")}
                value={state.rescale ? (effective(index)?.[0] ?? "") : ""}
                placeholder={t("rasterSymbology.autoPlaceholder")}
                step={0.1}
                onCommit={(value, empty) => {
                  if (empty) return onChange({ rescale: null });
                  commitChannel(index, [value, effective(index)?.[1] ?? value]);
                }}
              />
              <NumberField
                label={t("rasterSymbology.max")}
                value={state.rescale ? (effective(index)?.[1] ?? "") : ""}
                placeholder={t("rasterSymbology.autoPlaceholder")}
                step={0.1}
                onCommit={(value, empty) => {
                  if (empty) return onChange({ rescale: null });
                  commitChannel(index, [effective(index)?.[0] ?? value, value]);
                }}
              />
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Index-mode operand editor: normalized-difference preset selector plus a band
 * picker for each operand (A, B) of `(A - B) / (A + B)`.
 */
export function IndexControls({
  state,
  bandOptions,
  onPreset,
  onBands,
}: {
  state: RasterStateRecord;
  bandOptions: { value: number; label: string }[];
  onPreset: (presetId: string) => void;
  onBands: (bands: number[]) => void;
}) {
  const { t } = useTranslation();
  const preset = indexById(state.index) ?? NORMALIZED_DIFFERENCE_INDICES[0];
  const presets = [...NORMALIZED_DIFFERENCE_INDICES, CUSTOM_NORMALIZED_DIFFERENCE];
  const bandA = state.bands[0] ?? 1;
  const bandB = state.bands[1] ?? 2;
  const operands: { role: string; slot: 0 | 1; value: number }[] = [
    { role: preset.roleA, slot: 0, value: bandA },
    { role: preset.roleB, slot: 1, value: bandB },
  ];
  const setOperand = (slot: 0 | 1, value: number) => {
    const next = [bandA, bandB];
    next[slot] = value;
    onBands(next);
  };
  return (
    <>
      <div className="space-y-2">
        <Label htmlFor="rasterIndexPreset">{t("rasterSymbology.index")}</Label>
        <Select
          id="rasterIndexPreset"
          value={preset.id}
          onChange={(event) => onPreset(event.target.value)}
        >
          {presets.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </Select>
      </div>
      <div className="space-y-2">
        <Label>{`Bands (${preset.roleA}, ${preset.roleB})`}</Label>
        <div className="grid grid-cols-2 gap-2">
          {operands.map(({ slot, value }) => (
            <Select
              key={slot}
              aria-label={`index-band-${slot === 0 ? "a" : "b"}`}
              value={String(value)}
              disabled={bandOptions.length === 0}
              onChange={(event) => setOperand(slot, Number(event.target.value))}
            >
              {bandOptions.length === 0 ? (
                <option value={String(value)}>{`Band ${value}`}</option>
              ) : (
                bandOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))
              )}
            </Select>
          ))}
        </div>
        {bandA === bandB && (
          <p className="text-[10px] text-amber-600 dark:text-amber-500">
            Operands A and B are the same band; the index is 0 everywhere. Pick two different bands.
          </p>
        )}
      </div>
    </>
  );
}
