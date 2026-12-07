import { rngFromSeed } from '@ursainyk/engine-matching';
import { fitResidualLogit, type FitRow } from './fit';
import { dot, normalQuantile, sigmoid } from './linalg';
import type { LinearArtefact } from './artefact';

// Judging a ranker on slates it did not draw (ADR-0021).
//
// A logged slate holds its whole retrieval set R, and for every candidate
// the probability p it had of being shown. A target ranker that only
// reorders R would have shown its own top K of R. For a shown candidate i
// that the target would also have shown, r_i / p_i is an unbiased share of
// the target's reward, because i was shown with probability p_i whatever its
// reward. Summing over slates and dividing by the summed weights 1/p_i gives
// the self-normalised estimate used here: the mean reward per candidate the
// target would show.
//
// Assumptions, stated because the numbers depend on them:
//  - a candidate's reward does not depend on who else was shown with them
//    (not quite true when one seat is contested: see the allocation note in
//    ADR-0021);
//  - a showing with no observed reward (censored) is left out of numerator
//    and denominator alike;
//  - the log holds only showings old enough to have matured, so nothing is
//    missing merely for being recent.

export interface LoggedItem {
  /** Features as seen when the slate was drawn, in FEATURE_KEYS order. */
  features: readonly number[];
  ruleScore: number;
  /** 1-based place in the logged retrieval set. Breaks ties. */
  baseRank: number;
  propensity: number;
  shown: boolean;
  /** Months worked, 0 to 3. Null when not shown, or shown and censored. */
  reward: number | null;
  /** For shown items: was it accepted, and did the person join. */
  accepted?: boolean;
  joined?: boolean;
  /**
   * An opaque key for the person (their pseudonym), used only to count how
   * many different people a ranker would reach.
   */
  subject?: string;
}

export interface LoggedSlate {
  /** Resampled together in the bootstrap: territory and week. */
  cluster: string;
  territoryId: string;
  /** Slots the slate had. */
  k: number;
  items: readonly LoggedItem[];
}

/** Scores an item of a logged slate; higher is shown first. */
export type Scorer = (item: LoggedItem) => number;

/**
 * The scorer a slate would have been drawn with. A promoted territory
 * serves the rules plus a SHARE of the learned correction, and the share
 * differs by territory: the ranker to judge is that one, slate by slate,
 * not the full correction nobody would be served.
 */
export type SlateScorer = (slate: LoggedSlate) => Scorer;
/** The same scorer for every slate. */
export const always = (scorer: Scorer): SlateScorer => () => scorer;

export const rulesScorer: Scorer = (item) => item.ruleScore;

export function artefactScorer(artefact: LinearArtefact, alpha: number): Scorer {
  return (item) => item.ruleScore + alpha * dot(artefact.weights, item.features);
}

/** A bootstrap quantile is read only with at least this many draws below it. */
const MIN_TAIL_DRAWS = 20;

function std(xs: readonly number[]): number {
  if (xs.length < 2) return Number.POSITIVE_INFINITY;
  const m = xs.reduce((a, x) => a + x, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) * (x - m), 0) / (xs.length - 1));
}

/** Bootstrap rounds for each territory's own bound. */
const TERRITORY_ROUNDS = 300;

/** Indexes of the K items the scorer would show. */
export function topK(slate: LoggedSlate, scorer: Scorer): Set<number> {
  const order = slate.items
    .map((item, index) => ({ index, score: scorer(item), baseRank: item.baseRank }))
    .sort((a, b) => b.score - a.score || a.baseRank - b.baseRank);
  return new Set(order.slice(0, Math.min(slate.k, order.length)).map((o) => o.index));
}

interface Sums {
  /** Σ 1/p over observed shown items the target would show. */
  w: number;
  /** Σ r/p. */
  wr: number;
  /** Σ 1/p². */
  w2: number;
  /** Σ accepted/p. */
  wa: number;
  observed: number;
}
const zero = (): Sums => ({ w: 0, wr: 0, w2: 0, wa: 0, observed: 0 });
function add(into: Sums, from: Sums): void {
  into.w += from.w;
  into.wr += from.wr;
  into.w2 += from.w2;
  into.wa += from.wa;
  into.observed += from.observed;
}

function slateSums(slate: LoggedSlate, selected: Set<number>): Sums {
  const s = zero();
  slate.items.forEach((item, index) => {
    if (!selected.has(index) || !item.shown || item.reward === null) return;
    const inv = 1 / item.propensity;
    s.w += inv;
    s.wr += item.reward * inv;
    s.w2 += inv * inv;
    s.wa += (item.accepted ? 1 : 0) * inv;
    s.observed++;
  });
  return s;
}

const mean = (s: Sums) => (s.w > 0 ? s.wr / s.w : 0);
const acceptRate = (s: Sums) => (s.w > 0 ? s.wa / s.w : 0);
/** Effective sample size of the weights. */
const ess = (s: Sums) => (s.w2 > 0 ? (s.w * s.w) / s.w2 : 0);

export interface PolicyValue {
  /** Mean months worked per candidate shown. */
  value: number;
  acceptRate: number;
  ess: number;
  /** Observed showings that bear on this policy. */
  observed: number;
}

export interface Evaluation {
  slates: number;
  /** Shown items with an observed reward, and how many of them joined. */
  observed: number;
  joined: number;
  target: PolicyValue;
  rules: PolicyValue;
  /** target − rules, in months per candidate shown. */
  uplift: number;
  /** uplift / rules value; 0 when rules' value is 0. */
  upliftRel: number;
  /** Standard error of the uplift, by cluster bootstrap. */
  upliftSe: number;
  /**
   * One-sided lower bound on the uplift at `alpha`. The bootstrap's own
   * quantile while it has draws enough in the tail to give one; beyond
   * that, uplift − z × se. A late look is tested at a level so small that a
   * few thousand draws cannot resolve it, and reading the smallest draw
   * instead would quietly test at a much easier level.
   */
  upliftLowerBound: number;
  alpha: number;
  /** The same uplift by the doubly-robust estimate. */
  drUplift: number;
  /**
   * Showings on which the target and rules DISAGREE: the target would show
   * them and rules would not. This is the evidence the uplift rests on.
   */
  disagreement: { observed: number; joined: number };
  /**
   * Of the different people who appear in the window's retrieval sets, the
   * share each ranker would show at least once. A ranker that sends every
   * suggestion to the same few people can raise the average and still be
   * worse for the pool as a whole.
   */
  reach: { target: number; rules: number };
  perTerritory: {
    territoryId: string;
    observed: number;
    uplift: number;
    rulesValue: number;
    /**
     * Standard error of this territory's uplift, by bootstrap over its own
     * weeks. Infinite when it has too few weeks to give one.
     */
    upliftSe: number;
  }[];
}

export interface EvaluateOptions {
  /** One-sided level for the lower bound. */
  alpha: number;
  /** 32 hex characters: the bootstrap is replayable. */
  seed: string;
  bootstrap?: number;
  folds?: number;
  /** Ridge for the reward model used in the doubly-robust estimate. */
  l2?: number;
}

/**
 * Compare a target ranker with the rules on logged slates. The log must not
 * contain slates the target was fitted on.
 */
export function evaluatePolicy(
  log: readonly LoggedSlate[],
  target: SlateScorer,
  opts: EvaluateOptions,
): Evaluation {
  const targetSets = log.map((s) => topK(s, target(s)));
  const rulesSets = log.map((s) => topK(s, rulesScorer));

  const total = { target: zero(), rules: zero() };
  const clusters = new Map<string, { target: Sums; rules: Sums }>();
  const clusterTerritory = new Map<string, string>();
  const territories = new Map<string, { target: Sums; rules: Sums }>();
  const bucket = (map: Map<string, { target: Sums; rules: Sums }>, key: string) => {
    let b = map.get(key);
    if (!b) map.set(key, (b = { target: zero(), rules: zero() }));
    return b;
  };

  let observed = 0;
  let joined = 0;
  const disagreement = { observed: 0, joined: 0 };
  const people = new Set<string>();
  const reached = { target: new Set<string>(), rules: new Set<string>() };
  log.forEach((slate, i) => {
    const t = slateSums(slate, targetSets[i]);
    const r = slateSums(slate, rulesSets[i]);
    add(total.target, t);
    add(total.rules, r);
    const c = bucket(clusters, slate.cluster);
    clusterTerritory.set(slate.cluster, slate.territoryId);
    add(c.target, t);
    add(c.rules, r);
    const terr = bucket(territories, slate.territoryId);
    add(terr.target, t);
    add(terr.rules, r);
    slate.items.forEach((item, index) => {
      if (item.subject !== undefined) {
        people.add(item.subject);
        if (targetSets[i].has(index)) reached.target.add(item.subject);
        if (rulesSets[i].has(index)) reached.rules.add(item.subject);
      }
      if (!item.shown || item.reward === null) return;
      observed++;
      if (item.joined) joined++;
      if (targetSets[i].has(index) && !rulesSets[i].has(index)) {
        disagreement.observed++;
        if (item.joined) disagreement.joined++;
      }
    });
  });

  const uplift = mean(total.target) - mean(total.rules);

  // Cluster bootstrap: whole territory-weeks are resampled, because
  // showings in one territory and week share centres, candidates and
  // requirements and are not independent draws.
  const keys = [...clusters.keys()].sort();
  const rounds = opts.bootstrap ?? 2000;
  const rng = rngFromSeed(opts.seed);
  const draws: number[] = [];
  for (let b = 0; b < rounds && keys.length > 0; b++) {
    const t = zero();
    const r = zero();
    for (let j = 0; j < keys.length; j++) {
      const c = clusters.get(keys[Math.floor(rng.next() * keys.length)])!;
      add(t, c.target);
      add(r, c.rules);
    }
    draws.push(mean(t) - mean(r));
  }
  draws.sort((a, b) => a - b);
  const upliftSe = std(draws);
  const upliftLowerBound =
    draws.length === 0
      ? Number.NEGATIVE_INFINITY
      : opts.alpha * draws.length >= MIN_TAIL_DRAWS
        ? draws[Math.floor(opts.alpha * draws.length)]
        : uplift - normalQuantile(1 - opts.alpha) * upliftSe;

  return {
    slates: log.length,
    observed,
    joined,
    target: { value: mean(total.target), acceptRate: acceptRate(total.target), ess: ess(total.target), observed: total.target.observed },
    rules: { value: mean(total.rules), acceptRate: acceptRate(total.rules), ess: ess(total.rules), observed: total.rules.observed },
    uplift,
    upliftRel: mean(total.rules) > 0 ? uplift / mean(total.rules) : 0,
    upliftSe,
    upliftLowerBound,
    alpha: opts.alpha,
    drUplift: doublyRobustUplift(log, targetSets, rulesSets, opts.folds ?? 5, opts.l2 ?? 1),
    disagreement,
    reach: {
      target: people.size > 0 ? reached.target.size / people.size : 0,
      rules: people.size > 0 ? reached.rules.size / people.size : 0,
    },
    perTerritory: [...territories.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([territoryId, s]) => {
        const own = keys.filter((k) => clusterTerritory.get(k) === territoryId);
        const local: number[] = [];
        for (let b = 0; b < TERRITORY_ROUNDS && own.length > 0; b++) {
          const t = zero();
          const r = zero();
          for (let j = 0; j < own.length; j++) {
            const c = clusters.get(own[Math.floor(rng.next() * own.length)])!;
            add(t, c.target);
            add(r, c.rules);
          }
          local.push(mean(t) - mean(r));
        }
        return {
          territoryId,
          observed: s.rules.observed,
          uplift: mean(s.target) - mean(s.rules),
          rulesValue: mean(s.rules),
          upliftSe: own.length >= 2 ? std(local) : Number.POSITIVE_INFINITY,
        };
      }),
  };
}

/**
 * The doubly-robust estimate of the uplift. A reward model predicts every
 * item's reward; the inverse-propensity term corrects it where a reward was
 * observed. The model for a slate is fitted on OTHER slates (cross-fitting),
 * so it cannot simply remember the rewards it is asked to predict.
 */
function doublyRobustUplift(
  log: readonly LoggedSlate[],
  targetSets: Set<number>[],
  rulesSets: Set<number>[],
  folds: number,
  l2: number,
): number {
  if (log.length === 0) return 0;
  const f = Math.max(2, Math.min(folds, log.length));
  const rowsOf = (slate: LoggedSlate): FitRow[] =>
    slate.items
      .filter((i) => i.shown && i.reward !== null)
      .map((i) => ({ x: i.features, offset: i.ruleScore, y: i.reward! / 3 }));

  let tNum = 0;
  let tDen = 0;
  let rNum = 0;
  let rDen = 0;
  for (let fold = 0; fold < f; fold++) {
    const train: FitRow[] = [];
    log.forEach((slate, i) => {
      if (i % f !== fold) train.push(...rowsOf(slate));
    });
    const model = fitResidualLogit(train, { l2 });
    const predict = (item: LoggedItem) =>
      3 * sigmoid(item.ruleScore + model.intercept + dot(model.weights, item.features));
    log.forEach((slate, i) => {
      if (i % f !== fold) return;
      slate.items.forEach((item, index) => {
        // A showing with no observed reward is left out altogether, as it is
        // in the other estimate: counting it with no correction would treat
        // it as never shown and pull the figure toward the model's guess.
        if (item.shown && item.reward === null) return;
        const q = predict(item);
        const correction = item.shown ? (item.reward! - q) / item.propensity : 0;
        if (targetSets[i].has(index)) {
          tNum += q + correction;
          tDen++;
        }
        if (rulesSets[i].has(index)) {
          rNum += q + correction;
          rDen++;
        }
      });
    });
  }
  return (tDen > 0 ? tNum / tDen : 0) - (rDen > 0 ? rNum / rDen : 0);
}
