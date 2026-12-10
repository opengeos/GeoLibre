// The rows of the CRS explorer's browse tree, built as a flat list so the one
// virtualized list can draw any expansion state: "By type" (geographic, and
// projected by method) and "By place" (read from the area-of-use name).

import type { CrsRecord } from "./crs-registry";

/** A group heading the user can open and close. */
export interface BrowseHeaderRow {
  type: "header";
  /** Stable id of the node, used for the expanded set and as the row's key. */
  key: string;
  /** Depth in the tree, 1-based. */
  level: number;
  /** 1-based place among its siblings, and how many siblings there are. */
  position: number;
  size: number;
  label: string;
  count: number;
  expanded: boolean;
}

/** A system under its group. */
export interface BrowseRecordRow {
  type: "record";
  key: string;
  level: number;
  position: number;
  size: number;
  record: CrsRecord;
}

export type BrowseRow = BrowseHeaderRow | BrowseRecordRow;

/** Section and group names, passed in so the caller translates them. */
export interface BrowseLabels {
  byType: string;
  byPlace: string;
  geographic: string;
  projected: string;
  /** For the projected systems whose source names no method. */
  noMethod: string;
}

const METHODS = "type/projected/method:";
const NO_METHOD = "type/projected/no-method";

/**
 * The place an area-of-use name opens with: the text before the first ` - `,
 * `,` or `;`, without a closing period (`Colombia - onshore ...` is Colombia,
 * `World.` is World). This reads only what the name says; it never guesses a
 * country from other words, so a name that does not open with a place is the
 * whole name.
 *
 * @param areaName - An area-of-use name.
 * @returns The leading place text.
 */
export function placeOfArea(areaName: string): string {
  const head = areaName.split(/\s+-\s+|[,;]/)[0].trim();
  return (head || areaName.trim()).replace(/\.$/, "");
}

function groupBy(
  records: readonly CrsRecord[],
  keyOf: (record: CrsRecord) => string | null,
): [string, CrsRecord[]][] {
  const groups = new Map<string, CrsRecord[]>();
  for (const record of records) {
    const key = keyOf(record);
    if (key === null) continue;
    const list = groups.get(key);
    if (list) list.push(record);
    else groups.set(key, [record]);
  }
  return [...groups];
}

/** A node before it is flattened: either a group of nodes or a list of systems. */
interface Node {
  key: string;
  label: string;
  count: number;
  children: Node[] | CrsRecord[];
}

function typeNodes(records: readonly CrsRecord[], labels: BrowseLabels): Node[] {
  const geographic = records.filter((record) => record.kind === "geographic");
  const projected = records.filter((record) => record.kind === "projected");
  // Largest method first, so the common ones are at the top.
  const methods: Node[] = groupBy(projected, (record) => record.method || null)
    .sort(([a, x], [b, y]) => y.length - x.length || a.localeCompare(b))
    .map(([method, list]) => ({
      key: `${METHODS}${method}`,
      label: method,
      count: list.length,
      children: list,
    }));
  const rest = projected.filter((record) => !record.method);
  if (rest.length > 0) {
    methods.push({ key: NO_METHOD, label: labels.noMethod, count: rest.length, children: rest });
  }
  const kinds: Node[] = [
    {
      key: "type/geographic",
      label: labels.geographic,
      count: geographic.length,
      children: geographic,
    },
    { key: "type/projected", label: labels.projected, count: projected.length, children: methods },
  ];
  return kinds.filter((node) => node.count > 0);
}

function placeNodes(records: readonly CrsRecord[]): Node[] {
  return groupBy(records, (record) => (record.area ? placeOfArea(record.area.name) : null))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([place, list]) => ({
      key: `place/${place}`,
      label: place,
      count: list.length,
      children: list,
    }));
}

/**
 * Build the visible rows of the browse tree. Empty groups are left out, so a
 * field that takes only projected systems never shows a "Geographic" group.
 *
 * @param records - The systems the field and the filters leave in play.
 * @param expanded - Keys of the open nodes.
 * @param labels - Translated names.
 * @returns The rows in display order.
 */
export function buildBrowseRows(
  records: readonly CrsRecord[],
  expanded: ReadonlySet<string>,
  labels: BrowseLabels,
): BrowseRow[] {
  const rows: BrowseRow[] = [];
  const add = (nodes: Node[], level: number) => {
    nodes.forEach((node, index) => {
      const open = expanded.has(node.key);
      rows.push({
        type: "header",
        key: node.key,
        level,
        position: index + 1,
        size: nodes.length,
        label: node.label,
        count: node.count,
        expanded: open,
      });
      if (!open) return;
      if (node.children.length > 0 && "children" in node.children[0]) {
        add(node.children as Node[], level + 1);
        return;
      }
      (node.children as CrsRecord[]).forEach((record, position) => {
        rows.push({
          type: "record",
          key: `${node.key}/${record.id}`,
          level: level + 1,
          position: position + 1,
          size: node.children.length,
          record,
        });
      });
    });
  };
  const places = placeNodes(records);
  const sections: Node[] = [
    {
      key: "type",
      label: labels.byType,
      count: records.length,
      children: typeNodes(records, labels),
    },
    {
      key: "place",
      label: labels.byPlace,
      count: places.reduce((total, node) => total + node.count, 0),
      children: places,
    },
  ];
  add(
    sections.filter((node) => node.count > 0),
    1,
  );
  return rows;
}

/**
 * The nodes to open so a system shows under "By type".
 *
 * @param record - A system.
 * @returns The keys of its ancestors.
 */
export function browsePathOf(record: CrsRecord): string[] {
  if (record.kind === "geographic") return ["type", "type/geographic"];
  return ["type", "type/projected", record.method ? `${METHODS}${record.method}` : NO_METHOD];
}
