/**
 * Workflow helpers connecting `@geolibre/core`'s foundation-model embedding
 * analytics (`findSimilarEmbeddings`, `trainFewShotBinaryClassifier`,
 * `predictFewShotBinary`, `trainMultiClassPrototypes`,
 * `predictMultiClassPrototype`) to GeoJSON vector layers in the app store.
 */

import {
  findSimilarEmbeddings,
  predictFewShotBinary,
  predictMultiClassPrototype,
  trainFewShotBinaryClassifier,
  trainMultiClassPrototypes,
  type EmbeddingCandidate,
  type SimilarityMatch,
} from "@geolibre/core";
import type { Feature, FeatureCollection, Geometry, Position } from "geojson";

export type EmbeddingSourceSpec =
  | { readonly kind: "array-field"; readonly field: string }
  | { readonly kind: "numeric-fields"; readonly fields: readonly string[] };

export interface DetectedEmbeddingSources {
  readonly arrayFields: readonly string[];
  readonly numericFields: readonly string[];
  readonly labelFields: readonly string[];
}

export interface FeatureEmbeddingMeta {
  readonly featureIndex: number;
  readonly displayLabel: string;
}

export interface SimilarityWorkflowResult {
  readonly matches: readonly SimilarityMatch<FeatureEmbeddingMeta>[];
  readonly outputLayer: FeatureCollection<Geometry>;
}

export interface FewShotBinaryWorkflowResult {
  readonly totalScored: number;
  readonly predictedPositives: number;
  readonly predictedNegatives: number;
  readonly outputLayer: FeatureCollection<Geometry>;
}

export interface MultiClassWorkflowResult {
  readonly totalScored: number;
  readonly classCounts: Readonly<Record<string, number>>;
  readonly meanConfidence: number;
  readonly outputLayer: FeatureCollection<Geometry>;
}

function parseNumericArray(raw: unknown): Float32Array | null {
  let arr: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
    try {
      arr = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(arr) || arr.length < 2) return null;
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    const el = arr[i];
    const n =
      typeof el === "number" ? el : typeof el === "string" && el.trim() !== "" ? Number(el) : NaN;
    if (!Number.isFinite(n)) return null;
    out[i] = n;
    if (!Number.isFinite(out[i])) return null;
  }
  return out;
}

function firstPosition(geometry: Geometry | null): Position | null {
  if (!geometry) return null;
  switch (geometry.type) {
    case "Point":
      return geometry.coordinates;
    case "MultiPoint":
    case "LineString":
      return geometry.coordinates[0] ?? null;
    case "MultiLineString":
    case "Polygon":
      return geometry.coordinates[0]?.[0] ?? null;
    case "MultiPolygon":
      return geometry.coordinates[0]?.[0]?.[0] ?? null;
    case "GeometryCollection":
      for (const g of geometry.geometries) {
        const p = firstPosition(g);
        if (p) return p;
      }
      return null;
  }
}

function featureLabel(feature: Feature<Geometry | null>, index: number): string {
  const props = feature.properties;
  if (props) {
    for (const key of ["name", "NAME", "title", "label", "id", "ID"]) {
      const v = props[key];
      if (typeof v === "string" && v.trim()) return v.trim();
      if (typeof v === "number" && Number.isFinite(v)) return String(v);
    }
  }
  if (feature.id !== undefined && feature.id !== null) return String(feature.id);
  return `Feature #${index + 1}`;
}

/** Detect array-valued embedding fields, numeric attribute columns, and categorical label columns. */
export function detectEmbeddingSources(
  features: ReadonlyArray<Feature<Geometry | null>>,
): DetectedEmbeddingSources {
  const arrayFields = new Set<string>();
  const numericFields = new Set<string>();
  const labelDistinctValues = new Map<string, Set<string>>();
  const limit = Math.min(features.length, 300);
  const MAX_LABEL_CARDINALITY = 32;

  for (let i = 0; i < limit; i++) {
    const props = features[i].properties;
    if (!props) continue;
    for (const [key, value] of Object.entries(props)) {
      if (parseNumericArray(value)) {
        arrayFields.add(key);
        continue;
      }
      if (typeof value === "number" && Number.isFinite(value)) {
        numericFields.add(key);
        // Allow low-cardinality integer class codes (e.g. landcover 1, 2, 3)
        // as categorical labels while excluding continuous floating-point fields.
        if (Number.isInteger(value)) {
          let vals = labelDistinctValues.get(key);
          if (!vals) {
            vals = new Set<string>();
            labelDistinctValues.set(key, vals);
          }
          if (vals.size <= MAX_LABEL_CARDINALITY) vals.add(String(value));
        }
        continue;
      }
      if (typeof value === "string" && value.trim() !== "") {
        let vals = labelDistinctValues.get(key);
        if (!vals) {
          vals = new Set<string>();
          labelDistinctValues.set(key, vals);
        }
        if (vals.size <= MAX_LABEL_CARDINALITY) vals.add(value.trim());
      }
    }
  }

  const labelFields = [...labelDistinctValues.entries()]
    .filter(([, vals]) => vals.size >= 1 && vals.size <= MAX_LABEL_CARDINALITY)
    .map(([key]) => key)
    .sort();

  return {
    arrayFields: [...arrayFields].sort(),
    numericFields: [...numericFields].sort(),
    labelFields,
  };
}

/** Extract normalized-ready embedding candidates from GeoJSON features. */
export function extractFeatureEmbeddings(
  features: ReadonlyArray<Feature<Geometry | null>>,
  source: EmbeddingSourceSpec,
): EmbeddingCandidate<FeatureEmbeddingMeta>[] {
  const out: EmbeddingCandidate<FeatureEmbeddingMeta>[] = [];
  let expectedDim: number | null = null;

  for (let i = 0; i < features.length; i++) {
    const feature = features[i];
    const props = feature.properties;
    if (!props) continue;

    let vector: Float32Array | null = null;
    if (source.kind === "array-field") {
      vector = parseNumericArray(props[source.field]);
    } else if (source.fields.length >= 2) {
      const vec = new Float32Array(source.fields.length);
      let ok = true;
      for (let d = 0; d < source.fields.length; d++) {
        const raw = props[source.fields[d]];
        const num =
          typeof raw === "number"
            ? raw
            : typeof raw === "string" && raw.trim() !== ""
              ? Number(raw)
              : NaN;
        if (!Number.isFinite(num)) {
          ok = false;
          break;
        }
        vec[d] = num;
        if (!Number.isFinite(vec[d])) {
          ok = false;
          break;
        }
      }
      if (ok) vector = vec;
    }

    if (!vector) continue;
    if (expectedDim === null) expectedDim = vector.length;
    if (vector.length !== expectedDim) continue;

    const pos = firstPosition(feature.geometry);
    const coordinates =
      pos && Number.isFinite(pos[0]) && Number.isFinite(pos[1])
        ? ([pos[0], pos[1]] as const)
        : undefined;

    out.push({
      id: String(i),
      vector,
      ...(coordinates ? { coordinates } : {}),
      metadata: {
        featureIndex: i,
        displayLabel: featureLabel(feature, i),
      },
    });
  }
  return out;
}

/** Run top-K cosine similarity search ("Find Similar Places") over a feature collection. */
export function runSimilaritySearch(
  features: ReadonlyArray<Feature<Geometry | null>>,
  source: EmbeddingSourceSpec,
  queryFeatureIndex: number,
  options?: { topK?: number; minSimilarity?: number },
): SimilarityWorkflowResult {
  const candidates = extractFeatureEmbeddings(features, source);
  const query = candidates.find((c) => c.metadata?.featureIndex === queryFeatureIndex);
  if (!query) {
    throw new Error("Selected query feature does not have a valid embedding vector.");
  }

  const spatialCandidates = candidates.filter((c) => {
    const idx = c.metadata?.featureIndex;
    return idx !== undefined && Boolean(features[idx]?.geometry);
  });

  const matches = findSimilarEmbeddings(query.vector, spatialCandidates, {
    topK: options?.topK ?? 15,
    minSimilarity: options?.minSimilarity ?? -1,
    excludeIds: new Set([query.id]),
  });

  const outFeatures: Feature<Geometry>[] = [];
  for (const match of matches) {
    const idx = match.metadata?.featureIndex;
    if (idx === undefined) continue;
    const orig = features[idx];
    if (!orig?.geometry) continue;
    const rank = outFeatures.length + 1;
    outFeatures.push({
      type: "Feature",
      id: orig.id ?? `similar-${rank - 1}`,
      geometry: orig.geometry,
      properties: {
        ...(orig.properties ?? {}),
        similarity_score: Number(match.score.toFixed(4)),
        similarity_rank: rank,
      },
    });
  }

  return {
    matches,
    outputLayer: { type: "FeatureCollection", features: outFeatures },
  };
}

/** Train a few-shot binary classifier on positive/negative features and classify the layer. */
export function runFewShotBinaryWorkflow(
  features: ReadonlyArray<Feature<Geometry | null>>,
  source: EmbeddingSourceSpec,
  positiveIndices: ReadonlySet<number>,
  negativeIndices: ReadonlySet<number>,
  threshold = 0.5,
): FewShotBinaryWorkflowResult {
  const candidates = extractFeatureEmbeddings(features, source);
  const positives = candidates
    .filter((c) => c.metadata && positiveIndices.has(c.metadata.featureIndex))
    .map((c) => c.vector);
  const negatives = candidates
    .filter(
      (c) =>
        c.metadata &&
        negativeIndices.has(c.metadata.featureIndex) &&
        !positiveIndices.has(c.metadata.featureIndex),
    )
    .map((c) => c.vector);

  if (positives.length === 0) {
    throw new Error("Select at least one positive training feature.");
  }

  const model = trainFewShotBinaryClassifier(positives, negatives);
  const outFeatures: Feature<Geometry>[] = [];
  let predictedPositives = 0;
  let predictedNegatives = 0;

  for (const cand of candidates) {
    const idx = cand.metadata?.featureIndex;
    if (idx === undefined) continue;
    const orig = features[idx];
    if (!orig?.geometry) continue;
    const prob = predictFewShotBinary(model, cand.vector);
    const isPos = prob >= threshold;
    if (isPos) predictedPositives += 1;
    else predictedNegatives += 1;
    outFeatures.push({
      type: "Feature",
      id: orig.id ?? `fewshot-${idx}`,
      geometry: orig.geometry,
      properties: {
        ...(orig.properties ?? {}),
        few_shot_prob: Number(prob.toFixed(4)),
        few_shot_class: isPos ? "positive" : "negative",
      },
    });
  }

  return {
    totalScored: outFeatures.length,
    predictedPositives,
    predictedNegatives,
    outputLayer: { type: "FeatureCollection", features: outFeatures },
  };
}

/** Train multi-class embedding prototypes from a label field and classify every feature. */
export function runMultiClassPrototypeWorkflow(
  features: ReadonlyArray<Feature<Geometry | null>>,
  source: EmbeddingSourceSpec,
  labelField: string,
  temperature = 0.2,
): MultiClassWorkflowResult {
  const candidates = extractFeatureEmbeddings(features, source);
  const labeledSamples: Record<string, (Float32Array | readonly number[])[]> = Object.create(
    null,
  ) as Record<string, (Float32Array | readonly number[])[]>;

  for (const cand of candidates) {
    const idx = cand.metadata?.featureIndex;
    if (idx === undefined) continue;
    const rawLabel = features[idx]?.properties?.[labelField];
    if (rawLabel === null || rawLabel === undefined) continue;
    const label = String(rawLabel).trim();
    if (!label) continue;
    if (!Object.prototype.hasOwnProperty.call(labeledSamples, label)) {
      labeledSamples[label] = [];
    }
    labeledSamples[label].push(cand.vector);
  }

  const model = trainMultiClassPrototypes(labeledSamples, { temperature });
  const classCounts: Record<string, number> = Object.create(null) as Record<string, number>;
  const outFeatures: Feature<Geometry>[] = [];
  let confidenceSum = 0;

  for (const cand of candidates) {
    const idx = cand.metadata?.featureIndex;
    if (idx === undefined) continue;
    const orig = features[idx];
    if (!orig?.geometry) continue;
    const pred = predictMultiClassPrototype(model, cand.vector);
    classCounts[pred.label] = (classCounts[pred.label] ?? 0) + 1;
    confidenceSum += pred.confidence;
    outFeatures.push({
      type: "Feature",
      id: orig.id ?? `proto-${idx}`,
      geometry: orig.geometry,
      properties: {
        ...(orig.properties ?? {}),
        predicted_class: pred.label,
        prediction_confidence: Number(pred.confidence.toFixed(4)),
      },
    });
  }

  return {
    totalScored: outFeatures.length,
    classCounts,
    meanConfidence: outFeatures.length > 0 ? confidenceSum / outFeatures.length : 0,
    outputLayer: { type: "FeatureCollection", features: outFeatures },
  };
}
