import type { CandidateView, RequirementView } from './types';

/** Bump when a feature is added, removed or redefined: old logs keep theirs. */
export const FEATURE_SCHEMA_VERSION = 1;

/**
 * The features of a pair, in this order, each in [0, 1]. All of them vary
 * between candidates for the same requirement: a fact about the requirement
 * alone cannot change the order of its candidates, so it is not here.
 */
export const FEATURE_KEYS = [
  'profileScore',
  'profileScoreMissing',
  'totalExperience',
  'relevantExperience',
  'hasQualification',
  'hasEducation',
  'languageCount',
  'locationFlexible',
  'waitingTime',
  'priorDismissals',
  'sameCity',
  'flexibleElsewhere',
  'experienceSurplus',
  'relevantMeetsMinimum',
] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];
export type FeatureVector = Readonly<Record<FeatureKey, number>>;

const DAY_MS = 24 * 60 * 60 * 1000;
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const city = (s: string | null) => (s ? s.trim().toLowerCase() : '');
/** log(1 + months), scaled so `cap` months reads as 1. */
const logScaled = (months: number | null, cap: number) =>
  clamp01(Math.log1p(Math.max(0, months ?? 0)) / Math.log1p(cap));

export function extractFeatures(
  c: CandidateView,
  r: RequirementView,
  asOf: Date,
): FeatureVector {
  const sameCity = city(c.city) !== '' && city(c.city) === city(r.city);
  const minimum = r.minExperienceMonths ?? 0;
  const waitedDays = c.approvedAt
    ? (asOf.getTime() - c.approvedAt.getTime()) / DAY_MS
    : 0;
  return {
    profileScore: c.score === null ? 0 : clamp01(c.score / 900),
    profileScoreMissing: c.score === null ? 1 : 0,
    totalExperience: logScaled(c.totalExpMonths, 240),
    relevantExperience: logScaled(c.relevantExpMonths, 240),
    hasQualification: c.hasQualification ? 1 : 0,
    hasEducation: c.hasEducation ? 1 : 0,
    languageCount: clamp01(c.languages.length / 4),
    locationFlexible: c.locationFlexible ? 1 : 0,
    waitingTime: clamp01(waitedDays / 180),
    priorDismissals: clamp01(c.priorDismissals / 5),
    sameCity: sameCity ? 1 : 0,
    flexibleElsewhere: !sameCity && c.locationFlexible ? 1 : 0,
    experienceSurplus: clamp01(((c.totalExpMonths ?? 0) - minimum) / 120),
    relevantMeetsMinimum: (c.relevantExpMonths ?? 0) >= minimum ? 1 : 0,
  };
}

/** The vector as an array in FEATURE_KEYS order, for a model. */
export function featureArray(f: FeatureVector): number[] {
  return FEATURE_KEYS.map((k) => f[k]);
}
