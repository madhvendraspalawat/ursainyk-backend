import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { SYSTEM_MATCHER_ID, withGlobalScope } from '@ursainyk/db';
import { seedUser } from './seed-users';
import {
  computeRewards,
  expireDueSuggestions,
  generateForRequirement,
  noteAllOpenRequirements,
  noteRequirementsForEvent,
  runMatchingRound,
} from '@ursainyk/matching';
import {
  createApp,
  db,
  FakeClock,
  login,
  RUN,
  seedIds,
  seedOtherCentre,
  seedPortalUser,
  teardown,
} from './helpers';

const NOW = new Date('2026-12-07T06:00:00Z');
const DAY = 86_400_000;
const later = (days: number) => new Date(NOW.getTime() + days * DAY);
const SEED = 'a3f1c2d4e5b60718293a4b5c6d7e8f90';

interface World {
  territoryId: string;
  centreId: string;
  esm: string;
}

/**
 * The matcher (ADR-0021): for a requirement in a territory that is switched
 * on, it suggests candidates who pass every filter, in the rules' order with
 * a little exploration, and logs what it showed, what it could have shown,
 * and with what probability.
 */
describe('matching: the matcher (e2e)', () => {
  let app: INestApplication<App>;
  let http: App;
  let orgId: string;
  let ops: string;
  let root: string;
  let n = 0;

  /** A territory of its own, switched on, with a centre and its staff. */
  async function world(policy: object = {}): Promise<World> {
    const { territoryId, centreId } = await seedOtherCentre();
    const user = await seedPortalUser({ roles: ['ESM_CENTRE'], centreId });
    await db().matchPolicyState.create({
      data: { territoryId, mode: 'RULES', ...policy },
    });
    return { territoryId, centreId, esm: await login(app, user.email) };
  }

  /** An approved candidate. Synthetic data only. */
  async function candidate(w: World, over: object = {}): Promise<string> {
    const i = ++n;
    const row = await withGlobalScope(db(), (tx) =>
      tx.candidate.create({
        data: {
          name: `Auto E2E ${RUN}-${i}`,
          phone: `+9190${RUN}${String(i).padStart(3, '0')}`,
          territoryId: w.territoryId,
          centreId: w.centreId,
          status: 'APPROVED',
          approvedAt: later(-20 - i),
          languages: ['kn', 'hi'],
          qualification: 'Ex-serviceman guard',
          totalExpMonths: 60,
          relevantExpMonths: 36,
          city: 'Hubballi',
          score: 400 + i,
          ...over,
        },
      }),
    );
    return row.id;
  }

  async function requirement(w: World, over: object = {}): Promise<string> {
    const row = await withGlobalScope(db(), (tx) =>
      tx.requirement.create({
        data: {
          orgId,
          roleTitle: `Auto Req ${RUN}-${++n}`,
          headcount: 1,
          territoryId: w.territoryId,
          city: 'Hubballi',
          requiredLanguages: ['kn'],
          minExperienceMonths: 24,
          ...over,
        },
      }),
    );
    return row.id;
  }

  const generate = (requirementId: string, now = NOW, seed = SEED) =>
    generateForRequirement(db(), requirementId, { now, trigger: 'test', seed });

  const suggestions = (requirementId: string) =>
    db().matchSuggestion.findMany({
      where: { requirementId },
      orderBy: { rank: 'asc' },
    });
  const slates = (requirementId: string) =>
    db().matchSlate.findMany({
      where: { requirementId },
      include: { items: { orderBy: { baseRank: 'asc' } } },
      orderBy: { generatedAt: 'asc' },
    });
  const exposures = (requirementId: string) =>
    db().matchExposure.findMany({
      where: { suggestion: { requirementId } },
      orderBy: { id: 'asc' },
    });

  beforeAll(async () => {
    // The API's clock is set past the months the tests write, so that a
    // reader limited to finished months can see them.
    app = await createApp({ clock: new FakeClock('2027-07-15T06:00:00Z') });
    http = app.getHttpServer();
    ({ orgId } = await seedIds());
    [ops, root] = await Promise.all([
      login(app, 'ops@dev.local'),
      login(app, 'root@dev.local'),
    ]);
  });
  afterAll(async () => {
    await teardown(app);
  });

  describe('when it does nothing', () => {
    it('a territory nobody switched on', async () => {
      const { territoryId, centreId } = await seedOtherCentre();
      const w = { territoryId, centreId, esm: '' };
      await candidate(w);
      const r = await requirement(w);
      expect(await generate(r)).toEqual({
        status: 'skipped',
        reason: 'MATCHING_OFF',
        withdrawn: 0,
      });
      expect(await suggestions(r)).toEqual([]);
      expect(await slates(r)).toEqual([]);
    });

    it('a territory that is stopped', async () => {
      const w = await world({ killSwitch: true });
      await candidate(w);
      const r = await requirement(w);
      expect(await generate(r)).toMatchObject({
        status: 'skipped',
        reason: 'KILLED',
      });
      expect(await suggestions(r)).toEqual([]);
    });

    it('nobody passes the filters: nothing is written', async () => {
      const w = await world();
      await candidate(w, { languages: ['hi'] }); // does not speak the required language
      const r = await requirement(w);
      expect(await generate(r)).toMatchObject({
        status: 'skipped',
        reason: 'NOBODY_ELIGIBLE',
      });
      expect(await slates(r)).toEqual([]);
    });

    it('a requirement that does not exist, or has no territory', async () => {
      expect(
        await generate('00000000-0000-4000-8000-000000000000'),
      ).toMatchObject({
        reason: 'REQUIREMENT_NOT_FOUND',
      });
      const w = await world();
      const r = await requirement(w, { territoryId: null });
      expect(await generate(r)).toMatchObject({ reason: 'NO_TERRITORY' });
    });
  });

  describe('a slate', () => {
    it('suggests three per seat, from the matcher, ranked, with reasons and an expiry', async () => {
      const w = await world();
      const ids = [];
      for (let i = 0; i < 5; i++) ids.push(await candidate(w));
      const r = await requirement(w);

      const out = await generate(r);
      expect(out).toMatchObject({ status: 'generated', shown: 3 });

      const rows = await suggestions(r);
      expect(rows).toHaveLength(3);
      expect(rows.map((s) => s.rank)).toEqual([1, 2, 3]);
      for (const s of rows) {
        expect(s).toMatchObject({
          status: 'SUGGESTED',
          source: 'AUTO',
          suggestedById: SYSTEM_MATCHER_ID,
          territoryId: w.territoryId,
        });
        expect(s.expiresAt).toEqual(later(7));
        expect(ids).toContain(s.candidateId);
        expect((s.explanation as { reasons: string[] }).reasons).toEqual(
          expect.arrayContaining([
            'SAME_CITY',
            'SPEAKS_REQUIRED_LANGUAGES',
            'EXPERIENCE_ABOVE_MINIMUM',
          ]),
        );
        expect(s.currentExposureId).not.toBeNull();
      }
    });

    it('logs everyone it could have shown, with the chance each had', async () => {
      const w = await world();
      const ids = [];
      for (let i = 0; i < 5; i++) ids.push(await candidate(w));
      const r = await requirement(w);
      await generate(r);

      const [slate] = await slates(r);
      expect(slate).toMatchObject({
        territoryId: w.territoryId,
        trigger: 'test',
        policyVersion: 'rules-v1',
        featureSchemaVersion: 1,
        explorationRate: 0.1,
        seed: SEED,
        k: 3,
        retrievalSize: 5, // fewer than three slates' worth exist
        eligibleCount: 5,
        remainingHeadcount: 1,
        generatedAt: NOW,
      });
      expect(['RULES', 'RULES_HOLDOUT']).toContain(slate.arm);

      expect(slate.items).toHaveLength(5);
      expect(slate.items.map((i) => i.baseRank)).toEqual([1, 2, 3, 4, 5]);
      expect(slate.items.filter((i) => i.shown)).toHaveLength(3);
      for (const item of slate.items) {
        expect(item.propensity).toBeGreaterThan(0);
        expect(item.propensity).toBeLessThanOrEqual(1);
        expect(item.position === null).toBe(!item.shown);
        expect(Object.keys(item.features as object)).toHaveLength(14);
      }
      // K = 3, band of 2, eps = 0.1: the expected number shown is exactly 3.
      const total = slate.items.reduce((a, i) => a + i.propensity, 0);
      expect(total).toBeCloseTo(3, 9);

      // The log is keyed by pseudonym: no candidate id, name or phone in it.
      const logged = JSON.stringify(slate);
      for (const id of ids) expect(logged).not.toContain(id);
      expect(logged).not.toContain('Auto E2E');
      expect(logged).not.toContain('+9190');

      const shown = await exposures(r);
      expect(shown).toHaveLength(3);
      expect(
        shown.every((e) => e.outcome === 'OPEN' && e.outcomeAt === null),
      ).toBe(true);
    });

    it('counts who each filter turned away', async () => {
      const w = await world();
      const far = await seedOtherCentre();
      await candidate(w); // passes
      await candidate(w, { languages: ['hi'] });
      await candidate(w, { totalExpMonths: 6 });
      await candidate(w, { totalExpMonths: null });
      await candidate({
        ...w,
        territoryId: far.territoryId,
        centreId: far.centreId,
      }); // not even read
      await candidate(w, { status: 'PENDING_REVIEW' }); // not even read
      const r = await requirement(w);
      await generate(r);
      const [slate] = await slates(r);
      expect(slate.filterStats).toEqual({
        LANGUAGE_NOT_COVERED: 1,
        EXPERIENCE_BELOW_MINIMUM: 2,
      });
      expect(slate.eligibleCount).toBe(1);
      expect(await suggestions(r)).toHaveLength(1);
    });

    it('does not show two profiles of one phone', async () => {
      const w = await world();
      const phone = `+9190${RUN}999`;
      const strong = await candidate(w, { phone, score: 800 });
      await candidate(w, { phone, score: 300 });
      const r = await requirement(w);
      await generate(r);
      const rows = await suggestions(r);
      expect(rows.map((s) => s.candidateId)).toEqual([strong]);
      const [slate] = await slates(r);
      expect(slate.filterStats).toEqual({ SAME_PHONE_AS_HIGHER_RANKED: 1 });
    });

    it('runs again and finds enough already open', async () => {
      const w = await world();
      for (let i = 0; i < 5; i++) await candidate(w);
      const r = await requirement(w);
      await generate(r);
      expect(await generate(r)).toMatchObject({
        status: 'skipped',
        reason: 'ENOUGH_OPEN',
      });
      expect(await slates(r)).toHaveLength(1);
    });

    it('two runs at once write one slate', async () => {
      const w = await world();
      for (let i = 0; i < 5; i++) await candidate(w);
      const r = await requirement(w);
      const [a, b] = await Promise.all([generate(r), generate(r)]);
      expect([a.status, b.status].sort()).toEqual(['generated', 'skipped']);
      expect(await slates(r)).toHaveLength(1);
      expect(await suggestions(r)).toHaveLength(3);
    });

    it('keeps a candidate to the cap across requirements', async () => {
      const w = await world({ maxOpenPerCandidate: 1 });
      const only = await candidate(w);
      const first = await requirement(w);
      const second = await requirement(w);
      await generate(first);
      expect((await suggestions(first)).map((s) => s.candidateId)).toEqual([
        only,
      ]);
      expect(await generate(second)).toMatchObject({
        reason: 'NOBODY_ELIGIBLE',
      });
    });

    it('a person’s own open suggestions do not count against the matcher’s cap', async () => {
      const w = await world({ maxOpenPerCandidate: 1 });
      const person = await candidate(w);
      // Three suggestions Ops made by hand, still open. They never lapse.
      for (let i = 0; i < 3; i++) {
        const r = await requirement(w);
        await withGlobalScope(db(), (tx) =>
          tx.matchSuggestion.create({
            data: {
              requirementId: r,
              candidateId: person,
              suggestedById: SYSTEM_MATCHER_ID,
              territoryId: w.territoryId,
              source: 'MANUAL',
            },
          }),
        );
      }
      const fresh = await requirement(w);
      expect(await generate(fresh)).toMatchObject({
        status: 'generated',
        shown: 1,
      });
    });

    it('a requirement keeps the arm of its first slate', async () => {
      const w = await world();
      for (let i = 0; i < 12; i++) await candidate(w);
      const r = await requirement(w, { headcount: 2 });
      await generate(r);
      // Let the first batch lapse so a second slate is wanted.
      await expireDueSuggestions(db(), later(8));
      await generate(r, later(8));
      const both = await slates(r);
      expect(both).toHaveLength(2);
      expect(both[1].arm).toBe(both[0].arm);
    });
  });

  describe('what the centre does with it', () => {
    it('sees its suggestions in order, with reasons; another territory sees none', async () => {
      const w = await world();
      const elsewhere = await world();
      for (let i = 0; i < 4; i++) await candidate(w);
      const r = await requirement(w);
      await generate(r);
      const mine = await request(http)
        .get(`/matching/suggestions?requirementId=${r}&source=AUTO`)
        .set('authorization', `Bearer ${w.esm}`)
        .expect(200);
      const items = (
        mine.body as {
          items: { rank: number; explanation: { reasons: string[] } }[];
        }
      ).items;
      expect(items).toHaveLength(3);
      expect(items.every((i) => i.explanation.reasons.length > 0)).toBe(true);
      const theirs = await request(http)
        .get(`/matching/suggestions?requirementId=${r}`)
        .set('authorization', `Bearer ${elsewhere.esm}`)
        .expect(200);
      expect((theirs.body as { items: unknown[] }).items).toEqual([]);
    });

    it('accepting and dismissing are recorded on the showing', async () => {
      const w = await world();
      for (let i = 0; i < 4; i++) await candidate(w);
      const r = await requirement(w);
      await generate(r);
      const [a, b] = await suggestions(r);
      await request(http)
        .post(`/matching/suggestions/${a.id}/accept`)
        .set('authorization', `Bearer ${w.esm}`)
        .expect(201);
      await request(http)
        .post(`/matching/suggestions/${b.id}/dismiss`)
        .set('authorization', `Bearer ${w.esm}`)
        .send({ reasonCode: 'NOT_REACHABLE' })
        .expect(201);
      const byId = new Map((await exposures(r)).map((e) => [e.id, e]));
      expect(byId.get(a.currentExposureId!)).toMatchObject({
        outcome: 'ACCEPTED',
      });
      expect(byId.get(b.currentExposureId!)).toMatchObject({
        outcome: 'DISMISSED',
      });
      expect(byId.get(a.currentExposureId!)!.outcomeAt).not.toBeNull();
    });

    it('placing a suggested candidate directly counts as accepting the suggestion', async () => {
      const w = await world();
      await candidate(w);
      const r = await requirement(w);
      await generate(r);
      const [s] = await suggestions(r);
      await request(http)
        .post('/placements')
        .set('authorization', `Bearer ${w.esm}`)
        .send({ candidateId: s.candidateId, requirementId: r })
        .expect(201);
      const [after] = await suggestions(r);
      expect(after.status).toBe('ACCEPTED');
      expect(after.decidedAt).not.toBeNull();
      expect((await exposures(r))[0].outcome).toBe('ACCEPTED');
      const audit = await db().auditLog.findFirstOrThrow({
        where: { action: 'match.accept', entityId: s.id },
      });
      expect(audit.data).toMatchObject({ viaPlacement: true });
      // And it is captured as a decision on the suggestion, like any accept.
      const decision = await db().decisionEvent.findFirstOrThrow({
        where: { decisionType: 'MATCHING', label: 'accepted' },
        orderBy: { at: 'desc' },
      });
      expect(decision.context).toMatchObject({
        requirementId: r,
        viaPlacement: true,
      });
    });
  });

  describe('suggestions that end without a decision', () => {
    it('lapse after their time, and the showing is recorded as ignored', async () => {
      const w = await world();
      for (let i = 0; i < 3; i++) await candidate(w);
      const r = await requirement(w);
      await generate(r);
      expect(await expireDueSuggestions(db(), later(6))).toBe(0);
      expect(await expireDueSuggestions(db(), later(7))).toBeGreaterThanOrEqual(
        3,
      );
      expect((await suggestions(r)).every((s) => s.status === 'EXPIRED')).toBe(
        true,
      );
      expect((await exposures(r)).every((e) => e.outcome === 'EXPIRED')).toBe(
        true,
      );
    });

    it('a lapsed pair rests, then may be shown again as a new showing; the first is kept', async () => {
      const w = await world();
      const only = await candidate(w);
      const r = await requirement(w);
      await generate(r);
      await expireDueSuggestions(db(), later(7));
      // Inside the 14-day rest: nobody to show.
      expect(await generate(r, later(10))).toMatchObject({
        reason: 'NOBODY_ELIGIBLE',
      });
      // After it.
      expect(await generate(r, later(30))).toMatchObject({
        status: 'generated',
        shown: 1,
      });
      const [s] = await suggestions(r);
      expect(s).toMatchObject({ candidateId: only, status: 'SUGGESTED' });
      const shown = await exposures(r);
      expect(shown.map((e) => e.outcome)).toEqual(['EXPIRED', 'OPEN']);
      expect(s.currentExposureId).toBe(shown[1].id);
    });

    it('are withdrawn when the requirement closes; a person’s own suggestion is left alone', async () => {
      const w = await world();
      for (let i = 0; i < 3; i++) await candidate(w);
      const extra = await candidate(w, { languages: ['hi'] }); // the matcher would not pick this one
      const r = await requirement(w);
      await generate(r);
      await withGlobalScope(db(), (tx) =>
        tx.matchSuggestion.create({
          data: {
            requirementId: r,
            candidateId: extra,
            suggestedById: SYSTEM_MATCHER_ID,
            territoryId: w.territoryId,
            source: 'MANUAL',
          },
        }),
      );
      await withGlobalScope(db(), (tx) =>
        tx.requirement.update({ where: { id: r }, data: { status: 'CLOSED' } }),
      );
      expect(await generate(r, later(1))).toEqual({
        status: 'skipped',
        reason: 'REQUIREMENT_CLOSED',
        withdrawn: 3,
      });
      const rows = await db().matchSuggestion.findMany({
        where: { requirementId: r },
      });
      const auto = rows.filter((s) => s.source === 'AUTO');
      expect(
        auto.every(
          (s) =>
            s.status === 'WITHDRAWN' &&
            s.withdrawReasonCode === 'REQUIREMENT_CLOSED',
        ),
      ).toBe(true);
      expect(rows.find((s) => s.source === 'MANUAL')!.status).toBe('SUGGESTED');
      expect(
        (await exposures(r)).every(
          (e) =>
            e.outcome === 'WITHDRAWN' && e.reasonCode === 'REQUIREMENT_CLOSED',
        ),
      ).toBe(true);
    });

    it('for someone who has joined another job are taken back, not left to lapse', async () => {
      const w = await world();
      const person = await candidate(w);
      const first = await requirement(w);
      const second = await requirement(w);
      await generate(first);
      await generate(second);
      expect((await suggestions(second)).map((s) => s.status)).toEqual([
        'SUGGESTED',
      ]);
      // They join the first job.
      const placement = await withGlobalScope(db(), (tx) =>
        tx.placement.create({
          data: {
            candidateId: person,
            requirementId: first,
            territoryId: w.territoryId,
            centreId: w.centreId,
            stage: 'JOINED',
            joinedAt: NOW,
          },
        }),
      );
      await db().matchRefreshRequest.deleteMany({});
      await noteRequirementsForEvent(
        db(),
        'placement.joined',
        { placementId: placement.id },
        later(1),
      );
      const [other] = await suggestions(second);
      expect(other).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReasonCode: 'CANDIDATE_PLACED',
      });
      expect((await exposures(second))[0]).toMatchObject({
        outcome: 'WITHDRAWN',
        reasonCode: 'CANDIDATE_PLACED',
      });
      // The requirement that lost a candidate is looked at again.
      const noted = (await db().matchRefreshRequest.findMany({}))
        .map((n) => n.requirementId)
        .sort();
      expect(noted).toEqual([first, second].sort());
      // It says nothing against the suggestion: left out of learning.
      await computeRewards(db(), later(2));
      const label = await db().matchReward.findFirstOrThrow({
        where: { exposure: { suggestion: { requirementId: second } } },
      });
      expect(label).toMatchObject({ censored: true, reward: null });
    });

    it('the generator itself takes back suggestions for someone working elsewhere, if the event was missed', async () => {
      const w = await world();
      const person = await candidate(w);
      const first = await requirement(w);
      const second = await requirement(w);
      await generate(first);
      await generate(second);
      await withGlobalScope(db(), (tx) =>
        tx.placement.create({
          data: {
            candidateId: person,
            requirementId: first,
            territoryId: w.territoryId,
            stage: 'JOINED',
            joinedAt: NOW,
          },
        }),
      );
      expect(await generate(second, later(1))).toMatchObject({ withdrawn: 1 });
      expect((await suggestions(second))[0]).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReasonCode: 'CANDIDATE_PLACED',
      });
    });

    it('are withdrawn when the seats are filled', async () => {
      const w = await world();
      const ids = [];
      for (let i = 0; i < 4; i++) ids.push(await candidate(w));
      const r = await requirement(w);
      await generate(r);
      const rows = await suggestions(r);
      const hired = ids.find((id) => !rows.some((s) => s.candidateId === id))!;
      await withGlobalScope(db(), (tx) =>
        tx.placement.create({
          data: {
            candidateId: hired,
            requirementId: r,
            territoryId: w.territoryId,
            centreId: w.centreId,
            stage: 'JOINED',
            joinedAt: NOW,
          },
        }),
      );
      expect(await generate(r, later(1))).toMatchObject({
        reason: 'REQUIREMENT_FILLED',
        withdrawn: 3,
      });
      expect(
        (await suggestions(r)).every(
          (s) => s.withdrawReasonCode === 'REQUIREMENT_FILLED',
        ),
      ).toBe(true);
      // Passed over for someone else: that is a verdict, and counts as zero.
      await computeRewards(db(), later(2));
      const labels = await db().matchReward.findMany({
        where: { exposure: { suggestion: { requirementId: r } } },
      });
      expect(labels).toHaveLength(3);
      expect(
        labels.every(
          (l) => l.reward === 0 && !l.censored && l.status === 'FINAL',
        ),
      ).toBe(true);
    });
  });

  describe('keeping the matcher within bounds', () => {
    it('candidates the centre is already working on count: accepting does not bring three more', async () => {
      const w = await world();
      for (let i = 0; i < 9; i++) await candidate(w);
      const r = await requirement(w);
      await generate(r);
      for (const s of await suggestions(r))
        await request(http)
          .post(`/matching/suggestions/${s.id}/accept`)
          .set('authorization', `Bearer ${w.esm}`)
          .expect(201);
      // Three people in the centre's pipeline for one seat: enough.
      expect(await generate(r, later(1))).toMatchObject({
        status: 'skipped',
        reason: 'ENOUGH_OPEN',
      });
      expect(await slates(r)).toHaveLength(1);
    });

    it('stopping a territory takes back what the matcher has open there, and it is left out of learning', async () => {
      const w = await world();
      for (let i = 0; i < 3; i++) await candidate(w);
      const r = await requirement(w);
      await generate(r);
      await request(http)
        .post(`/matching/policy/${w.territoryId}/kill`)
        .set('authorization', `Bearer ${ops}`)
        .send({ note: 'bad suggestions reported' })
        .expect(200);
      const rows = await suggestions(r);
      expect(rows).toHaveLength(3);
      expect(
        rows.every(
          (s) =>
            s.status === 'WITHDRAWN' &&
            s.withdrawReasonCode === 'MATCHING_STOPPED',
        ),
      ).toBe(true);
      expect((await exposures(r)).every((e) => e.outcome === 'WITHDRAWN')).toBe(
        true,
      );
      // A centre can no longer act on them.
      await request(http)
        .post(`/matching/suggestions/${rows[0].id}/accept`)
        .set('authorization', `Bearer ${w.esm}`)
        .expect(400);
      await computeRewards(db(), later(1));
      const labels = await db().matchReward.findMany({
        where: { exposure: { suggestion: { requirementId: r } } },
      });
      expect(labels.every((l) => l.censored && l.reward === null)).toBe(true);
    });

    it('a suggestion left to lapse, then taken up by placing that person directly, is not labelled as ignored', async () => {
      const w = await world();
      const person = await candidate(w);
      const r = await requirement(w);
      await generate(r);
      await expireDueSuggestions(db(), later(7));
      await computeRewards(db(), later(8));
      const label = () =>
        db().matchReward.findFirstOrThrow({
          where: { exposure: { suggestion: { requirementId: r } } },
        });
      expect(await label()).toMatchObject({ status: 'FINAL', reward: 0 });
      // The centre places that very person for that very job, by hand.
      await withGlobalScope(db(), (tx) =>
        tx.placement.create({
          data: {
            candidateId: person,
            requirementId: r,
            territoryId: w.territoryId,
            centreId: w.centreId,
            stage: 'JOINED',
            joinedAt: later(9),
            createdAt: later(9),
          },
        }),
      );
      await computeRewards(db(), later(10));
      // Taken up after all: the join is being lived, the label is open again.
      expect(await label()).toMatchObject({
        status: 'OPEN',
        reward: null,
        joined: true,
        labelVersion: 2,
      });
    });

    it('a requirement that keeps failing does not hold up the others, is recorded, and is dropped after five tries', async () => {
      const w = await world();
      await candidate(w);
      const bad = await requirement(w);
      const good = await requirement(w);
      await db().matchRefreshRequest.deleteMany({});
      await db().matchRefreshRequest.createMany({
        data: [
          { requirementId: bad, reason: 'test', requestedAt: later(-2) },
          { requirementId: good, reason: 'test', requestedAt: later(-1) },
        ],
      });
      const failing: typeof generateForRequirement = (database, id, opts) => {
        if (id === bad) throw new Error('cannot generate');
        return generateForRequirement(database, id, opts);
      };
      const errors: string[] = [];
      const first = await runMatchingRound(db(), {
        now: NOW,
        limit: 10,
        generate: failing,
        onError: (id) => errors.push(id),
      });
      expect(first).toMatchObject({ looked: 1, generated: 1, failed: 1 });
      expect(errors).toEqual([bad]);
      // The good one was done; the bad one waits at the back of the line.
      const [note] = await db().matchRefreshRequest.findMany({});
      expect(note).toMatchObject({
        requirementId: bad,
        attempts: 1,
        requestedAt: NOW,
      });
      expect(
        await db().matchPolicyEvent.count({
          where: { territoryId: w.territoryId, kind: 'GENERATION_FAILED' },
        }),
      ).toBe(1);
      // Four more tries and it is dropped.
      for (let i = 1; i <= 4; i++)
        await runMatchingRound(db(), {
          now: later(i),
          limit: 10,
          generate: failing,
        });
      expect(await db().matchRefreshRequest.count()).toBe(0);
      expect(
        await db().matchPolicyEvent.count({
          where: { territoryId: w.territoryId, kind: 'GENERATION_FAILED' },
        }),
      ).toBe(5);
    });
  });

  describe('asking the matcher to look again', () => {
    it('Ops leaves a note; a centre may not; an unknown requirement is not found', async () => {
      const w = await world();
      const r = await requirement(w);
      await request(http)
        .post(`/matching/requirements/${r}/refresh`)
        .set('authorization', `Bearer ${ops}`)
        .expect(202);
      await request(http)
        .post(`/matching/requirements/${r}/refresh`)
        .set('authorization', `Bearer ${ops}`)
        .expect(202); // saying it twice leaves one note
      expect(
        await db().matchRefreshRequest.findMany({
          where: { requirementId: r },
        }),
      ).toHaveLength(1);
      await request(http)
        .post(`/matching/requirements/${r}/refresh`)
        .set('authorization', `Bearer ${w.esm}`)
        .expect(403);
      await request(http)
        .post(
          '/matching/requirements/00000000-0000-4000-8000-000000000000/refresh',
        )
        .set('authorization', `Bearer ${ops}`)
        .expect(404);
    });
  });

  describe('events and rounds', () => {
    const notes = (requirementIds: string[]) =>
      db().matchRefreshRequest.findMany({
        where: { requirementId: { in: requirementIds } },
      });
    /** Notes are shared by every suite; a round here looks only at its own. */
    const clearNotes = () => db().matchRefreshRequest.deleteMany({});

    it('a requirement event notes that requirement; delivered again, the one note is renewed', async () => {
      const w = await world();
      const r = await requirement(w);
      const payload = { requirementId: r, changed: ['headcount'] };
      expect(
        await noteRequirementsForEvent(
          db(),
          'requirement.updated',
          payload,
          NOW,
        ),
      ).toBe(1);
      expect(
        await noteRequirementsForEvent(
          db(),
          'requirement.updated',
          payload,
          later(1),
        ),
      ).toBe(0);
      const [note] = await notes([r]);
      expect(note.requestedAt).toEqual(later(1));
      // A round that read the first note clears only that one. News that
      // came while it was working is not lost with it.
      await db().matchRefreshRequest.deleteMany({
        where: { requirementId: r, requestedAt: NOW },
      });
      expect(await notes([r])).toHaveLength(1);
    });

    it('an approved candidate notes every open requirement in their territory, and no other', async () => {
      const w = await world();
      const elsewhere = await world();
      const a = await requirement(w);
      const b = await requirement(w);
      const closed = await requirement(w, { status: 'CLOSED' });
      const far = await requirement(elsewhere);
      const person = await candidate(w);
      await noteRequirementsForEvent(
        db(),
        'candidate.approved',
        { candidateId: person },
        NOW,
      );
      const noted = (await notes([a, b, closed, far]))
        .map((n) => n.requirementId)
        .sort();
      expect(noted).toEqual([a, b].sort());
    });

    it('a join or a verification notes the placement’s requirement', async () => {
      const w = await world();
      const r = await requirement(w);
      const person = await candidate(w);
      const placement = await withGlobalScope(db(), (tx) =>
        tx.placement.create({
          data: {
            candidateId: person,
            requirementId: r,
            territoryId: w.territoryId,
            stage: 'JOINED',
            joinedAt: NOW,
          },
        }),
      );
      for (const event of [
        'placement.joined',
        'verification.completed',
        'verification.corrected',
      ]) {
        await db().matchRefreshRequest.deleteMany({
          where: { requirementId: r },
        });
        await noteRequirementsForEvent(
          db(),
          event,
          { placementId: placement.id },
          NOW,
        );
        expect(await notes([r])).toHaveLength(1);
      }
    });

    it('an event with nothing to act on notes nothing', async () => {
      expect(
        await noteRequirementsForEvent(db(), 'requirement.updated', {}, NOW),
      ).toBe(0);
      expect(
        await noteRequirementsForEvent(
          db(),
          'candidate.approved',
          { candidateId: '00000000-0000-4000-8000-000000000000' },
          NOW,
        ),
      ).toBe(0);
      expect(
        await noteRequirementsForEvent(db(), 'placement.joined', null, NOW),
      ).toBe(0);
    });

    it('the nightly sweep notes open requirements only where the matcher runs', async () => {
      const on = await world();
      const stopped = await world({ killSwitch: true });
      const off = await seedOtherCentre();
      const a = await requirement(on);
      const b = await requirement(stopped);
      const c = await requirement({
        territoryId: off.territoryId,
        centreId: off.centreId,
        esm: '',
      });
      const d = await requirement(on, { status: 'CLOSED' });
      await noteAllOpenRequirements(db(), NOW);
      expect((await notes([a, b, c, d])).map((n) => n.requirementId)).toEqual([
        a,
      ]);
    });

    it('a round lapses what is due, looks at what is noted, and clears the notes it handled', async () => {
      const w = await world();
      for (let i = 0; i < 4; i++) await candidate(w);
      const r = await requirement(w);
      await clearNotes();
      await noteRequirementsForEvent(
        db(),
        'requirement.created',
        { requirementId: r },
        NOW,
      );
      const round = await runMatchingRound(db(), { now: NOW, limit: 10 });
      expect(round).toMatchObject({ looked: 1, generated: 1, failed: 0 });
      expect(await suggestions(r)).toHaveLength(3);
      expect((await slates(r))[0].trigger).toBe('requirement.created');
      expect(await notes([r])).toEqual([]);
      // Nothing noted: a later round only lapses.
      const idle = await runMatchingRound(db(), { now: later(7), limit: 10 });
      expect(idle).toMatchObject({ looked: 0, generated: 0 });
      expect(idle.expired).toBeGreaterThanOrEqual(3);
    });

    it('a round takes a few at a time, oldest note first', async () => {
      const w = await world();
      await candidate(w);
      const first = await requirement(w);
      const second = await requirement(w);
      const third = await requirement(w);
      await clearNotes();
      await noteRequirementsForEvent(
        db(),
        'requirement.created',
        { requirementId: first },
        later(-3),
      );
      await noteRequirementsForEvent(
        db(),
        'requirement.created',
        { requirementId: second },
        later(-2),
      );
      await noteRequirementsForEvent(
        db(),
        'requirement.created',
        { requirementId: third },
        later(-1),
      );
      expect(
        await runMatchingRound(db(), { now: NOW, limit: 2 }),
      ).toMatchObject({ looked: 2 });
      expect(
        (await notes([first, second, third])).map((n) => n.requirementId),
      ).toEqual([third]);
    });

    it('a note for a requirement that no longer exists is cleared, and the others are still looked at', async () => {
      const w = await world();
      await candidate(w);
      const good = await requirement(w);
      const gone = '00000000-0000-4000-8000-00000000dead';
      await clearNotes();
      await db().matchRefreshRequest.createMany({
        data: [
          { requirementId: gone, reason: 'test', requestedAt: later(-2) },
          { requirementId: good, reason: 'test', requestedAt: later(-1) },
        ],
      });
      const errors: string[] = [];
      const round = await runMatchingRound(db(), {
        now: NOW,
        limit: 10,
        onError: (id) => errors.push(id),
      });
      expect(round).toMatchObject({ looked: 2, generated: 1, failed: 0 });
      expect(errors).toEqual([]);
      expect(await notes([gone, good])).toEqual([]);
    });
  });

  describe('what a showing was worth, and the figures', () => {
    const rewards = (requirementId: string) =>
      db().matchReward.findMany({
        where: { exposure: { suggestion: { requirementId } } },
        include: { exposure: { select: { outcome: true } } },
        orderBy: { exposureId: 'asc' },
      });
    const metrics = (token: string, territoryId: string) =>
      request(http)
        .get(
          `/matching/metrics?territoryId=${territoryId}&from=2026-12-01&to=2027-06-30`,
        )
        .set('authorization', `Bearer ${token}`);

    /** One accepted and joined, one dismissed, one left to lapse. */
    async function lived(w: World) {
      for (let i = 0; i < 3; i++) await candidate(w);
      const r = await requirement(w);
      await generate(r);
      const [a, b] = await suggestions(r);
      await request(http)
        .post(`/matching/suggestions/${a.id}/accept`)
        .set('authorization', `Bearer ${w.esm}`)
        .expect(201);
      await request(http)
        .post(`/matching/suggestions/${b.id}/dismiss`)
        .set('authorization', `Bearer ${w.esm}`)
        .expect(201);
      await expireDueSuggestions(db(), later(7));
      const staff = await db().user.findFirstOrThrow({
        where: { centreMemberships: { some: { centreId: w.centreId } } },
      });
      // Joined 7 December; worked December and January, left in February.
      const placement = await withGlobalScope(db(), async (tx) => {
        const p = await tx.placement.findFirstOrThrow({
          where: { requirementId: r, candidateId: a.candidateId },
        });
        return tx.placement.update({
          where: { id: p.id },
          data: { stage: 'JOINED', joinedAt: NOW },
        });
      });
      for (const [period, outcome] of [
        ['2026-12', 'ACTIVE'],
        ['2027-01', 'ACTIVE'],
        ['2027-02', 'LEFT'],
      ] as const)
        await db().verification.create({
          data: {
            placementId: placement.id,
            period,
            outcome,
            submittedById: staff.id,
          },
        });
      return r;
    }

    it('labels each showing: months worked, zero for turned down or ignored', async () => {
      const w = await world();
      const r = await lived(w);
      const of = async (outcome: string) =>
        (await rewards(r)).find((l) => l.exposure.outcome === outcome)!;

      // Mid-January: the join is still being lived.
      await computeRewards(db(), new Date('2027-01-15T06:00:00Z'));
      expect(await of('ACCEPTED')).toMatchObject({
        status: 'OPEN',
        reward: null,
        joined: true,
        m1: 1,
        m2: 1,
        m3: 0,
      });
      expect(await of('DISMISSED')).toMatchObject({
        status: 'FINAL',
        reward: 0,
        joined: false,
        censored: false,
      });
      expect(await of('EXPIRED')).toMatchObject({ status: 'FINAL', reward: 0 });

      // March: the three months are over, still correctable.
      await computeRewards(db(), new Date('2027-03-10T06:00:00Z'));
      expect(await of('ACCEPTED')).toMatchObject({
        status: 'PROVISIONAL',
        reward: 2,
        labelVersion: 2,
      });

      // May: settled. Running it again changes nothing.
      await computeRewards(db(), new Date('2027-05-10T06:00:00Z'));
      expect(await of('ACCEPTED')).toMatchObject({
        status: 'FINAL',
        reward: 2,
        labelVersion: 3,
      });
      await computeRewards(db(), new Date('2027-05-10T06:00:00Z'));
      expect(await of('ACCEPTED')).toMatchObject({ labelVersion: 3 });
      expect(await of('DISMISSED')).toMatchObject({ labelVersion: 1 });
    });

    it('a showing withdrawn because the requirement closed is left out of learning', async () => {
      const w = await world();
      await candidate(w);
      const r = await requirement(w);
      await generate(r);
      await withGlobalScope(db(), (tx) =>
        tx.requirement.update({ where: { id: r }, data: { status: 'CLOSED' } }),
      );
      await generate(r, later(1));
      await computeRewards(db(), later(2));
      expect(await rewards(r)).toMatchObject([
        { status: 'FINAL', censored: true, reward: null },
      ]);
    });

    it('the figures per territory and arm add up', async () => {
      const w = await world();
      await lived(w);
      await computeRewards(db(), new Date('2027-05-10T06:00:00Z'));
      const res = await metrics(ops, w.territoryId).expect(200);
      const body = res.body as {
        from: string;
        to: string;
        items: Record<string, unknown>[];
      };
      expect(body).toMatchObject({ from: '2026-12-01', to: '2027-06-30' });
      expect(body.items).toHaveLength(1);
      expect(body.items[0]).toMatchObject({
        territoryId: w.territoryId,
        slates: 1,
        shown: 3,
        open: 0,
        accepted: 1,
        dismissed: 1,
        expired: 1,
        withdrawn: 0,
        joined: 1,
        matured: 3,
        rewardMonths: 2,
        suppressed: false,
      });
      expect(body.items[0].meanReward).toBeCloseTo(2 / 3, 9);
      // A window that does not hold the showings holds nothing.
      const empty = await request(http)
        .get(
          `/matching/metrics?territoryId=${w.territoryId}&from=2026-01-01&to=2026-01-31`,
        )
        .set('authorization', `Bearer ${ops}`)
        .expect(200);
      expect((empty.body as { items: unknown[] }).items).toEqual([]);
    });

    it('a reader who may only look does not see small counts, or a mean that gives one away', async () => {
      const w = await world();
      await lived(w);
      await computeRewards(db(), new Date('2027-05-10T06:00:00Z'));
      const manager = await seedUser({ roles: ['ESM_MANAGER'] });
      const res = await metrics(
        await login(app, manager.email),
        w.territoryId,
      ).expect(200);
      expect((res.body as { items: unknown[] }).items[0]).toMatchObject({
        shown: null,
        accepted: null,
        joined: null,
        matured: null,
        rewardMonths: null,
        meanReward: null,
        open: 0, // zero is not a small count
        withdrawn: 0,
        suppressed: true,
      });
    });

    it('centres and contractors cannot read the figures; a bad date is refused', async () => {
      const w = await world();
      await metrics(w.esm, w.territoryId).expect(403);
      await metrics(
        await login(app, 'contractor@dev.local'),
        w.territoryId,
      ).expect(403);
      await request(http)
        .get('/matching/metrics?from=yesterday')
        .set('authorization', `Bearer ${ops}`)
        .expect(400);
    });
  });

  describe('erasing a candidate', () => {
    const labelsOf = (candidateId: string) =>
      db().matchReward.count({
        where: { exposure: { suggestion: { candidateId } } },
      });
    const erase = (candidateId: string) =>
      request(http)
        .post('/audit/decisions/erase')
        .set('authorization', `Bearer ${root}`)
        .send({ subjectType: 'candidate', subjectId: candidateId })
        .expect(200);

    it('removes what the matcher logged about them: features, scores, reasons, labels', async () => {
      const w = await world();
      const person = await candidate(w);
      const r = await requirement(w);
      await generate(r);
      const [s0] = await suggestions(r);
      await request(http)
        .post(`/matching/suggestions/${s0.id}/dismiss`)
        .set('authorization', `Bearer ${w.esm}`)
        .send({ reasonCode: 'OTHER', note: 'moving away' })
        .expect(201);
      await computeRewards(db(), later(1));
      const before = (await slates(r))[0].items[0];
      expect(before.features).not.toBeNull();
      expect(await labelsOf(person)).toBe(1);

      await erase(person);

      const after = (await slates(r))[0].items[0];
      expect(after).toMatchObject({
        features: null,
        ruleScore: null,
        policyScore: null,
      });
      expect(after.erasedAt).not.toBeNull();
      // What was shown and with what chance stays, as a record of what the
      // matcher did.
      expect(after).toMatchObject({
        shown: before.shown,
        propensity: before.propensity,
      });
      const [s1] = await suggestions(r);
      expect(s1).toMatchObject({ explanation: null, dismissNote: null });
      // Their label, which says how long they stayed, is gone and is not
      // made again.
      expect(await labelsOf(person)).toBe(0);
      await computeRewards(db(), later(2));
      expect(await labelsOf(person)).toBe(0);
    });

    it('is lasting: they are still suggested for jobs, but nothing derived from them is logged again', async () => {
      const w = await world();
      const person = await candidate(w);
      await erase(person);
      const row = await withGlobalScope(db(), (tx) =>
        tx.candidate.findUniqueOrThrow({ where: { id: person } }),
      );
      expect(row.matchingDataErasedAt).not.toBeNull();

      const r = await requirement(w);
      expect(await generate(r)).toMatchObject({
        status: 'generated',
        shown: 1,
      });
      const [s1] = await suggestions(r);
      expect(s1).toMatchObject({
        candidateId: person,
        status: 'SUGGESTED',
        explanation: null,
      });
      const [item] = (await slates(r))[0].items;
      expect(item).toMatchObject({
        shown: true,
        features: null,
        ruleScore: null,
        policyScore: null,
      });
      expect(item.erasedAt).not.toBeNull();
      expect(item.propensity).toBeGreaterThan(0);
      await computeRewards(db(), later(1));
      expect(await labelsOf(person)).toBe(0);
    });
  });

  describe('what the database itself refuses', () => {
    async function logged() {
      const w = await world();
      for (let i = 0; i < 4; i++) await candidate(w);
      const r = await requirement(w);
      await generate(r);
      const [slate] = await slates(r);
      const [exposure] = await exposures(r);
      return { slate, item: slate.items[0], exposure };
    }

    it('changing or deleting a slate', async () => {
      const { slate } = await logged();
      await expect(
        db().matchSlate.update({ where: { id: slate.id }, data: { k: 9 } }),
      ).rejects.toThrow(/append-only/);
      await expect(
        db().matchSlate.delete({ where: { id: slate.id } }),
      ).rejects.toThrow(/never deleted/);
    });

    it('rewriting what was shown, or the chance it had', async () => {
      const { item } = await logged();
      await expect(
        db().matchSlateItem.update({
          where: { id: item.id },
          data: { propensity: 0.5 },
        }),
      ).rejects.toThrow(/only erasure may change a row/);
      await expect(
        db().matchSlateItem.update({
          where: { id: item.id },
          data: { shown: !item.shown, position: item.shown ? null : 1 },
        }),
      ).rejects.toThrow(/only erasure may change a row/);
      await expect(
        db().matchSlateItem.delete({ where: { id: item.id } }),
      ).rejects.toThrow(/never deleted/);
    });

    it('a chance of zero', async () => {
      const { slate, item } = await logged();
      await expect(
        db().matchSlateItem.create({
          data: {
            slateId: slate.id,
            territoryId: slate.territoryId,
            subjectKey: item.subjectKey,
            baseRank: 99,
            shown: false,
            explored: false,
            propensity: 0,
          },
        }),
      ).rejects.toThrow(/MatchSlateItem_propensity_range/);
    });

    it('an outcome written twice', async () => {
      const { exposure } = await logged();
      await db().matchExposure.update({
        where: { id: exposure.id },
        data: { outcome: 'EXPIRED', outcomeAt: NOW },
      });
      await expect(
        db().matchExposure.update({
          where: { id: exposure.id },
          data: { outcome: 'ACCEPTED' },
        }),
      ).rejects.toThrow(/an outcome is written once/);
    });
  });

  it('the audit chain stays intact', async () => {
    const [chain] = await db().$queryRaw<
      { broken: bigint | null }[]
    >`SELECT audit_chain_verify() AS broken`;
    expect(chain.broken).toBeNull();
  });
});
