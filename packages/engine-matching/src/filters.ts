import type { CandidateView, MatchLimits, PairState, RequirementView } from './types';

/**
 * Why a candidate may not be suggested for a requirement. Checked in this
 * order; the first that applies is the reason. Nothing bypasses these:
 * exploration only ever chooses among candidates that passed.
 */
export const FILTER_REASONS = [
  'REQUIREMENT_NOT_OPEN',
  'CANDIDATE_NOT_APPROVED',
  'NO_SHARED_TERRITORY',
  'PAIR_HAS_PLACEMENT',
  'PAIR_ALREADY_SUGGESTED',
  'PAIR_IN_COOLDOWN',
  'CANDIDATE_CURRENTLY_PLACED',
  'LANGUAGE_NOT_COVERED',
  'EXPERIENCE_BELOW_MINIMUM',
  'CANDIDATE_AT_CAP',
] as const;
export type FilterReason = (typeof FILTER_REASONS)[number];

export type FilterResult = { ok: true } | { ok: false; reason: FilterReason };

const DAY_MS = 24 * 60 * 60 * 1000;
const no = (reason: FilterReason): FilterResult => ({ ok: false, reason });

export function hardFilter(
  c: CandidateView,
  r: RequirementView,
  pair: PairState,
  limits: MatchLimits,
  now: Date,
): FilterResult {
  if (!r.open) return no('REQUIREMENT_NOT_OPEN');
  if (!c.approved) return no('CANDIDATE_NOT_APPROVED');
  if (!r.territoryId || r.territoryId !== c.territoryId)
    return no('NO_SHARED_TERRITORY');
  if (pair.hasPlacement) return no('PAIR_HAS_PLACEMENT');
  // Open, accepted or dismissed: the pair has been proposed and that stands.
  // A dismissed pair is never proposed again by the matcher.
  if (
    pair.suggestion === 'SUGGESTED' ||
    pair.suggestion === 'ACCEPTED' ||
    pair.suggestion === 'DISMISSED'
  )
    return no('PAIR_ALREADY_SUGGESTED');
  if (pair.suggestion === 'EXPIRED' || pair.suggestion === 'WITHDRAWN') {
    const since = pair.closedAt ? now.getTime() - pair.closedAt.getTime() : 0;
    if (since < limits.cooldownDays * DAY_MS) return no('PAIR_IN_COOLDOWN');
  }
  if (c.currentlyPlaced) return no('CANDIDATE_CURRENTLY_PLACED');
  if (!r.requiredLanguages.every((l) => c.languages.includes(l)))
    return no('LANGUAGE_NOT_COVERED');
  // No stated experience cannot meet a stated minimum.
  if (
    r.minExperienceMonths !== null &&
    r.minExperienceMonths > 0 &&
    (c.totalExpMonths ?? -1) < r.minExperienceMonths
  )
    return no('EXPERIENCE_BELOW_MINIMUM');
  if (c.openSuggestions >= limits.maxOpenPerCandidate)
    return no('CANDIDATE_AT_CAP');
  return { ok: true };
}
