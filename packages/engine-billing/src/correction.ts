// Rules for correcting a verification fact (ADR-0015). PURE.
//
// A correction replaces a wrong fact with a new one. What it may do depends
// on which way it moves money, and on how long ago the month ended.
import { isBillable, type VerificationFact } from './index';
import { istDate, nextPeriodStart } from './period';

export type Outcome = VerificationFact['outcome'];

/**
 * DOWN: billable to not billable (the invoice and payout shrink).
 * UP: not billable to billable (they grow).
 * NEUTRAL: billable to billable; no money moves.
 */
export type CorrectionDirection = 'DOWN' | 'UP' | 'NEUTRAL';

export function correctionDirection(from: Outcome, to: Outcome): CorrectionDirection {
  if (from === to) throw new Error('a correction must change the outcome');
  const was = isBillable(from);
  const becomes = isBillable(to);
  if (was && !becomes) return 'DOWN';
  if (!was && becomes) return 'UP';
  return 'NEUTRAL';
}

/** Days after a month ends during which its facts can still be corrected. */
export const CORRECTION_WINDOW_DAYS = 60;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The first instant a period can NO LONGER be corrected. Open while `now < end`. */
export function correctionWindowEnd(period: string): Date {
  return new Date(nextPeriodStart(period).getTime() + CORRECTION_WINDOW_DAYS * DAY_MS);
}

/** The last India calendar date on which a period can still be corrected. */
export function lastCorrectableDate(period: string): string {
  return istDate(new Date(correctionWindowEnd(period).getTime() - 1));
}
