// India-time period boundaries. These decide which month a head is verified
// and billed in, so each edge is pinned.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  addDays,
  currentPeriod,
  istDate,
  istNoon,
  nextPeriodStart,
  periodOf,
  previousPeriod,
} from '../src';

test('month rolls over at India midnight, 18:30 UTC the day before', () => {
  assert.equal(periodOf(new Date('2026-03-31T18:29:59Z')), '2026-03');
  assert.equal(periodOf(new Date('2026-03-31T18:30:00Z')), '2026-04');
  assert.equal(currentPeriod(new Date('2026-03-31T18:30:00Z')), '2026-04');
});

test('December rolls into January of the next year', () => {
  assert.equal(periodOf(new Date('2026-12-31T18:29:59Z')), '2026-12');
  assert.equal(periodOf(new Date('2026-12-31T18:30:00Z')), '2027-01');
  assert.equal(previousPeriod('2027-01'), '2026-12');
  assert.equal(previousPeriod('2026-03'), '2026-02');
});

test('a click at 00:10 India time on the 1st belongs to the new month', () => {
  // 00:10 IST on 1 April is 18:40 UTC on 31 March.
  const click = new Date('2026-03-31T18:40:00Z');
  assert.equal(istDate(click), '2026-04-01');
  assert.equal(periodOf(click), '2026-04');
});

test('late evening UTC on the last day is already the next India day', () => {
  assert.equal(istDate(new Date('2026-01-31T19:00:00Z')), '2026-02-01');
});

test('nextPeriodStart is India midnight on the 1st of the following month', () => {
  assert.equal(nextPeriodStart('2026-03').toISOString(), '2026-03-31T18:30:00.000Z');
  assert.equal(nextPeriodStart('2026-12').toISOString(), '2026-12-31T18:30:00.000Z');
  // The last instant of a period is before it; the first of the next is not.
  assert.ok(new Date('2026-03-31T18:29:59.999Z') < nextPeriodStart('2026-03'));
  assert.equal(periodOf(nextPeriodStart('2026-03')), '2026-04');
});

test('a date stored as India noon reads as the same day and month everywhere', () => {
  const stored = istNoon('2026-11-01');
  assert.equal(stored.toISOString(), '2026-11-01T06:30:00.000Z');
  assert.equal(istDate(stored), '2026-11-01');
  assert.equal(periodOf(stored), '2026-11');
  assert.equal(stored.toISOString().slice(0, 10), '2026-11-01'); // naive UTC reader
  assert.equal(istDate(istNoon('2026-12-31')), '2026-12-31');
});

test('addDays crosses month and year ends, and leap days', () => {
  assert.equal(addDays('2026-12-02', -31), '2026-11-01');
  assert.equal(addDays('2026-01-15', -31), '2025-12-15');
  assert.equal(addDays('2028-02-28', 1), '2028-02-29');
  assert.equal(addDays('2026-02-28', 1), '2026-03-01');
});

test('periods and dates order correctly as plain strings', () => {
  assert.ok('2026-09' < '2026-10');
  assert.ok('2026-12' < '2027-01');
  assert.ok('2026-09-30' < '2026-10-01');
});
