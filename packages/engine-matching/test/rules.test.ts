// Pinned tests: features, the rules ranker and reasons. A failing test here
// means the ORDER of suggestions changed, or what a logged feature means
// changed. Both need a deliberate decision and a new version (ADR-0021).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  explain,
  extractFeatures,
  featureArray,
  FEATURE_KEYS,
  FEATURE_SCHEMA_VERSION,
  newSlots,
  rank,
  REASON_CODES,
  remainingHeadcount,
  RULES_V1,
  RULES_V1_WEIGHTS,
} from '../src';
import { candidate, daysAgo, NOW, requirement } from './helpers';

const near = (actual: number, expected: number) =>
  assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} ≠ ${expected}`);

test('feature schema: version and key order are fixed', () => {
  assert.equal(FEATURE_SCHEMA_VERSION, 1);
  assert.deepEqual([...FEATURE_KEYS], [
    'profileScore',
    'profileScoreMissing',
    'totalExperience',
    'relevantExperience',
    'hasQualification',
    'hasEducation',
    'languageCount',
    'locationFlexible',
    'waitingTime',
    'priorDismissals',
    'sameCity',
    'flexibleElsewhere',
    'experienceSurplus',
    'relevantMeetsMinimum',
  ]);
});

test('pinned feature vector for the reference pair', () => {
  // score 540/900; 60 and 36 months on a log scale to 240; 2 of 4 languages;
  // approved 18 of 180 days ago; same city once trimmed and lower-cased;
  // 60 − 24 = 36 of 120 months above the minimum; 36 relevant ≥ 24.
  const f = extractFeatures(candidate(), requirement(), NOW);
  near(f.profileScore, 0.6);
  assert.equal(f.profileScoreMissing, 0);
  near(f.totalExperience, Math.log1p(60) / Math.log1p(240));
  near(f.relevantExperience, Math.log1p(36) / Math.log1p(240));
  assert.equal(f.hasQualification, 1);
  assert.equal(f.hasEducation, 1);
  near(f.languageCount, 0.5);
  assert.equal(f.locationFlexible, 0);
  near(f.waitingTime, 0.1);
  assert.equal(f.priorDismissals, 0);
  assert.equal(f.sameCity, 1);
  assert.equal(f.flexibleElsewhere, 0);
  near(f.experienceSurplus, 0.3);
  assert.equal(f.relevantMeetsMinimum, 1);
  assert.equal(featureArray(f).length, FEATURE_KEYS.length);
});

test('every feature stays within 0 and 1 at the extremes', () => {
  const extremes = [
    candidate({ score: 900, totalExpMonths: 720, relevantExpMonths: 720, languages: ['a', 'b', 'c', 'd', 'e', 'f'], approvedAt: daysAgo(4000), priorDismissals: 99, locationFlexible: true }),
    candidate({ score: null, totalExpMonths: null, relevantExpMonths: null, languages: [], city: null, approvedAt: null, locationFlexible: null }),
    candidate({ approvedAt: new Date(NOW.getTime() + 86_400_000) }), // approved "tomorrow"
  ];
  for (const c of extremes)
    for (const value of featureArray(extractFeatures(c, requirement(), NOW)))
      assert.ok(value >= 0 && value <= 1, `out of range: ${value}`);
});

test('a missing profile score is flagged, not read as a low score', () => {
  const f = extractFeatures(candidate({ score: null }), requirement(), NOW);
  assert.equal(f.profileScore, 0);
  assert.equal(f.profileScoreMissing, 1);
});

test('city: an unknown city on either side is not the same city', () => {
  assert.equal(extractFeatures(candidate({ city: null }), requirement({ city: null }), NOW).sameCity, 0);
  assert.equal(extractFeatures(candidate({ city: ' ' }), requirement({ city: '' }), NOW).sameCity, 0);
  const elsewhere = extractFeatures(candidate({ city: 'Mysuru', locationFlexible: true }), requirement(), NOW);
  assert.equal(elsewhere.sameCity, 0);
  assert.equal(elsewhere.flexibleElsewhere, 1);
});

test('rules-v1: weights are fixed', () => {
  assert.equal(RULES_V1.version, 'rules-v1');
  assert.deepEqual(RULES_V1_WEIGHTS, {
    profileScore: 0.4,
    sameCity: 0.15,
    waitingTime: 0.15,
    relevantMeetsMinimum: 0.1,
    experienceSurplus: 0.1,
    flexibleElsewhere: 0.05,
    priorDismissals: -0.05,
  });
});

test('rules-v1: pinned score for the reference pair', () => {
  // 0.4×0.6 + 0.15×1 + 0.15×0.1 + 0.1×1 + 0.1×0.3 = 0.535
  near(RULES_V1.score(extractFeatures(candidate(), requirement(), NOW)), 0.535);
});

test('rules-v1: what moves a candidate up or down', () => {
  const score = (over: Parameters<typeof candidate>[0]) =>
    RULES_V1.score(extractFeatures(candidate(over), requirement(), NOW));
  const base = score({});
  assert.ok(score({ score: 700 }) > base, 'a stronger profile ranks higher');
  assert.ok(score({ city: 'Mysuru' }) < base, 'another city ranks lower');
  assert.ok(
    score({ city: 'Mysuru', locationFlexible: true }) > score({ city: 'Mysuru' }),
    'willing to move beats unwilling, elsewhere',
  );
  assert.ok(score({ approvedAt: daysAgo(120) }) > base, 'a longer wait ranks higher');
  assert.ok(score({ priorDismissals: 4 }) < base, 'often turned away ranks lower');
});

test('ranking: highest first; ties by id; arrival order does not matter', () => {
  const a = { item: 'b', score: 0.5 };
  const b = { item: 'a', score: 0.5 };
  const c = { item: 'c', score: 0.9 };
  const id = (s: string) => s;
  assert.deepEqual(rank([a, b, c], id).map((s) => s.item), ['c', 'a', 'b']);
  assert.deepEqual(rank([c, b, a], id).map((s) => s.item), ['c', 'a', 'b']);
});

test('remaining seats and new slots', () => {
  assert.equal(remainingHeadcount({ headcount: 5, joinedActive: 2, latePipeline: 1 }), 2);
  assert.equal(remainingHeadcount({ headcount: 2, joinedActive: 3, latePipeline: 0 }), 0);
  assert.equal(newSlots(2, 0), 6); // three per seat
  assert.equal(newSlots(2, 4), 2);
  assert.equal(newSlots(2, 9), 0);
  assert.equal(newSlots(10, 0), 10); // never more than ten open
  assert.equal(newSlots(0, 0), 0); // a full requirement gets none
});

test('reasons are checkable facts about the pair', () => {
  assert.deepEqual(explain(candidate(), requirement(), NOW), [
    'SAME_CITY',
    'SPEAKS_REQUIRED_LANGUAGES',
    'EXPERIENCE_ABOVE_MINIMUM',
  ]);
  assert.deepEqual(
    explain(
      candidate({ city: 'Mysuru', locationFlexible: true, score: 600, approvedAt: daysAgo(30) }),
      requirement({ requiredLanguages: [], minExperienceMonths: null }),
      NOW,
    ),
    ['OPEN_TO_RELOCATE', 'STRONG_PROFILE', 'WAITING_A_WHILE'],
  );
  assert.deepEqual(
    explain(candidate({ city: null, score: null, approvedAt: null }), requirement({ requiredLanguages: [], minExperienceMonths: 0 }), NOW),
    [],
  );
});

test('no reason speaks of the contractor', () => {
  // A reason is shown to the centre, which must not learn who the employer
  // is (ADR-0007). The engine is never told, and the codes say nothing.
  for (const code of REASON_CODES)
    assert.doesNotMatch(code, /ORG|EMPLOYER|CONTRACTOR|COMPANY|CLIENT/);
});
