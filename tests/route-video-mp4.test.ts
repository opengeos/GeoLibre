import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type Mp4Sample,
  type Mp4VideoTrack,
  writeMp4,
} from "../packages/plugins/src/plugins/route-video-mp4";
import { readMp4 } from "./helpers/read-mp4";

const TRACK: Mp4VideoTrack = {
  width: 1920,
  height: 1080,
  fps: 30,
  codec: { entry: "avc1", box: "avcC", config: new Uint8Array([1, 0x64, 0, 0x28, 0xff]) },
};

/** Samples of different sizes shown in the order of `frames`, with a key frame every 4. */
const samplesOf = (frames: number[]): Mp4Sample[] =>
  frames.map((frame, i) => ({
    data: new Uint8Array(i + 1).fill(i),
    key: i % 4 === 0,
    frame,
  }));

const read = (track: Mp4VideoTrack, samples: Mp4Sample[]) =>
  readMp4(new Blob(writeMp4(track, samples)));

describe("writing an MP4 file", () => {
  it("gives every frame back with its data, time and kind", async () => {
    const samples = samplesOf([0, 1, 2, 3, 4, 5]);
    const file = await read(TRACK, samples);
    assert.deepEqual([file.width, file.height], [1920, 1080]);
    assert.deepEqual(
      file.frames.map(({ data }) => [...data]),
      samples.map(({ data }) => [...data]),
    );
    assert.deepEqual(
      file.frames.map(({ key }) => key),
      [true, false, false, false, true, false],
    );
    file.frames.forEach(({ time }, i) => assert.ok(Math.abs(time - i / 30) < 1e-9));
  });

  it("keeps the time of frames that are decoded in another order", async () => {
    const order = [0, 2, 1, 4, 3];
    const { frames } = await read(TRACK, samplesOf(order));
    frames.forEach(({ time }, i) => assert.ok(Math.abs(time - order[i] / 30) < 1e-9));
  });

  it("names the codec and the colors", async () => {
    const color = { primaries: 1, transfer: 13, matrix: 1, fullRange: true };
    const { entry } = await read({ ...TRACK, color }, samplesOf([0]));
    const text = Buffer.from(entry).toString("latin1");
    assert.equal(text.slice(4, 8), "avc1");
    assert.ok(text.includes("avcC\x01\x64\x00\x28\xff"));
    assert.ok(text.includes("colrnclx\x00\x01\x00\x0d\x00\x01\x80"));
    const plain = await read(TRACK, samplesOf([0]));
    assert.ok(!Buffer.from(plain.entry).toString("latin1").includes("colr"));
  });
});
