import type { Evaluation } from './evaluate';
import { normalQuantile } from './linalg';

// When a learned ranker may replace rules (ADR-0021). Every number here is a
// starting value, calibrated in the simulator in test/. Loosening one is a
// reviewed change: the simulator's "no signal" scenario must still pass.

export interface GateSpec {
  version: string;
  /** Shown items with a settled reward in the evaluation window. */
  minObserved: number;
  /** Of them, people who joined. */
  minJoined: number;
  /** Showings where the model and rules disagree, and joins among them. */
  minDisagreementObserved: number;
  minDisagreementJoined: number;
  /** Smallest uplift worth switching for, relative to rules. */
  minUpliftRel: number;
  /** Chance, over ALL looks together, of promoting a ranker no better than rules. */
  alphaTotal: number;
  /** Accept rate may not fall by more than this, relative to rules. */
  maxAcceptDropRel: number;
  /**
   * The share of people reached (shown at least once) may not fall by more
   * than this many points below the rules'.
   */
  maxReachDrop: number;
  /** No territory with at least this many observed showings ... */
  territoryMinObserved: number;
  /**
   * ... may do worse than rules by more than this, relative, AND clearly so:
   * its uplift plus z standard errors still below zero, with z set so that
   * across ALL the territories checked the chance of flagging one that is
   * not really worse is territoryAlpha. A territory has few showings; its
   * estimate alone swings widely, and checking thirty of them one by one at
   * an ordinary level would veto a good model one look in four.
   */
  territoryMaxDropRel: number;
  territoryAlpha: number;
}

export const GATE_V1: GateSpec = {
  version: 'gate-v1',
  minObserved: 400,
  minJoined: 60,
  minDisagreementObserved: 50,
  minDisagreementJoined: 10,
  minUpliftRel: 0.05,
  alphaTotal: 0.1,
  maxAcceptDropRel: 0.1,
  maxReachDrop: 0.1,
  territoryMinObserved: 100,
  territoryMaxDropRel: 0.1,
  territoryAlpha: 0.01,
};

/**
 * The level to test at on the k-th look (1, 2, 3, ...). A ranker is looked
 * at again and again; testing each time at the full level would promote a
 * useless one sooner or later by chance. The k-th look gets the share
 * 6 / (π² k²) of the total: the shares add up to 1 over any number of
 * looks, so the chance of ever promoting a ranker no better than rules
 * stays below alphaTotal, and later looks are still worth making.
 */
export function alphaForLook(look: number, alphaTotal: number): number {
  if (!Number.isInteger(look) || look < 1) throw new Error('look must be 1 or more');
  return (alphaTotal * 6) / (Math.PI * Math.PI * look * look);
}

export const GATE_REASONS = [
  'TOO_FEW_OBSERVED',
  'TOO_FEW_JOINED',
  'TOO_LITTLE_DISAGREEMENT',
  'UPLIFT_TOO_SMALL',
  'UPLIFT_NOT_CERTAIN',
  'ESTIMATES_DISAGREE',
  'ACCEPT_RATE_DROPS',
  'FEWER_PEOPLE_REACHED',
  'A_TERRITORY_DOES_WORSE',
] as const;
export type GateReason = (typeof GATE_REASONS)[number];

export interface GateVerdict {
  passed: boolean;
  /** Why not. Empty when passed. */
  reasons: GateReason[];
  gateVersion: string;
}

/**
 * @param e an evaluation made at alphaForLook(look, spec.alphaTotal), on a
 *          window the model was not fitted on
 */
export function promotionGate(e: Evaluation, spec: GateSpec = GATE_V1): GateVerdict {
  const reasons: GateReason[] = [];
  if (e.observed < spec.minObserved) reasons.push('TOO_FEW_OBSERVED');
  if (e.joined < spec.minJoined) reasons.push('TOO_FEW_JOINED');
  if (
    e.disagreement.observed < spec.minDisagreementObserved ||
    e.disagreement.joined < spec.minDisagreementJoined
  )
    reasons.push('TOO_LITTLE_DISAGREEMENT');
  if (!(e.upliftRel >= spec.minUpliftRel)) reasons.push('UPLIFT_TOO_SMALL');
  if (!(e.upliftLowerBound > 0)) reasons.push('UPLIFT_NOT_CERTAIN');
  if (!(e.drUplift > 0)) reasons.push('ESTIMATES_DISAGREE');
  if (e.target.acceptRate < e.rules.acceptRate * (1 - spec.maxAcceptDropRel))
    reasons.push('ACCEPT_RATE_DROPS');
  if (e.reach.target < e.reach.rules - spec.maxReachDrop) reasons.push('FEWER_PEOPLE_REACHED');
  const judged = e.perTerritory.filter((t) => t.observed >= spec.territoryMinObserved);
  if (judged.length > 0) {
    // One level shared among the territories judged (Bonferroni).
    const z = normalQuantile(1 - spec.territoryAlpha / judged.length);
    if (
      judged.some(
        (t) =>
          t.uplift < -spec.territoryMaxDropRel * t.rulesValue &&
          t.uplift + z * t.upliftSe < 0,
      )
    )
      reasons.push('A_TERRITORY_DOES_WORSE');
  }
  return { passed: reasons.length === 0, reasons, gateVersion: spec.version };
}
