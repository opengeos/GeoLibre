import { type Mp4Color, type Mp4Sample, type Mp4VideoTrack, writeMp4 } from "./route-video-mp4";

/** Encodes a canvas frame by frame, each frame at its own time in the video. */
export interface RouteFrameEncoder {
  /** Add the canvas as the next frame. Resolves when the encoder can take another. */
  addFrame(): Promise<void>;
  /** The finished MP4 file, empty when no frame was added. Its type names the codec. */
  finish(): Promise<Blob>;
  cancel(): void;
}

/** Seconds between the frames a player can jump to. */
const KEY_FRAME_SECONDS = 2;

/** How many frames may wait in the encoder, each a full picture in memory. */
const MAX_QUEUED_FRAMES = 4;

/**
 * Levels of H.264 (ITU-T H.264, table A-1): the level times ten, then the most
 * 16 x 16 blocks in a second, blocks in a frame and kilobits in a second.
 */
const AVC_LEVELS = [
  [30, 40500, 1620, 10000],
  [31, 108000, 3600, 14000],
  [32, 216000, 5120, 20000],
  [40, 245760, 8192, 20000],
  [41, 245760, 8192, 50000],
  [42, 522240, 8704, 50000],
  [50, 589824, 22080, 135000],
  [51, 983040, 36864, 240000],
  [52, 2073600, 36864, 240000],
  [60, 4177920, 139264, 240000],
  [61, 8355840, 139264, 480000],
  [62, 16711680, 139264, 800000],
];

/** Levels of VP9 (its bitstream specification, annex A), in the same order but in pixels. */
const VP9_LEVELS = [
  [30, 20736000, 552960, 7200],
  [31, 36864000, 983040, 12000],
  [40, 83558400, 2228224, 18000],
  [41, 160432128, 2228224, 30000],
  [50, 311951360, 8912896, 60000],
  [51, 588251136, 8912896, 120000],
  [52, 1176502272, 8912896, 180000],
  [60, 1176502272, 35651584, 180000],
  [61, 2353004544, 35651584, 240000],
  [62, 4706009088, 35651584, 480000],
];

/** The lowest level that allows the video, or the highest one when none does. */
function levelFor(levels: number[][], size: number, fps: number, bitsPerSecond: number): number {
  const level = levels.find(
    ([, perSecond, perFrame, kilobits]) =>
      size * fps <= perSecond && size <= perFrame && bitsPerSecond <= kilobits * 1000,
  );
  return (level ?? levels[levels.length - 1])[0];
}

/** The codecs to try, best first. H.264 plays everywhere. */
function codecsFor(width: number, height: number, fps: number, bitsPerSecond: number): string[] {
  const blocks = Math.ceil(width / 16) * Math.ceil(height / 16);
  const avc = levelFor(AVC_LEVELS, blocks, fps, bitsPerSecond).toString(16);
  const vp9 = levelFor(VP9_LEVELS, width * height, fps, bitsPerSecond);
  // The High and Constrained Baseline profiles of H.264, then 8 bit VP9.
  return [`avc1.6400${avc}`, `avc1.42e0${avc}`, `vp09.00.${vp9}.08`];
}

// The numbers of ISO/IEC 23091-2 for the names WebCodecs has for them.
const PRIMARIES: Record<string, number> = { bt709: 1, bt470bg: 5, smpte170m: 6 };
const TRANSFERS: Record<string, number> = { bt709: 1, smpte170m: 6, "iec61966-2-1": 13 };
const MATRICES: Record<string, number> = { bt709: 1, bt470bg: 5, smpte170m: 6 };

/** How the encoder coded the colors, or undefined when it does not say. */
function colorOf(space: VideoColorSpaceInit | undefined): Mp4Color | undefined {
  const primaries = PRIMARIES[space?.primaries ?? ""];
  const transfer = TRANSFERS[space?.transfer ?? ""];
  const matrix = MATRICES[space?.matrix ?? ""];
  if (!primaries || !transfer || !matrix) return undefined;
  return { primaries, transfer, matrix, fullRange: space?.fullRange === true };
}

/** The configuration that the file needs for the codec that `decoder` describes. */
function codecOf(decoder: VideoDecoderConfig, color?: Mp4Color): Mp4VideoTrack["codec"] {
  const { codec, description } = decoder;
  if (codec.startsWith("vp09.")) {
    const [profile, level, depth] = codec.split(".").slice(1).map(Number);
    const { primaries, transfer, matrix, fullRange } = color ?? {
      // Not specified.
      primaries: 2,
      transfer: 2,
      matrix: 2,
      fullRange: false,
    };
    // One color sample for every 2 x 2 pixels, placed at the top left one.
    const format = (depth << 4) | (1 << 1) | Number(fullRange);
    const config = [1, 0, 0, 0, profile, level, format, primaries, transfer, matrix, 0, 0];
    return { entry: "vp09", box: "vpcC", config: new Uint8Array(config) };
  }
  if (!description) throw new Error("The video encoder did not describe its H.264 stream.");
  const config = ArrayBuffer.isView(description)
    ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
    : new Uint8Array(description);
  return { entry: "avc1", box: "avcC", config: config.slice() };
}

/**
 * A WebCodecs encoder for `canvas`, whose size may not change. Null where the
 * browser has none for that size and frame rate: the caller then records the canvas live.
 */
export async function createRouteFrameEncoder(
  canvas: HTMLCanvasElement,
  fps: number,
  bitsPerSecond: number,
): Promise<RouteFrameEncoder | null> {
  const { width, height } = canvas;
  let config: VideoEncoderConfig | undefined;
  for (const codec of codecsFor(width, height, fps, bitsPerSecond)) {
    const wanted = { codec, width, height, framerate: fps, bitrate: bitsPerSecond };
    if ((await VideoEncoder.isConfigSupported(wanted)).supported) {
      config = wanted;
      break;
    }
  }
  if (!config) return null;

  const samples: Mp4Sample[] = [];
  let decoder: VideoDecoderConfig | undefined;
  let fail: (error: unknown) => void = () => {};
  const failed = new Promise<never>((_, reject) => (fail = reject));
  // It may fail while nobody is waiting for it.
  failed.catch(() => {});
  const encoder = new VideoEncoder({
    output(chunk, metadata) {
      decoder ??= metadata?.decoderConfig;
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      const frame = Math.round((chunk.timestamp * fps) / 1e6);
      samples.push({ data, key: chunk.type === "key", frame });
    },
    error: fail,
  });
  const close = () => {
    if (encoder.state !== "closed") encoder.close();
  };
  try {
    encoder.configure(config);
  } catch (error) {
    close();
    throw error;
  }

  const keyFrameInterval = Math.round(KEY_FRAME_SECONDS * fps);
  let frames = 0;
  return {
    async addFrame() {
      const frame = new VideoFrame(canvas, {
        timestamp: Math.round((frames * 1e6) / fps),
        duration: Math.round(1e6 / fps),
      });
      try {
        encoder.encode(frame, { keyFrame: frames % keyFrameInterval === 0 });
      } finally {
        frame.close();
      }
      frames++;
      while (encoder.encodeQueueSize >= MAX_QUEUED_FRAMES) {
        const taken = new Promise((resolve) =>
          encoder.addEventListener("dequeue", resolve, { once: true }),
        );
        await Promise.race([taken, failed]);
      }
    },
    async finish() {
      try {
        if (frames === 0) return new Blob([], { type: "video/mp4" });
        await Promise.race([encoder.flush(), failed]);
        if (!decoder) throw new Error("The video encoder did not describe its stream.");
        const color = colorOf(decoder.colorSpace);
        const track = { width, height, fps, codec: codecOf(decoder, color), color };
        return new Blob(writeMp4(track, samples), {
          type: `video/mp4; codecs="${decoder.codec}"`,
        });
      } finally {
        close();
      }
    },
    cancel: close,
  };
}
