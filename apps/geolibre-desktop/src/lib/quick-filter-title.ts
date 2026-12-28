import type { LayerQuickFilter, LayerStyle } from "@geolibre/core";

/**
 * The first and last day of an ISO period: a year (`2024`), a month (`2024-05`)
 * or a single day.
 *
 * @param period - The leading part of an ISO date.
 * @returns The bounds of a date quick filter that keeps exactly that period.
 */
export function periodBounds(period: string): { start: string; end: string } {
  if (period.length === 4) return { start: `${period}-01-01`, end: `${period}-12-31` };
  if (period.length === 7) {
    const [year, month] = period.split("-").map(Number);
    // `Date.UTC` reads the years 0 to 99 as 1900 to 1999, and the calendar
    // repeats every 400 years.
    const lastDay = new Date(Date.UTC(2000 + (year % 400), month, 0)).getUTCDate();
    return { start: `${period}-01`, end: `${period}-${lastDay}` };
  }
  return { start: period, end: period };
}

/** "2024", "May 2024" or "May 17, 2024" for a whole period, else both days. */
function dateTitle(start: string, end: string, locale: string): string {
  const period = [start.slice(0, 4), start.slice(0, 7), start].find((candidate) => {
    const bounds = periodBounds(candidate);
    return bounds.start === start && bounds.end === end;
  });
  const day = new Date(`${start}T00:00:00Z`);
  if (!period || Number.isNaN(day.getTime())) return `${start} – ${end}`;
  if (period.length === 4) return period;
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    ...(period.length === 10 ? { day: "numeric" } : {}),
    timeZone: "UTC",
  }).format(day);
}

/**
 * What a quick filter keeps, as a short title for the map it narrows.
 *
 * @param filter - The filter to name.
 * @param style - The layer's style. When it colors the layer by the filtered
 *   field, a value gets the name its class has in the legend.
 * @param blank - The translated name for features without a value.
 * @param locale - The interface language, for month names.
 * @returns The title, or the field's name for a filter no single map is made of.
 */
export function quickFilterTitle(
  filter: LayerQuickFilter,
  style: LayerStyle | undefined,
  blank: string,
  locale: string,
): string {
  if (filter.kind === "categorical") {
    const stops =
      style?.vectorStyleMode === "categorized" && style.vectorStyleProperty === filter.field
        ? style.vectorStyleStops
        : [];
    const titles = (filter.values ?? []).map((value) => {
      const stop = stops.find((candidate) => String(candidate.value) === String(value));
      return stop?.label?.trim() || String(value);
    });
    if (filter.includeBlank) titles.push(blank);
    return titles.join(", ");
  }
  if (filter.kind === "date" && filter.start && filter.end) {
    return dateTitle(filter.start, filter.end, locale);
  }
  return filter.field;
}
