import {
  DEFAULT_LAYER_STYLE,
  VALUE_ARROW_MAX_VALUE,
  styleValue,
  useAppStore,
  type GeoLibreLayer,
  type GeometryGeneratorArrowDirection,
} from "@geolibre/core";
import { ColorField, Label, Select } from "@geolibre/ui";
import { useTranslation } from "react-i18next";
import { valueArrowMaxValue } from "../../../lib/vector-style-classification";
import { NumericFieldSelect, NumericStyleInput } from "./style-inputs";

interface ValueArrowControlsProps {
  layer: GeoLibreLayer;
  numericPropertyOptions: string[];
}

/**
 * Controls of the geometry generator's arrows: the field they draw, their
 * scale, what they point at and their two colors.
 *
 * @param props - The layer and its numeric attribute candidates.
 * @returns The arrow controls.
 */
export function ValueArrowControls({ layer, numericPropertyOptions }: ValueArrowControlsProps) {
  const { t } = useTranslation();
  const setLayerStyle = useAppStore((s) => s.setLayerStyle);
  const { style } = layer;
  const direction = styleValue(style, "geometryGeneratorArrowDirection");
  const maxValue = styleValue(style, "geometryGeneratorArrowMaxValue");
  return (
    <>
      <NumericFieldSelect
        id="geometryGeneratorArrowProperty"
        label={t("style.generator.arrowField")}
        value={styleValue(style, "geometryGeneratorArrowProperty")}
        // A field's values set the scale, since the previous field's says
        // nothing about them.
        onSelect={(geometryGeneratorArrowProperty) =>
          setLayerStyle(layer.id, {
            geometryGeneratorArrowProperty,
            geometryGeneratorArrowMaxValue:
              valueArrowMaxValue(layer, geometryGeneratorArrowProperty) ??
              DEFAULT_LAYER_STYLE.geometryGeneratorArrowMaxValue,
          })
        }
        emptyLabel={t("style.generator.arrowFieldEmpty")}
        numericPropertyOptions={numericPropertyOptions}
      />
      <div className="grid grid-cols-2 gap-3">
        <NumericStyleInput
          id="geometryGeneratorArrowMaxValue"
          label={t("style.generator.arrowMaxValue")}
          tooltip={t("style.generator.arrowMaxValueHint")}
          min={0}
          max={VALUE_ARROW_MAX_VALUE}
          // A field can hold billionths or trillions, so the buttons change the
          // second digit.
          step={10 ** (Math.floor(Math.log10(maxValue > 0 ? maxValue : 1)) - 1)}
          precision={12}
          value={maxValue}
          onChange={(geometryGeneratorArrowMaxValue) => {
            // Zero is no scale, but typing 0.5 starts with it.
            if (geometryGeneratorArrowMaxValue > 0) {
              setLayerStyle(layer.id, { geometryGeneratorArrowMaxValue });
            }
          }}
        />
        <NumericStyleInput
          id="geometryGeneratorArrowMaxLength"
          label={t("style.generator.arrowMaxLength")}
          min={8}
          max={200}
          step={1}
          value={styleValue(style, "geometryGeneratorArrowMaxLength")}
          onChange={(geometryGeneratorArrowMaxLength) =>
            setLayerStyle(layer.id, { geometryGeneratorArrowMaxLength })
          }
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor="geometryGeneratorArrowDirection">
          {t("style.generator.arrowDirection")}
        </Label>
        <Select
          id="geometryGeneratorArrowDirection"
          value={direction}
          onChange={(event) =>
            setLayerStyle(layer.id, {
              geometryGeneratorArrowDirection: event.target
                .value as GeometryGeneratorArrowDirection,
            })
          }
        >
          <option value="sides">{t("style.generator.arrowDirectionSides")}</option>
          <option value="vertical">{t("style.generator.arrowDirectionVertical")}</option>
          <option value="bearing">{t("style.generator.arrowDirectionBearing")}</option>
        </Select>
      </div>
      {direction === "bearing" && (
        <>
          <NumericFieldSelect
            id="geometryGeneratorArrowBearingProperty"
            label={t("style.generator.arrowBearingField")}
            value={styleValue(style, "geometryGeneratorArrowBearingProperty")}
            onSelect={(geometryGeneratorArrowBearingProperty) =>
              setLayerStyle(layer.id, { geometryGeneratorArrowBearingProperty })
            }
            emptyLabel={t("style.generator.arrowFieldEmpty")}
            numericPropertyOptions={numericPropertyOptions}
          />
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={styleValue(style, "geometryGeneratorArrowBearingFrom")}
              onChange={(event) =>
                setLayerStyle(layer.id, {
                  geometryGeneratorArrowBearingFrom: event.target.checked,
                })
              }
            />
            {t("style.generator.arrowBearingFrom")}
          </label>
        </>
      )}
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-2">
          <Label htmlFor="geometryGeneratorArrowPositiveColor">
            {t("style.generator.arrowPositiveColor")}
          </Label>
          <ColorField
            id="geometryGeneratorArrowPositiveColor"
            value={styleValue(style, "geometryGeneratorArrowPositiveColor")}
            onChange={(geometryGeneratorArrowPositiveColor) =>
              setLayerStyle(layer.id, { geometryGeneratorArrowPositiveColor })
            }
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="geometryGeneratorArrowNegativeColor">
            {t("style.generator.arrowNegativeColor")}
          </Label>
          <ColorField
            id="geometryGeneratorArrowNegativeColor"
            value={styleValue(style, "geometryGeneratorArrowNegativeColor")}
            onChange={(geometryGeneratorArrowNegativeColor) =>
              setLayerStyle(layer.id, { geometryGeneratorArrowNegativeColor })
            }
          />
        </div>
      </div>
      <NumericStyleInput
        id="geometryGeneratorArrowWidth"
        label={t("style.generator.arrowWidth")}
        min={1}
        max={20}
        step={0.5}
        value={styleValue(style, "geometryGeneratorArrowWidth")}
        onChange={(geometryGeneratorArrowWidth) =>
          setLayerStyle(layer.id, { geometryGeneratorArrowWidth })
        }
      />
    </>
  );
}
