import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CANVAS_VIDEO_MIME_CANDIDATES,
  canvasVideoExtensionForMime,
  captureRenderScale,
  coverCropRect,
  pickCanvasVideoMimeType,
} from "../packages/plugins/src/plugins/canvas-video";

describe("pickCanvasVideoMimeType", () => {
  it("returns the first supported candidate", () => {
    assert.equal(
      pickCanvasVideoMimeType(CANVAS_VIDEO_MIME_CANDIDATES, () => true),
      "video/mp4;codecs=avc1.42E01E",
    );
  });

  it("falls back to WebM when MP4 is unsupported", () => {
    assert.equal(
      pickCanvasVideoMimeType(CANVAS_VIDEO_MIME_CANDIDATES, (type) =>
        type.startsWith("video/webm"),
      ),
      "video/webm;codecs=vp9",
    );
  });

  it("returns null when nothing is supported", () => {
    assert.equal(
      pickCanvasVideoMimeType(CANVAS_VIDEO_MIME_CANDIDATES, () => false),
      null,
    );
  });
});

describe("canvasVideoExtensionForMime", () => {
  it("maps MP4 MIME types to mp4 and the rest to webm", () => {
    assert.equal(canvasVideoExtensionForMime("video/mp4;codecs=avc1"), "mp4");
    assert.equal(canvasVideoExtensionForMime("video/mp4"), "mp4");
    assert.equal(canvasVideoExtensionForMime("video/webm;codecs=vp9"), "webm");
    assert.equal(canvasVideoExtensionForMime("application/octet"), "webm");
  });
});

describe("coverCropRect", () => {
  it("cuts the sides of a wider source", () => {
    assert.deepEqual(coverCropRect(2000, 900, 1920, 1080), {
      x: 200,
      y: 0,
      width: 1600,
      height: 900,
    });
  });

  it("cuts the top and bottom of a taller source", () => {
    assert.deepEqual(coverCropRect(800, 600, 320, 180), {
      x: 0,
      y: 75,
      width: 800,
      height: 450,
    });
  });

  it("copies 1:1 when the source is at most a pixel larger", () => {
    assert.deepEqual(coverCropRect(1101, 761, 1100, 760), {
      x: 0,
      y: 0,
      width: 1100,
      height: 760,
    });
  });
});

describe("captureRenderScale", () => {
  const hd = { width: 1920, height: 1080 };

  it("raises the scale until the cropped region covers the video", () => {
    assert.equal(captureRenderScale(960, 540, hd, 1, 8192), 2);
    // A tall window is cropped top and bottom, so the width decides.
    assert.equal(captureRenderScale(960, 900, hd, 1, 8192), 2);
  });

  it("never lowers the scale", () => {
    assert.equal(captureRenderScale(1920, 1080, { width: 320, height: 180 }, 2, 8192), 2);
  });

  it("stops at 3 and at the largest texture of the GPU", () => {
    assert.equal(captureRenderScale(200, 100, hd, 1, 8192), 3);
    assert.equal(captureRenderScale(1000, 500, hd, 1, 1500), 1.5);
  });
});
