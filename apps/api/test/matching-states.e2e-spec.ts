import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  createApp,
  db,
  login,
  RUN,
  seedOtherCentre,
  seedPlaceablePair,
  seedPortalUser,
  teardown,
} from './helpers';

interface Suggestion {
  id: string;
  status: string;
  source: string;
  territoryId: string | null;
  decidedById: string | null;
  decidedAt: string | null;
  dismissReasonCode: string | null;
  dismissNote: string | null;
}
interface Pair {
  candidateId: string;
  requirementId: string;
  territoryId: string;
}

/**
 * The life of a suggestion (ADR-0021).
 *
 * One row per pair, kept for good and fenced to its territory. It is decided
 * once, by someone, at a time, optionally with a reason. A suggestion that
 * lapsed or was withdrawn can be opened again; a decided one cannot.
 */
describe('matching: the life of a suggestion (e2e)', () => {
  let app: INestApplication<App>;
  let http: App;
  let ops: string;
  let esm: string;
  let otherEsm: string;
  let root: string;
  let esmId: string;

  const as = (token: string) => ({ authorization: `Bearer ${token}` });

  async function open(pair?: Pair): Promise<{ s: Suggestion; pair: Pair }> {
    const p = pair ?? (await seedPlaceablePair());
    const res = await request(http)
      .post('/matching/suggestions')
      .set(as(ops))
      .send({ requirementId: p.requirementId, candidateId: p.candidateId })
      .expect(201);
    return { s: res.body as Suggestion, pair: p };
  }

  const dismiss = (id: string, token: string, body?: object) =>
    request(http)
      .post(`/matching/suggestions/${id}/dismiss`)
      .set(as(token))
      .send(body);

  const accept = (id: string, token: string) =>
    request(http).post(`/matching/suggestions/${id}/accept`).set(as(token));

  const row = (id: string) =>
    db().matchSuggestion.findUniqueOrThrow({ where: { id } });

  const audits = (id: string, action: string) =>
    db().auditLog.findMany({ where: { action, entityId: id } });

  /** What the matcher will do: mark an open suggestion lapsed. */
  const lapse = (id: string) =>
    db().matchSuggestion.update({ where: { id }, data: { status: 'EXPIRED' } });

  beforeAll(async () => {
    app = await createApp();
    http = app.getHttpServer();
    const other = await seedOtherCentre();
    const otherUser = await seedPortalUser({
      roles: ['ESM_CENTRE'],
      centreId: other.centreId,
    });
    [ops, esm, otherEsm, root] = await Promise.all([
      login(app, 'ops@dev.local'),
      login(app, 'esm@dev.local'),
      login(app, otherUser.email),
      login(app, 'root@dev.local'),
    ]);
    esmId = (
      await db().user.findUniqueOrThrow({ where: { email: 'esm@dev.local' } })
    ).id;
  });
  afterAll(async () => {
    await teardown(app);
  });

  describe('a decision records who, when and why', () => {
    it('a proposal carries its territory and is marked as made by a person', async () => {
      const { s, pair } = await open();
      expect(s.territoryId).toBe(pair.territoryId);
      expect(s.source).toBe('MANUAL');
      expect(s.decidedAt).toBeNull();
    });

    it('accepting records the person and the time', async () => {
      const { s } = await open();
      const res = await accept(s.id, esm).expect(201);
      const body = res.body as Suggestion;
      expect(body.status).toBe('ACCEPTED');
      expect(body.decidedById).toBe(esmId);
      expect(body.decidedAt).not.toBeNull();
    });

    it('dismissing may say why; the code is audited, the note is not', async () => {
      const { s } = await open();
      const res = await dismiss(s.id, esm, {
        reasonCode: 'LOCATION_TOO_FAR',
        note: 'prefers the south side',
      }).expect(201);
      expect(res.body).toMatchObject({
        status: 'DISMISSED',
        decidedById: esmId,
        dismissReasonCode: 'LOCATION_TOO_FAR',
        dismissNote: 'prefers the south side',
      });
      const [audit] = await audits(s.id, 'match.dismiss');
      expect(audit.data).toEqual({ reasonCode: 'LOCATION_TOO_FAR' });
      const decision = await db().decisionEvent.findFirstOrThrow({
        where: { decisionType: 'MATCHING', label: 'dismissed' },
        orderBy: { at: 'desc' },
      });
      expect(decision.context).toMatchObject({
        source: 'MANUAL',
        reasonCode: 'LOCATION_TOO_FAR',
      });
      expect(JSON.stringify(decision.context)).not.toContain('south side');
    });

    it('dismissing without a reason still works, as before', async () => {
      const { s } = await open();
      const res = await dismiss(s.id, esm).expect(201);
      expect((res.body as Suggestion).dismissReasonCode).toBeNull();
    });

    it('a reason outside the list is refused and the suggestion stays open', async () => {
      const { s } = await open();
      await dismiss(s.id, esm, { reasonCode: 'BAD_VIBES' }).expect(400);
      expect((await row(s.id)).status).toBe('SUGGESTED');
    });

    it('the same person dismissing again gets the same result; the first reason stands', async () => {
      const { s } = await open();
      await dismiss(s.id, esm, { reasonCode: 'NOT_REACHABLE' }).expect(201);
      const again = await dismiss(s.id, esm, {
        reasonCode: 'SALARY_MISMATCH',
      }).expect(201);
      expect((again.body as Suggestion).dismissReasonCode).toBe(
        'NOT_REACHABLE',
      );
      expect(await audits(s.id, 'match.dismiss')).toHaveLength(1);
      // Someone else finds it already decided.
      await dismiss(s.id, ops).expect(400);
    });
  });

  describe('a centre works only its own territory', () => {
    it('another territory can neither accept, dismiss nor list the suggestion', async () => {
      const { s } = await open();
      await accept(s.id, otherEsm).expect(404);
      await dismiss(s.id, otherEsm).expect(404);
      const list = await request(http)
        .get('/matching/suggestions?limit=100')
        .set(as(otherEsm))
        .expect(200);
      const items = (list.body as { items: Suggestion[] }).items;
      expect(items.some((i) => i.id === s.id)).toBe(false);
      expect((await row(s.id)).status).toBe('SUGGESTED');
    });
  });

  describe('lapsed and withdrawn suggestions', () => {
    it('are left out of the list unless asked for', async () => {
      const { s, pair } = await open();
      await lapse(s.id);
      const q = `requirementId=${pair.requirementId}`;
      const usual = await request(http)
        .get(`/matching/suggestions?${q}`)
        .set(as(esm))
        .expect(200);
      expect((usual.body as { items: Suggestion[] }).items).toEqual([]);
      const asked = await request(http)
        .get(`/matching/suggestions?${q}&status=EXPIRED`)
        .set(as(esm))
        .expect(200);
      expect(
        (asked.body as { items: Suggestion[] }).items.map((i) => i.id),
      ).toEqual([s.id]);
    });

    it('cannot be accepted or dismissed', async () => {
      const { s } = await open();
      await lapse(s.id);
      await accept(s.id, esm).expect(400);
      await dismiss(s.id, esm).expect(400);
    });

    it('are opened again when proposed again, and the audit row says so', async () => {
      const { s, pair } = await open();
      await lapse(s.id);
      const { s: again } = await open(pair);
      expect(again.id).toBe(s.id);
      expect(again.status).toBe('SUGGESTED');
      const trail = await audits(s.id, 'match.suggest');
      expect(trail).toHaveLength(2);
      expect(trail.map((a) => a.data)).toContainEqual({ reopened: true });
      await accept(s.id, esm).expect(201);
    });

    it('the list can be narrowed to suggestions made by a person or by the matcher', async () => {
      const { s, pair } = await open();
      const q = `requirementId=${pair.requirementId}`;
      const manual = await request(http)
        .get(`/matching/suggestions?${q}&source=MANUAL`)
        .set(as(ops))
        .expect(200);
      expect(
        (manual.body as { items: Suggestion[] }).items.map((i) => i.id),
      ).toEqual([s.id]);
      const auto = await request(http)
        .get(`/matching/suggestions?${q}&source=AUTO`)
        .set(as(ops))
        .expect(200);
      expect((auto.body as { items: Suggestion[] }).items).toEqual([]);
    });
  });

  it('erasing a candidate removes the note written about them', async () => {
    const { s, pair } = await open();
    await dismiss(s.id, esm, {
      reasonCode: 'OTHER',
      note: 'said they are moving away',
    }).expect(201);
    await request(http)
      .post('/audit/decisions/erase')
      .set(as(root))
      .send({ subjectType: 'candidate', subjectId: pair.candidateId })
      .expect(200);
    const after = await row(s.id);
    expect(after.dismissNote).toBeNull();
    expect(after.dismissReasonCode).toBe('OTHER'); // the code is not personal
  });

  describe('what the database itself refuses', () => {
    it('deleting a suggestion', async () => {
      const { s } = await open();
      await expect(
        db().matchSuggestion.delete({ where: { id: s.id } }),
      ).rejects.toThrow(/never deleted/);
    });

    it('pointing a suggestion at another candidate', async () => {
      const { s } = await open();
      const elsewhere = await seedPlaceablePair();
      await expect(
        db().matchSuggestion.update({
          where: { id: s.id },
          data: { candidateId: elsewhere.candidateId },
        }),
      ).rejects.toThrow(/the pair cannot change/);
    });

    it('reopening a decided suggestion, or deciding it a second way', async () => {
      const { s } = await open();
      await accept(s.id, esm).expect(201);
      await expect(
        db().matchSuggestion.update({
          where: { id: s.id },
          data: { status: 'SUGGESTED', decidedAt: null, decidedById: null },
        }),
      ).rejects.toThrow(/ACCEPTED to SUGGESTED is not allowed/);
      await expect(
        db().matchSuggestion.update({
          where: { id: s.id },
          data: { status: 'DISMISSED' },
        }),
      ).rejects.toThrow(/ACCEPTED to DISMISSED is not allowed/);
    });

    it('rewriting who decided, or why', async () => {
      const { s } = await open();
      await dismiss(s.id, esm, { reasonCode: 'NOT_INTERESTED' }).expect(201);
      await expect(
        db().matchSuggestion.update({
          where: { id: s.id },
          data: { dismissReasonCode: 'OTHER' },
        }),
      ).rejects.toThrow(/a decided suggestion is not changed/);
    });

    it('an open suggestion with no territory', async () => {
      const pair = await seedPlaceablePair();
      await expect(
        db().matchSuggestion.create({
          data: {
            requirementId: pair.requirementId,
            candidateId: pair.candidateId,
            suggestedById: esmId,
          },
        }),
      ).rejects.toThrow(/MatchSuggestion_open_has_territory/);
    });

    it('a decided status without a decision time, and a reason on an undecided row', async () => {
      const { s } = await open();
      await expect(
        db().matchSuggestion.update({
          where: { id: s.id },
          data: { status: 'ACCEPTED' },
        }),
      ).rejects.toThrow(/MatchSuggestion_decided_shape/);
      await expect(
        db().matchSuggestion.update({
          where: { id: s.id },
          data: { dismissReasonCode: 'OTHER' },
        }),
      ).rejects.toThrow(/MatchSuggestion_reason_shape/);
    });

    it('a role under row security reading another territory', async () => {
      const { s, pair } = await open();
      const other = await seedOtherCentre();
      const role = `e2e_rls_${RUN}`;
      await db().$executeRawUnsafe(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER`);
      await db().$executeRawUnsafe(
        `GRANT SELECT ON "MatchSuggestion" TO ${role}`,
      );
      // The e2e connection is a superuser and bypasses row security, so the
      // read is made as a role that does not.
      const visibleTo = (territoryIds: string) =>
        db().$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
          await tx.$executeRawUnsafe(
            `SET LOCAL app.territory_ids = '${territoryIds}'`,
          );
          return tx.$queryRaw<
            { id: string }[]
          >`SELECT "id" FROM "MatchSuggestion" WHERE "id" = ${s.id}`;
        });
      expect(await visibleTo(pair.territoryId)).toHaveLength(1);
      expect(await visibleTo(other.territoryId)).toHaveLength(0);
      expect(await visibleTo('')).toHaveLength(0); // no scope: nothing
    });
  });

  it('the audit chain stays intact', async () => {
    const [chain] = await db().$queryRaw<
      { broken: bigint | null }[]
    >`SELECT audit_chain_verify() AS broken`;
    expect(chain.broken).toBeNull();
  });
});
