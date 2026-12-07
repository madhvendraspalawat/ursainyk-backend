// What the engine is told about a candidate and a requirement. These are the
// ONLY facts matching may use. There is deliberately no name, phone, pincode,
// age, gender, religion, caste, photo or document here, and nothing about
// the contractor: a field that is not on these types cannot reach a filter,
// a feature, a score or a reason (ADR-0021, ADR-0007).

export interface CandidateView {
  /** Opaque handle for the caller. Never a feature. */
  id: string;
  territoryId: string | null;
  approved: boolean;
  /** Profile score, 0–900, or null if none. */
  score: number | null;
  totalExpMonths: number | null;
  relevantExpMonths: number | null;
  hasQualification: boolean;
  hasEducation: boolean;
  /** Stored language codes. */
  languages: readonly string[];
  /** City as stored; compared after trimming and lower-casing. */
  city: string | null;
  locationFlexible: boolean | null;
  approvedAt: Date | null;
  /** Has a job now: a joined placement whose latest fact is not LEFT. */
  currentlyPlaced: boolean;
  /** Suggestions for this candidate that are still open, across requirements. */
  openSuggestions: number;
  /** Suggestions for this candidate that a centre dismissed. */
  priorDismissals: number;
}

export interface RequirementView {
  id: string;
  territoryId: string | null;
  open: boolean;
  roleCategory: string | null;
  requiredLanguages: readonly string[];
  minExperienceMonths: number | null;
  city: string | null;
}

/** What already exists between this candidate and this requirement. */
export interface PairState {
  hasPlacement: boolean;
  /** Status of the pair's suggestion row, if there is one. */
  suggestion: 'SUGGESTED' | 'ACCEPTED' | 'DISMISSED' | 'EXPIRED' | 'WITHDRAWN' | null;
  /** When that suggestion lapsed or was withdrawn. */
  closedAt: Date | null;
}

export interface MatchLimits {
  /** Most open suggestions one candidate may hold at a time. */
  maxOpenPerCandidate: number;
  /** Days before a lapsed or withdrawn pair may be suggested again. */
  cooldownDays: number;
}

export const DEFAULT_LIMITS: MatchLimits = {
  maxOpenPerCandidate: 3,
  cooldownDays: 14,
};
