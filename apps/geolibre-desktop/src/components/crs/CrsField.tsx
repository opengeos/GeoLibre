import { useAppStore } from "@geolibre/core";
import { Button, Input } from "@geolibre/ui";
import { Globe2 } from "lucide-react";
import { lazy, Suspense, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { crsEntryForCode, formatCrsLabel } from "../../lib/crs-catalog";
import {
  crsFieldAccepts,
  crsRecordFor,
  formatCrsRecordLabel,
  getLoadedCrsRegistry,
  type CrsFieldConstraint,
  type CrsRecord,
} from "../../lib/crs-registry";

// The window (list and details) is loaded the first time it opens, so a form
// that only shows the button does not carry it.
const CrsExplorerDialog = lazy(() =>
  import("./CrsExplorerDialog").then((module) => ({ default: module.CrsExplorerDialog })),
);

/**
 * `EPSG:3116` or `EPSG 3116` as `3116`; a field that takes either registry
 * (`wkid`) also drops `ESRI:`. Any other text is unchanged.
 */
function dropAuthorityPrefix(text: string, format: CrsValueFormat): string {
  const prefix = format === "wkid" ? /^\s*(?:EPSG|ESRI)\s*:*\s*(?=\d)/i : /^\s*EPSG\s*:*\s*(?=\d)/i;
  return text.replace(prefix, "");
}

/** How a chosen system is written into a field. */
export type CrsValueFormat = "code" | "wkid" | "id" | "label";

/**
 * The text a field stores for a chosen system:
 * - `code`: a bare EPSG code (`3116`), for fields that take a number;
 * - `wkid`: a bare code of either registry (`3116`, `102017`), as ArcGIS reads it;
 * - `id`: `AUTHORITY:CODE` (`EPSG:3116`);
 * - `label`: the name and id, for a field that is only printed
 *   (`MAGNA-SIRGAS / Colombia Bogota zone (EPSG:3116)`).
 *
 * @param record - The chosen system.
 * @param format - How the field stores it.
 * @returns The text to write into the field.
 */
export function crsValueFor(record: CrsRecord, format: CrsValueFormat): string {
  if (format === "code" || format === "wkid") return String(record.code);
  return format === "label" ? formatCrsRecordLabel(record) : record.id;
}

interface CrsExplorerButtonProps {
  /** What the choice assigns; becomes the window's title. */
  title: string;
  /** Called with the chosen system. */
  onSelect: (record: CrsRecord) => void;
  /** The field's current text, to preselect its system. */
  currentValue?: string;
  /** What the field accepts: the kinds and registries the window offers and applies. */
  constraint?: CrsFieldConstraint;
  disabled?: boolean;
  className?: string;
}

/**
 * The text the registry should look up for a field's value. A field that stores `AUTHORITY:CODE`
 * has its bare numbers read as EPSG by `normalizeCrs`, so they must not be named as ESRI.
 *
 * @param value - The field's text.
 * @param format - How the field stores a system.
 * @returns The text to look up.
 */
export function crsLookupValue(value: string, format: CrsValueFormat): string {
  return format === "id" && /^\s*\d+\s*$/.test(value) ? `EPSG:${value.trim()}` : value;
}

/**
 * The system id inside a field's text, whatever shape the field stores: a bare
 * number, `EPSG:3116`, or a printed label ending in `(EPSG:3116)`. The window
 * preselects it when it opens.
 *
 * @param value - The field's current text.
 * @returns The text to look up, which may not name a system.
 */
export function crsLookupText(value: string): string {
  return /\(((?:EPSG|ESRI):\d+)\)\s*$/i.exec(value)?.[1] ?? value;
}

/**
 * The globe button that opens the CRS explorer. The window lives with the
 * button, not with the form around it, and gives focus back to the button when
 * it closes.
 *
 * @param props - What the window assigns and what the field accepts.
 */
function CrsExplorerButton(props: CrsExplorerButtonProps): ReactElement {
  const { title, onSelect, currentValue, constraint, disabled, className } = props;
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  // Read on render, which the open click triggers; not subscribed, because the centre changes
  // on every map move.
  const center = useAppStore.getState().mapView.center;
  return (
    <>
      <Button
        ref={opener}
        type="button"
        variant="outline"
        size="icon"
        className={className}
        disabled={disabled}
        aria-label={t("crsExplorer.open", { title })}
        title={t("crsExplorer.openTitle")}
        onClick={() => setOpen(true)}
      >
        <Globe2 className="h-4 w-4" aria-hidden="true" />
      </Button>
      {open ? (
        <Suspense fallback={null}>
          <CrsExplorerDialog
            open
            onOpenChange={setOpen}
            title={title}
            initialValue={currentValue ? crsLookupText(currentValue) : undefined}
            constraint={constraint}
            mapCenter={center}
            onSelect={onSelect}
            // The dialog has no trigger of its own, so Radix would drop focus.
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              opener.current?.focus();
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
}

export interface CrsFieldProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  /** What the choice assigns, for the window title and the button's name. */
  title: string;
  /**
   * How the chosen system is written into the field: `code` and `wkid` for the
   * fields that store a number (`code` takes only EPSG systems, `wkid` takes
   * ESRI ones too), `id` for `EPSG:3116` and `label` for a printed name.
   * Defaults to `id`.
   */
  valueFormat?: CrsValueFormat;
  constraint?: CrsFieldConstraint;
  placeholder?: string;
  disabled?: boolean;
  inputMode?: "text" | "numeric";
}

/**
 * A CRS text box with the explorer's globe button beside it. The box keeps
 * working as before (type a code or a name); the button is the way to find one
 * when you do not know it. A `code` field takes only EPSG systems, since a bare
 * number cannot name another registry.
 *
 * @param props - The field's value and what it accepts.
 */
export function CrsField(props: CrsFieldProps): ReactElement {
  const { id, value, onChange, title, valueFormat = "id", placeholder, disabled } = props;
  // A bare code cannot name another registry, so a `code` field takes EPSG only.
  const constraint: CrsFieldConstraint | undefined =
    valueFormat === "code" ? { ...props.constraint, authorities: ["EPSG"] } : props.constraint;
  const { t } = useTranslation();
  // Not subscribed on purpose: the field must not load the registry itself, so a name for a code
  // outside the built-in list appears on the next render after the explorer has loaded it.
  const registry = getLoadedCrsRegistry();
  // A name only for a system this field can take: 102100 typed into an EPSG-only
  // box is not the ESRI system the registry would find for that number.
  const found = registry ? crsRecordFor(registry, crsLookupValue(value, valueFormat)) : undefined;
  const known = found && crsFieldAccepts(found, constraint) ? found : undefined;
  // Before the registry is loaded, the small built-in list (all EPSG) still names the common
  // systems, but only those this field can take.
  const builtIn = known ? undefined : crsEntryForCode(value);
  const fallback =
    builtIn && crsFieldAccepts({ authority: "EPSG", kind: builtIn.kind }, constraint)
      ? builtIn
      : undefined;
  // These fields store a bare number and their consumers reject `EPSG:3116`: a typed or
  // pasted prefix is dropped, and text that is not a number gets no name.
  const bareNumberFormat = valueFormat === "code" || valueFormat === "wkid";
  const label =
    bareNumberFormat && !/^\s*\d+\s*$/.test(value)
      ? null
      : known
        ? formatCrsRecordLabel(known)
        : fallback
          ? formatCrsLabel(fallback)
          : null;
  return (
    <div className="grid gap-1">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
        <Input
          id={id}
          type="text"
          inputMode={props.inputMode}
          value={value}
          placeholder={
            placeholder ?? (valueFormat === "code" ? t("crsExplorer.codePlaceholder") : undefined)
          }
          disabled={disabled}
          onChange={(event) =>
            onChange(
              bareNumberFormat
                ? dropAuthorityPrefix(event.target.value, valueFormat)
                : event.target.value,
            )
          }
        />
        <CrsExplorerButton
          title={title}
          currentValue={crsLookupValue(value, valueFormat)}
          constraint={constraint}
          disabled={disabled}
          onSelect={(record) => onChange(crsValueFor(record, valueFormat))}
        />
      </div>
      {label ? <p className="text-xs text-muted-foreground">{label}</p> : null}
    </div>
  );
}
