import type { CandidateView, RequirementView } from './types';

/**
 * Reasons shown with a suggestion. Each is a fact about the pair that the
 * centre can check for itself, true whichever ranker ordered the list. None
 * says anything about the contractor (ADR-0007).
 */
export const REASON_CODES = [
  'SAME_CITY',
  'OPEN_TO_RELOCATE',
  'SPEAKS_REQUIRED_LANGUAGES',
  'EXPERIENCE_ABOVE_MINIMUM',
  'STRONG_PROFILE',
  'WAITING_A_WHILE',
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

const DAY_MS = 24 * 60 * 60 * 1000;
const city = (s: string | null) => (s ? s.trim().toLowerCase() : '');

/** Profile score from which a profile is called strong. */
export const STRONG_PROFILE_SCORE = 600;
/** Days since approval from which a candidate is said to have waited. */
export const WAITING_DAYS = 30;

export function explain(c: CandidateView, r: RequirementView, asOf: Date): ReasonCode[] {
  const reasons: ReasonCode[] = [];
  const sameCity = city(c.city) !== '' && city(c.city) === city(r.city);
  if (sameCity) reasons.push('SAME_CITY');
  else if (c.locationFlexible) reasons.push('OPEN_TO_RELOCATE');
  if (
    r.requiredLanguages.length > 0 &&
    r.requiredLanguages.every((l) => c.languages.includes(l))
  )
    reasons.push('SPEAKS_REQUIRED_LANGUAGES');
  if (
    r.minExperienceMonths !== null &&
    r.minExperienceMonths > 0 &&
    (c.totalExpMonths ?? 0) >= r.minExperienceMonths
  )
    reasons.push('EXPERIENCE_ABOVE_MINIMUM');
  if ((c.score ?? 0) >= STRONG_PROFILE_SCORE) reasons.push('STRONG_PROFILE');
  if (c.approvedAt && asOf.getTime() - c.approvedAt.getTime() >= WAITING_DAYS * DAY_MS)
    reasons.push('WAITING_A_WHILE');
  return reasons;
}
