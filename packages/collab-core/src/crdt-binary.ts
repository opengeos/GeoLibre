// Binary WebSocket framing codec for op-level collaboration (`crdt-bin-v1`).
//
// Carries raw Yjs update and state-vector bytes directly inside binary
// WebSocket frames instead of base64-encoding them into JSON envelopes, saving
// ~25% bandwidth on wire payloads and avoiding base64/JSON serialization work.
//
// Wire layout (all multi-byte integers are big-endian):
//
//   Offset  Size  Field
//   0       4     Magic ASCII "GLCB" (0x47, 0x4c, 0x43, 0x42)
//   4       1     Version (0x01)
//   5       1     Frame type:
//                   1 = client doc-update
//                   2 = server doc-update
//                   3 = client doc-sync
//                   4 = server doc-synced
//   6       1     Flags (bit 0 = HAS_CHUNK; other bits must be 0)
//   7       1     Reserved (must be 0)
//
// Frame-specific body starting at offset 8:
//   - Type 1 (client doc-update):
//       [if HAS_CHUNK: chunkIdLen(u8) chunkId(utf8) index(u32) count(u32)]
//       updateBytes(raw...)
//   - Type 2 (server doc-update):
//       rev(u32) originLen(u16) origin(utf8)
//       [if HAS_CHUNK: chunkIdLen(u8) chunkId(utf8) index(u32) count(u32)]
//       updateBytes(raw...)
//   - Type 3 (client doc-sync):
//       stateVectorBytes(raw...)  (may be empty for an empty document)
//   - Type 4 (server doc-synced):
//       rev(u32)
//       stateVectorBytes(raw...)

import type { DocUpdateChunk, ErrorMessage } from "./protocol";

/**
 * Largest update payload (bytes, before base64) carried by one frame. A large
 * update (a whole layer of features) is split into numbered chunks so no
 * WebSocket message gets near a platform limit (Cloudflare refuses received
 * messages over 32 MiB), and the receiver reassembles it before applying.
 */
export const MAX_UPDATE_CHUNK_BYTES = 512 * 1024;

/** Chunk header of an update that spans several frames. */
export type UpdateChunk = DocUpdateChunk;

/** One frame's worth of a document update (raw binary transport). */
export interface BinaryUpdateFrame {
  update: Uint8Array;
  chunk?: UpdateChunk;
}

/**
 * Split an update into raw byte chunks of at most `MAX_UPDATE_CHUNK_BYTES`
 * each. A small update is a single frame with no chunk header.
 */
export function splitUpdateBytes(update: Uint8Array, makeId: () => string): BinaryUpdateFrame[] {
  const maxBytes = MAX_UPDATE_CHUNK_BYTES;
  if (update.length <= maxBytes) return [{ update }];
  const count = Math.ceil(update.length / maxBytes);
  const id = makeId();
  if (typeof id !== "string" || !id || id.length > 64) {
    throw new RangeError("splitUpdate needs a chunk id of 1 to 64 characters.");
  }
  const frames: BinaryUpdateFrame[] = [];
  for (let index = 0; index < count; index += 1) {
    frames.push({
      update: update.subarray(index * maxBytes, (index + 1) * maxBytes),
      chunk: { id, index, count },
    });
  }
  return frames;
}

// Keep ES2022 worker/node compatibility without relying on DOM lib globals.
declare const TextEncoder: new () => { encode(input: string): Uint8Array };
declare const TextDecoder: new (
  label?: string,
  options?: { fatal?: boolean },
) => { decode(input: Uint8Array): string };

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export const CRDT_BIN_MAGIC = new Uint8Array([0x47, 0x4c, 0x43, 0x42]); // "GLCB"
export const CRDT_BIN_VERSION = 1;
export const CRDT_BIN_HEADER_BYTES = 8;

const FLAG_HAS_CHUNK = 0x01;
const MAX_ORIGIN_BYTES = 256;
const MAX_CHUNK_ID_BYTES = 64;
const MAX_UINT32 = 0xffffffff;

export const CrdtBinaryFrameType = {
  CLIENT_DOC_UPDATE: 1,
  SERVER_DOC_UPDATE: 2,
  CLIENT_DOC_SYNC: 3,
  SERVER_DOC_SYNCED: 4,
} as const;

export type CrdtBinaryFrameTypeValue =
  (typeof CrdtBinaryFrameType)[keyof typeof CrdtBinaryFrameType];

export type BinaryClientFrame =
  | { type: "doc-update"; update: Uint8Array; chunk?: UpdateChunk }
  | { type: "doc-sync"; stateVector: Uint8Array };

export type BinaryServerFrame =
  | { type: "doc-update"; update: Uint8Array; origin: string; rev: number; chunk?: UpdateChunk }
  | { type: "doc-synced"; stateVector: Uint8Array; rev: number };

export type BinaryClientDecodeResult =
  | { ok: true; frame: BinaryClientFrame }
  | { ok: false; error: ErrorMessage };

export type BinaryServerDecodeResult =
  | { ok: true; frame: BinaryServerFrame }
  | { ok: false; error: string };

function badBinaryFrame(message: string): { ok: false; error: ErrorMessage } {
  return { ok: false, error: { type: "error", code: "bad-message", message } };
}

function validateRev(rev: number): number {
  if (!Number.isSafeInteger(rev) || rev < 0 || rev > MAX_UINT32) {
    throw new RangeError(`Invalid binary frame revision: ${rev}`);
  }
  return rev;
}

function encodeChunkHeader(chunk: UpdateChunk): {
  idBytes: Uint8Array;
  byteLength: number;
} {
  const idBytes = UTF8_ENCODER.encode(chunk.id);
  if (idBytes.length === 0 || idBytes.length > MAX_CHUNK_ID_BYTES) {
    throw new RangeError("Binary chunk id must be 1 to 64 UTF-8 bytes.");
  }
  if (
    !Number.isSafeInteger(chunk.index) ||
    !Number.isSafeInteger(chunk.count) ||
    chunk.count < 1 ||
    chunk.index < 0 ||
    chunk.index >= chunk.count ||
    chunk.count > MAX_UINT32
  ) {
    throw new RangeError("Invalid binary chunk index/count.");
  }
  return { idBytes, byteLength: 1 + idBytes.length + 8 };
}

function writeHeader(
  out: Uint8Array,
  frameType: CrdtBinaryFrameTypeValue,
  flags: number,
): DataView {
  out.set(CRDT_BIN_MAGIC, 0);
  out[4] = CRDT_BIN_VERSION;
  out[5] = frameType;
  out[6] = flags;
  out[7] = 0;
  return new DataView(out.buffer, out.byteOffset, out.byteLength);
}

function writeChunk(
  out: Uint8Array,
  view: DataView,
  offset: number,
  idBytes: Uint8Array,
  chunk: UpdateChunk,
): number {
  out[offset] = idBytes.length;
  offset += 1;
  out.set(idBytes, offset);
  offset += idBytes.length;
  view.setUint32(offset, chunk.index, false);
  offset += 4;
  view.setUint32(offset, chunk.count, false);
  offset += 4;
  return offset;
}

function readChunk(
  data: Uint8Array,
  view: DataView,
  offset: number,
): { ok: true; chunk: UpdateChunk; nextOffset: number } | { ok: false; message: string } {
  if (offset + 1 > data.byteLength) {
    return { ok: false, message: "Truncated binary chunk header." };
  }
  const idLen = data[offset];
  offset += 1;
  if (idLen === 0 || idLen > MAX_CHUNK_ID_BYTES) {
    return { ok: false, message: "Invalid binary chunk id length." };
  }
  if (offset + idLen + 8 > data.byteLength) {
    return { ok: false, message: "Truncated binary chunk metadata." };
  }
  let id: string;
  try {
    id = UTF8_DECODER.decode(data.subarray(offset, offset + idLen));
  } catch {
    return { ok: false, message: "Invalid UTF-8 in binary chunk id." };
  }
  offset += idLen;
  const index = view.getUint32(offset, false);
  offset += 4;
  const count = view.getUint32(offset, false);
  offset += 4;
  return { ok: true, chunk: { id, index, count }, nextOffset: offset };
}

/** Quick header check for a `crdt-bin-v1` frame (magic + version). */
export function isBinaryCrdtFrame(data: Uint8Array): boolean {
  return (
    data.byteLength >= CRDT_BIN_HEADER_BYTES &&
    data[0] === CRDT_BIN_MAGIC[0] &&
    data[1] === CRDT_BIN_MAGIC[1] &&
    data[2] === CRDT_BIN_MAGIC[2] &&
    data[3] === CRDT_BIN_MAGIC[3] &&
    data[4] === CRDT_BIN_VERSION
  );
}

/** Encode one client -> server `doc-update` binary frame. */
export function encodeClientBinaryDocUpdate(update: Uint8Array, chunk?: UpdateChunk): Uint8Array {
  if (update.byteLength === 0) {
    throw new RangeError("Binary doc-update payload must not be empty.");
  }
  const chunkInfo = chunk ? encodeChunkHeader(chunk) : null;
  const totalBytes = CRDT_BIN_HEADER_BYTES + (chunkInfo?.byteLength ?? 0) + update.byteLength;
  const out = new Uint8Array(totalBytes);
  const view = writeHeader(out, CrdtBinaryFrameType.CLIENT_DOC_UPDATE, chunk ? FLAG_HAS_CHUNK : 0);
  let offset = CRDT_BIN_HEADER_BYTES;
  if (chunk && chunkInfo) {
    offset = writeChunk(out, view, offset, chunkInfo.idBytes, chunk);
  }
  out.set(update, offset);
  return out;
}

/** Encode one server -> client `doc-update` binary frame. */
export function encodeServerBinaryDocUpdate(
  update: Uint8Array,
  origin: string,
  rev: number,
  chunk?: UpdateChunk,
): Uint8Array {
  if (update.byteLength === 0) {
    throw new RangeError("Binary doc-update payload must not be empty.");
  }
  validateRev(rev);
  const originBytes = UTF8_ENCODER.encode(origin);
  if (originBytes.length > MAX_ORIGIN_BYTES) {
    throw new RangeError(`Binary frame origin exceeds ${MAX_ORIGIN_BYTES} bytes.`);
  }
  const chunkInfo = chunk ? encodeChunkHeader(chunk) : null;
  const totalBytes =
    CRDT_BIN_HEADER_BYTES +
    4 +
    2 +
    originBytes.length +
    (chunkInfo?.byteLength ?? 0) +
    update.byteLength;
  const out = new Uint8Array(totalBytes);
  const view = writeHeader(out, CrdtBinaryFrameType.SERVER_DOC_UPDATE, chunk ? FLAG_HAS_CHUNK : 0);
  let offset = CRDT_BIN_HEADER_BYTES;
  view.setUint32(offset, rev, false);
  offset += 4;
  view.setUint16(offset, originBytes.length, false);
  offset += 2;
  out.set(originBytes, offset);
  offset += originBytes.length;
  if (chunk && chunkInfo) {
    offset = writeChunk(out, view, offset, chunkInfo.idBytes, chunk);
  }
  out.set(update, offset);
  return out;
}

/** Encode a client -> server `doc-sync` binary frame carrying a raw Yjs state vector. */
export function encodeClientBinaryDocSync(stateVector: Uint8Array): Uint8Array {
  const out = new Uint8Array(CRDT_BIN_HEADER_BYTES + stateVector.byteLength);
  writeHeader(out, CrdtBinaryFrameType.CLIENT_DOC_SYNC, 0);
  out.set(stateVector, CRDT_BIN_HEADER_BYTES);
  return out;
}

/** Encode a server -> client `doc-synced` binary frame carrying the relay's state vector and rev. */
export function encodeServerBinaryDocSynced(stateVector: Uint8Array, rev: number): Uint8Array {
  validateRev(rev);
  const out = new Uint8Array(CRDT_BIN_HEADER_BYTES + 4 + stateVector.byteLength);
  const view = writeHeader(out, CrdtBinaryFrameType.SERVER_DOC_SYNCED, 0);
  view.setUint32(CRDT_BIN_HEADER_BYTES, rev, false);
  out.set(stateVector, CRDT_BIN_HEADER_BYTES + 4);
  return out;
}

/** Split and encode a client Yjs update into one or more binary `crdt-bin-v1` frames. */
export function clientBinaryDocUpdateFrames(
  update: Uint8Array,
  makeId: () => string,
): Uint8Array[] {
  return splitUpdateBytes(update, makeId).map(({ update: part, chunk }) =>
    encodeClientBinaryDocUpdate(part, chunk),
  );
}

/** Split and encode a server Yjs update into one or more binary `crdt-bin-v1` frames. */
export function serverBinaryDocUpdateFrames(
  update: Uint8Array,
  origin: string,
  rev: number,
  makeId: () => string,
): Uint8Array[] {
  return splitUpdateBytes(update, makeId).map(({ update: part, chunk }) =>
    encodeServerBinaryDocUpdate(part, origin, rev, chunk),
  );
}

function validateHeader(
  data: Uint8Array,
): { ok: true; frameType: number; flags: number } | { ok: false; message: string } {
  if (data.byteLength < CRDT_BIN_HEADER_BYTES) {
    return { ok: false, message: "Malformed binary frame: header too short." };
  }
  if (
    data[0] !== CRDT_BIN_MAGIC[0] ||
    data[1] !== CRDT_BIN_MAGIC[1] ||
    data[2] !== CRDT_BIN_MAGIC[2] ||
    data[3] !== CRDT_BIN_MAGIC[3]
  ) {
    return { ok: false, message: "Malformed binary frame: invalid magic." };
  }
  if (data[4] !== CRDT_BIN_VERSION) {
    return { ok: false, message: "Unsupported binary frame version." };
  }
  const flags = data[6];
  if ((flags & ~FLAG_HAS_CHUNK) !== 0 || data[7] !== 0) {
    return { ok: false, message: "Malformed binary frame: invalid header flags." };
  }
  return { ok: true, frameType: data[5], flags };
}

/** Decode a client -> server `crdt-bin-v1` WebSocket binary frame. */
export function decodeBinaryClientFrame(data: Uint8Array): BinaryClientDecodeResult {
  const header = validateHeader(data);
  if (!header.ok) return badBinaryFrame(header.message);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let offset = CRDT_BIN_HEADER_BYTES;

  if (header.frameType === CrdtBinaryFrameType.CLIENT_DOC_SYNC) {
    if (header.flags !== 0) {
      return badBinaryFrame("Malformed binary doc-sync frame: unexpected flags.");
    }
    return {
      ok: true,
      frame: { type: "doc-sync", stateVector: data.subarray(offset) },
    };
  }

  if (header.frameType === CrdtBinaryFrameType.CLIENT_DOC_UPDATE) {
    let chunk: UpdateChunk | undefined;
    if ((header.flags & FLAG_HAS_CHUNK) !== 0) {
      const parsedChunk = readChunk(data, view, offset);
      if (!parsedChunk.ok) return badBinaryFrame(parsedChunk.message);
      chunk = parsedChunk.chunk;
      offset = parsedChunk.nextOffset;
    }
    const update = data.subarray(offset);
    if (update.byteLength === 0) {
      return badBinaryFrame("Malformed binary doc-update frame: empty payload.");
    }
    return {
      ok: true,
      frame: chunk ? { type: "doc-update", update, chunk } : { type: "doc-update", update },
    };
  }

  return badBinaryFrame("Unsupported binary client frame type.");
}

/** Decode a server -> client `crdt-bin-v1` WebSocket binary frame. */
export function decodeBinaryServerFrame(data: Uint8Array): BinaryServerDecodeResult {
  const header = validateHeader(data);
  if (!header.ok) return { ok: false, error: header.message };
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let offset = CRDT_BIN_HEADER_BYTES;

  if (header.frameType === CrdtBinaryFrameType.SERVER_DOC_SYNCED) {
    if (header.flags !== 0) {
      return { ok: false, error: "Malformed binary doc-synced frame: unexpected flags." };
    }
    if (offset + 4 > data.byteLength) {
      return { ok: false, error: "Truncated binary doc-synced frame." };
    }
    const rev = view.getUint32(offset, false);
    offset += 4;
    return {
      ok: true,
      frame: { type: "doc-synced", stateVector: data.subarray(offset), rev },
    };
  }

  if (header.frameType === CrdtBinaryFrameType.SERVER_DOC_UPDATE) {
    if (offset + 6 > data.byteLength) {
      return { ok: false, error: "Truncated binary doc-update frame header." };
    }
    const rev = view.getUint32(offset, false);
    offset += 4;
    const originLen = view.getUint16(offset, false);
    offset += 2;
    if (originLen > MAX_ORIGIN_BYTES || offset + originLen > data.byteLength) {
      return { ok: false, error: "Truncated or oversized binary frame origin." };
    }
    let origin: string;
    try {
      origin = UTF8_DECODER.decode(data.subarray(offset, offset + originLen));
    } catch {
      return { ok: false, error: "Invalid UTF-8 in binary frame origin." };
    }
    offset += originLen;
    let chunk: UpdateChunk | undefined;
    if ((header.flags & FLAG_HAS_CHUNK) !== 0) {
      const parsedChunk = readChunk(data, view, offset);
      if (!parsedChunk.ok) return { ok: false, error: parsedChunk.message };
      chunk = parsedChunk.chunk;
      offset = parsedChunk.nextOffset;
    }
    const update = data.subarray(offset);
    if (update.byteLength === 0) {
      return { ok: false, error: "Malformed binary doc-update frame: empty payload." };
    }
    return {
      ok: true,
      frame: chunk
        ? { type: "doc-update", update, origin, rev, chunk }
        : { type: "doc-update", update, origin, rev },
    };
  }

  return { ok: false, error: "Unsupported binary server frame type." };
}
