// The gate, proved on simulated deployments (ADR-0021). Each replication is
// a deployment run month by month exactly as the real job will run it: fit
// on the past, judge on a later window that has matured, test at that look's
// level, stop at the first pass. Seeds are fixed: these are computations,
// not tests that fail now and then.
//
// What must hold:
//  - where rules miss real signal, the learner is promoted, and what is
//    promoted is truly better;
//  - where rules are already right, it is not promoted;
//  - at three centres' volume it is never promoted, whatever the signal;
//  - with the disagreement minimum taken away, the statistical conditions
//    alone still hold the false-promotion rate under the stated total.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GATE_V1 } from '../src';
import { replicate, type World } from './sim/world';

/** About thirty centres: 400 requirements a month, three shown for each. */
const THIRTY: World = { signal: 1, slatesPerMonth: 400, territories: 30, pool: 12, k: 3, eps: 0.1 };
const LOOKS = 8;
const run = (name: string, world: World, reps: number, spec = GATE_V1, l2?: number) =>
  Array.from({ length: reps }, (_, i) => replicate(world, `${name}:${i}`, LOOKS, spec, l2));
const promoted = (out: ReturnType<typeof run>) => out.filter((r) => r.promotedAtLook !== null);

test('real signal: promoted every time, and what is promoted is truly better', () => {
  const out = run('signal', THIRTY, 10);
  const won = promoted(out);
  assert.equal(won.length, 10);
  for (const r of won) assert.ok(r.trueUplift! > 0.1, `true uplift ${r.trueUplift}`);
});

test('a weaker signal: promoted sometimes, never wrongly', () => {
  const won = promoted(run('halfsignal', { ...THIRTY, signal: 0.5 }, 10));
  assert.ok(won.length >= 1);
  for (const r of won) assert.ok(r.trueUplift! > 0, `true uplift ${r.trueUplift}`);
});

test('no signal: never promoted', () => {
  const out = run('nosignal', { ...THIRTY, signal: 0 }, 20);
  assert.equal(promoted(out).length, 0);
});

test('three centres: never promoted, even with real signal', () => {
  const out = run('small', { ...THIRTY, slatesPerMonth: 12, territories: 3 }, 6);
  assert.equal(promoted(out).length, 0);
  for (const r of out) assert.ok(r.reasonsAtLastLook.includes('TOO_FEW_OBSERVED'));
});

test('no signal, disagreement minimum removed: false promotions stay under the total', () => {
  // The harder null. With the minimum in place a model that barely differs
  // from rules is stopped for having too little disagreement; here that
  // protection is switched off, so only the statistical conditions stand
  // between a useless model and promotion, over all eight looks.
  const statsOnly = { ...GATE_V1, minDisagreementObserved: 0, minDisagreementJoined: 0 };
  const reps = 40;
  const mild = promoted(run('null-default-learner-statsOnly', { ...THIRTY, signal: 0 }, reps, statsOnly));
  assert.ok(mild.length <= GATE_V1.alphaTotal * reps, `${mild.length} of ${reps} promoted`);
  // What slips through is no better than rules, and barely worse.
  for (const r of mild) assert.ok(Math.abs(r.trueUplift!) < 0.03, `true uplift ${r.trueUplift}`);
  // A learner with almost no penalty reorders freely on noise: never promoted.
  const noisy = promoted(run('null-noisy-learner', { ...THIRTY, signal: 0 }, 20, statsOnly, 0.05));
  assert.equal(noisy.length, 0);
});

// ── Harsher worlds ──────────────────────────────────────────────────────────
// The worlds above are kind: showings are independent, the outcome depends
// only on what the learner can see, and nothing moves a whole week at once.
// These are not.

const HARSH = { contention: true, hidden: 1, shock: 0.6 };
const STATS_ONLY = { ...GATE_V1, minDisagreementObserved: 0, minDisagreementJoined: 0 };

test('harsh, no signal: false promotions stay under the total, by the statistical conditions alone', () => {
  // One seat per requirement, outcomes driven partly by what the learner
  // cannot see, whole territory-weeks moving together.
  const reps = 30;
  const won = promoted(run('harsh-nosignal-statsOnly', { ...THIRTY, ...HARSH, signal: 0 }, reps, STATS_ONLY));
  assert.ok(won.length <= GATE_V1.alphaTotal * reps, `${won.length} of ${reps} promoted`);
  for (const r of won) assert.ok(Math.abs(r.trueUplift!) < 0.03, `true uplift ${r.trueUplift}`);
});

test('harsh, and nothing about a candidate matters at all: never promoted', () => {
  // The boundary case: every ranker is exactly as good as every other, so
  // any promotion is a false one.
  const won = promoted(run('flat-statsOnly', { ...THIRTY, ...HARSH, flat: true }, 20, STATS_ONLY));
  assert.equal(won.length, 0);
});

test('real signal survives what the learner cannot see and weeks that move together', () => {
  const won = promoted(run('hidden-shock', { ...THIRTY, hidden: 1, shock: 0.6 }, 6));
  assert.equal(won.length, 6);
  for (const r of won) assert.ok(r.trueUplift! > 0.1, `true uplift ${r.trueUplift}`);
});

test('KNOWN LIMIT: with one seat contested by three showings, a real signal is promoted less often, never wrongly', () => {
  // The estimate credits each showing with the months its own candidate
  // worked. When three are shown for one seat only one can join, so a
  // better candidate who loses the seat scores zero and the measured
  // uplift shrinks. The gate then errs on the side of NOT promoting. This
  // test pins that direction: fewer promotions is acceptable, a wrong one
  // is not. Judging by requirement instead of by showing would fix the
  // loss of power; it is not done (ADR-0021, "Not done here").
  const out = run('contention', { ...THIRTY, contention: true }, 6);
  const won = promoted(out);
  assert.ok(won.length >= 1 && won.length < 6, `${won.length} of 6 promoted`);
  for (const r of won) assert.ok(r.trueUplift! > 0, `true uplift ${r.trueUplift}`);
});
