import { DIGIPIN_PLUGIN_ID } from "../plugin-ids";
export { DIGIPIN_PLUGIN_ID } from "../plugin-ids";
import { defineBuiltInPlugin, builtInPluginMetadata } from "../builtin-plugin-metadata";
import type { Feature, FeatureCollection, Polygon } from "geojson";
import {
  DIGIPIN_BOUNDS,
  DIGIPIN_CHILDREN_PER_CELL,
  MAX_DIGIPIN_LEVEL,
  MIN_DIGIPIN_LEVEL,
  decodeDigipin,
  digipinCellSize,
  encodeDigipin,
} from "../digipin";
export {
  DIGIPIN_ALPHABET,
  DIGIPIN_BOUNDS,
  DIGIPIN_CHILDREN_PER_CELL,
  DIGIPIN_GRID,
  MAX_DIGIPIN_LEVEL,
  MIN_DIGIPIN_LEVEL,
  decodeDigipin,
  digipinCellSize,
  encodeDigipin,
  isInDigipinBounds,
  type DigipinCell,
} from "../digipin";
import {
  createGridPlugin,
  formatCenter,
  type GridLabelsBase,
  type GridSettingsBase,
} from "./grid-plugin-factory";

export const DIGIPIN_VIEWPORT_CELL_LIMIT = 20_000;

export interface DigipinGridSettings extends GridSettingsBase {
  resolution: number;
  includeParent: boolean;
}

export const DEFAULT_DIGIPIN_GRID_SETTINGS: DigipinGridSettings = {
  autoResolution: true,
  resolution: 1,
  fillColor: "#ff6b00",
  fillOpacity: 0.08,
  lineColor: "#ff6b00",
  lineWidth: 1,
  showLabels: true,
  includeNeighbors: false,
  includeParent: false,
};

export interface DigipinLabels extends GridLabelsBase {
  includeParent: string;
}

export const DEFAULT_DIGIPIN_LABELS: DigipinLabels = {
  title: "DIGIPIN",
  controlTitle: "DIGIPIN settings",
  autoResolution: "Automatic resolution",
  resolution: "Level",
  cellCount: (count) => `${count.toLocaleString()} cells in view`,
  tooManyCells: (limit) =>
    `This view exceeds the ${limit.toLocaleString()} cell limit. Zoom in or lower the level.`,
  fillColor: "Fill color",
  fillOpacity: "Fill opacity",
  lineColor: "Outline color",
  lineWidth: "Outline width",
  showLabels: "Show cell IDs",
  identifyHint: "Click inside the India Post DIGIPIN extent to identify a cell.",
  selectedCell: "Selected cell",
  noSelection: "No cell selected",
  copyId: "Copy ID",
  parent: "Parent",
  children: "Children",
  neighbors: "Neighbors",
  center: "Center",
  zoomToCell: "Zoom to cell",
  addAsLayer: "Add grid as layer",
  exportGeoJson: "Export GeoJSON",
  exportCsv: "Export CSV",
  includeNeighbors: "Include selected cell neighbors",
  includeParent: "Include selected cell parent",
};

export function digipinCellFeature(cell: string): Feature<Polygon> {
  const decoded = decodeDigipin(cell);
  if (!decoded) throw new RangeError(`Invalid DIGIPIN: ${cell}`);
  const [west, south, east, north] = decoded.bbox;
  return {
    type: "Feature",
    id: decoded.code,
    properties: {
      digipin: decoded.code,
      level: decoded.level,
      resolution: decoded.level,
      center_lat: decoded.latitudeCenter,
      center_lng: decoded.longitudeCenter,
    },
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [west, south],
          [east, south],
          [east, north],
          [west, north],
          [west, south],
        ],
      ],
    },
  };
}

/** Fill the part of a viewport intersecting India Post's official extent. */
export function digipinGridForBounds(
  bounds: [number, number, number, number],
  level: number,
  limit = DIGIPIN_VIEWPORT_CELL_LIMIT,
): FeatureCollection<Polygon> {
  const size = digipinCellSize(level);
  const west = Math.max(bounds[0], DIGIPIN_BOUNDS[0]);
  const south = Math.max(bounds[1], DIGIPIN_BOUNDS[1]);
  const east = Math.min(bounds[2], DIGIPIN_BOUNDS[2]);
  const north = Math.min(bounds[3], DIGIPIN_BOUNDS[3]);
  if (west >= east || south >= north) return { type: "FeatureCollection", features: [] };

  const cellsPerAxis = 4 ** level;
  const startColumn = Math.max(0, Math.floor((west - DIGIPIN_BOUNDS[0]) / size));
  const endColumn = Math.min(cellsPerAxis - 1, Math.ceil((east - DIGIPIN_BOUNDS[0]) / size) - 1);
  const startRow = Math.max(0, Math.floor((south - DIGIPIN_BOUNDS[1]) / size));
  const endRow = Math.min(cellsPerAxis - 1, Math.ceil((north - DIGIPIN_BOUNDS[1]) / size) - 1);
  const count = (endColumn - startColumn + 1) * (endRow - startRow + 1);
  if (count > limit) throw new RangeError(`DIGIPIN cell limit exceeded: ${limit}`);

  const features: Feature<Polygon>[] = [];
  for (let column = startColumn; column <= endColumn; column += 1) {
    for (let row = startRow; row <= endRow; row += 1) {
      const longitude = DIGIPIN_BOUNDS[0] + (column + 0.5) * size;
      const latitude = DIGIPIN_BOUNDS[1] + (row + 0.5) * size;
      const cell = encodeDigipin(latitude, longitude, level);
      if (cell) features.push(digipinCellFeature(cell));
    }
  }
  return { type: "FeatureCollection", features };
}

export function digipinParentCell(cell: string): string | null {
  const decoded = decodeDigipin(cell);
  return decoded && decoded.level > MIN_DIGIPIN_LEVEL ? decoded.code.slice(0, -1) : null;
}

/** The cell plus its in-bounds north/south/east/west neighbors. */
export function digipinNeighborCells(cell: string): string[] {
  const decoded = decodeDigipin(cell);
  if (!decoded) return [];
  const size = digipinCellSize(decoded.level);
  const result = new Set<string>([decoded.code]);
  for (const [latitudeOffset, longitudeOffset] of [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
  ] as const) {
    const neighbor = encodeDigipin(
      decoded.latitudeCenter + latitudeOffset * size,
      decoded.longitudeCenter + longitudeOffset * size,
      decoded.level,
    );
    if (neighbor) result.add(neighbor);
  }
  return [...result];
}

export function digipinResolutionForZoom(zoom: number): number {
  return Math.min(MAX_DIGIPIN_LEVEL, Math.max(MIN_DIGIPIN_LEVEL, Math.floor((zoom - 3) / 2) + 1));
}

export function digipinLabelMinZoom(level: number): number {
  return Math.min(22, Math.max(2, level * 2 + 1));
}

const grid = createGridPlugin<DigipinGridSettings, DigipinLabels>({
  id: DIGIPIN_PLUGIN_ID,
  name: builtInPluginMetadata("maplibre-digipin").name,
  slug: "digipin",
  parentKey: "includeParent",
  defaultSettings: DEFAULT_DIGIPIN_GRID_SETTINGS,
  defaultLabels: DEFAULT_DIGIPIN_LABELS,
  resolutionControl: { kind: "range", min: MIN_DIGIPIN_LEVEL, max: MAX_DIGIPIN_LEVEL },
  viewportCellLimit: DIGIPIN_VIEWPORT_CELL_LIMIT,
  resolutionForZoom: digipinResolutionForZoom,
  labelMinZoom: digipinLabelMinZoom,
  gridForBounds: digipinGridForBounds,
  cellFeature: digipinCellFeature,
  cellAtLngLat: (longitude, latitude, level) => encodeDigipin(latitude, longitude, level),
  reindexCell: (cell, level) => {
    const decoded = decodeDigipin(cell);
    return decoded
      ? (encodeDigipin(decoded.latitudeCenter, decoded.longitudeCenter, level) ?? cell)
      : cell;
  },
  neighborCells: (cell) => digipinNeighborCells(cell).filter((neighbor) => neighbor !== cell),
  parentCells: (cell) => {
    const parent = digipinParentCell(cell);
    return parent ? [parent] : [];
  },
  cellBounds: (cell) => decodeDigipin(cell)?.bbox ?? null,
  cellDetails: (cell, labels) => {
    const decoded = decodeDigipin(cell);
    if (!decoded) return null;
    const rows: Array<[string, string]> = [
      [labels.resolution, String(decoded.level)],
      [labels.center, formatCenter(decoded.latitudeCenter, decoded.longitudeCenter)],
    ];
    const parent = digipinParentCell(cell);
    if (parent) rows.push([labels.parent, parent]);
    if (decoded.level < MAX_DIGIPIN_LEVEL) {
      rows.push([labels.children, String(DIGIPIN_CHILDREN_PER_CELL)]);
    }
    return rows;
  },
  idProperty: "digipin",
  csvColumns: ["digipin", "resolution", "center_lat", "center_lng"],
  layerName: (level) => `DIGIPIN (level ${level})`,
  exportBaseName: (level) => `digipin-l${level}`,
});

export const maplibreDigipinPlugin = defineBuiltInPlugin("maplibre-digipin", grid.plugin);
export const setDigipinLabels = grid.setLabels;
export const getDigipinGridSettings = grid.getSettings;
export const setDigipinGridSettings = grid.setSettings;
export const normalizeDigipinGridSettings = grid.normalizeSettings;
