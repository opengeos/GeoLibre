import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  followsAfterScroll,
  isAtLiveEdge,
  LIVE_EDGE_THRESHOLD_PX,
} from "../apps/geolibre-desktop/src/lib/assistant/transcript-follow";

/** A 200 px tall transcript of 1000 px, scrolled to `scrollTop`. */
const transcript = (scrollTop: number) => ({ scrollTop, scrollHeight: 1000, clientHeight: 200 });

describe("isAtLiveEdge", () => {
  it("follows a transcript scrolled to its bottom", () => {
    assert.equal(isAtLiveEdge(transcript(800)), true);
  });

  it("follows one a few pixels short of the bottom, or at a fractional offset", () => {
    assert.equal(isAtLiveEdge(transcript(800 - LIVE_EDGE_THRESHOLD_PX)), true);
    assert.equal(isAtLiveEdge(transcript(799.4)), true);
  });

  it("stops following once the reader scrolls up past the threshold", () => {
    assert.equal(isAtLiveEdge(transcript(800 - LIVE_EDGE_THRESHOLD_PX - 1)), false);
    assert.equal(isAtLiveEdge(transcript(0)), false);
  });

  it("follows a transcript that fits without scrolling", () => {
    assert.equal(isAtLiveEdge({ scrollTop: 0, scrollHeight: 150, clientHeight: 200 }), true);
  });

  it("uses a custom threshold when given one", () => {
    assert.equal(isAtLiveEdge(transcript(790), 0), false);
    assert.equal(isAtLiveEdge(transcript(790), 10), true);
  });
});

describe("followsAfterScroll", () => {
  it("starts following when the reader reaches the bottom", () => {
    assert.equal(followsAfterScroll(false, transcript(800), 400), true);
  });

  it("stops following when the reader scrolls up", () => {
    assert.equal(followsAfterScroll(true, transcript(400), 800), false);
  });

  it("stops following on a scroll up that is still within the threshold", () => {
    // A slow trackpad scroll moves a few pixels per event. Within 32 px of the
    // bottom the next chunk would otherwise pull the reader back down.
    assert.equal(followsAfterScroll(true, transcript(790), 800, 800), false);
    // Even a 1 px scroll up stops following when the maximum offset did not shrink.
    assert.equal(followsAfterScroll(true, transcript(799), 800, 800), false);
  });

  it("keeps following when shrinking content makes the browser clamp the offset to the bottom", () => {
    // 100 px of content went away, so the offset dropped from 800 to the new
    // bottom at 700 without the reader scrolling.
    const shrunk = { scrollTop: 700, scrollHeight: 900, clientHeight: 200 };
    assert.equal(followsAfterScroll(true, shrunk, 800, 800), true);
  });

  it("keeps following when a chunk grew the transcript before the panel's own scroll event fired", () => {
    // The panel scrolled from 600 to the bottom at 800, then a 300 px chunk
    // arrived before the event: the reader is 300 px short, but never scrolled.
    const grown = { scrollTop: 800, scrollHeight: 1300, clientHeight: 200 };
    assert.equal(followsAfterScroll(true, grown, 600), true);
  });

  it("does not start following on a scroll down that stops short of the bottom", () => {
    assert.equal(followsAfterScroll(false, transcript(600), 400), false);
  });
});
