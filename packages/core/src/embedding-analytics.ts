/**
 * Interactive foundation-model embedding analytics (AlphaEarth, Tessera, Clay, Major TOM).
 *
 * Pure browser-native linear algebra operating on `Float32Array` / `number[]`
 * embedding vectors with zero server round-trips:
 *   1. "Find Similar Places" top-K cosine similarity search
 *   2. Few-shot binary land-cover classification from clicked positive/negative points
 *   3. Multi-class prototype / centroid classifier with softmax confidence scores
 */

export type EmbeddingVector = Float32Array | readonly number[];

/** One candidate location carrying an embedding vector. */
export interface EmbeddingCandidate<T = Record<string, unknown>> {
  readonly id: string;
  readonly vector: EmbeddingVector;
  readonly coordinates?: readonly [lng: number, lat: number];
  readonly metadata?: T;
}

/** Ranked cosine similarity match returned by {@link findSimilarEmbeddings}. */
export interface SimilarityMatch<T = Record<string, unknown>> {
  readonly id: string;
  readonly score: number;
  readonly coordinates?: readonly [lng: number, lat: number];
  readonly metadata?: T;
}

/** L2 norm of an embedding vector (returns 0 if empty or non-finite). */
export function vectorNorm(v: EmbeddingVector): number {
  let sum = 0;
  for (let i = 0; i < v.length; i++) {
    const x = v[i];
    if (!Number.isFinite(x)) return 0;
    sum += x * x;
  }
  return Math.sqrt(sum);
}

/** L2-normalize an embedding vector into a new `Float32Array`. */
export function normalizeEmbedding(v: EmbeddingVector): Float32Array {
  const out = new Float32Array(v.length);
  const norm = vectorNorm(v);
  if (norm <= 1e-12) return out;
  const inv = 1 / norm;
  for (let i = 0; i < v.length; i++) {
    out[i] = v[i] * inv;
  }
  return out;
}

/**
 * Cosine similarity in `[-1, 1]` between two equal-length embedding vectors.
 * Throws if dimensions mismatch; returns `0` if either vector is zero/non-finite.
 */
export function cosineSimilarity(a: EmbeddingVector, b: EmbeddingVector): number {
  if (a.length !== b.length) {
    throw new Error(`Embedding dimension mismatch: ${a.length} vs ${b.length}`);
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i];
    const vb = b[i];
    if (!Number.isFinite(va) || !Number.isFinite(vb)) return 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const magA = Math.sqrt(normA);
  const magB = Math.sqrt(normB);
  if (magA <= 1e-12 || magB <= 1e-12) return 0;
  return Math.max(-1, Math.min(1, dot / (magA * magB)));
}

/**
 * Find the top-K most similar locations to a query embedding vector ("Find Similar Places").
 */
export function findSimilarEmbeddings<T = Record<string, unknown>>(
  query: EmbeddingVector,
  candidates: readonly EmbeddingCandidate<T>[],
  options?: { topK?: number; minSimilarity?: number; excludeIds?: ReadonlySet<string> },
): SimilarityMatch<T>[] {
  if (query.length === 0 || candidates.length === 0) return [];
  const topK = Math.max(1, Math.round(options?.topK ?? 25));
  const minSim = options?.minSimilarity ?? -1;
  const exclude = options?.excludeIds;
  const qNorm = normalizeEmbedding(query);
  if (vectorNorm(qNorm) <= 1e-12) return [];

  const matches: SimilarityMatch<T>[] = [];
  for (const cand of candidates) {
    if (exclude?.has(cand.id)) continue;
    if (cand.vector.length !== qNorm.length) continue;
    const score = cosineSimilarity(qNorm, cand.vector);
    if (score >= minSim) {
      matches.push({
        id: cand.id,
        score,
        ...(cand.coordinates ? { coordinates: cand.coordinates } : {}),
        ...(cand.metadata !== undefined ? { metadata: cand.metadata } : {}),
      });
    }
  }

  matches.sort((a, b) => b.score - a.score);
  return matches.slice(0, topK);
}

/** Trained binary linear classifier on L2-normalized embeddings. */
export interface FewShotBinaryModel {
  readonly dimensions: number;
  readonly weights: Float32Array;
  readonly bias: number;
  readonly positiveCount: number;
  readonly negativeCount: number;
}

/**
 * Train an in-browser L2-regularized logistic regression classifier from
 * clicked positive and negative map samples.
 */
export function trainFewShotBinaryClassifier(
  positives: readonly EmbeddingVector[],
  negatives: readonly EmbeddingVector[],
  options?: { epochs?: number; learningRate?: number; l2Lambda?: number },
): FewShotBinaryModel {
  if (positives.length === 0) {
    throw new Error("At least one positive sample is required");
  }
  const dim = positives[0].length;
  if (dim === 0) {
    throw new Error("Embedding vectors cannot be empty");
  }
  const samples: Array<{ x: Float32Array; y: number }> = [];
  for (const v of positives) {
    if (v.length !== dim) throw new Error("All positive samples must share the same dimension");
    samples.push({ x: normalizeEmbedding(v), y: 1 });
  }
  for (const v of negatives) {
    if (v.length !== dim) throw new Error("All negative samples must share the same dimension");
    samples.push({ x: normalizeEmbedding(v), y: 0 });
  }

  // Zero-negative case: calibrated positive prototype (cos=1 -> ~0.95, cos=0 -> ~0.05)
  if (negatives.length === 0) {
    const weights = new Float32Array(dim);
    for (const s of samples) {
      for (let d = 0; d < dim; d++) weights[d] += s.x[d];
    }
    const unit = normalizeEmbedding(weights);
    for (let d = 0; d < dim; d++) unit[d] *= 6;
    return {
      dimensions: dim,
      weights: unit,
      bias: -3,
      positiveCount: positives.length,
      negativeCount: 0,
    };
  }

  const epochs = Math.max(10, Math.min(500, Math.round(options?.epochs ?? 120)));
  const lr = options?.learningRate ?? 0.35;
  const lambda = options?.l2Lambda ?? 0.01;
  const weights = new Float32Array(dim);
  let bias = 0;
  const gradW = new Float32Array(dim);

  // Class-balanced sample weights so imbalanced clicks still separate cleanly
  const posWeight = 0.5 / positives.length;
  const negWeight = 0.5 / negatives.length;

  for (let epoch = 0; epoch < epochs; epoch++) {
    gradW.fill(0);
    let gradB = 0;
    for (const s of samples) {
      let z = bias;
      for (let d = 0; d < dim; d++) z += weights[d] * s.x[d];
      const pred = 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
      const wSample = s.y === 1 ? posWeight : negWeight;
      const err = (pred - s.y) * wSample;
      gradB += err;
      for (let d = 0; d < dim; d++) gradW[d] += err * s.x[d];
    }
    bias -= lr * gradB;
    for (let d = 0; d < dim; d++) {
      weights[d] -= lr * (gradW[d] + lambda * weights[d]);
    }
  }

  return {
    dimensions: dim,
    weights,
    bias,
    positiveCount: positives.length,
    negativeCount: negatives.length,
  };
}

/** Predict probability in `[0, 1]` that `vector` belongs to the positive class. */
export function predictFewShotBinary(model: FewShotBinaryModel, vector: EmbeddingVector): number {
  if (vector.length !== model.dimensions) {
    throw new Error(`Expected ${model.dimensions}-dim vector, got ${vector.length}`);
  }
  const unit = normalizeEmbedding(vector);
  let z = model.bias;
  for (let d = 0; d < model.dimensions; d++) {
    z += model.weights[d] * unit[d];
  }
  return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
}

/** Trained multi-class prototype classifier (centroid per class). */
export interface MultiClassPrototypeModel {
  readonly dimensions: number;
  readonly classes: readonly { readonly label: string; readonly centroid: Float32Array }[];
  readonly temperature: number;
}

/** Build a multi-class land-cover prototype classifier from labeled embedding samples. */
export function trainMultiClassPrototypes(
  labeledSamples: Readonly<Record<string, readonly EmbeddingVector[]>>,
  options?: { temperature?: number },
): MultiClassPrototypeModel {
  const entries = Object.entries(labeledSamples).filter(([, vecs]) => vecs.length > 0);
  if (entries.length === 0) {
    throw new Error("At least one labeled class with samples is required");
  }
  const dim = entries[0][1][0].length;
  if (dim === 0) throw new Error("Embedding vectors cannot be empty");

  const classes = entries.map(([label, vecs]) => {
    const sum = new Float32Array(dim);
    for (const v of vecs) {
      if (v.length !== dim) throw new Error(`Dimension mismatch in class "${label}"`);
      const unit = normalizeEmbedding(v);
      for (let d = 0; d < dim; d++) sum[d] += unit[d];
    }
    return { label, centroid: normalizeEmbedding(sum) };
  });

  return {
    dimensions: dim,
    classes,
    temperature: Math.max(0.01, options?.temperature ?? 0.2),
  };
}

/** Predict the top class label and softmax probabilities for an embedding vector. */
export function predictMultiClassPrototype(
  model: MultiClassPrototypeModel,
  vector: EmbeddingVector,
): { label: string; confidence: number; scores: Record<string, number> } {
  if (vector.length !== model.dimensions) {
    throw new Error(`Expected ${model.dimensions}-dim vector, got ${vector.length}`);
  }
  const unit = normalizeEmbedding(vector);
  const logits = model.classes.map((c) => cosineSimilarity(unit, c.centroid) / model.temperature);
  const maxLogit = Math.max(...logits);
  const exps = logits.map((l) => Math.exp(l - maxLogit));
  const sumExp = exps.reduce((a, b) => a + b, 0);

  let bestIdx = 0;
  const scores = Object.create(null) as Record<string, number>;
  for (let i = 0; i < model.classes.length; i++) {
    const prob = sumExp > 0 ? exps[i] / sumExp : 1 / model.classes.length;
    scores[model.classes[i].label] = prob;
    if (prob > exps[bestIdx] / (sumExp || 1)) bestIdx = i;
  }
  return {
    label: model.classes[bestIdx].label,
    confidence: scores[model.classes[bestIdx].label],
    scores,
  };
}
