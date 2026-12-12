import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cosineSimilarity,
  findSimilarEmbeddings,
  predictFewShotBinary,
  predictMultiClassPrototype,
  trainFewShotBinaryClassifier,
  trainMultiClassPrototypes,
} from "@geolibre/core";

describe("embedding-analytics", () => {
  it("ranks candidates by cosine similarity and excludes self/below-threshold matches", () => {
    assert.ok(Math.abs(cosineSimilarity([1, 0, 0], [1, 0, 0]) - 1) < 1e-6);
    assert.ok(Math.abs(cosineSimilarity([1e-7], [1e-7]) - 1) < 1e-6);
    assert.ok(Math.abs(cosineSimilarity([1, 0], [0, 1])) < 1e-6);
    assert.throws(() => cosineSimilarity([1, 0], [1, 0, 0]), /dimension mismatch/i);

    const matches = findSimilarEmbeddings(
      [1, 0, 0, 0],
      [
        { id: "self", vector: [1, 0, 0, 0] },
        { id: "forest-a", vector: [0.95, 0.3, 0, 0], coordinates: [-122, 45] },
        { id: "urban", vector: [0, 1, 0, 0] },
        { id: "water", vector: [-1, 0, 0, 0] },
      ],
      { topK: 2, minSimilarity: 0.5, excludeIds: new Set(["self"]) },
    );

    assert.equal(matches.length, 1);
    assert.equal(matches[0].id, "forest-a");
    assert.ok(matches[0].score > 0.9);
  });

  it("trains a few-shot binary classifier and a multi-class prototype classifier in-browser", () => {
    const binary = trainFewShotBinaryClassifier(
      [
        [1, 0.1, 0],
        [0.9, 0.2, 0],
      ],
      [
        [0, 1, 0.1],
        [0.1, 0.9, 0.2],
      ],
    );
    const posProb = predictFewShotBinary(binary, [0.95, 0.15, 0]);
    const negProb = predictFewShotBinary(binary, [0.05, 0.95, 0.1]);
    assert.ok(posProb > 0.75, `expected posProb > 0.75, got ${posProb}`);
    assert.ok(negProb < 0.25, `expected negProb < 0.25, got ${negProb}`);

    const multi = trainMultiClassPrototypes({
      forest: [
        [1, 0, 0],
        [0.95, 0.1, 0],
      ],
      water: [[0, 1, 0]],
      urban: [[0, 0, 1]],
    });
    const pred = predictMultiClassPrototype(multi, [0.05, 0.98, 0.02]);
    assert.equal(pred.label, "water");
    assert.ok(pred.confidence > 0.8);
  });
});
