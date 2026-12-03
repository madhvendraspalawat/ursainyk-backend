// Correction rules (ADR-0015): which way a correction moves money decides
// whether it needs approval, and the window decides whether it is allowed.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  correctionDirection,
  correctionWindowEnd,
  lastCorrectableDate,
  type Outcome,
} from '../src';

test('direction for every pair of outcomes', () => {
  const cases: [Outcome, Outcome, string][] = [
    ['ACTIVE', 'LEFT', 'DOWN'],
    ['WON_BACK', 'LEFT', 'DOWN'],
    ['LEFT', 'ACTIVE', 'UP'],
    ['LEFT', 'WON_BACK', 'UP'],
    ['ACTIVE', 'WON_BACK', 'NEUTRAL'],
    ['WON_BACK', 'ACTIVE', 'NEUTRAL'],
  ];
  for (const [from, to, expected] of cases)
    assert.equal(correctionDirection(from, to), expected, `${from} -> ${to}`);
});

test('a correction must change the outcome', () => {
  assert.throws(() => correctionDirection('ACTIVE', 'ACTIVE'));
  assert.throws(() => correctionDirection('LEFT', 'LEFT'));
});

test('the window closes 60 days after the month ends, India time', () => {
  // October 2026 ends at 00:00 IST on 1 November = 18:30 UTC on 31 October.
  const end = correctionWindowEnd('2026-10');
  assert.equal(end.toISOString(), '2026-12-30T18:30:00.000Z');
  assert.equal(lastCorrectableDate('2026-10'), '2026-12-30');
  // Open at the last instant before, closed from the end itself.
  assert.ok(new Date('2026-12-30T18:29:59.999Z') < end);
  assert.ok(!(new Date('2026-12-30T18:30:00.000Z') < end));
});

test('a December window runs into the next year', () => {
  assert.equal(correctionWindowEnd('2026-12').toISOString(), '2027-03-01T18:30:00.000Z');
  assert.equal(lastCorrectableDate('2026-12'), '2027-03-01');
});
