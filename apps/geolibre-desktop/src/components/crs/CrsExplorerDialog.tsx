import { resolveEpsgProjection } from "@geolibre/map/epsg-proj4";
import {
  Button,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
} from "@geolibre/ui";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronRight, Search, Star } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { useCrsLists } from "../../hooks/useCrsLists";
import {
  crsEnterStep,
  crsFieldAccepts,
  crsRecordFor,
  getLoadedCrsRegistry,
  loadCrsRegistry,
  searchCrsRegistry,
  type CrsAuthority,
  type CrsFieldConstraint,
  type CrsRecord,
  type CrsRegistry,
  type CrsRegistryKind,
} from "../../lib/crs-registry";
import { browsePathOf, buildBrowseRows } from "../../lib/crs-browse";
import { coverageIsDrawable } from "../../lib/crs-coverage";
import { CrsCoverageMap } from "./CrsCoverageMap";

/** Row height of the list, in px: fixed so the long list can be windowed. */
const ROW_HEIGHT = 44;
/** Row height of a group heading in the browse tree, in px. */
const HEADER_HEIGHT = 32;
/** Above this many rows the list is windowed; a shorter one is drawn whole. */
const VIRTUALIZE_ABOVE = 100;

export interface CrsExplorerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** What the choice assigns, shown as the window title (e.g. "Coordinate system of the measured grid"). */
  title: string;
  /** The field's current text, to preselect its system. */
  initialValue?: string;
  /** What the field accepts; the list, the filters and the confirm button all follow it. */
  constraint?: CrsFieldConstraint;
  /** The map's centre `[lng, lat]`, enabling the "covers the map centre" filter. */
  mapCenter?: readonly [number, number] | null;
  /** Called with the chosen system, after which the dialog closes itself. */
  onSelect: (record: CrsRecord) => void;
  /** An already-loaded registry; otherwise it is imported on first open. */
  registry?: CrsRegistry;
  /** Called as the window closes, to give focus back to what opened it. */
  onCloseAutoFocus?: (event: Event) => void;
}

/** A row of the plain result list, shaped like the tree's system rows. */
type ResultRow = { type: "record"; key: string; record: CrsRecord };
type KindFilter = "all" | CrsRegistryKind;
type AuthorityFilter = "all" | CrsAuthority;

/**
 * The window for finding a coordinate reference system: search by name, code,
 * projection method or place, a tree to browse while nothing is searched,
 * filters, a details sheet, favorites and recents.
 *
 * It applies its own choice (`onSelect`) and closes. `CrsExplorerButton` renders it only while
 * open, so it unmounts with its field.
 *
 * @param props - The dialog state, what it assigns and what it may pick.
 */
export function CrsExplorerDialog(props: CrsExplorerDialogProps): ReactElement {
  const { open, onOpenChange, title, initialValue, constraint, mapCenter, onSelect } = props;
  const { t, i18n } = useTranslation();
  const listId = useId();
  const [loaded, setLoaded] = useState<CrsRegistry | null>(() => getLoadedCrsRegistry());
  const [loadError, setLoadError] = useState(false);
  const registry = props.registry ?? loaded;
  const { favorites, recent, toggleFavorite, addRecent, clearRecent } = useCrsLists();

  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [authorityFilter, setAuthorityFilter] = useState<AuthorityFilter>("all");
  const [onlyFavorites, setOnlyFavorites] = useState(false);
  const [coversCenter, setCoversCenter] = useState(false);
  const [onlyRecent, setOnlyRecent] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  // The registry is large, so it is imported the first time the window opens.
  useEffect(() => {
    if (!open || props.registry || loaded) return;
    let cancelled = false;
    setLoadError(false);
    loadCrsRegistry()
      .then((next) => {
        if (!cancelled) setLoaded(next);
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [open, props.registry, loaded]);

  // What the field accepts, keyed by content so a caller's fresh array does not
  // rebuild the list on every render.
  const kindsKey = constraint?.kinds?.join(",") ?? "";
  const authoritiesKey = constraint?.authorities?.join(",") ?? "";
  const allowedKinds = useMemo<readonly CrsRegistryKind[]>(
    () => (kindsKey ? (kindsKey.split(",") as CrsRegistryKind[]) : ["geographic", "projected"]),
    [kindsKey],
  );
  const allowedAuthorities = useMemo<readonly CrsAuthority[]>(
    () => (authoritiesKey ? (authoritiesKey.split(",") as CrsAuthority[]) : ["EPSG", "ESRI"]),
    [authoritiesKey],
  );

  // The same rule as a value the list can depend on.
  const stableConstraint = useMemo<CrsFieldConstraint>(
    () => ({ kinds: allowedKinds, authorities: allowedAuthorities }),
    [allowedKinds, allowedAuthorities],
  );

  // Set when the field's own system is preselected, so the keyboard highlight can start on it.
  const highlightSelected = useRef(false);

  // Each time the window opens: start clean and preselect the field's own system.
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setKindFilter("all");
    setAuthorityFilter("all");
    setOnlyFavorites(false);
    setOnlyRecent(false);
    setCoversCenter(false);
    setActiveIndex(0);
    setSelectedId(null);
    setExpanded(new Set());
  }, [open]);
  useEffect(() => {
    if (!open || !registry || !initialValue) return;
    const current = crsRecordFor(registry, initialValue);
    if (current && crsFieldAccepts(current, constraint)) {
      setSelectedId(current.id);
      setExpanded(new Set(browsePathOf(current)));
      highlightSelected.current = true;
    }
    // Only the first load per opening: later edits of the field must not move the selection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, registry]);

  const browsing = query.trim() === "" && !onlyFavorites && !onlyRecent && !coversCenter;
  const records = useMemo(() => {
    if (!registry) return [];
    // Both lists on at once means the systems that are in each.
    const restrict =
      onlyFavorites && onlyRecent
        ? favorites.filter((id) => recent.includes(id))
        : onlyFavorites
          ? favorites
          : onlyRecent
            ? recent
            : null;
    // The search ranks and applies the user's filters; what the field accepts is decided
    // once, by crsFieldAccepts, so the list can never offer what Enter or Use would refuse.
    const found = searchCrsRegistry(registry, {
      text: query,
      kinds: kindFilter === "all" ? undefined : [kindFilter],
      authorities: authorityFilter === "all" ? undefined : [authorityFilter],
      onlyIds: restrict ? new Set(restrict) : undefined,
      coversPoint: coversCenter && mapCenter ? mapCenter : null,
    }).filter((record) => crsFieldAccepts(record, stableConstraint));
    // Untyped, the recent list reads most recent first, not in registry order.
    if (onlyRecent && query.trim() === "") {
      found.sort((a, b) => recent.indexOf(a.id) - recent.indexOf(b.id));
    }
    return found;
  }, [
    registry,
    query,
    stableConstraint,
    kindFilter,
    authorityFilter,
    onlyFavorites,
    favorites,
    onlyRecent,
    recent,
    coversCenter,
    mapCenter,
  ]);

  // With nothing searched or narrowed to a list, 7,000 rows are no help: show the tree.
  const rows = useMemo(
    () =>
      browsing
        ? buildBrowseRows(records, expanded, {
            byType: t("crsExplorer.tree.byType"),
            byPlace: t("crsExplorer.tree.byPlace"),
            geographic: t("crsExplorer.kind.geographic"),
            projected: t("crsExplorer.kind.projected"),
            noMethod: t("crsExplorer.tree.noMethod"),
          })
        : records.map((record): ResultRow => ({ type: "record", key: record.id, record })),
    [browsing, records, expanded, t],
  );

  useEffect(() => {
    if (!highlightSelected.current || !selectedId) return;
    const index = rows.findIndex((row) => row.type === "record" && row.record.id === selectedId);
    if (index >= 0) setActiveIndex(index);
    highlightSelected.current = false;
  }, [rows, selectedId]);

  const safeActive = Math.min(activeIndex, Math.max(rows.length - 1, 0));
  const selected = registry && selectedId ? (registry.byId.get(selectedId) ?? null) : null;
  const virtualized = rows.length > VIRTUALIZE_ABOVE;
  const virtualizer = useVirtualizer({
    count: virtualized ? rows.length : 0,
    getScrollElement: () => listRef.current,
    estimateSize: (index) => (rows[index]?.type === "header" ? HEADER_HEIGHT : ROW_HEIGHT),
    // Sizes are cached per row, not per position, since opening a node shifts the rows.
    getItemKey: (index) => rows[index]?.key ?? index,
    overscan: 8,
  });

  // Keep the keyboard highlight in view: focus stays in the search box, so the
  // list never scrolls to it on its own.
  useEffect(() => {
    if (rows.length === 0) return;
    if (virtualized) virtualizer.scrollToIndex(safeActive, { align: "auto" });
    else
      document
        .getElementById(`${listId}-row-${safeActive}`)
        ?.scrollIntoView?.({ block: "nearest" });
    // The virtualizer object is stable enough; the index is what moves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [safeActive, virtualized, rows.length]);

  // The proj4 definition of the selected EPSG system, from the tables the app already bundles.
  const [definition, setDefinition] = useState<string | null>(null);
  useEffect(() => {
    setDefinition(null);
    if (!selected || selected.authority !== "EPSG") return;
    let cancelled = false;
    // The tables load on demand, so a failed chunk leaves the sheet without a definition.
    void resolveEpsgProjection(selected.code)
      .then((projection) => {
        if (!cancelled) setDefinition(projection?.definition ?? null);
      })
      .catch(() => {
        if (!cancelled) setDefinition(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selected]);

  const apply = (record: CrsRecord) => {
    if (!crsFieldAccepts(record, constraint)) return;
    addRecent(record.id);
    onSelect(record);
    onOpenChange(false);
  };
  const activate = (record: CrsRecord | undefined) => {
    if (!record) return;
    if (selectedId === record.id) apply(record);
    else setSelectedId(record.id);
  };

  const toggleNode = (key: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  // Left and right open, close and step through the tree, as the tree pattern does. Only
  // in an empty search box, where they have no text to move through.
  const onTreeArrow = (event: React.KeyboardEvent<HTMLInputElement>): boolean => {
    if (!browsing || query !== "") return false;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
    const rtl = i18n.dir() === "rtl";
    const openKey = rtl ? "ArrowLeft" : "ArrowRight";
    const closeKey = rtl ? "ArrowRight" : "ArrowLeft";
    const row = rows[safeActive];
    if (!row || !("level" in row) || (event.key !== openKey && event.key !== closeKey)) {
      return false;
    }
    event.preventDefault();
    if (event.key === openKey) {
      if (row.type !== "header") return true;
      if (!row.expanded) toggleNode(row.key);
      else setActiveIndex(safeActive + 1);
    } else if (row.type === "header" && row.expanded) {
      toggleNode(row.key);
    } else {
      for (let index = safeActive - 1; index >= 0; index--) {
        const above = rows[index];
        if ("level" in above && above.level < row.level) {
          setActiveIndex(index);
          break;
        }
      }
    }
    return true;
  };

  const onSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    // Enter that confirms an input-method candidate is not a command. WebKit reports it with
    // keyCode 229 and isComposing already false.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (onTreeArrow(event)) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex(Math.min(safeActive + 1, Math.max(rows.length - 1, 0)));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex(Math.max(safeActive - 1, 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const row = rows[safeActive];
      if (row?.type === "header") {
        toggleNode(row.key);
        return;
      }
      const direct = registry ? crsRecordFor(registry, query) : undefined;
      const step = crsEnterStep(direct, records, row?.record);
      if (step.action === "apply") apply(step.record);
      else if (step.action === "activate") activate(step.record);
    }
  };

  // The search box owns the keys, so a click in the list leaves them there, or hands them
  // back when a filter button had them.
  const keepSearchFocus = (event: React.MouseEvent) => {
    event.preventDefault();
    // Scrolling to it would move the row from under the pointer and lose the click.
    searchRef.current?.focus({ preventScroll: true });
  };

  const renderRow = (
    row: (typeof rows)[number],
    index: number,
    style?: React.CSSProperties,
  ): ReactElement => {
    const isActive = index === safeActive;
    const id = `${listId}-row-${index}`;
    const indent =
      "level" in row ? { paddingInlineStart: `${0.25 + (row.level - 1) * 0.9}rem` } : undefined;
    if (row.type === "header") {
      return (
        <div
          key={row.key}
          id={id}
          role="treeitem"
          aria-level={row.level}
          aria-posinset={row.position}
          aria-setsize={row.size}
          aria-expanded={row.expanded}
          tabIndex={-1}
          style={{ height: HEADER_HEIGHT, ...style, ...indent }}
          className={cn(
            "flex cursor-pointer items-center gap-1 pe-2 text-xs font-medium hover:bg-accent/60",
            isActive && "bg-accent",
            style && "absolute inset-x-0 top-0",
          )}
          onMouseDown={keepSearchFocus}
          onClick={() => {
            setActiveIndex(index);
            toggleNode(row.key);
          }}
        >
          <ChevronRight
            className={cn("h-3.5 w-3.5 shrink-0", row.expanded ? "rotate-90" : "rtl:-scale-x-100")}
            aria-hidden="true"
          />
          <span className="truncate">{row.label}</span>
          <span className="shrink-0 tabular-nums text-muted-foreground">{row.count}</span>
        </div>
      );
    }
    const { record } = row;
    const starred = favorites.includes(record.id);
    return (
      <div
        key={row.key}
        style={{ ...style, ...indent }}
        className={cn(
          "flex items-center gap-1 pe-2",
          isActive && "bg-accent",
          selectedId === record.id && "ring-1 ring-inset ring-primary",
          style && "absolute inset-x-0 top-0",
        )}
      >
        {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions -- the role is
            "treeitem" or "option", both interactive; the rule cannot read the ternary. */}
        <div
          id={id}
          role={browsing ? "treeitem" : "option"}
          aria-selected={selectedId === record.id}
          aria-level={"level" in row ? row.level : undefined}
          aria-setsize={"size" in row ? row.size : records.length}
          aria-posinset={"position" in row ? row.position : index + 1}
          tabIndex={-1}
          className="min-w-0 flex-1 cursor-pointer py-1 text-start text-xs hover:bg-accent/60"
          onMouseDown={keepSearchFocus}
          onClick={() => {
            setActiveIndex(index);
            setSelectedId(record.id);
          }}
          onDoubleClick={() => apply(record)}
        >
          <div className="flex items-baseline justify-between gap-2">
            <span className="truncate">{record.name}</span>
            <span className="shrink-0 tabular-nums text-muted-foreground">{record.id}</span>
          </div>
          <div className="truncate text-[11px] text-muted-foreground">
            {record.method ?? t(`crsExplorer.kind.${record.kind}`)}
            {record.area ? ` · ${record.area.name}` : ""}
          </div>
        </div>
        {/* A pointer shortcut only: a listbox may hold nothing but options, so this is
            hidden from assistive technology and out of the tab order (the list may be
            windowed). The details sheet has the star everyone can reach. */}
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          aria-pressed={starred}
          aria-label={t(starred ? "crsExplorer.unfavorite" : "crsExplorer.favorite", {
            name: record.name,
          })}
          className="shrink-0 rounded p-1 text-muted-foreground hover:text-foreground"
          onMouseDown={keepSearchFocus}
          onClick={() => toggleFavorite(record.id)}
        >
          <Star
            className={cn("h-3.5 w-3.5", starred && "fill-amber-400 text-amber-500")}
            aria-hidden="true"
          />
        </button>
      </div>
    );
  };

  const filterButton = (label: string, active: boolean, onClick: () => void) => (
    <Button
      key={label}
      type="button"
      size="sm"
      variant={active ? "default" : "outline"}
      aria-pressed={active}
      className="h-7 px-2 text-xs"
      onClick={onClick}
    >
      {label}
    </Button>
  );

  const showKindFilter = allowedKinds.length > 1;
  const showAuthorityFilter = allowedAuthorities.length > 1;
  const starredSelected = selected ? favorites.includes(selected.id) : false;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-5xl" onCloseAutoFocus={props.onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{t("crsExplorer.description")}</DialogDescription>
        </DialogHeader>

        <div className="grid min-h-0 gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
          <div className="grid min-w-0 content-start gap-2">
            <div className="relative">
              <Search
                className="pointer-events-none absolute start-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                ref={searchRef}
                type="text"
                role="combobox"
                aria-expanded
                aria-haspopup={browsing ? "tree" : "listbox"}
                aria-controls={rows.length > 0 ? listId : undefined}
                aria-activedescendant={rows.length > 0 ? `${listId}-row-${safeActive}` : undefined}
                aria-label={t("crsExplorer.searchLabel")}
                placeholder={t("crsExplorer.searchPlaceholder")}
                className="ps-8"
                autoFocus
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setActiveIndex(0);
                }}
                onKeyDown={onSearchKeyDown}
              />
            </div>

            <div
              className="flex flex-wrap gap-1.5"
              role="group"
              aria-label={t("crsExplorer.filters")}
            >
              {showKindFilter
                ? [
                    filterButton(t("crsExplorer.all"), kindFilter === "all", () =>
                      setKindFilter("all"),
                    ),
                    ...allowedKinds.map((kind) =>
                      filterButton(t(`crsExplorer.kind.${kind}`), kindFilter === kind, () =>
                        setKindFilter(kind),
                      ),
                    ),
                  ]
                : null}
              {showAuthorityFilter
                ? allowedAuthorities.map((authority) =>
                    filterButton(authority, authorityFilter === authority, () =>
                      setAuthorityFilter(authorityFilter === authority ? "all" : authority),
                    ),
                  )
                : null}
              {filterButton(t("crsExplorer.onlyFavorites"), onlyFavorites, () =>
                setOnlyFavorites((value) => !value),
              )}
              {filterButton(t("crsExplorer.onlyRecent"), onlyRecent, () =>
                setOnlyRecent((value) => !value),
              )}
              {mapCenter
                ? filterButton(t("crsExplorer.coversCenter"), coversCenter, () =>
                    setCoversCenter((value) => !value),
                  )
                : null}
            </div>

            <p className="text-xs text-muted-foreground" aria-live="polite">
              {registry
                ? browsing
                  ? t("crsExplorer.browseCount", { count: records.length })
                  : t("crsExplorer.resultCount", { count: records.length })
                : loadError
                  ? t("crsExplorer.loadError")
                  : t("crsExplorer.loading")}
            </p>

            {onlyRecent && recent.length > 0 ? (
              <div>
                <Button type="button" variant="outline" size="sm" onClick={clearRecent}>
                  {t("crsExplorer.clearRecent")}
                </Button>
              </div>
            ) : null}

            {registry && records.length === 0 ? (
              <p className="rounded-md border p-3 text-xs text-muted-foreground">
                {t("crsExplorer.noResults")}
              </p>
            ) : (
              <div
                ref={listRef}
                id={listId}
                role={browsing ? "tree" : "listbox"}
                aria-label={t("crsExplorer.listLabel")}
                className="relative h-[min(24rem,45dvh)] overflow-y-auto rounded-md border"
              >
                {virtualized ? (
                  <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
                    {virtualizer.getVirtualItems().map((item) =>
                      renderRow(rows[item.index], item.index, {
                        height: item.size,
                        transform: `translateY(${item.start}px)`,
                      }),
                    )}
                  </div>
                ) : (
                  rows.map((row, index) => renderRow(row, index))
                )}
              </div>
            )}
          </div>

          <div className="grid min-w-0 content-start gap-3">
            {selected ? (
              <>
                <div>
                  <h3 className="break-words text-sm font-semibold">{selected.name}</h3>
                  <p className="text-xs tabular-nums text-muted-foreground">
                    {selected.id} · {t(`crsExplorer.kind.${selected.kind}`)}
                  </p>
                </div>
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
                  {selected.method ? (
                    <>
                      <dt className="text-muted-foreground">{t("crsExplorer.details.method")}</dt>
                      <dd>{selected.method}</dd>
                    </>
                  ) : null}
                  <dt className="text-muted-foreground">{t("crsExplorer.details.area")}</dt>
                  <dd>{selected.area?.name ?? t("crsExplorer.details.noArea")}</dd>
                  {selected.area?.bounds ? (
                    <>
                      <dt className="text-muted-foreground">{t("crsExplorer.details.box")}</dt>
                      <dd className="tabular-nums" dir="ltr">
                        {t("crsExplorer.details.boxValue", {
                          west: selected.area.bounds[0],
                          south: selected.area.bounds[1],
                          east: selected.area.bounds[2],
                          north: selected.area.bounds[3],
                        })}
                        {selected.area.bounds[0] > selected.area.bounds[2]
                          ? ` · ${t("crsExplorer.details.crossesAntimeridian")}`
                          : ""}
                      </dd>
                    </>
                  ) : null}
                  {definition ? (
                    <>
                      <dt className="text-muted-foreground">
                        {t("crsExplorer.details.definition")}
                      </dt>
                      <dd className="break-all font-mono text-[11px]" dir="ltr">
                        {definition}
                      </dd>
                    </>
                  ) : null}
                </dl>
                {selected.area?.bounds && coverageIsDrawable(selected.area.bounds) ? (
                  <CrsCoverageMap bounds={selected.area.bounds} />
                ) : null}
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-pressed={starredSelected}
                    onClick={() => toggleFavorite(selected.id)}
                  >
                    <Star
                      className={cn(
                        "h-3.5 w-3.5",
                        starredSelected && "fill-amber-400 text-amber-500",
                      )}
                      aria-hidden="true"
                    />
                    {t(
                      starredSelected
                        ? "crsExplorer.removeFavoriteShort"
                        : "crsExplorer.addFavoriteShort",
                    )}
                  </Button>
                  <Button type="button" size="sm" onClick={() => apply(selected)}>
                    {t("crsExplorer.use", { id: selected.id })}
                  </Button>
                </div>
              </>
            ) : (
              <p className="text-xs text-muted-foreground">{t("crsExplorer.selectHint")}</p>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
