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
