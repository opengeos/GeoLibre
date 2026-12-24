import {
  BufferTarget,
  CanvasSource,
  Mp4OutputFormat,
  Output,
  Quality,
  WebMOutputFormat,
  getFirstEncodableVideoCodec,
} from "mediabunny";

/** Encodes a canvas frame by frame, each frame at its own time in the video. */
export interface RouteFrameEncoder {
  /** Add the canvas as the next frame. Resolves when the encoder can take another. */
  addFrame(): Promise<void>;
  /** The finished video, empty when no frame was added. Its type names the codec. */
  finish(): Promise<Blob>;
  cancel(): Promise<void>;
}

/** The codecs to try for each kind of file. H.264 in MP4 plays everywhere. */
const CODECS = { mp4: ["avc", "vp9"], webm: ["vp9"] } as const;

/**
 * A WebCodecs encoder for `canvas`, whose size may not change. Null where the
 * browser has none for that size and frame rate: the caller then records the canvas live.
 */
export async function createRouteFrameEncoder(
  canvas: HTMLCanvasElement,
  extension: "mp4" | "webm",
  fps: number,
  bitsPerSecond: number,
): Promise<RouteFrameEncoder | null> {
  const quality = new Quality({ bitrate: bitsPerSecond });
  const { width, height } = canvas;
  const codec = await getFirstEncodableVideoCodec([...CODECS[extension]], {
    width,
    height,
    quality,
    frameRate: fps,
  });
  if (!codec) return null;
  const target = new BufferTarget();
  const output = new Output({
    format: extension === "mp4" ? new Mp4OutputFormat() : new WebMOutputFormat(),
    target,
  });
  const source = new CanvasSource(canvas, { codec, quality });
  output.addVideoTrack(source, { frameRate: fps });
  await output.start();
  let frames = 0;
  return {
    addFrame: () => source.add(frames++ / fps, 1 / fps),
    async finish() {
      if (frames === 0) {
        await output.cancel();
        return new Blob([], { type: `video/${extension}` });
      }
      await output.finalize();
      return new Blob([target.buffer!], { type: await output.getMimeType() });
    },
    cancel: () => output.cancel(),
  };
}
