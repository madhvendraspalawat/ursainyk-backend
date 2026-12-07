// Pinned tests: who may be suggested. A failing test here means matching
// would start suggesting someone it must not, or stop suggesting someone it
// should. That needs a decision, not a test fix (ADR-0021).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_LIMITS, FILTER_REASONS, hardFilter, type FilterReason } from '../src';
import { candidate, daysAgo, fresh, NOW, requirement } from './helpers';

const check = (
  c = candidate(),
  r = requirement(),
  pair = fresh,
) => hardFilter(c, r, pair, DEFAULT_LIMITS, NOW);
const refused = (reason: FilterReason) => ({ ok: false, reason });

test('an approved candidate in the territory, meeting what is asked, passes', () => {
  assert.deepEqual(check(), { ok: true });
});

test('one case per reason', () => {
  const cases: [FilterReason, ReturnType<typeof check>][] = [
    ['REQUIREMENT_NOT_OPEN', check(candidate(), requirement({ open: false }))],
    ['CANDIDATE_NOT_APPROVED', check(candidate({ approved: false }))],
    ['NO_SHARED_TERRITORY', check(candidate({ territoryId: 't-2' }))],
    ['PAIR_HAS_PLACEMENT', check(candidate(), requirement(), { ...fresh, hasPlacement: true })],
    ['PAIR_ALREADY_SUGGESTED', check(candidate(), requirement(), { ...fresh, suggestion: 'SUGGESTED' })],
    ['PAIR_IN_COOLDOWN', check(candidate(), requirement(), { ...fresh, suggestion: 'EXPIRED', closedAt: daysAgo(3) })],
    ['CANDIDATE_CURRENTLY_PLACED', check(candidate({ currentlyPlaced: true }))],
    ['LANGUAGE_NOT_COVERED', check(candidate({ languages: ['hi'] }))],
    ['EXPERIENCE_BELOW_MINIMUM', check(candidate({ totalExpMonths: 23 }))],
    ['CANDIDATE_AT_CAP', check(candidate({ openSuggestions: 3 }))],
  ];
  // Every reason in the list has a case, so a new reason cannot go untested.
  assert.deepEqual(cases.map(([reason]) => reason), [...FILTER_REASONS]);
  for (const [reason, result] of cases) assert.deepEqual(result, refused(reason));
});

test('a candidate or a requirement with no territory never matches, not even each other', () => {
  assert.deepEqual(
    check(candidate({ territoryId: null }), requirement({ territoryId: null })),
    refused('NO_SHARED_TERRITORY'),
  );
});

test('a dismissed or accepted pair is never proposed again by the matcher', () => {
  for (const suggestion of ['DISMISSED', 'ACCEPTED'] as const)
    assert.deepEqual(
      check(candidate(), requirement(), { ...fresh, suggestion, closedAt: daysAgo(400) }),
      refused('PAIR_ALREADY_SUGGESTED'),
    );
});

test('a lapsed or withdrawn pair may be proposed again once the cooldown has passed', () => {
  for (const suggestion of ['EXPIRED', 'WITHDRAWN'] as const) {
    assert.deepEqual(
      check(candidate(), requirement(), { ...fresh, suggestion, closedAt: daysAgo(13) }),
      refused('PAIR_IN_COOLDOWN'),
    );
    assert.deepEqual(
      check(candidate(), requirement(), { ...fresh, suggestion, closedAt: daysAgo(14) }),
      { ok: true },
    );
  }
});

test('every required language must be spoken; none required asks nothing', () => {
  const r = requirement({ requiredLanguages: ['kn', 'en'] });
  assert.deepEqual(check(candidate({ languages: ['kn', 'hi'] }), r), refused('LANGUAGE_NOT_COVERED'));
  assert.deepEqual(check(candidate({ languages: ['en', 'kn'] }), r), { ok: true });
  assert.deepEqual(check(candidate({ languages: [] }), requirement({ requiredLanguages: [] })), { ok: true });
});

test('experience: the minimum itself is enough; unstated experience is not', () => {
  assert.deepEqual(check(candidate({ totalExpMonths: 24 })), { ok: true });
  assert.deepEqual(check(candidate({ totalExpMonths: null })), refused('EXPERIENCE_BELOW_MINIMUM'));
  // No minimum asked: unstated experience is fine.
  assert.deepEqual(
    check(candidate({ totalExpMonths: null }), requirement({ minExperienceMonths: null })),
    { ok: true },
  );
  assert.deepEqual(
    check(candidate({ totalExpMonths: null }), requirement({ minExperienceMonths: 0 })),
    { ok: true },
  );
});

test('the cap counts open suggestions: one below it passes', () => {
  assert.deepEqual(check(candidate({ openSuggestions: 2 })), { ok: true });
});
