// Fakes for recording the route animation without a browser: a map whose canvas
// has a real pixel ratio, and a MediaRecorder that records what it was given.

export interface FakeRecorder {
  stream: { fps: number; width: number; height: number };
  bitsPerSecond: number | undefined;
  started: boolean;
}

export function createFakeVideoMap(cssWidth = 800, cssHeight = 600, maxTextureSize = 8192) {
  let override: number | null = null;
  const dpr = () => (globalThis as { devicePixelRatio?: number }).devicePixelRatio || 1;
  const listeners = new Set<() => void>();
  const ratios: (number | null)[] = [];
  const tiles = { loaded: true };
  const canvas = {
    width: cssWidth,
    height: cssHeight,
    clientWidth: cssWidth,
    clientHeight: cssHeight,
    getContext: () => ({ MAX_TEXTURE_SIZE: 1, getParameter: () => maxTextureSize }),
    captureStream: (fps: number) => fakeStream(fps, canvas.width, canvas.height),
  };
  const map = {
    on: (type: string, listener: () => void) => {
      if (type === "render") listeners.add(listener);
    },
    off: (type: string, listener: () => void) => {
      if (type === "render") listeners.delete(listener);
    },
    isStyleLoaded: () => false,
    getSource: () => undefined,
    getLayer: () => undefined,
    hasImage: () => false,
    removeSource: () => undefined,
    removeLayer: () => undefined,
    removeImage: () => undefined,
    setLayoutProperty: () => undefined,
    getZoom: () => 12,
    getBearing: () => 0,
    jumpTo: () => undefined,
    getTerrain: () => null,
    areTilesLoaded: () => tiles.loaded,
    getCanvas: () => canvas,
    triggerRepaint: () => map.redraw(),
    redraw: () => {
      for (const listener of listeners) listener();
    },
    getPixelRatio: () => override ?? dpr(),
    setPixelRatio: (value: number | null) => {
      ratios.push(value);
      override = value;
      canvas.width = Math.round(cssWidth * (override ?? dpr()));
      canvas.height = Math.round(cssHeight * (override ?? dpr()));
    },
  };
  return { map, canvas, ratios, tiles, renderListeners: listeners };
}

function fakeStream(fps: number, width: number, height: number) {
  return { fps, width, height, getTracks: () => [{ stop: () => undefined }] };
}

/** An offscreen canvas stand-in that remembers every frame drawn into it. */
export function createFakeOffscreenCanvas() {
  const draws: number[][] = [];
  const context = {
    imageSmoothingQuality: "low",
    globalCompositeOperation: "source-over",
    drawImage: (_source: unknown, ...rect: number[]) => draws.push(rect),
  };
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => context,
    captureStream: (fps: number) => fakeStream(fps, canvas.width, canvas.height),
  };
  return { canvas, context, draws };
}

/** A MediaRecorder class that logs each instance into `log`. */
export function createFakeMediaRecorder(log: FakeRecorder[], failStart = () => false) {
  return class {
    static isTypeSupported = () => true;
    state = "inactive";
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: (() => void) | null = null;
    private readonly entry: FakeRecorder;
    constructor(stream: FakeRecorder["stream"], options: { videoBitsPerSecond?: number }) {
      this.entry = { stream, bitsPerSecond: options.videoBitsPerSecond, started: false };
      log.push(this.entry);
    }
    start() {
      if (failStart()) throw new Error("encoder refused to start");
      this.entry.started = true;
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob(["video"]) });
      this.onstop?.();
    }
  };
}
