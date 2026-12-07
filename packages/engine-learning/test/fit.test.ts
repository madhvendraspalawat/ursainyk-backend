// Pinned tests: the fit. The learned ranker is a correction to the rules;
// these check that it is found when it is there, and is zero when it is not.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rngFromSeed } from '@ursainyk/engine-matching';
import { choleskySolve, fitResidualLogit, normalCdf, sigmoid, type FitRow } from '../src';
import { seedOf } from './sim/world';

const near = (a: number, b: number, tol: number) =>
  assert.ok(Math.abs(a - b) < tol, `${a} ≠ ${b} (±${tol})`);

test('cholesky solves a small system and refuses a matrix that is not positive definite', () => {
  // [[4,2],[2,3]] x = [10, 8]  →  x = [1.75, 1.5]
  const x = choleskySolve([[4, 2], [2, 3]], [10, 8]);
  near(x[0], 1.75, 1e-12);
  near(x[1], 1.5, 1e-12);
  assert.throws(() => choleskySolve([[1, 2], [2, 1]], [1, 1]), /not positive definite/);
});

test('normal distribution function at known points', () => {
  near(normalCdf(0), 0.5, 1e-7);
  near(normalCdf(1.6448536), 0.95, 1e-6);
  near(normalCdf(-1.959964), 0.025, 1e-6);
});

function synthetic(n: number, intercept: number, w: number[], seed: string): FitRow[] {
  const rng = rngFromSeed(seedOf(seed));
  return Array.from({ length: n }, () => {
    const x = w.map(() => rng.next());
    const offset = rng.next();
    const p = sigmoid(offset + intercept + x.reduce((a, v, i) => a + v * w[i], 0));
    return { x, offset, y: rng.next() < p ? 1 : 0 };
  });
}

test('recovers the correction that generated the data', () => {
  const truth = [1.5, -1, 0, 0.75];
  const fit = fitResidualLogit(synthetic(20_000, -0.6, truth, 'fit-a'), { l2: 1e-3 });
  assert.ok(fit.converged);
  near(fit.intercept, -0.6, 0.15);
  truth.forEach((w, i) => near(fit.weights[i], w, 0.15));
});

test('when the rule score already explains the outcome, the correction is nothing', () => {
  const fit = fitResidualLogit(synthetic(20_000, 0, [0, 0, 0], 'fit-b'), { l2: 1 });
  // Tolerance is three standard errors of a coefficient at this sample size
  // (about 0.05 each), not a tuning knob.
  for (const w of fit.weights) near(w, 0, 0.15);
});

test('a heavy penalty holds the correction at zero whatever the data say', () => {
  const fit = fitResidualLogit(synthetic(2_000, -0.6, [1.5, -1, 0.75], 'fit-c'), { l2: 1e7 });
  for (const w of fit.weights) near(w, 0, 1e-3);
});

test('with no data there is no correction', () => {
  assert.deepEqual(fitResidualLogit([], { l2: 1 }), { intercept: 0, weights: [], iterations: 0, converged: true });
});

test('a fractional outcome (months out of three) is fitted like a binary one', () => {
  const rows: FitRow[] = [
    { x: [1], offset: 0, y: 2 / 3 },
    { x: [0], offset: 0, y: 1 / 3 },
  ];
  // Saturated up to the penalty: the two fitted means approach 2/3 and 1/3.
  const fit = fitResidualLogit(rows, { l2: 1e-6 });
  near(sigmoid(fit.intercept + fit.weights[0]), 2 / 3, 1e-3);
  near(sigmoid(fit.intercept), 1 / 3, 1e-3);
});

test('deterministic: the same rows give the same weights, and row weights count', () => {
  const rows = synthetic(500, -0.3, [1, -1], 'fit-d');
  assert.deepEqual(fitResidualLogit(rows, { l2: 1 }), fitResidualLogit(rows, { l2: 1 }));
  // A row with weight 2 is that row twice.
  const doubled = fitResidualLogit([...rows, rows[0]], { l2: 1 });
  const weighted = fitResidualLogit([{ ...rows[0], weight: 2 }, ...rows.slice(1)], { l2: 1 });
  near(doubled.intercept, weighted.intercept, 1e-9);
  doubled.weights.forEach((w, i) => near(w, weighted.weights[i], 1e-9));
});

test('pinned fit on a fixed dataset', () => {
  // A change here means the trainer changed: models fitted before and after
  // are not comparable, and trainerVersion must change with it.
  const fit = fitResidualLogit(synthetic(300, -0.5, [1, -0.5], 'fit-pin'), { l2: 2 });
  near(fit.intercept, PIN.intercept, 1e-9);
  fit.weights.forEach((w, i) => near(w, PIN.weights[i], 1e-9));
});
const PIN = {
  intercept: -0.3940584572164314,
  weights: [0.8648979134263236, -0.8167645832469677],
};

test('a penalty of zero is refused', () => {
  assert.throws(() => fitResidualLogit([], { l2: 0 }), /l2/);
});
