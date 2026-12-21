import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import type { AlgorithmParameter } from "@geolibre/processing";
import { Button, Input, Label, Select } from "@geolibre/ui";
import { FolderOpen, X } from "lucide-react";

export interface RasterParameterFieldProps {
  param: AlgorithmParameter;
  value: unknown;
  onChange: (value: unknown) => void;
  onPick: () => void;
  readOnly?: boolean;
  inputKind?: "raster" | "vector";
  onClear?: () => void;
  /** Layers on the map that can fill a `path` parameter instead of a file. */
  layerOptions?: readonly { id: string; name: string }[];
  /** Called with the id of the layer chosen from `layerOptions`. */
  onPickLayer?: (layerId: string) => void;
  /** True while the chosen layer is still being read. */
  layerLoading?: boolean;
  /** Disables the layer quick-pick (e.g. while a run is in progress). */
  layerPickDisabled?: boolean;
}

export function RasterParameterField({
  param,
  value,
  onChange,
  onPick,
  readOnly = false,
  inputKind = "raster",
  onClear,
  layerOptions,
  onPickLayer,
  layerLoading = false,
  layerPickDisabled = false,
}: RasterParameterFieldProps): ReactElement {
  const { t } = useTranslation();
  const label = (
    <Label htmlFor={param.id} className="text-xs">
      {param.label}
      {param.required ? <span className="text-destructive"> *</span> : null}
    </Label>
  );

  if (param.type === "select") {
    return (
      <div className="flex flex-col gap-1">
        {label}
        <Select
          id={param.id}
          value={(value as string) ?? ""}
          onChange={(e) => onChange(e.target.value)}
        >
          {param.options?.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </Select>
      </div>
    );
  }

  if (param.type === "boolean") {
    return (
      <label className="flex items-center gap-2 text-sm" htmlFor={param.id}>
        <input
          id={param.id}
          type="checkbox"
          checked={Boolean(value)}
          onChange={(e) => onChange(e.target.checked)}
          className="h-4 w-4 rounded border-input"
        />
        {param.label}
      </label>
    );
  }

  if (param.type === "number") {
    return (
      <div className="flex flex-col gap-1">
        {label}
        <Input
          id={param.id}
          type="number"
          value={value === undefined || value === null ? "" : String(value)}
          min={param.min}
          max={param.max}
          step={param.step}
          onChange={(e) => onChange(e.target.value === "" ? undefined : Number(e.target.value))}
        />
        {param.description ? (
          <p className="text-xs text-muted-foreground">{param.description}</p>
        ) : null}
      </div>
    );
  }

  if (param.type === "path") {
    return (
      <div className="flex flex-col gap-1">
        {label}
        {onPickLayer && layerOptions && layerOptions.length > 0 ? (
          <Select
            id={`${param.id}-layer`}
            aria-label={t("toolbar.rasterTool.useAddedLayerFor", { label: param.label })}
            value=""
            disabled={layerLoading || layerPickDisabled}
            onChange={(e) => {
              if (e.target.value) onPickLayer(e.target.value);
            }}
          >
            <option value="">
              {layerLoading
                ? t("toolbar.rasterTool.loadingLayer")
                : t("toolbar.rasterTool.useAddedLayerPlaceholder")}
            </option>
            {layerOptions.map((layer) => (
              <option key={layer.id} value={layer.id}>
                {layer.name}
              </option>
            ))}
          </Select>
        ) : null}
        <div
          className={
            onClear
              ? "grid grid-cols-[minmax(0,1fr)_2.25rem_2.25rem] gap-2"
              : "grid grid-cols-[minmax(0,1fr)_2.25rem] gap-2"
          }
        >
          <Input
            id={param.id}
            value={(value as string) ?? ""}
            placeholder={
              readOnly
                ? t(
                    inputKind === "vector"
                      ? "toolbar.rasterTool.chooseGeoJson"
                      : "toolbar.rasterTool.chooseGeoTiff",
                  )
                : t("processing.filePicker.filePath")
            }
            readOnly={readOnly}
            onChange={readOnly ? undefined : (e) => onChange(e.target.value)}
          />
          <Button
            type="button"
            variant="outline"
            size="icon"
            title={t("processing.filePicker.chooseFile")}
            onClick={onPick}
          >
            <FolderOpen className="h-4 w-4" />
          </Button>
          {onClear ? (
            <Button
              type="button"
              variant="outline"
              size="icon"
              title={t("common.remove")}
              onClick={onClear}
            >
              <X className="h-4 w-4" />
            </Button>
          ) : null}
        </div>
        {param.description ? (
          <p className="text-xs text-muted-foreground">{param.description}</p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1">
      {label}
      <Input
        id={param.id}
        type="text"
        value={(value as string) ?? ""}
        onChange={(e) => onChange(e.target.value)}
      />
      {param.description ? (
        <p className="text-xs text-muted-foreground">{param.description}</p>
      ) : null}
    </div>
  );
}
