/**
 * Writes one video track to an MP4 file (ISO/IEC 14496-12), for the video export
 * of Route Animation. No browser imports, so it can be unit tested on its own.
 */

/** A frame as the encoder gave it, in decoding order. */
export interface Mp4Sample {
  data: Uint8Array<ArrayBuffer>;
  /** Whether a player can start here. */
  key: boolean;
  /** The place of the frame in the video, from 0. Every frame lasts equally long. */
  frame: number;
}

/** How the colors were coded, by the numbers of ISO/IEC 23091-2. */
export interface Mp4Color {
  primaries: number;
  transfer: number;
  matrix: number;
  fullRange: boolean;
}

/** The track that the samples belong to. */
export interface Mp4VideoTrack {
  width: number;
  height: number;
  fps: number;
  /** The codec's sample entry and the box with its configuration record. */
  codec: { entry: "avc1" | "vp09"; box: "avcC" | "vpcC"; config: Uint8Array };
  color?: Mp4Color;
}

const u16 = (...values: number[]) => values.flatMap((v) => [(v >> 8) & 255, v & 255]);
const u32 = (...values: number[]) => values.flatMap((v) => u16(v >>> 16, v & 0xffff));
const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));
const zeros = (count: number) => new Array<number>(count).fill(0);

/** The header fields of a box whose version is 0 unless given, with its flags. */
const full = (flags = 0, version = 0) => [version, ...u32(flags).slice(1)];

/** Transformation matrix of a picture that is not turned or scaled. */
const UNITY_MATRIX = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

/** A box of the file: its size, its four letter type and its content. */
function box(type: string, ...content: ArrayLike<number>[]): Uint8Array<ArrayBuffer> {
  const size = content.reduce((sum, part) => sum + part.length, 8);
  const bytes = new Uint8Array(size);
  bytes.set([...u32(size), ...ascii(type)]);
  let offset = 8;
  for (const part of content) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

/** Big-endian 32 bit unsigned numbers. */
function table(values: number[]): Uint8Array {
  const view = new DataView(new ArrayBuffer(values.length * 4));
  values.forEach((value, i) => view.setUint32(i * 4, value));
  return new Uint8Array(view.buffer);
}

/** Replace equal neighbours by how many there are, then their value. */
function runLengths(values: number[]): number[] {
  const runs: number[] = [];
  for (const value of values) {
    if (runs.length > 0 && runs[runs.length - 1] === value) runs[runs.length - 2]++;
    else runs.push(1, value);
  }
  return runs;
}

/** What the decoder needs to know before the first frame. */
function sampleEntry({ width, height, codec, color }: Mp4VideoTrack): Uint8Array {
  return box(
    codec.entry,
    zeros(6),
    u16(1), // The first (and only) data reference.
    zeros(16),
    u16(width, height),
    u32(0x480000, 0x480000), // 72 dpi.
    zeros(4),
    u16(1), // Frames in a sample.
    zeros(32), // Name of the compressor.
    u16(0x18, 0xffff), // 24 bit color, and no color table.
    box(codec.box, codec.config),
    color
      ? box("colr", ascii("nclx"), u16(color.primaries, color.transfer, color.matrix), [
          color.fullRange ? 0x80 : 0,
        ])
      : [],
  );
}

/** The sample table: where each frame is in the file and when it is shown. */
function sampleTable(
  track: Mp4VideoTrack,
  samples: Mp4Sample[],
  frameTicks: number,
  dataOffset: number,
  delays: number[],
  reordered: boolean,
): Uint8Array {
  const keys = samples.flatMap(({ key }, i) => (key ? [i + 1] : []));
  const delayRuns = reordered ? runLengths(delays) : [];
  return box(
    "stbl",
    box("stsd", full(), u32(1), sampleEntry(track)),
    box("stts", full(), u32(1, samples.length, frameTicks)),
    reordered ? box("ctts", full(), u32(delayRuns.length / 2), table(delayRuns)) : [],
    box("stss", full(), u32(keys.length), table(keys)),
    // All frames follow each other in one chunk.
    box("stsc", full(), u32(1, 1, samples.length, 1)),
    box("stsz", full(), u32(0, samples.length), table(samples.map(({ data }) => data.length))),
    box("stco", full(), u32(1, dataOffset)),
  );
}

/** The index of the file, which comes before the frames so that it can be streamed. */
function movie(track: Mp4VideoTrack, samples: Mp4Sample[], dataOffset: number) {
  const frameTicks = 1000;
  const ticksPerSecond = Math.round(track.fps * frameTicks);
  const duration = samples.length * frameTicks;
  // An encoder may give frames in another order than they are shown in. Shift
  // composition offsets so every frame is shown at or after its decode time,
  // and trim the leading shift with an edit list so playback starts at 0.
  let shift = 0;
  let reordered = false;
  const rawDelays = samples.map(({ frame }, i) => {
    const delay = (frame - i) * frameTicks;
    if (delay !== 0) reordered = true;
    if (-delay > shift) shift = -delay;
    return delay;
  });
  const delays = shift > 0 ? rawDelays.map((delay) => delay + shift) : rawDelays;
  return box(
    "moov",
    box(
      "mvhd",
      full(),
      u32(0, 0, ticksPerSecond, duration, 0x10000), // Played at normal speed.
      u16(0x100, 0), // Full volume.
      zeros(8),
      UNITY_MATRIX,
      zeros(24),
      u32(2), // The next free track number.
    ),
    box(
      "trak",
      box(
        "tkhd",
        full(3), // The track is enabled and part of the movie.
        u32(0, 0, 1, 0, duration),
        zeros(16),
        UNITY_MATRIX,
        u32(track.width * 0x10000, track.height * 0x10000),
      ),
      shift > 0 ? box("edts", box("elst", full(), u32(1, duration, shift), u16(1, 0))) : [],
      box(
        "mdia",
        box("mdhd", full(), u32(0, 0, ticksPerSecond, duration), u16(0x55c4, 0)), // No language.
        box("hdlr", full(), zeros(4), ascii("vide"), zeros(12), ascii("Video\0")),
        box(
          "minf",
          box("vmhd", full(1), zeros(8)),
          // The frames are in this file.
          box("dinf", box("dref", full(), u32(1), box("url ", full(1)))),
          sampleTable(track, samples, frameTicks, dataOffset, delays, reordered),
        ),
      ),
    ),
  );
}

/** The parts of an MP4 file with `samples`, to be put one after another in a `Blob`. */
export function writeMp4(track: Mp4VideoTrack, samples: Mp4Sample[]): Uint8Array<ArrayBuffer>[] {
  const fileType = box("ftyp", ascii("isom"), u32(0x200), ascii("isomiso4mp41"));
  const dataSize = samples.reduce((sum, { data }) => sum + data.length, 0);
  // The 64 bit form of the size, as a long video can be larger than 4 GB.
  const size = dataSize + 16;
  const dataHeader = new Uint8Array([
    ...u32(1),
    ...ascii("mdat"),
    ...u32(Math.floor(size / 2 ** 32), size % 2 ** 32),
  ]);
  // The size of the index does not depend on the offset in it.
  const indexSize = movie(track, samples, 0).length;
  const index = movie(track, samples, fileType.length + indexSize + dataHeader.length);
  return [fileType, index, dataHeader, ...samples.map(({ data }) => data)];
}
