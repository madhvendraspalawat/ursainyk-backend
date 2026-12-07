// Pinned tests: the artefact, off-policy evaluation, the gate and the
// rollback rule. A failing test here changes when a learned ranker is
// allowed to rank real people (ADR-0021).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractFeatures, FEATURE_KEYS, RULES_V1 } from '@ursainyk/engine-matching';
import {
  alphaFor,
  alphaForLook,
  always,
  ArtefactError,
  artefactScorer,
  buildArtefact,
  evaluatePolicy,
  GATE_REASONS,
  GATE_V1,
  learnedRanker,
  normalQuantile,
  promotionGate,
  rollbackDecision,
  ROLLBACK_V1,
  rulesScorer,
  topK,
  validateArtefact,
  type ArmStats,
  type Evaluation,
  type LoggedItem,
  type LoggedSlate,
} from '../src';
import { seedOf } from './sim/world';

const near = (a: number, b: number, tol = 1e-12) =>
  assert.ok(Math.abs(a - b) < tol, `${a} ≠ ${b}`);
const zeros = () => FEATURE_KEYS.map(() => 0);
const artefact = (weights = zeros()) =>
  buildArtefact({ intercept: 0, weights, iterations: 1, converged: true }, 5, 100);

// ── Artefact ────────────────────────────────────────────────────────────────

test('a model with no correction ranks exactly as the rules do', () => {
  const f = extractFeatures(
    { id: 'c', territoryId: 't', approved: true, score: 540, totalExpMonths: 60, relevantExpMonths: 36, hasQualification: true, hasEducation: true, languages: ['kn'], city: 'X', locationFlexible: false, approvedAt: null, currentlyPlaced: false, openSuggestions: 0, priorDismissals: 0 },
    { id: 'r', territoryId: 't', open: true, roleCategory: null, requiredLanguages: [], minExperienceMonths: null, city: 'X' },
    new Date('2026-12-07T00:00:00Z'),
  );
  assert.equal(learnedRanker(artefact(), 1).score(f), RULES_V1.score(f));
  // And with alpha 0 any model is the rules.
  const w = zeros();
  w[FEATURE_KEYS.indexOf('relevantExperience')] = 3;
  assert.equal(learnedRanker(artefact(w), 0).score(f), RULES_V1.score(f));
  assert.ok(learnedRanker(artefact(w), 1).score(f) > RULES_V1.score(f));
  assert.throws(() => learnedRanker(artefact(), 1.5));
});

test('an artefact is checked before it may rank anyone', () => {
  const good = artefact();
  assert.deepEqual(validateArtefact(JSON.parse(JSON.stringify(good))), good);
  const bad: [string, unknown][] = [
    ['not an object', null],
    ['unknown kind', { ...good, kind: 'deep-net' }],
    ['other rules', { ...good, rulesVersion: 'rules-v0' }],
    ['other feature schema', { ...good, featureSchemaVersion: 99 }],
    ['other feature order', { ...good, featureKeys: [...good.featureKeys].reverse() }],
    ['a weight missing', { ...good, weights: good.weights.slice(1) }],
    ['a weight not finite', { ...good, weights: good.weights.map((w, i) => (i === 0 ? Number.NaN : w)) }],
    ['a weight that is text', { ...good, weights: good.weights.map((w, i) => (i === 0 ? '1' : w)) }],
    ['no intercept', { ...good, intercept: null }],
  ];
  for (const [name, value] of bad) assert.throws(() => validateArtefact(value), ArtefactError, name);
});

test('a territory serves more of the correction as it has more settled outcomes', () => {
  assert.equal(alphaFor(0), 0);
  near(alphaFor(400), 0.5);
  near(alphaFor(1200), 0.75);
  assert.ok(alphaFor(1e9) < 1);
  assert.equal(alphaFor(-5), 0);
});

// ── Off-policy evaluation ───────────────────────────────────────────────────

const item = (over: Partial<LoggedItem>): LoggedItem => ({
  features: zeros(),
  ruleScore: 0,
  baseRank: 1,
  propensity: 1,
  shown: false,
  reward: null,
  ...over,
});
const slate = (items: LoggedItem[], k = 2, cluster = 'a', territoryId = 't'): LoggedSlate => ({
  cluster,
  territoryId,
  k,
  items,
});
const EVAL = { alpha: 0.05, seed: seedOf('eval') };

test('top K: highest score first, ties to the earlier logged rank, never more than there are', () => {
  const s = slate([
    item({ ruleScore: 0.5, baseRank: 1 }),
    item({ ruleScore: 0.9, baseRank: 2 }),
    item({ ruleScore: 0.5, baseRank: 3 }),
  ]);
  assert.deepEqual([...topK(s, rulesScorer)].sort(), [0, 1]);
  assert.deepEqual([...topK({ ...s, k: 9 }, rulesScorer)].sort(), [0, 1, 2]);
});

test('hand-computed: the estimate weights each shown reward by one over its propensity', () => {
  // K = 2. Rules would show A and B. The target (prefers feature 0) would
  // show A and C.
  const f = (v: number) => zeros().map((_, i) => (i === 0 ? v : 0));
  const log = [
    slate([
      item({ ruleScore: 0.9, baseRank: 1, propensity: 0.9, shown: true, reward: 3, accepted: true, joined: true }), // A
      item({ ruleScore: 0.8, baseRank: 2, propensity: 0.9, shown: false }), // B, replaced
      item({ ruleScore: 0.1, baseRank: 3, propensity: 0.05, shown: true, reward: 2, accepted: true, joined: true, features: f(1) }), // C, explored
      item({ ruleScore: 0.0, baseRank: 4, propensity: 0.05, shown: false }),
    ]),
    slate([
      item({ ruleScore: 0.9, baseRank: 1, propensity: 0.9, shown: true, reward: 0, accepted: false }),
      item({ ruleScore: 0.8, baseRank: 2, propensity: 0.9, shown: true, reward: 1, accepted: true, joined: true }),
      item({ ruleScore: 0.1, baseRank: 3, propensity: 0.05, shown: false, features: f(1) }),
      item({ ruleScore: 0.0, baseRank: 4, propensity: 0.05, shown: false }),
    ], 2, 'b'),
  ];
  const w = zeros();
  w[0] = 5;
  const e = evaluatePolicy(log, always(artefactScorer(artefact(w), 1)), EVAL);

  // Rules: shown and selected are A (3, 1/0.9), then both of slate two
  // (0 and 1, each 1/0.9). Mean = (3 + 0 + 1) / 3.
  near(e.rules.value, 4 / 3);
  assert.equal(e.rules.observed, 3);
  // Target: A (3 at 1/0.9), C (2 at 1/0.05), slate-two first (0 at 1/0.9).
  const wA = 1 / 0.9;
  const wC = 1 / 0.05;
  near(e.target.value, (3 * wA + 2 * wC + 0 * wA) / (wA + wC + wA));
  near(e.uplift, e.target.value - e.rules.value);
  near(e.target.ess, (wA + wC + wA) ** 2 / (wA * wA + wC * wC + wA * wA));
  assert.deepEqual(e.disagreement, { observed: 1, joined: 1 }); // C
  assert.equal(e.observed, 4);
  assert.equal(e.joined, 3);
  near(e.rules.acceptRate, 2 / 3);
});

test('the rules judged against themselves: no uplift, no disagreement', () => {
  const log = [
    slate([
      item({ ruleScore: 0.9, baseRank: 1, propensity: 0.9, shown: true, reward: 2 }),
      item({ ruleScore: 0.1, baseRank: 2, propensity: 0.1, shown: true, reward: 3 }),
      item({ ruleScore: 0.0, baseRank: 3, propensity: 0.1, shown: false }),
    ]),
  ];
  const e = evaluatePolicy(log, always(rulesScorer), EVAL);
  assert.equal(e.uplift, 0);
  assert.equal(e.upliftLowerBound, 0);
  assert.equal(e.drUplift, 0);
  assert.deepEqual(e.disagreement, { observed: 0, joined: 0 });
});

test('a censored showing counts for nothing, either way', () => {
  const base = [
    item({ ruleScore: 0.9, baseRank: 1, propensity: 1, shown: true, reward: 2 }),
    item({ ruleScore: 0.8, baseRank: 2, propensity: 1, shown: true, reward: null }), // censored
  ];
  const e = evaluatePolicy([slate(base)], always(rulesScorer), EVAL);
  assert.equal(e.observed, 1);
  near(e.rules.value, 2);
});

test('at a level too small for the bootstrap to resolve, the bound is uplift − z × se, not the smallest draw', () => {
  const log = Array.from({ length: 60 }, (_, i) =>
    slate(
      [
        item({ ruleScore: 0.9, baseRank: 1, propensity: 0.9, shown: true, reward: i % 4 }),
        item({ ruleScore: 0.2, baseRank: 2, propensity: 0.1, shown: i % 3 === 0, reward: i % 3 === 0 ? 3 : null, features: zeros().map((_, j) => (j === 0 ? 1 : 0)) }),
      ],
      1,
      `c${i % 12}`,
    ),
  );
  const w = zeros();
  w[0] = 5;
  const scorer = always(artefactScorer(artefact(w), 1));
  // Look 12: 0.1 × 6 / (π² × 144) ≈ 0.00042. 2000 draws have none to spare there.
  const tiny = alphaForLook(12, 0.1);
  const e = evaluatePolicy(log, scorer, { alpha: tiny, seed: seedOf('tiny') });
  near(e.upliftLowerBound, e.uplift - normalQuantile(1 - tiny) * e.upliftSe, 1e-12);
  // A stricter level gives a lower bound, all the way down.
  const stricter = evaluatePolicy(log, scorer, { alpha: tiny / 100, seed: seedOf('tiny') });
  assert.ok(stricter.upliftLowerBound < e.upliftLowerBound);
  // At an ordinary level the bootstrap's own quantile is used.
  const usual = evaluatePolicy(log, scorer, { alpha: 0.05, seed: seedOf('tiny') });
  assert.ok(usual.upliftLowerBound > e.upliftLowerBound);
});

test('normal quantile at known points', () => {
  near(normalQuantile(0.5), 0, 1e-9);
  near(normalQuantile(0.975), 1.959964, 1e-6);
  near(normalQuantile(0.99), 2.326348, 1e-6);
  near(normalQuantile(0.0001), -3.719016, 1e-6);
  assert.throws(() => normalQuantile(0));
});

test('reach: the share of different people each ranker would show at least once', () => {
  // Four people over two slates of one slot. Rules show A then C. A target
  // that always prefers A (feature 0) shows A twice: half the reach.
  const f = (v: number) => zeros().map((_, i) => (i === 0 ? v : 0));
  const log = [
    slate([
      item({ subject: 'A', ruleScore: 0.9, baseRank: 1, features: f(1) }),
      item({ subject: 'B', ruleScore: 0.5, baseRank: 2 }),
    ], 1),
    slate([
      item({ subject: 'C', ruleScore: 0.9, baseRank: 1 }),
      item({ subject: 'A', ruleScore: 0.5, baseRank: 2, features: f(1) }),
      item({ subject: 'D', ruleScore: 0.1, baseRank: 3 }),
    ], 1),
  ];
  const w = zeros();
  w[0] = 5;
  const e = evaluatePolicy(log, always(artefactScorer(artefact(w), 1)), EVAL);
  near(e.reach.rules, 2 / 4);
  near(e.reach.target, 1 / 4);
});

test('the ranker judged is the one each slate would be served: its territory’s share of the correction', () => {
  const f = (v: number) => zeros().map((_, i) => (i === 0 ? v : 0));
  const one = (territoryId: string) =>
    slate(
      [
        item({ ruleScore: 0.9, baseRank: 1, propensity: 0.9, shown: true, reward: 1 }),
        item({ ruleScore: 0.5, baseRank: 2, propensity: 0.1, shown: true, reward: 3, features: f(1) }),
      ],
      1,
      territoryId,
      territoryId,
    );
  const w = zeros();
  w[0] = 1; // enough to overturn a 0.4 gap only at a share above 0.4
  const a = artefact(w);
  const share: Record<string, number> = { new: 0.1, old: 0.9 };
  const e = evaluatePolicy([one('new'), one('old')], (s) => artefactScorer(a, share[s.territoryId]), EVAL);
  // In the new territory the served ranker still agrees with rules; in the
  // old one it does not.
  assert.deepEqual(e.disagreement, { observed: 1, joined: 0 });
  const full = evaluatePolicy([one('new'), one('old')], always(artefactScorer(a, 1)), EVAL);
  assert.deepEqual(full.disagreement, { observed: 2, joined: 0 });
});

test('an empty log evaluates to nothing and cannot pass the gate', () => {
  const e = evaluatePolicy([], always(rulesScorer), EVAL);
  assert.equal(e.observed, 0);
  assert.equal(e.upliftLowerBound, Number.NEGATIVE_INFINITY);
  assert.equal(promotionGate(e).passed, false);
});

test('the bootstrap replays from its seed', () => {
  const log = Array.from({ length: 40 }, (_, i) =>
    slate(
      [
        item({ ruleScore: 0.9, baseRank: 1, propensity: 0.9, shown: true, reward: i % 4 }),
        item({ ruleScore: 0.2, baseRank: 2, propensity: 0.1, shown: i % 3 === 0, reward: i % 3 === 0 ? 3 : null, features: zeros().map((_, j) => (j === 0 ? 1 : 0)) }),
      ],
      1,
      `c${i % 8}`,
    ),
  );
  const w = zeros();
  w[0] = 5;
  const run = () => evaluatePolicy(log, always(artefactScorer(artefact(w), 1)), EVAL);
  assert.deepEqual(run(), run());
});

// ── The gate ────────────────────────────────────────────────────────────────

test('the gate constants', () => {
  assert.deepEqual(GATE_V1, {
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
  });
});

test('looking again costs: the levels of all looks together stay under the total', () => {
  near(alphaForLook(1, 0.1), 0.6 / (Math.PI * Math.PI));
  assert.ok(alphaForLook(2, 0.1) < alphaForLook(1, 0.1));
  let sum = 0;
  for (let k = 1; k <= 10_000; k++) sum += alphaForLook(k, 0.1);
  assert.ok(sum < 0.1 && sum > 0.0999);
  assert.throws(() => alphaForLook(0, 0.1));
});

const passing = (): Evaluation => ({
  slates: 600,
  observed: 1800,
  joined: 400,
  target: { value: 0.66, acceptRate: 0.31, ess: 900, observed: 1500 },
  rules: { value: 0.6, acceptRate: 0.3, ess: 1500, observed: 1700 },
  uplift: 0.06,
  upliftRel: 0.1,
  upliftSe: 0.02,
  upliftLowerBound: 0.01,
  alpha: 0.06,
  drUplift: 0.04,
  disagreement: { observed: 80, joined: 20 },
  reach: { target: 0.5, rules: 0.55 },
  perTerritory: [{ territoryId: 't', observed: 300, uplift: 0.05, rulesValue: 0.6, upliftSe: 0.05 }],
});

test('an evaluation that meets every condition passes', () => {
  assert.deepEqual(promotionGate(passing()), { passed: true, reasons: [], gateVersion: 'gate-v1' });
});

test('each condition, failed alone, is named', () => {
  const cases: [string, Partial<Evaluation>][] = [
    ['TOO_FEW_OBSERVED', { observed: 399 }],
    ['TOO_FEW_JOINED', { joined: 59 }],
    ['TOO_LITTLE_DISAGREEMENT', { disagreement: { observed: 49, joined: 20 } }],
    ['UPLIFT_TOO_SMALL', { upliftRel: 0.049 }],
    ['UPLIFT_NOT_CERTAIN', { upliftLowerBound: 0 }],
    ['ESTIMATES_DISAGREE', { drUplift: -0.001 }],
    ['ACCEPT_RATE_DROPS', { target: { ...passing().target, acceptRate: 0.26 } }],
    ['FEWER_PEOPLE_REACHED', { reach: { target: 0.44, rules: 0.55 } }],
    ['A_TERRITORY_DOES_WORSE', { perTerritory: [{ territoryId: 't', observed: 300, uplift: -0.1, rulesValue: 0.6, upliftSe: 0.03 }] }],
  ];
  assert.deepEqual(cases.map(([reason]) => reason), [...GATE_REASONS]);
  for (const [reason, over] of cases)
    assert.deepEqual(promotionGate({ ...passing(), ...over }).reasons, [reason]);
  assert.deepEqual(
    promotionGate({ ...passing(), disagreement: { observed: 80, joined: 9 } }).reasons,
    ['TOO_LITTLE_DISAGREEMENT'],
  );
});

test('a territory is held against the model only when it is clearly worse, and large enough to say so', () => {
  // One territory judged: z = 2.326 (1% one-sided). −0.1 + 2.326 × 0.03 < 0.
  const worse = { territoryId: 't', observed: 300, uplift: -0.1, rulesValue: 0.6, upliftSe: 0.03 };
  const with_ = (t: object) => promotionGate({ ...passing(), perTerritory: [{ ...worse, ...t }] }).passed;
  assert.equal(with_({}), false);
  assert.equal(with_({ observed: 99 }), true); // too few showings to judge
  assert.equal(with_({ upliftSe: 0.05 }), true); // could be chance: −0.1 + 2.326 × 0.05 > 0
  assert.equal(with_({ uplift: -0.05, upliftSe: 0.01 }), true); // within a tenth of rules
  assert.equal(with_({ upliftSe: Number.POSITIVE_INFINITY }), true); // too few weeks to say
});

test('thirty territories share one level: what flags one alone does not flag it among thirty', () => {
  // Alone, z = 2.326 and −0.1 + 2.326 × 0.04 < 0: flagged. Among thirty,
  // z = 3.40 and −0.1 + 3.40 × 0.04 > 0: not flagged. Checked one by one at
  // 1% each, thirty territories would veto a good model one look in four.
  const borderline = { territoryId: 't0', observed: 300, uplift: -0.1, rulesValue: 0.6, upliftSe: 0.04 };
  const others = Array.from({ length: 29 }, (_, i) => ({
    territoryId: `t${i + 1}`, observed: 300, uplift: 0.05, rulesValue: 0.6, upliftSe: 0.05,
  }));
  assert.equal(promotionGate({ ...passing(), perTerritory: [borderline] }).passed, false);
  assert.equal(promotionGate({ ...passing(), perTerritory: [borderline, ...others] }).passed, true);
  // One that is far worse is still caught among thirty.
  const far = { ...borderline, uplift: -0.3, upliftSe: 0.04 };
  assert.deepEqual(promotionGate({ ...passing(), perTerritory: [far, ...others] }).reasons, ['A_TERRITORY_DOES_WORSE']);
});

// ── Rollback ────────────────────────────────────────────────────────────────

const arm = (over: Partial<ArmStats>): ArmStats => ({
  decided: 200,
  accepted: 80,
  lapsed: 40,
  matured: 0,
  rewardSum: 0,
  rewardSumSq: 0,
  ...over,
});

test('rollback constants', () => {
  assert.deepEqual(ROLLBACK_V1, {
    version: 'rollback-v1',
    minDecidedPerArm: 100,
    minMaturedPerArm: 30,
    maxDropRel: 0.15,
    pValue: 0.05,
    maxDecisionRateDrop: 0.1,
  });
});

test('arms that do alike: no rollback', () => {
  assert.deepEqual(rollbackDecision(arm({}), arm({})), { rollback: false, reasons: [] });
  // A little worse is not enough.
  assert.equal(rollbackDecision(arm({ accepted: 74 }), arm({})).rollback, false);
  // Nor is a difference that would pass one test at 5% but not three
  // together: 63 of 200 against 80 of 200 is p ≈ 0.03.
  assert.equal(rollbackDecision(arm({ accepted: 63 }), arm({})).rollback, false);
});

test('a clearly lower accept rate rolls back', () => {
  assert.deepEqual(rollbackDecision(arm({ accepted: 50 }), arm({})).reasons, ['ACCEPT_RATE_WORSE']);
});

test('too few decisions in either arm: no verdict on accept rate', () => {
  assert.equal(rollbackDecision(arm({ decided: 99, accepted: 10, lapsed: 20 }), arm({})).rollback, false);
  assert.equal(rollbackDecision(arm({ accepted: 50 }), arm({ decided: 99, accepted: 40, lapsed: 20 })).rollback, false);
});

test('centres letting the learned arm lapse rolls back', () => {
  // Holdout: 200 of 240 decided (83%). Learned: 200 of 300 (67%).
  assert.deepEqual(rollbackDecision(arm({ lapsed: 100 }), arm({})).reasons, ['CENTRES_IGNORING_IT']);
  // A gap just over the threshold that could be chance is not enough:
  // 100 of 140 decided against 100 of 122 is p ≈ 0.023, above a third of 5%.
  const few = { decided: 100, accepted: 40 };
  assert.equal(rollbackDecision(arm({ ...few, lapsed: 40 }), arm({ ...few, lapsed: 22 })).rollback, false);
});

test('clearly fewer months worked rolls back, once enough have settled', () => {
  const holdout = arm({ matured: 100, rewardSum: 150, rewardSumSq: 350 }); // mean 1.5
  const learned = arm({ matured: 100, rewardSum: 100, rewardSumSq: 220 }); // mean 1.0
  assert.deepEqual(rollbackDecision(learned, holdout).reasons, ['REWARD_WORSE']);
  assert.equal(rollbackDecision({ ...learned, matured: 29, rewardSum: 29, rewardSumSq: 60 }, holdout).rollback, false);
  // Better is never a reason.
  assert.equal(rollbackDecision(holdout, learned).rollback, false);
});
