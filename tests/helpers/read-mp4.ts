// Reads back the frames of an MP4 file with one video track, by its index alone.

export interface ReadMp4 {
  width: number;
  height: number;
  /** The sample entry with its configuration boxes. */
  entry: Uint8Array;
  /** In decoding order, `time` in seconds. */
  frames: { time: number; key: boolean; data: Uint8Array }[];
}

/** The content of the first box on `path`, where every box before the last holds boxes. */
function findBox(bytes: Uint8Array, ...path: string[]): Uint8Array | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 0; at < bytes.length;) {
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    let size = view.getUint32(at);
    let header = 8;
    if (size === 1) {
      size = Number(view.getBigUint64(at + 8));
      header = 16;
    }
    if (size < header || at + size > bytes.length) throw new Error(`Broken size of box ${type}`);
    if (type === path[0]) {
      const content = bytes.subarray(at + header, at + size);
      return path.length === 1 ? content : findBox(content, ...path.slice(1));
    }
    at += size;
  }
  return undefined;
}

/** The 32 bit numbers of a box after its version and flags. */
function numbers(content: Uint8Array): number[] {
  const view = new DataView(content.buffer, content.byteOffset, content.byteLength);
  return Array.from({ length: Math.floor(content.length / 4) - 1 }, (_, i) =>
    view.getInt32(4 + i * 4),
  );
}

/** Undo the run lengths of a table that starts with its number of runs. */
const expand = ([, ...runs]: number[]) =>
  runs.flatMap((value, i) => (i % 2 ? new Array<number>(runs[i - 1]).fill(value) : []));

export async function readMp4(blob: Blob): Promise<ReadMp4> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const track = findBox(bytes, "moov", "trak")!;
  const table = (type: string) => {
    const content = findBox(track, "mdia", "minf", "stbl", type);
    return content && numbers(content);
  };
  const ticksPerSecond = numbers(findBox(track, "mdia", "mdhd")!)[2];
  const edit = findBox(track, "edts", "elst");
  const mediaStart = edit ? numbers(edit)[2] : 0;
  const durations = expand(table("stts")!);
  const delays = expand(table("ctts") ?? [0]);
  if (delays.some((delay) => delay < 0)) throw new Error("Negative composition offset");
  const [, ...keys] = table("stss")!;
  const [, , ...sizes] = table("stsz")!;
  const data = findBox(bytes, "mdat")!;
  let at = table("stco")![1];
  if (at !== data.byteOffset) throw new Error("The frames are not where the index says");
  if (sizes.reduce((sum, size) => sum + size, 0) !== data.length) throw new Error("Data is left");
  let ticks = 0;
  const frames = sizes.map((size, i) => {
    const frame = {
      time: (ticks + (delays[i] ?? 0) - mediaStart) / ticksPerSecond,
      key: keys.includes(i + 1),
      data: bytes.subarray(at, at + size),
    };
    ticks += durations[i];
    at += size;
    return frame;
  });
  const [width, height] = numbers(findBox(track, "tkhd")!).slice(-2);
  return {
    width: width / 0x10000,
    height: height / 0x10000,
    // After the version, the flags and the number of entries.
    entry: findBox(track, "mdia", "minf", "stbl", "stsd")!.subarray(8),
    frames,
  };
}
