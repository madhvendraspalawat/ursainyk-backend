import { normalCdf } from './linalg';

// When a promoted territory goes back to rules by itself (ADR-0021).
//
// The comparison is the territory's learned arm against its own rules
// holdout over the same period. At a territory's volumes this has little
// power: it catches a ranker that is clearly worse, not one that is a
// little worse. The kill switch is the control people should rely on.

export interface ArmStats {
  /** Showings accepted or dismissed. */
  decided: number;
  accepted: number;
  /** Showings left to lapse. */
  lapsed: number;
  /** Showings with a settled reward, the sum and sum of squares of it. */
  matured: number;
  rewardSum: number;
  rewardSumSq: number;
}

export interface RollbackSpec {
  version: string;
  minDecidedPerArm: number;
  minMaturedPerArm: number;
  /** Roll back when the learned arm is worse by at least this, relative ... */
  maxDropRel: number;
  /**
   * ... and the chance of seeing that by luck is below this (one-sided),
   * for the three comparisons TOGETHER: each is tested at a third of it.
   */
  pValue: number;
  /** Share of showings decided may not fall this far below the holdout's ... */
  maxDecisionRateDrop: number;
}

export const ROLLBACK_V1: RollbackSpec = {
  version: 'rollback-v1',
  minDecidedPerArm: 100,
  minMaturedPerArm: 30,
  maxDropRel: 0.15,
  pValue: 0.05,
  maxDecisionRateDrop: 0.1,
};

export const ROLLBACK_REASONS = [
  'ACCEPT_RATE_WORSE',
  'REWARD_WORSE',
  'CENTRES_IGNORING_IT',
] as const;
export type RollbackReason = (typeof ROLLBACK_REASONS)[number];

/** One-sided p-value that proportion a is below proportion b only by chance. */
function pLower(xa: number, na: number, xb: number, nb: number): number {
  const pa = xa / na;
  const pb = xb / nb;
  const pooled = (xa + xb) / (na + nb);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / na + 1 / nb));
  return se > 0 ? normalCdf((pa - pb) / se) : pa < pb ? 0 : 1;
}

export function rollbackDecision(
  learned: ArmStats,
  holdout: ArmStats,
  spec: RollbackSpec = ROLLBACK_V1,
): { rollback: boolean; reasons: RollbackReason[] } {
  const reasons: RollbackReason[] = [];
  // Three comparisons are made each month; the level is shared among them.
  const level = spec.pValue / ROLLBACK_REASONS.length;

  if (learned.decided >= spec.minDecidedPerArm && holdout.decided >= spec.minDecidedPerArm) {
    const a = learned.accepted / learned.decided;
    const b = holdout.accepted / holdout.decided;
    if (
      a < b * (1 - spec.maxDropRel) &&
      pLower(learned.accepted, learned.decided, holdout.accepted, holdout.decided) < level
    )
      reasons.push('ACCEPT_RATE_WORSE');

    // Centres letting the learned arm's suggestions lapse is a verdict too.
    const shownA = learned.decided + learned.lapsed;
    const shownB = holdout.decided + holdout.lapsed;
    // ... and not by chance: the same test as for the accept rate.
    if (
      learned.decided / shownA < holdout.decided / shownB - spec.maxDecisionRateDrop &&
      pLower(learned.decided, shownA, holdout.decided, shownB) < level
    )
      reasons.push('CENTRES_IGNORING_IT');
  }

  if (learned.matured >= spec.minMaturedPerArm && holdout.matured >= spec.minMaturedPerArm) {
    const ma = learned.rewardSum / learned.matured;
    const mb = holdout.rewardSum / holdout.matured;
    const va = Math.max(0, learned.rewardSumSq / learned.matured - ma * ma);
    const vb = Math.max(0, holdout.rewardSumSq / holdout.matured - mb * mb);
    const se = Math.sqrt(va / learned.matured + vb / holdout.matured);
    const p = se > 0 ? normalCdf((ma - mb) / se) : ma < mb ? 0 : 1;
    if (ma < mb * (1 - spec.maxDropRel) && p < level) reasons.push('REWARD_WORSE');
  }

  return { rollback: reasons.length > 0, reasons };
}
