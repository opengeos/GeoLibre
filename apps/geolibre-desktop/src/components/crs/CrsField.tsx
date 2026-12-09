import { useAppStore } from "@geolibre/core";
import { Button, Input } from "@geolibre/ui";
import { Globe2 } from "lucide-react";
import { lazy, Suspense, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { crsEntryForCode, formatCrsLabel } from "../../lib/crs-catalog";
import {
  crsRecordFor,
  formatCrsRecordLabel,
  getLoadedCrsRegistry,
  type CrsAuthority,
  type CrsFieldConstraint,
  type CrsRecord,
} from "../../lib/crs-registry";

// The window (list, details, globe) is loaded the first time it opens, so a form
// that only shows the button does not carry it.
const CrsExplorerDialog = lazy(() =>
  import("./CrsExplorerDialog").then((module) => ({ default: module.CrsExplorerDialog })),
);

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

export interface CrsExplorerButtonProps {
  /** What the choice assigns; becomes the window's title. */
  title: string;
  /** Called with the chosen system. */
  onSelect: (record: CrsRecord) => void;
  /** The field's current text, to preselect its system. */
  currentValue?: string;
  constraint?: CrsFieldConstraint;
  authorities?: readonly CrsAuthority[];
  /**
   * Called when the button is pressed, before the window opens. A button that
   * lives in a menu or popover passes the function that closes it: the window
   * applies the choice itself through `onSelect`, so the menu need not outlive
   * the click, and leaving it open would hide a choice made behind it.
   */
  onOpen?: () => void;
  disabled?: boolean;
  className?: string;
}

/**
 * The globe button that opens the CRS explorer. The window lives with the
 * button, not with the menu or form around it, so a choice is applied even when
 * the host closed on the click.
 *
 * @param props - What the window assigns and what the field accepts.
 */
export function CrsExplorerButton(props: CrsExplorerButtonProps): ReactElement {
  const { title, onSelect, currentValue, constraint, authorities, onOpen, disabled, className } =
    props;
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const center = useAppStore((state) => state.mapView.center);
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="icon"
        className={className}
        disabled={disabled}
        aria-label={t("crsExplorer.open", { title })}
        title={t("crsExplorer.openTitle")}
        onClick={() => {
          onOpen?.();
          setOpen(true);
        }}
      >
        <Globe2 className="h-4 w-4" aria-hidden="true" />
      </Button>
      {open ? (
        <Suspense fallback={null}>
          <CrsExplorerDialog
            open
            onOpenChange={setOpen}
            title={title}
            initialValue={currentValue}
            constraint={constraint}
            authorities={authorities}
            mapCenter={center}
            onSelect={onSelect}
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
  const {
    id,
    value,
    onChange,
    title,
    valueFormat = "id",
    constraint,
    placeholder,
    disabled,
  } = props;
  const { t } = useTranslation();
  const registry = getLoadedCrsRegistry();
  const known = registry ? crsRecordFor(registry, value) : undefined;
  // Before the registry is loaded, the small built-in list still names the common systems.
  const fallback = known ? undefined : crsEntryForCode(value);
  const label = known ? formatCrsRecordLabel(known) : fallback ? formatCrsLabel(fallback) : null;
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
          onChange={(event) => onChange(event.target.value)}
        />
        <CrsExplorerButton
          title={title}
          currentValue={value}
          constraint={constraint}
          authorities={valueFormat === "code" ? ["EPSG"] : undefined}
          disabled={disabled}
          onSelect={(record) => onChange(crsValueFor(record, valueFormat))}
        />
      </div>
      {label ? <p className="text-xs text-muted-foreground">{label}</p> : null}
    </div>
  );
}
