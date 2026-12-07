import {
  FEATURE_KEYS,
  FEATURE_SCHEMA_VERSION,
  featureArray,
  RULES_V1,
  type FeatureVector,
  type Ranker,
} from '@ursainyk/engine-matching';
import { dot } from './linalg';
import type { FitResult } from './fit';

/** A trained model as stored. Small: one weight per feature. */
export interface LinearArtefact {
  kind: 'linear-residual';
  artefactVersion: 1;
  /** The rules the correction was fitted on top of. */
  rulesVersion: string;
  featureSchemaVersion: number;
  featureKeys: string[];
  intercept: number;
  weights: number[];
  l2: number;
  trainedRows: number;
}

export class ArtefactError extends Error {}

/**
 * JSON with object keys in sorted order. A stored artefact comes back from
 * the database with its keys reordered; its checksum is taken over this
 * form so that it is the same before and after.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

export function buildArtefact(fit: FitResult, l2: number, trainedRows: number): LinearArtefact {
  return {
    kind: 'linear-residual',
    artefactVersion: 1,
    rulesVersion: RULES_V1.version,
    featureSchemaVersion: FEATURE_SCHEMA_VERSION,
    featureKeys: [...FEATURE_KEYS],
    intercept: fit.intercept,
    weights: fit.weights.length ? fit.weights : FEATURE_KEYS.map(() => 0),
    l2,
    trainedRows,
  };
}

/**
 * Check a stored artefact before it is allowed to rank anyone. It must have
 * been fitted on the features and rules this code computes, or its weights
 * would be applied to the wrong things.
 * @throws ArtefactError
 */
export function validateArtefact(value: unknown): LinearArtefact {
  const a = value as Partial<LinearArtefact> | null;
  const fail = (why: string): never => {
    throw new ArtefactError(`model artefact rejected: ${why}`);
  };
  if (!a || typeof a !== 'object') return fail('not an object');
  if (a.kind !== 'linear-residual' || a.artefactVersion !== 1) fail('unknown kind or version');
  if (a.rulesVersion !== RULES_V1.version) fail('fitted on a different rules version');
  if (a.featureSchemaVersion !== FEATURE_SCHEMA_VERSION) fail('fitted on a different feature schema');
  if (!Array.isArray(a.featureKeys) || a.featureKeys.join() !== FEATURE_KEYS.join())
    fail('feature keys differ');
  if (
    !Array.isArray(a.weights) ||
    a.weights.length !== FEATURE_KEYS.length ||
    !a.weights.every((w) => typeof w === 'number' && Number.isFinite(w))
  )
    fail('weights are missing or not finite');
  if (typeof a.intercept !== 'number' || !Number.isFinite(a.intercept)) fail('bad intercept');
  return a as LinearArtefact;
}

/**
 * The ranker a promoted territory serves: the rule score plus `alpha` times
 * the learned correction. alpha = 0 is rules exactly.
 */
export function learnedRanker(artefact: LinearArtefact, alpha: number): Ranker {
  if (!(alpha >= 0 && alpha <= 1)) throw new Error('alpha must be between 0 and 1');
  return {
    version: `${artefact.rulesVersion}+linear-v${artefact.artefactVersion}`,
    score(features: FeatureVector): number {
      return RULES_V1.score(features) + alpha * dot(artefact.weights, featureArray(features));
    },
  };
}

/**
 * How much of the correction a territory serves: more as it has more of its
 * own settled outcomes. 0 with none, half at `half`, never quite 1.
 */
export const ALPHA_HALF_AT = 400;
export function alphaFor(settledOutcomes: number): number {
  const n = Math.max(0, settledOutcomes);
  return n / (n + ALPHA_HALF_AT);
}
