import type { GeocodingLocator } from "@geolibre/core";
import { Label, Select } from "@geolibre/ui";
import { type ReactElement, type ReactNode, useId } from "react";
import { useTranslation } from "react-i18next";

interface GeocodeStructuredFieldsEditorProps {
  locators: readonly GeocodingLocator[];
  selectedLocatorId: string;
  missingLocator: boolean;
  hasCsv: boolean;
  structuredFields: readonly string[];
  csvColumns: readonly string[];
  fieldMapping: Readonly<Record<string, string>>;
  requiresStructured: boolean;
  useStructuredFields: boolean;
  keepAttributes: boolean;
  disabled: boolean;
  singleColumnField?: ReactNode;
  onSelectLocator: (locatorId: string) => void;
  onToggleStructured: (checked: boolean) => void;
  onToggleKeepAttributes: (checked: boolean) => void;
  onChangeMapping: (field: string, column: string) => void;
}

/** Read an own mapping value safely (immune to Object.prototype field names). */
function readOwnMapping(mapping: Readonly<Record<string, string>>, field: string): string {
  return Object.hasOwn(mapping, field) ? mapping[field] : "";
}

/**
 * Organization ArcGIS GeocodeServer controls for batch geocoding: active
 * locator picker, structured CSV column-to-field mapping, and result-field
 * preservation toggle.
 */
export function GeocodeStructuredFieldsEditor({
  locators,
  selectedLocatorId,
  missingLocator,
  hasCsv,
  structuredFields,
  csvColumns,
  fieldMapping,
  requiresStructured,
  useStructuredFields,
  keepAttributes,
  disabled,
  singleColumnField,
  onSelectLocator,
  onToggleStructured,
  onToggleKeepAttributes,
  onChangeMapping,
}: GeocodeStructuredFieldsEditorProps): ReactElement {
  const { t } = useTranslation();
  const baseId = useId();
  const locatorSelectId = `${baseId}-locator`;
  const structuredActive =
    structuredFields.length > 0 && (requiresStructured || useStructuredFields);
  const hasMapped = structuredFields.some((field) => Boolean(readOwnMapping(fieldMapping, field)));

  return (
    <>
      {locators.length > 1 ? (
        <div className="flex flex-col gap-1">
          <Label htmlFor={locatorSelectId} className="text-xs">
            {t("geocode.locator")}
          </Label>
          <Select
            id={locatorSelectId}
            value={selectedLocatorId}
            onChange={(event) => onSelectLocator(event.target.value)}
            disabled={disabled}
          >
            {locators.map((locator) => (
              <option key={locator.id} value={locator.id}>
                {locator.name || locator.url}
              </option>
            ))}
          </Select>
        </div>
      ) : null}

      {missingLocator ? (
        <p className="text-xs text-amber-600 dark:text-amber-500">
          {t("geocode.noLocatorConfigured")}
        </p>
      ) : null}

      {hasCsv && structuredFields.length > 0 && !requiresStructured ? (
        <label className="flex items-start gap-2 text-xs">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={useStructuredFields}
            disabled={disabled}
            onChange={(event) => onToggleStructured(event.target.checked)}
          />
          <span>{t("geocode.useStructuredFields")}</span>
        </label>
      ) : null}

      {hasCsv && structuredActive ? (
        <div className="space-y-2">
          {requiresStructured ? (
            <p className="text-xs text-muted-foreground">{t("geocode.structuredFieldsHint")}</p>
          ) : null}
          <div className="max-h-44 space-y-1.5 overflow-auto rounded-md border p-2">
            {structuredFields.map((field, index) => {
              const selectId = `${baseId}-field-${index}`;
              return (
                <div
                  key={field}
                  className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)] items-center gap-2"
                >
                  <Label htmlFor={selectId} className="truncate text-xs" title={field}>
                    {field}
                  </Label>
                  <Select
                    id={selectId}
                    value={readOwnMapping(fieldMapping, field)}
                    onChange={(event) => onChangeMapping(field, event.target.value)}
                    disabled={disabled}
                  >
                    <option value="">{t("geocode.unmappedField")}</option>
                    {csvColumns.map((column) => (
                      <option key={column} value={column}>
                        {column}
                      </option>
                    ))}
                  </Select>
                </div>
              );
            })}
          </div>
          {!hasMapped ? (
            <p className="text-xs text-amber-600 dark:text-amber-500">
              {t("geocode.mapAtLeastOneField")}
            </p>
          ) : null}
        </div>
      ) : (
        singleColumnField
      )}

      <label className="flex items-start gap-2 text-xs">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={keepAttributes}
          disabled={disabled}
          onChange={(event) => onToggleKeepAttributes(event.target.checked)}
        />
        <span>{t("geocode.keepLocatorAttributes")}</span>
      </label>
    </>
  );
}
