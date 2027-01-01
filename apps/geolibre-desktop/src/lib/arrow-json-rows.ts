import { DataType, TimeUnit, type Data, type Table } from "apache-arrow";
import { decodeArrowDecimal } from "./arrow-decimal";

/**
 * Reads one non-null cell of a column chunk. Returns undefined when the value
 * cannot be written the way the engine's own JSON writer does.
 */
type CellReader = (chunk: Data, index: number, value: unknown) => unknown;

const UNITS_PER_SECOND: Record<TimeUnit, bigint> = {
  [TimeUnit.SECOND]: 1n,
  [TimeUnit.MILLISECOND]: 1_000n,
  [TimeUnit.MICROSECOND]: 1_000_000n,
  [TimeUnit.NANOSECOND]: 1_000_000_000n,
};

/** `Date#toISOString` switches to a signed six-digit year outside 0000-9999. */
function isoString(epochMs: number): string | undefined {
  const date = new Date(epochMs);
  const year = date.getUTCFullYear();
  return year >= 0 && year <= 9999 ? date.toISOString() : undefined;
}

/**
 * Format an epoch count as `YYYY-MM-DDTHH:MM:SS`, followed by 3, 6 or 9
 * fraction digits when there is a fraction.
 */
function formatTimestamp(epoch: bigint, unitsPerSecond: bigint): string | undefined {
  let seconds = epoch / unitsPerSecond;
  let rest = epoch % unitsPerSecond;
  if (rest < 0n) {
    seconds -= 1n;
    rest += unitsPerSecond;
  }
  const iso = isoString(Number(seconds) * 1000)?.slice(0, 19);
  if (!iso || rest === 0n) return iso;
  const nanos = String(rest * (1_000_000_000n / unitsPerSecond)).padStart(9, "0");
  return `${iso}.${nanos.replace(/^(\d{3}|\d{6})0+$/, "$1")}`;
}

/** Widen a FLOAT without exposing its rounding: 1.1, not 1.100000023841858. */
function shortestFloat32(value: number): number {
  for (let digits = 1; digits < 9; digits += 1) {
    const candidate = Number(value.toPrecision(digits));
    if (Math.fround(candidate) === value) return candidate;
  }
  return Number(value.toPrecision(9));
}

/** The reader for a column type, or null when the type is not covered. */
function cellReader(type: DataType): CellReader | null {
  if (DataType.isDictionary(type)) {
    return DataType.isUtf8(type.dictionary) ? (_chunk, _index, value) => value : null;
  }
  if (
    DataType.isNull(type) ||
    DataType.isBool(type) ||
    DataType.isInt(type) ||
    DataType.isUtf8(type) ||
    DataType.isLargeUtf8(type) ||
    DataType.isUtf8View(type)
  ) {
    return (_chunk, _index, value) => value;
  }
  if (DataType.isFloat(type)) {
    // JSON has no NaN or Infinity, so the engine writes null for them.
    if (type.ArrayType === Float64Array) {
      return (_chunk, _index, value) => (Number.isFinite(value) ? value : null);
    }
    if (type.ArrayType === Float32Array) {
      return (_chunk, _index, value) =>
        Number.isFinite(value) ? shortestFloat32(value as number) : null;
    }
    return null;
  }
  if (DataType.isDecimal(type) && type.scale >= 0) {
    return (_chunk, _index, value) => decodeArrowDecimal(value, type.scale);
  }
  if (DataType.isDate(type) && type.ArrayType === Int32Array) {
    return (_chunk, _index, value) => isoString(Number(value))?.slice(0, 10);
  }
  if (DataType.isTimestamp(type) && !type.timezone) {
    const unitsPerSecond = UNITS_PER_SECOND[type.unit];
    // Read the stored integer: the vector's own getter returns milliseconds as
    // a double, which drops the nanoseconds. Arrow trims `values` when it slices
    // a chunk, so the index needs no `chunk.offset`.
    return (chunk, index) =>
      formatTimestamp((chunk.values as BigInt64Array)[index], unitsPerSecond);
  }
  return null;
}

/**
 * Read an Arrow result into the row objects CereusDB's `sqlJSON` returns for the
 * same statement, so the statement does not have to run a second time.
 *
 * Nulls are left out of a row, and a repeated column name keeps its last
 * non-null value, both as in `sqlJSON`. 64-bit integers come back as `bigint`,
 * with the digits that JSON numbers lose.
 *
 * @param table The decoded Arrow result.
 * @returns One object per row, or null when a column holds a type or value this
 *   reader does not cover (nested, binary, interval, time zone, ...).
 */
export function arrowTableToJsonRows(table: Table): Record<string, unknown>[] | null {
  const readers: CellReader[] = [];
  for (const field of table.schema.fields) {
    const reader = cellReader(field.type);
    if (!reader) return null;
    readers.push(reader);
  }

  const rows = Array.from({ length: table.numRows }, (): Record<string, unknown> => ({}));
  for (const [column, field] of table.schema.fields.entries()) {
    const vector = table.getChildAt(column);
    if (!vector) return null;
    const name = String(field.name);
    let rowIndex = 0;
    for (const chunk of vector.data) {
      for (let index = 0; index < chunk.length; index += 1, rowIndex += 1) {
        const value = vector.get(rowIndex);
        if (value === null || value === undefined) continue;
        const cell = readers[column](chunk, index, value);
        if (cell === undefined) return null;
        rows[rowIndex][name] = cell;
      }
    }
  }
  return rows;
}
