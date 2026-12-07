// How many seats a requirement still has, and how many new suggestions to
// make for them.

export interface HeadcountInput {
  headcount: number;
  /** Joined placements whose latest fact is not LEFT. */
  joinedActive: number;
  /** Placements at PLACED (about to join) that moved within the last 30 days. */
  latePipeline: number;
}

/**
 * Seats still to fill. An estimate: a placement has no "left" or "dropped"
 * stage, so someone placed but never joining holds a seat only while their
 * placement is recent. Earlier pipeline stages (met, suitable, callback) do
 * not hold a seat: most of them do not end in a join.
 */
export function remainingHeadcount(i: HeadcountInput): number {
  return Math.max(0, i.headcount - i.joinedActive - i.latePipeline);
}

/** Open suggestions to aim for per remaining seat, and the most at once. */
export const SUGGESTIONS_PER_SEAT = 3;
export const MAX_OPEN_PER_REQUIREMENT = 10;

/** New suggestions to make now. None when the requirement is full. */
export function newSlots(remaining: number, openSuggestions: number): number {
  if (remaining <= 0) return 0;
  const target = Math.min(MAX_OPEN_PER_REQUIREMENT, SUGGESTIONS_PER_SEAT * remaining);
  return Math.max(0, target - openSuggestions);
}
