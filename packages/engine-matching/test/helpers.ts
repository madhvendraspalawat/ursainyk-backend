import type { CandidateView, PairState, RequirementView } from '../src';

export const NOW = new Date('2026-12-07T06:00:00Z');
export const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

export const candidate = (over: Partial<CandidateView> = {}): CandidateView => ({
  id: 'c-1',
  territoryId: 't-1',
  approved: true,
  score: 540,
  totalExpMonths: 60,
  relevantExpMonths: 36,
  hasQualification: true,
  hasEducation: true,
  languages: ['kn', 'hi'],
  city: 'Bengaluru',
  locationFlexible: false,
  approvedAt: daysAgo(18),
  currentlyPlaced: false,
  openSuggestions: 0,
  priorDismissals: 0,
  ...over,
});

export const requirement = (over: Partial<RequirementView> = {}): RequirementView => ({
  id: 'r-1',
  territoryId: 't-1',
  open: true,
  roleCategory: 'SECURITY_GUARD',
  requiredLanguages: ['kn'],
  minExperienceMonths: 24,
  city: 'bengaluru ',
  ...over,
});

export const fresh: PairState = { hasPlacement: false, suggestion: null, closedAt: null };
