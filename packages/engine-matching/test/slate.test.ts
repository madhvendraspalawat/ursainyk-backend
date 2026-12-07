// Pinned tests: how a slate is drawn and the probability logged with each
// candidate. Every later judgement of a ranker divides by these numbers. If
// one is wrong, every such judgement is wrong and cannot be repaired from
// the log. A failing test here stops the release (ADR-0021).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  drawSlate,
  expectedExplored,
  inclusionPropensities,
  rngFromSeed,
  type Scored,
} from '../src';

const near = (actual: number, expected: number, tol = 1e-12) =>
  assert.ok(Math.abs(actual - expected) < tol, `${actual} ≠ ${expected}`);

/** `n` candidates named c01, c02, … with falling scores. */
const ranked = (n: number): Scored<string>[] =>
  Array.from({ length: n }, (_, i) => ({
    item: `c${String(i + 1).padStart(2, '0')}`,
    score: 1 - i / 100,
  }));

/** A 16-byte seed per index, as random-looking as the ones a slate stores. */
const seed = (i: number) =>
  createHash('sha256').update(`slate-test-${i}`).digest('hex').slice(0, 32);

test('the generator replays from its seed and stays in [0, 1)', () => {
  const a = rngFromSeed('0123456789abcdef0123456789abcdef');
  const b = rngFromSeed('0123456789abcdef0123456789abcdef');
  const first = Array.from({ length: 5 }, () => a.next());
  assert.deepEqual(first, Array.from({ length: 5 }, () => b.next()));
  for (const x of first) assert.ok(x >= 0 && x < 1);
  assert.notDeepEqual(first, Array.from({ length: 5 }, () => rngFromSeed(seed(1)).next()));
  assert.throws(() => rngFromSeed('abc'));
  assert.ok(rngFromSeed('0'.repeat(32)).next() >= 0); // an all-zero seed still works
});

test('poor seeds still give good streams: sequential, repeated-word and near-zero seeds', () => {
  // A slate stores 16 random bytes, but nothing should depend on that. The
  // first draw over 20,000 sequential seeds must be uniform: the share below
  // 0.1 is 0.1, within four standard errors.
  for (const make of [
    (i: number) => (i + 1).toString(16).padStart(8, '0').repeat(4),
    (i: number) => (i + 1).toString(16).padStart(32, '0'),
    (i: number) => (i + 1).toString(16).padEnd(32, '0'),
  ]) {
    const n = 20_000;
    let low = 0;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const x = rngFromSeed(make(i)).next();
      if (x < 0.1) low++;
      sum += x;
    }
    assert.ok(Math.abs(low / n - 0.1) < 4 * Math.sqrt((0.1 * 0.9) / n), `share below 0.1: ${low / n}`);
    assert.ok(Math.abs(sum / n - 0.5) < 4 * Math.sqrt(1 / 12 / n), `mean: ${sum / n}`);
  }
});

test('E[min(n, B)]: closed forms', () => {
  near(expectedExplored(5, 10, 0.1), 0.5); // band larger than slate: K × eps
  near(expectedExplored(5, 5, 0.1), 0.5);
  // K = 2, B = 1, eps = 0.5: n is 0, 1, 2 with 1/4, 1/2, 1/4, min(n,1) = 0, 1, 1.
  near(expectedExplored(2, 1, 0.5), 0.75);
  // K = 3, B = 1, eps = 0.5: P(n ≥ 1) = 7/8.
  near(expectedExplored(3, 1, 0.5), 0.875);
  near(expectedExplored(4, 2, 1), 2); // every slot explores, band of 2
  assert.equal(expectedExplored(5, 0, 0.5), 0); // nothing to explore into
  assert.equal(expectedExplored(5, 10, 0), 0); // no exploration
  assert.equal(expectedExplored(0, 10, 0.5), 0);
});

test('propensities: closed forms', () => {
  // Band at least as large as the slate: 1 − eps and K × eps / B.
  let p = inclusionPropensities(5, 10, 0.1);
  near(p.exploit, 0.9);
  near(p.band, 0.05);
  // The small-band case. NOT 1 − eps: with one band candidate, at most one
  // slot can be given up.
  p = inclusionPropensities(2, 1, 0.5);
  near(p.exploit, 0.625);
  near(p.band, 0.75);
  // No band: everyone in the slate is certain to be shown.
  p = inclusionPropensities(3, 0, 0.5);
  assert.equal(p.exploit, 1);
  assert.equal(p.band, 0);
  // No exploration.
  p = inclusionPropensities(5, 10, 0);
  assert.equal(p.exploit, 1);
  assert.equal(p.band, 0);
});

test('propensities sum to the slate size: K candidates are shown on average', () => {
  for (const [k, b, eps] of [[5, 10, 0.1], [2, 1, 0.5], [4, 3, 0.2], [6, 12, 0.02], [3, 0, 0.3]] as const) {
    const p = inclusionPropensities(k, b, eps);
    near(k * p.exploit + b * p.band, k, 1e-9);
  }
});

test('a slate: shape', () => {
  const items = drawSlate(ranked(20), 5, 0.1, rngFromSeed(seed(7)));
  assert.equal(items.length, 15); // retrieval set is three slates deep
  assert.deepEqual(items.map((i) => i.baseRank), Array.from({ length: 15 }, (_, i) => i + 1));
  const shown = items.filter((i) => i.shown);
  assert.equal(shown.length, 5);
  assert.deepEqual(shown.map((i) => i.position).sort(), [1, 2, 3, 4, 5]);
  for (const i of items) {
    assert.equal(i.position === null, !i.shown);
    assert.ok(i.propensity > 0 && i.propensity <= 1);
    if (i.explored) assert.ok(i.shown && i.baseRank > 5, 'explored means shown from the band');
    near(i.propensity, i.baseRank <= 5 ? 0.9 : 0.05);
  }
});

test('a slate replays exactly from its seed', () => {
  const draw = () => drawSlate(ranked(20), 5, 0.5, rngFromSeed(seed(42)));
  assert.deepEqual(draw(), draw());
});

test('pinned slate for a fixed seed', () => {
  // One recorded draw: two of three slots explored (*), order as shown. It
  // pins the generator and the order random numbers are consumed in. The
  // frequency tests below are what prove the propensities.
  const items = drawSlate(ranked(9), 3, 0.5, rngFromSeed(seed(6)));
  assert.deepEqual(
    items
      .filter((i) => i.shown)
      .sort((a, b) => a.position! - b.position!)
      .map((i) => `${i.item}${i.explored ? '*' : ''}`),
    ['c02', 'c07*', 'c09*'],
  );
});

test('no exploration: the top K, nothing from the band', () => {
  const items = drawSlate(ranked(20), 5, 0, rngFromSeed(seed(1)));
  assert.deepEqual(items.filter((i) => i.shown).map((i) => i.item).sort(), ['c01', 'c02', 'c03', 'c04', 'c05']);
  assert.ok(items.every((i) => !i.explored));
});

test('fewer candidates than slots: all are shown, with certainty', () => {
  const items = drawSlate(ranked(2), 5, 0.5, rngFromSeed(seed(1)));
  assert.equal(items.length, 2);
  assert.ok(items.every((i) => i.shown && !i.explored && i.propensity === 1));
});

test('nobody to show, or no slots: an empty slate', () => {
  assert.deepEqual(drawSlate([], 5, 0.1, rngFromSeed(seed(1))), []);
  assert.deepEqual(drawSlate(ranked(5), 0, 0.1, rngFromSeed(seed(1))), []);
  assert.throws(() => drawSlate(ranked(5), 2, 1.5, rngFromSeed(seed(1))));
});

// The proof that the logged number is the real chance of being shown: draw
// many slates and count. Seeds are fixed, so this is the same computation
// every run, not a test that fails now and then.
for (const [name, n, k, eps] of [
  ['band larger than the slate', 20, 5, 0.1],
  ['band smaller than the slate (K=2, B=1)', 3, 2, 0.5],
  ['band smaller than the slate (K=4, B=2)', 6, 4, 0.3],
] as const) {
  test(`frequencies match the logged propensity: ${name}`, () => {
    const draws = 40_000;
    const counts = new Map<string, number>();
    const explored = { slots: 0 };
    let logged = new Map<string, number>();
    for (let d = 0; d < draws; d++) {
      const items = drawSlate(ranked(n), k, eps, rngFromSeed(seed(d)));
      logged = new Map(items.map((i) => [i.item, i.propensity]));
      for (const i of items) {
        if (i.shown) counts.set(i.item, (counts.get(i.item) ?? 0) + 1);
        if (i.explored) explored.slots++;
      }
    }
    for (const [item, p] of logged) {
      const freq = (counts.get(item) ?? 0) / draws;
      const se = Math.sqrt((p * (1 - p)) / draws);
      assert.ok(Math.abs(freq - p) <= 4 * se + 1e-9, `${item}: shown ${freq}, logged ${p}`);
    }
    // And the share of slots given to exploration is E[min(n, B)] / K.
    const share = explored.slots / (draws * k);
    assert.ok(Math.abs(share - expectedExplored(k, n - k, eps) / k) < 0.01, `explored share ${share}`);
  });
}
