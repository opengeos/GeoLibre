import { type GeocodeMatch, type GeocoderConfig, geocodeForward } from "@geolibre/core";
import { Button, Input, Label } from "@geolibre/ui";
import { Loader2, MapPin, Search, X } from "lucide-react";
import {
  type ReactElement,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { resolveSearchExtent } from "../../lib/search-extent";

type SearchStatus = "idle" | "loading" | "error" | "empty";

interface StructuredLocatorSearchPopoverProps {
  locatorName: string;
  fields: readonly string[];
  config: GeocoderConfig;
  maxResults: number;
  limitToMapArea?: boolean;
  readMapBounds?: () => readonly number[] | undefined;
  toggleRef?: RefObject<HTMLButtonElement | null>;
  mapAreaToggleRef?: RefObject<HTMLButtonElement | null>;
  onSelectMatch: (match: GeocodeMatch) => void;
  onClose: () => void;
}

/** Read an own string value safely (immune to Object.prototype field names). */
function readOwnField(values: Readonly<Record<string, string>>, field: string): string {
  return Object.hasOwn(values, field) ? values[field] : "";
}

/**
 * Floating field-by-field search popover for organization-hosted ArcGIS
 * GeocodeServer locators that publish multiple structured `addressFields`.
 */
export function StructuredLocatorSearchPopover({
  locatorName,
  fields,
  config,
  maxResults,
  limitToMapArea = false,
  readMapBounds,
  toggleRef,
  mapAreaToggleRef,
  onSelectMatch,
  onClose,
}: StructuredLocatorSearchPopoverProps): ReactElement {
  const { t } = useTranslation();
  const baseId = useId();
  const [values, setValues] = useState<Record<string, string>>(() => Object.create(null));
  const [matches, setMatches] = useState<GeocodeMatch[]>([]);
  const [status, setStatus] = useState<SearchStatus>("idle");
  const [lastFilterApplied, setLastFilterApplied] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const firstInputRef = useRef<HTMLInputElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const toggleRefRef = useRef(toggleRef);
  toggleRefRef.current = toggleRef;
  const mapAreaToggleRefRef = useRef(mapAreaToggleRef);
  mapAreaToggleRefRef.current = mapAreaToggleRef;
  const fieldsKey = `${config.locator?.id ?? ""}:${fields.join(",")}`;

  const hasValues = fields.some((field) => Boolean(readOwnField(values, field).trim()));

  const dismiss = useCallback(() => {
    abortRef.current?.abort();
    onCloseRef.current();
  }, []);

  useEffect(() => {
    abortRef.current?.abort();
    setValues(Object.create(null));
    setMatches([]);
    setStatus("idle");
    setLastFilterApplied(false);
  }, [fieldsKey]);

  // Changing the map-area scope aborts any in-flight request and drops stale
  // results while keeping the typed field values so the user can re-submit.
  useEffect(() => {
    abortRef.current?.abort();
    setMatches([]);
    setStatus("idle");
    setLastFilterApplied(false);
  }, [limitToMapArea]);

  // Move focus into the first input once when opened, and dismiss on outside
  // click (excluding the toggle button so clicking it closes cleanly instead
  // of closing on mousedown and reopening on click) or Escape.
  useEffect(() => {
    firstInputRef.current?.focus();
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (popoverRef.current?.contains(target)) return;
      if (toggleRefRef.current?.current?.contains(target)) return;
      if (mapAreaToggleRefRef.current?.current?.contains(target)) return;
      dismiss();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        dismiss();
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [dismiss]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const runSearch = useCallback(async () => {
    const filled: Record<string, string> = {};
    for (const field of fields) {
      const value = readOwnField(values, field).trim();
      if (value) filled[field] = value;
    }
    if (Object.keys(filled).length === 0) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setStatus("loading");
    setMatches([]);
    try {
      const rawBounds = limitToMapArea ? readMapBounds?.() : undefined;
      const extent = resolveSearchExtent(limitToMapArea, rawBounds, config);
      setLastFilterApplied(extent.placeFilterApplied);
      const found = await geocodeForward("", {
        signal: controller.signal,
        config,
        limit: maxResults,
        structuredFields: filled,
        bounds: extent.placeBounds,
      });
      if (controller.signal.aborted) return;
      setMatches(found);
      setStatus(found.length ? "idle" : "empty");
    } catch {
      if (controller.signal.aborted) return;
      setMatches([]);
      setStatus("error");
    }
  }, [config, fields, limitToMapArea, maxResults, readMapBounds, values]);

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={t("layers.searchStructuredTitle", { name: locatorName })}
      className="absolute bottom-full start-2 end-2 z-20 mb-1 overflow-hidden rounded-md border bg-popover text-popover-foreground shadow-md"
    >
      <div className="flex items-center justify-between gap-2 border-b bg-muted/50 px-3 py-1.5">
        <span className="truncate text-xs font-medium">
          {t("layers.searchStructuredTitle", { name: locatorName })}
        </span>
        <button
          type="button"
          className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          aria-label={t("layers.searchStructuredClose")}
          onClick={dismiss}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void runSearch();
        }}
      >
        <div className="max-h-52 space-y-2 overflow-auto p-2.5">
          {fields.map((field, index) => {
            const fieldId = `${baseId}-field-${index}`;
            return (
              <div key={field} className="space-y-1">
                <Label htmlFor={fieldId} className="text-[11px]">
                  {field}
                </Label>
                <Input
                  ref={index === 0 ? firstInputRef : undefined}
                  id={fieldId}
                  type="text"
                  value={readOwnField(values, field)}
                  className="h-7 text-xs"
                  onChange={(event) =>
                    setValues((current) => {
                      const next: Record<string, string> = Object.assign(
                        Object.create(null),
                        current,
                      );
                      next[field] = event.target.value;
                      return next;
                    })
                  }
                />
              </div>
            );
          })}
        </div>
        <div className="flex items-center justify-end gap-1.5 border-t px-2.5 py-1.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs"
            disabled={!hasValues && matches.length === 0}
            onClick={() => {
              abortRef.current?.abort();
              setValues(Object.create(null));
              setMatches([]);
              setStatus("idle");
            }}
          >
            {t("layers.searchStructuredClear")}
          </Button>
          <Button
            type="submit"
            size="sm"
            className="h-7 gap-1 px-2.5 text-xs"
            disabled={!hasValues || status === "loading"}
          >
            {status === "loading" ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Search className="h-3 w-3" />
            )}
            {t("layers.searchStructuredSubmit")}
          </Button>
        </div>
      </form>
      {status === "loading" ? (
        <div className="flex items-center gap-2 border-t px-3 py-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {t("layers.searchPlacesSearching")}
        </div>
      ) : status === "error" ? (
        <div className="border-t px-3 py-2 text-xs text-destructive">
          {t("layers.searchPlacesError")}
        </div>
      ) : status === "empty" ? (
        <div className="border-t px-3 py-2 text-xs text-muted-foreground">
          {lastFilterApplied
            ? t("layers.searchPlacesNoResultsInArea")
            : t("layers.searchPlacesNoResults")}
        </div>
      ) : matches.length > 0 ? (
        <div className="max-h-40 overflow-auto border-t py-1">
          {matches.map((match, index) => (
            <button
              key={`structured-${index}`}
              type="button"
              className="flex w-full items-start gap-2 px-3 py-1.5 text-start text-xs hover:bg-muted"
              onClick={() => {
                onSelectMatch(match);
                dismiss();
              }}
            >
              <MapPin className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="line-clamp-2">{match.displayName}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
