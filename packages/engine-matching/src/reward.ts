import { correctionWindowEnd, nextPeriodStart, periodOf } from '@ursainyk/engine-billing';

// What a shown suggestion was worth (ADR-0021): the months, out of the first
// three after joining, in which the person was verified as working.

/** Months counted after a join. */
export const REWARD_MONTHS = 3;
/** An accepted suggestion with no join after this long counts as no join. */
export const JOIN_DEADLINE_DAYS = 60;

const DAY_MS = 24 * 60 * 60 * 1000;

export type ExposureOutcome = 'OPEN' | 'ACCEPTED' | 'DISMISSED' | 'EXPIRED' | 'WITHDRAWN';

export interface RewardInput {
  outcome: ExposureOutcome;
  /**
   * For WITHDRAWN: the cause lay outside the suggestion (the requirement
   * closed, the candidate was placed elsewhere), so it says nothing about
   * whether the suggestion was a good one.
   */
  withdrawnForOutsideCause?: boolean;
  /** When it was accepted. */
  decidedAt?: Date | null;
  joinedAt?: Date | null;
  /** The CURRENT verification fact per period, and whether it is billable. */
  facts?: readonly { period: string; billable: boolean }[];
}

export interface RewardLabel {
  /** Months worked, 0 to 3. Null while unknown, or when censored. */
  reward: number | null;
  /** The three months: 1 worked, 0 not, null not yet known. Empty if no join. */
  months: (0 | 1 | null)[];
  /**
   * OPEN: still being decided or lived. PROVISIONAL: the three months are
   * over but their facts can still be corrected. FINAL: settled.
   */
  status: 'OPEN' | 'PROVISIONAL' | 'FINAL';
  /** Left out of learning: the outcome says nothing about the suggestion. */
  censored: boolean;
  joined: boolean;
}

/** `period` plus `n` months. */
function addMonths(period: string, n: number): string {
  const [y, m] = period.split('-').map(Number);
  const index = y * 12 + (m - 1) + n;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
}

/** The periods a join is rewarded over: its own month and the next two. */
export function rewardPeriods(joinedAt: Date): string[] {
  const first = periodOf(joinedAt);
  return Array.from({ length: REWARD_MONTHS }, (_, i) => addMonths(first, i));
}

const settled = (reward: number, joined = false): RewardLabel => ({
  reward,
  months: [],
  status: 'FINAL',
  censored: false,
  joined,
});

export function computeReward(i: RewardInput, now: Date): RewardLabel {
  if (i.outcome === 'OPEN')
    return { reward: null, months: [], status: 'OPEN', censored: false, joined: false };
  // Turned down, or ignored until it lapsed: both say "not this one".
  if (i.outcome === 'DISMISSED' || i.outcome === 'EXPIRED') return settled(0);
  if (i.outcome === 'WITHDRAWN')
    return i.withdrawnForOutsideCause
      ? { reward: null, months: [], status: 'FINAL', censored: true, joined: false }
      : settled(0);

  // ACCEPTED.
  if (!i.joinedAt) {
    const waited = i.decidedAt ? now.getTime() - i.decidedAt.getTime() : 0;
    return waited > JOIN_DEADLINE_DAYS * DAY_MS
      ? settled(0)
      : { reward: null, months: [], status: 'OPEN', censored: false, joined: false };
  }

  const periods = rewardPeriods(i.joinedAt);
  const last = periods[periods.length - 1];
  const over = now.getTime() >= nextPeriodStart(last).getTime();
  const final = now.getTime() >= correctionWindowEnd(last).getTime();
  const months = periods.map((period): 0 | 1 | null => {
    const fact = i.facts?.find((f) => f.period === period);
    if (fact) return fact.billable ? 1 : 0;
    // No fact: unknown while the month can still be verified, else not worked.
    return now.getTime() >= correctionWindowEnd(period).getTime() ? 0 : null;
  });
  if (!over)
    return { reward: null, months, status: 'OPEN', censored: false, joined: true };
  return {
    reward: months.reduce<number>((a, m) => a + (m ?? 0), 0),
    months,
    status: final ? 'FINAL' : 'PROVISIONAL',
    censored: false,
    joined: true,
  };
}
