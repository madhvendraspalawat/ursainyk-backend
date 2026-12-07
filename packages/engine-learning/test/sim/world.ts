// A simulated world for testing the learner and the gate end to end. All of
// it is seeded; a scenario is the same computation every run.
import { createHash } from 'node:crypto';
import {
  drawSlate,
  FEATURE_KEYS,
  rngFromSeed,
  RULES_V1,
  type FeatureVector,
  type Rng,
} from '@ursainyk/engine-matching';
import {
  alphaForLook,
  always,
  artefactScorer,
  buildArtefact,
  evaluatePolicy,
  fitResidualLogit,
  GATE_V1,
  promotionGate,
  rulesScorer,
  sigmoid,
  topK,
  type FitRow,
  type GateSpec,
  type LinearArtefact,
  type LoggedItem,
  type LoggedSlate,
  type Scorer,
} from '../../src';

export const seedOf = (label: string) =>
  createHash('sha256').update(label).digest('hex').slice(0, 32);

export interface World {
  /** 0: rules are already the best order. 1: rules miss real signal. */
  signal: number;
  /**
   * Harsher, closer to a real deployment. All default to off.
   *  - flat: nothing about a candidate changes the outcome at all, so every
   *    ranker is exactly as good as every other. The boundary of "no
   *    better than rules".
   *  - contention: a requirement has one seat. Of the candidates accepted
   *    for it only the first joins, so the showings in a slate are not
   *    independent, which the estimate assumes they are.
   *  - hidden: how strongly the outcome depends on something about the
   *    candidate that the learner cannot see.
   *  - shock: how much a territory's whole week moves together.
   */
  flat?: boolean;
  contention?: boolean;
  hidden?: number;
  shock?: number;
  slatesPerMonth: number;
  territories: number;
  /** Candidates eligible per requirement. */
  pool: number;
  k: number;
  eps: number;
}

const bern = (rng: Rng, p: number) => (rng.next() < p ? 1 : 0);

function candidate(rng: Rng): FeatureVector {
  const sameCity = bern(rng, 0.5);
  const flexible = bern(rng, 0.4);
  return {
    profileScore: 0.2 + 0.8 * rng.next(),
    profileScoreMissing: 0,
    totalExperience: rng.next(),
    relevantExperience: rng.next(),
    hasQualification: bern(rng, 0.7),
    hasEducation: bern(rng, 0.8),
    languageCount: (1 + Math.floor(rng.next() * 4)) / 4,
    locationFlexible: flexible,
    waitingTime: rng.next(),
    priorDismissals: bern(rng, 0.2) * 0.2,
    sameCity,
    flexibleElsewhere: sameCity ? 0 : flexible,
    experienceSurplus: rng.next(),
    relevantMeetsMinimum: bern(rng, 0.7),
  };
}

/**
 * The truth the learner does not know. With signal, a candidate with much
 * relevant experience and several languages is accepted more and stays
 * longer than the rules' score says: the rules do not look at either.
 */
function truth(world: World, f: FeatureVector, unseen: number, week: number) {
  const rule = RULES_V1.score(f);
  if (world.flat) {
    const accept = sigmoid(-0.4 + week);
    return { accept, join: 0.75, stay: 0.6, expected: accept * 0.75 * 3 * 0.6 };
  }
  const extra =
    world.signal * (1.6 * f.relevantExperience + 1.2 * f.languageCount - 1.55) + unseen + week;
  const accept = sigmoid(-1.2 + 2.5 * rule + extra);
  const join = 0.75;
  const stay = sigmoid(0.2 + 1.5 * rule + extra);
  return { accept, join, stay, expected: accept * join * 3 * stay };
}

interface SimItem extends LoggedItem {
  /** Expected months worked if shown: known only to the simulator. */
  expected: number;
}
export interface SimSlate extends LoggedSlate {
  month: number;
  items: SimItem[];
}

export function generateMonth(world: World, month: number, rng: Rng): SimSlate[] {
  const slates: SimSlate[] = [];
  // One draw per territory and week: everything shown there moves with it.
  const weekly = new Map<string, number>();
  const shockOf = (cluster: string) => {
    if (!world.shock) return 0;
    if (!weekly.has(cluster)) weekly.set(cluster, world.shock * (rng.next() - 0.5) * 2);
    return weekly.get(cluster)!;
  };
  for (let s = 0; s < world.slatesPerMonth; s++) {
    const territory = s % world.territories;
    const cluster = `t${territory}:w${month * 4 + (s % 4)}`;
    const week = shockOf(cluster);
    const pool = Array.from({ length: world.pool }, () => candidate(rng));
    // What the learner cannot see about each candidate.
    const unseen = new Map(pool.map((f) => [f, (world.hidden ?? 0) * (rng.next() - 0.5) * 2]));
    let seatTaken = false;
    const ranked = pool
      .map((f, i) => ({ item: { f, i }, score: RULES_V1.score(f) }))
      .sort((a, b) => b.score - a.score || a.item.i - b.item.i);
    const drawn = drawSlate(ranked, world.k, world.eps, rngFromSeed(seedOf(`${month}:${s}:${rng.next()}`)));
    const items: SimItem[] = drawn.map((d) => {
      const t = truth(world, d.item.f, unseen.get(d.item.f) ?? 0, week);
      let reward: number | null = null;
      let accepted = false;
      let joined = false;
      if (d.shown) {
        accepted = rng.next() < t.accept;
        joined = accepted && rng.next() < t.join && !(world.contention && seatTaken);
        if (joined) seatTaken = true;
        reward = 0;
        if (joined) for (let m = 0; m < 3; m++) reward += bern(rng, t.stay);
      }
      return {
        features: FEATURE_KEYS.map((k) => d.item.f[k]),
        ruleScore: d.score,
        baseRank: d.baseRank,
        propensity: d.propensity,
        shown: d.shown,
        reward,
        accepted,
        joined,
        expected: t.expected,
      };
    });
    slates.push({
      month,
      cluster,
      territoryId: `t${territory}`,
      k: world.k,
      items,
    });
  }
  return slates;
}

/** What a scorer's choices are really worth: mean expected months per candidate shown. */
export function trueValue(slates: readonly SimSlate[], scorer: Scorer): number {
  let total = 0;
  let n = 0;
  for (const slate of slates)
    for (const index of topK(slate, scorer)) {
      total += slate.items[index].expected;
      n++;
    }
  return n > 0 ? total / n : 0;
}

/** As in production: a showing is judged once its label is final (about 8 months). */
export const MATURITY_MONTHS = 8;
/** The window judged on at the first look; it grows by a month with each look, up to a year. */
export const EVAL_MONTHS = 3;
export const EVAL_MONTHS_MAX = 12;
export const L2 = 5;

export function train(slates: readonly SimSlate[], l2 = L2): LinearArtefact {
  const rows: FitRow[] = [];
  for (const slate of slates)
    for (const item of slate.items)
      if (item.shown && item.reward !== null)
        rows.push({ x: item.features, offset: item.ruleScore, y: item.reward / 3 });
  return buildArtefact(fitResidualLogit(rows, { l2 }), l2, rows.length);
}

export interface Replication {
  /** The look at which the gate passed, or null if it never did. */
  promotedAtLook: number | null;
  /** True value of the promoted model less that of rules; null if none promoted. */
  trueUplift: number | null;
  reasonsAtLastLook: string[];
}

/**
 * Run a deployment month by month, the way the real job will: at each look
 * a model is fitted on everything older than the evaluation window, judged
 * on the window (which has had time to mature), and put to the gate at that
 * look's level. Stops at the first pass.
 */
export function replicate(
  world: World,
  label: string,
  looks: number,
  spec: GateSpec = GATE_V1,
  l2 = L2,
): Replication {
  const rng = rngFromSeed(seedOf(`world:${label}`));
  const firstLook = MATURITY_MONTHS + EVAL_MONTHS + 3; // three months to train on
  const months: SimSlate[][] = [];
  const fresh = generateMonth({ ...world, slatesPerMonth: 1500 }, -1, rngFromSeed(seedOf(`fresh:${label}`)));
  let reasons: string[] = [];
  for (let look = 1; look <= looks; look++) {
    const t = firstLook + look - 1;
    while (months.length < t) months.push(generateMonth(world, months.length, rng));
    const evalMonths = Math.min(EVAL_MONTHS_MAX, EVAL_MONTHS + look - 1);
    const evalFrom = t - MATURITY_MONTHS - evalMonths;
    const model = train(months.slice(0, evalFrom).flat(), l2);
    const window = months.slice(evalFrom, evalFrom + evalMonths).flat();
    const scorer = artefactScorer(model, 1);
    const served = always(scorer);
    const verdict = promotionGate(
      evaluatePolicy(window, served, {
        alpha: alphaForLook(look, spec.alphaTotal),
        seed: seedOf(`boot:${label}:${look}`),
        l2: L2,
      }),
      spec,
    );
    reasons = verdict.reasons;
    if (verdict.passed)
      return {
        promotedAtLook: look,
        trueUplift: trueValue(fresh, scorer) - trueValue(fresh, rulesScorer),
        reasonsAtLastLook: [],
      };
  }
  return { promotedAtLook: null, trueUplift: null, reasonsAtLastLook: reasons };
}
