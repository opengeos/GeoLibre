/**
 * List a zip archive's entry paths from its central directory, reading only
 * the end of the archive (a byte-range reader), never the whole file. Shared by
 * the plugin file-drop hints and the IMDF detection (issue #3341), so a large
 * shapefile zip is ruled out without being read.
 */

export type ReadRange = (offset: number, length: number) => Promise<Uint8Array>;

const EOCD_SIGNATURE = 0x06054b50;
const EOCD_SIZE = 22;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_LOCATOR_SIZE = 20;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP64_EOCD_SIZE = 56;
const CENTRAL_ENTRY_SIGNATURE = 0x02014b50;
const CENTRAL_ENTRY_SIZE = 46;
/** General purpose flag bit 11: the entry name is UTF-8 rather than CP437. */
const UTF8_NAME_FLAG = 0x0800;
/** The upper half (0x80-0xff) of code page 437, the zip default for names. */
const CP437_HIGH =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";
/** Longest possible zip comment plus the record that precedes it. */
const MAX_EOCD_SEARCH = 0xffff + EOCD_SIZE;
/** End-record candidates tried before giving up, so a hostile comment stays cheap. */
const MAX_EOCD_CANDIDATES = 16;
const UTF8_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});
/** A central directory beyond this is not a file a handler should inspect. */
const MAX_CENTRAL_DIRECTORY_BYTES = 16 * 1024 * 1024;

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function decodeCp437(bytes: Uint8Array): string {
  let name = "";
  for (const byte of bytes)
    name += byte < 0x80 ? String.fromCharCode(byte) : CP437_HIGH[byte - 0x80];
  return name;
}

/**
 * Decode an entry name. Flag bit 11 says UTF-8. Without it the zip default is
 * CP437, but some writers (macOS "Compress") store UTF-8 without the flag, so
 * a name that is valid UTF-8 is read as such before falling back to CP437.
 */
function decodeEntryName(name: Uint8Array, flags: number): string {
  if (flags & UTF8_NAME_FLAG) return UTF8_DECODER.decode(name);
  if (name.some((byte) => byte >= 0x80)) {
    try {
      return STRICT_UTF8_DECODER.decode(name);
    } catch {
      return decodeCp437(name);
    }
  }
  return decodeCp437(name);
}

/** Metadata parsed from a ZIP archive's End of Central Directory (or ZIP64 EOCD) record. */
export interface ZipCentralDirectoryInfo {
  /** Byte offset of the central directory within the archive. */
  offset: number;
  /** Byte length of the central directory. */
  length: number;
  /** Total entry count declared by the EOCD (or ZIP64 EOCD) record. */
  entryCount: number;
  /** Byte offset of the validated classic EOCD record within the archive. */
  eocdOffset: number;
}

interface ClassicEocdFields {
  diskEntryCount: number;
  entryCount: number;
  offset: number;
  length: number;
  recordOffset: number;
  needsZip64: boolean;
  maybeZip64: boolean;
}

/**
 * Scan the tail buffer for EOCD signature offsets, prioritizing records whose
 * declared comment length terminates cleanly at the end of the archive.
 */
function findEocdCandidates(tail: Uint8Array, tailView: DataView): number[] {
  const exact: number[] = [];
  const others: number[] = [];
  for (let eocd = tail.byteLength - EOCD_SIZE; eocd >= 0; eocd -= 1) {
    if (tailView.getUint32(eocd, true) !== EOCD_SIGNATURE) continue;
    const ends = eocd + EOCD_SIZE + tailView.getUint16(eocd + 20, true) === tail.byteLength;
    if (ends) exact.push(eocd);
    else others.push(eocd);
  }
  return [...exact.reverse(), ...others].slice(0, MAX_EOCD_CANDIDATES);
}

function parseClassicEocdFields(
  tailView: DataView,
  eocd: number,
  tailOffset: number,
): ClassicEocdFields | undefined {
  // A spanned / multi-disk archive cannot be unpacked by single-file handlers.
  const disk = tailView.getUint16(eocd + 4, true);
  const directoryDisk = tailView.getUint16(eocd + 6, true);
  if (disk !== 0 || directoryDisk !== 0) return undefined;

  const diskEntryCount = tailView.getUint16(eocd + 8, true);
  const entryCount = tailView.getUint16(eocd + 10, true);
  const recordOffset = tailOffset + eocd;
  const length = tailView.getUint32(eocd + 12, true);
  const offset = tailView.getUint32(eocd + 16, true);
  const needsZip64 = length === 0xffffffff || offset === 0xffffffff;
  const maybeZip64 = needsZip64 || diskEntryCount === 0xffff || entryCount === 0xffff;
  if (!maybeZip64) {
    if (diskEntryCount !== entryCount) return undefined;
    if (entryCount === 0 && length > 0) return undefined;
  }
  return { diskEntryCount, entryCount, offset, length, recordOffset, needsZip64, maybeZip64 };
}

function parseZip64LocatorBytes(locatorBytes: Uint8Array, size: number): number | undefined {
  if (locatorBytes.byteLength !== ZIP64_LOCATOR_SIZE) return undefined;
  const view = viewOf(locatorBytes);
  if (view.getUint32(0, true) !== ZIP64_LOCATOR_SIGNATURE) return undefined;
  // The locator names the disk of the ZIP64 record and the disk count.
  if (view.getUint32(4, true) !== 0) return undefined;
  if (view.getUint32(16, true) > 1) return undefined;
  const zip64Offset = Number(view.getBigUint64(8, true));
  if (!Number.isSafeInteger(zip64Offset) || zip64Offset + ZIP64_EOCD_SIZE > size) {
    return undefined;
  }
  return zip64Offset;
}

function parseZip64EocdRecord(
  zip64Bytes: Uint8Array,
  zip64Offset: number,
  classic: ClassicEocdFields,
): (ZipCentralDirectoryInfo & { recordOffset: number }) | undefined {
  if (zip64Bytes.byteLength !== ZIP64_EOCD_SIZE) return undefined;
  const zip64 = viewOf(zip64Bytes);
  if (zip64.getUint32(0, true) !== ZIP64_EOCD_SIGNATURE) return undefined;
  if (zip64.getUint32(16, true) !== 0 || zip64.getUint32(20, true) !== 0) return undefined;
  const diskEntryCount = Number(zip64.getBigUint64(24, true));
  const entryCount = Number(zip64.getBigUint64(32, true));
  const length = Number(zip64.getBigUint64(40, true));
  const offset = Number(zip64.getBigUint64(48, true));
  if (
    !Number.isSafeInteger(diskEntryCount) ||
    diskEntryCount !== entryCount ||
    !Number.isSafeInteger(entryCount) ||
    !Number.isSafeInteger(length) ||
    !Number.isSafeInteger(offset)
  ) {
    return undefined;
  }
  const resolvedDiskCount =
    classic.diskEntryCount === 0xffff ? diskEntryCount : classic.diskEntryCount;
  const resolvedTotalCount = classic.entryCount === 0xffff ? entryCount : classic.entryCount;
  if (resolvedDiskCount !== resolvedTotalCount) {
    return undefined;
  }
  // When the classic EOCD counts are not saturated (0xffff), ZIP64 writers may
  // leave the 64-bit count fields as 0; if populated, they must still agree.
  if (classic.entryCount !== 0xffff && entryCount !== 0 && entryCount !== resolvedTotalCount) {
    return undefined;
  }
  return {
    entryCount: resolvedTotalCount,
    offset,
    length,
    eocdOffset: classic.recordOffset,
    recordOffset: zip64Offset,
  };
}

/**
 * Synchronously locate and validate a ZIP archive's EOCD (and optional ZIP64
 * EOCD) metadata from an in-memory buffer, verifying that the central directory
 * offset points to a real central-directory header (or matches an empty archive).
 *
 * @param bytes - Full ZIP archive bytes.
 * @returns Validated central-directory metadata, or `undefined` if invalid.
 */
export function readZipCentralDirectoryInfo(
  bytes: Uint8Array,
): ZipCentralDirectoryInfo | undefined {
  const size = bytes.byteLength;
  if (size < EOCD_SIZE) return undefined;
  const tailLength = Math.min(size, MAX_EOCD_SEARCH);
  const tailOffset = size - tailLength;
  const tail = bytes.subarray(tailOffset);
  const tailView = viewOf(tail);
  const fullView = viewOf(bytes);

  for (const eocd of findEocdCandidates(tail, tailView)) {
    const classic = parseClassicEocdFields(tailView, eocd, tailOffset);
    if (!classic) continue;

    let resolved: (ZipCentralDirectoryInfo & { recordOffset: number }) | undefined;
    if (classic.maybeZip64) {
      // Read the ZIP64 locator from the full buffer so maximum-length 65,535-byte
      // archive comments (where eocd === 0 in `tail`) can still reach the locator.
      const locatorOffset = classic.recordOffset - ZIP64_LOCATOR_SIZE;
      if (locatorOffset >= 0) {
        const zip64Offset = parseZip64LocatorBytes(
          bytes.subarray(locatorOffset, locatorOffset + ZIP64_LOCATOR_SIZE),
          size,
        );
        if (zip64Offset !== undefined) {
          resolved = parseZip64EocdRecord(
            bytes.subarray(zip64Offset, zip64Offset + ZIP64_EOCD_SIZE),
            zip64Offset,
            classic,
          );
        }
      }
      if (!resolved) {
        if (classic.needsZip64 || classic.diskEntryCount !== classic.entryCount) continue;
        // When only entryCount is 0xffff and the 32-bit size/offset are non-sentinel,
        // fall back to the classic fields if no valid ZIP64 locator/record exists.
        resolved = {
          offset: classic.offset,
          length: classic.length,
          entryCount: classic.entryCount,
          eocdOffset: classic.recordOffset,
          recordOffset: classic.recordOffset,
        };
      }
    } else {
      resolved = {
        offset: classic.offset,
        length: classic.length,
        entryCount: classic.entryCount,
        eocdOffset: classic.recordOffset,
        recordOffset: classic.recordOffset,
      };
    }

    const { offset, length, entryCount, eocdOffset, recordOffset } = resolved;
    if (length === 0) {
      if (entryCount === 0 && offset === recordOffset) {
        return { offset, length: 0, entryCount: 0, eocdOffset };
      }
      continue;
    }
    if (entryCount === 0) continue;
    if (length < CENTRAL_ENTRY_SIZE || offset + length > size) continue;
    if (fullView.getUint32(offset, true) === CENTRAL_ENTRY_SIGNATURE) {
      return { offset, length, entryCount, eocdOffset };
    }
  }
  return undefined;
}

/**
 * List the paths inside a zip from its central directory, reading only the tail
 * of the archive rather than the whole file.
 *
 * Deliberately not listed (the result is undefined, so a handler can still claim
 * by file name): archives with bytes in front of them (self-extracting zips),
 * and spanned or multi-disk archives. The entries are a hint for `claim`, not a full zip
 * parser; a handler that needs these cases unpacks the file itself in `open`.
 *
 * @param size - The archive's size in bytes.
 * @param readRange - Reads a byte range of the archive.
 * @returns The entry paths in archive order, or undefined when the file has no
 *   readable central directory (not a zip, or truncated).
 */
export async function listZipEntryPaths(
  size: number,
  readRange: ReadRange,
): Promise<string[] | undefined> {
  if (size < EOCD_SIZE) return undefined;
  const tailLength = Math.min(size, MAX_EOCD_SEARCH);
  const tailOffset = size - tailLength;
  const tail = await readRange(tailOffset, tailLength);
  const tailView = viewOf(tail);

  /** Whether a central directory entry starts at `offset`, with `length` bytes in range. */
  const startsDirectory = async (offset: number, length: number): Promise<boolean> => {
    if (length < CENTRAL_ENTRY_SIZE) return false;
    if (offset + length > size) return false;
    // A signature inside the tail already read needs no extra read.
    if (offset >= tailOffset && offset + 4 <= tailOffset + tail.byteLength) {
      return tailView.getUint32(offset - tailOffset, true) === CENTRAL_ENTRY_SIGNATURE;
    }
    const head = await readRange(offset, 4);
    return head.byteLength === 4 && viewOf(head).getUint32(0, true) === CENTRAL_ENTRY_SIGNATURE;
  };

  /** The directory the end record at `eocd` declares, if one really starts there. */
  const checkRecord = async (eocd: number): Promise<ZipCentralDirectoryInfo | undefined> => {
    const classic = parseClassicEocdFields(tailView, eocd, tailOffset);
    if (!classic) return undefined;

    let resolved: (ZipCentralDirectoryInfo & { recordOffset: number }) | undefined;
    if (classic.maybeZip64) {
      const locatorOffset = classic.recordOffset - ZIP64_LOCATOR_SIZE;
      if (locatorOffset >= 0) {
        const locatorBytes =
          locatorOffset >= tailOffset
            ? tail.subarray(
                locatorOffset - tailOffset,
                locatorOffset - tailOffset + ZIP64_LOCATOR_SIZE,
              )
            : await readRange(locatorOffset, ZIP64_LOCATOR_SIZE);
        const zip64Offset = parseZip64LocatorBytes(locatorBytes, size);
        if (zip64Offset !== undefined) {
          const zip64Bytes = await readRange(zip64Offset, ZIP64_EOCD_SIZE);
          resolved = parseZip64EocdRecord(zip64Bytes, zip64Offset, classic);
        }
      }
      if (!resolved) {
        if (classic.needsZip64 || classic.diskEntryCount !== classic.entryCount) return undefined;
        resolved = {
          offset: classic.offset,
          length: classic.length,
          entryCount: classic.entryCount,
          eocdOffset: classic.recordOffset,
          recordOffset: classic.recordOffset,
        };
      }
    } else {
      resolved = {
        offset: classic.offset,
        length: classic.length,
        entryCount: classic.entryCount,
        eocdOffset: classic.recordOffset,
        recordOffset: classic.recordOffset,
      };
    }

    const { offset, length, entryCount, eocdOffset, recordOffset } = resolved;
    // An empty archive has no entry to find a signature at.
    if (length === 0) {
      return entryCount === 0 && offset === recordOffset
        ? { offset, length: 0, entryCount: 0, eocdOffset }
        : undefined;
    }
    if (entryCount === 0) return undefined;
    return (await startsDirectory(offset, length))
      ? { offset, length, entryCount, eocdOffset }
      : undefined;
  };

  let located: ZipCentralDirectoryInfo | undefined;
  for (const eocd of findEocdCandidates(tail, tailView)) {
    located = await checkRecord(eocd);
    if (located) break;
  }
  if (!located) return undefined;
  const { offset: directoryOffset, length: directorySize } = located;
  if (directorySize > MAX_CENTRAL_DIRECTORY_BYTES || directoryOffset + directorySize > size) {
    return undefined;
  }

  const directory = await readRange(directoryOffset, directorySize);
  const view = viewOf(directory);
  const paths: string[] = [];
  let cursor = 0;
  while (cursor + CENTRAL_ENTRY_SIZE <= directory.byteLength) {
    if (view.getUint32(cursor, true) !== CENTRAL_ENTRY_SIGNATURE) return undefined;
    const flags = view.getUint16(cursor + 8, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const nameStart = cursor + CENTRAL_ENTRY_SIZE;
    if (nameStart + nameLength > directory.byteLength) return undefined;
    const name = directory.subarray(nameStart, nameStart + nameLength);
    paths.push(decodeEntryName(name, flags));
    cursor = nameStart + nameLength + extraLength + commentLength;
  }
  return paths;
}
