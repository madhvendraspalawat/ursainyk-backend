// Pinned tests: what a shown suggestion was worth. This is the number a
// ranker is judged and trained on, so a change here changes what "better"
// means (ADR-0021).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeReward, rewardPeriods } from '../src';

const at = (iso: string) => new Date(iso);
// Joined 12 October 2026 (India time): months are October, November, December.
const JOINED = at('2026-10-12T06:30:00Z');
const months = (o: boolean | null, n: boolean | null, d: boolean | null) =>
  [['2026-10', o], ['2026-11', n], ['2026-12', d]]
    .filter(([, b]) => b !== null)
    .map(([period, billable]) => ({ period: period as string, billable: billable as boolean }));

test('the reward months are the joining month and the next two, in India time', () => {
  assert.deepEqual(rewardPeriods(JOINED), ['2026-10', '2026-11', '2026-12']);
  // 31 October 20:00 UTC is already 1 November in India.
  assert.deepEqual(rewardPeriods(at('2026-10-31T20:00:00Z')), ['2026-11', '2026-12', '2027-01']);
  assert.deepEqual(rewardPeriods(at('2026-12-05T06:00:00Z')), ['2026-12', '2027-01', '2027-02']);
});

test('turned down or ignored: zero, settled at once', () => {
  for (const outcome of ['DISMISSED', 'EXPIRED'] as const)
    assert.deepEqual(computeReward({ outcome }, at('2026-12-07T00:00:00Z')), {
      reward: 0, months: [], status: 'FINAL', censored: false, joined: false,
    });
});

test('withdrawn: left out when the cause lay outside the suggestion, zero otherwise', () => {
  const now = at('2026-12-07T00:00:00Z');
  const outside = computeReward({ outcome: 'WITHDRAWN', withdrawnForOutsideCause: true }, now);
  assert.equal(outside.censored, true);
  assert.equal(outside.reward, null);
  const inside = computeReward({ outcome: 'WITHDRAWN' }, now);
  assert.equal(inside.censored, false);
  assert.equal(inside.reward, 0);
});

test('still open: nothing known yet', () => {
  const label = computeReward({ outcome: 'OPEN' }, at('2026-12-07T00:00:00Z'));
  assert.equal(label.status, 'OPEN');
  assert.equal(label.reward, null);
});

test('accepted, not yet joined: open for 60 days, then zero', () => {
  const decidedAt = at('2026-10-01T06:00:00Z');
  const waiting = computeReward({ outcome: 'ACCEPTED', decidedAt }, at('2026-11-30T05:00:00Z'));
  assert.equal(waiting.status, 'OPEN');
  assert.equal(waiting.reward, null);
  const gaveUp = computeReward({ outcome: 'ACCEPTED', decidedAt }, at('2026-11-30T07:00:00Z'));
  assert.deepEqual(gaveUp, { reward: 0, months: [], status: 'FINAL', censored: false, joined: false });
});

test('joined, months still running: open, with what is known so far', () => {
  const label = computeReward(
    { outcome: 'ACCEPTED', joinedAt: JOINED, facts: months(true, null, null) },
    at('2026-11-20T06:00:00Z'),
  );
  assert.deepEqual(label, { reward: null, months: [1, null, null], status: 'OPEN', censored: false, joined: true });
});

test('three months worked: 3, provisional until the last month can no longer be corrected', () => {
  const input = { outcome: 'ACCEPTED' as const, joinedAt: JOINED, facts: months(true, true, true) };
  // December ends at 00:00 India time on 1 January = 18:30 UTC on 31 December.
  assert.equal(computeReward(input, at('2026-12-31T18:29:00Z')).status, 'OPEN');
  const provisional = computeReward(input, at('2026-12-31T18:30:00Z'));
  assert.deepEqual(provisional, { reward: 3, months: [1, 1, 1], status: 'PROVISIONAL', censored: false, joined: true });
  // 60 days after December ends.
  assert.equal(computeReward(input, at('2027-03-01T18:29:00Z')).status, 'PROVISIONAL');
  assert.equal(computeReward(input, at('2027-03-01T18:30:00Z')).status, 'FINAL');
});

test('left in the second month: 1', () => {
  const label = computeReward(
    { outcome: 'ACCEPTED', joinedAt: JOINED, facts: months(true, false, false) },
    at('2027-01-10T00:00:00Z'),
  );
  assert.equal(label.reward, 1);
  assert.deepEqual(label.months, [1, 0, 0]);
});

test('left and won back: the months worked count, wherever they fall', () => {
  // The caller passes billable = true for ACTIVE and WON_BACK alike.
  const label = computeReward(
    { outcome: 'ACCEPTED', joinedAt: JOINED, facts: months(true, false, true) },
    at('2027-01-10T00:00:00Z'),
  );
  assert.equal(label.reward, 2);
});

test('a month nobody verified: unknown while it can still be verified, then not worked', () => {
  const input = { outcome: 'ACCEPTED' as const, joinedAt: JOINED, facts: months(true, null, true) };
  // November can be verified or corrected until 60 days after it ends
  // (30 January, India time). On 10 January it is still unknown and adds 0.
  const early = computeReward(input, at('2027-01-10T00:00:00Z'));
  assert.deepEqual(early.months, [1, null, 1]);
  assert.equal(early.reward, 2);
  assert.equal(early.status, 'PROVISIONAL');
  const late = computeReward(input, at('2027-03-02T00:00:00Z'));
  assert.deepEqual(late.months, [1, 0, 1]);
  assert.equal(late.reward, 2);
  assert.equal(late.status, 'FINAL');
});

test('a credited month arrives as a LEFT fact, so it does not count', () => {
  // Approving a credit note supersedes the fact with LEFT (ADR-0016); the
  // caller passes the current fact, billable = false.
  const label = computeReward(
    { outcome: 'ACCEPTED', joinedAt: JOINED, facts: months(true, true, false) },
    at('2027-03-02T00:00:00Z'),
  );
  assert.equal(label.reward, 2);
  assert.equal(label.status, 'FINAL');
});

test('a fact outside the three months is ignored', () => {
  const label = computeReward(
    {
      outcome: 'ACCEPTED',
      joinedAt: JOINED,
      facts: [...months(true, true, true), { period: '2027-01', billable: true }, { period: '2026-09', billable: true }],
    },
    at('2027-03-02T00:00:00Z'),
  );
  assert.equal(label.reward, 3);
});
