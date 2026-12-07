import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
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

  it("takes another threshold", () => {
    assert.equal(isAtLiveEdge(transcript(790), 0), false);
    assert.equal(isAtLiveEdge(transcript(790), 10), true);
  });
});
