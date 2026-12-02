import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  createApp,
  currentFact,
  db,
  FakeClock,
  holdPeriodLock,
  login,
  RUN,
  seedBillablePlacement,
  seedIds,
  seedSupersedingFact,
  teardown,
} from './helpers';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * ADR-0015: a wrong verification fact is corrected by a new fact that
 * supersedes it. This suite pins the model (what the database allows) and
 * that every reader of facts sees a corrected person-month once, with its
 * latest outcome. Facts are superseded here by direct insert; the correction
 * API has its own suite. Periods: 2097-xx, owned by this suite.
 */
describe('verification facts: supersession (e2e)', () => {
  let app: INestApplication<App>;
  let http: App;
  let esm: string;
  let ops: string;
  let finance: string;
  // Every 2097 month used below has ended.
  const clock = new FakeClock('2097-11-15T06:00:00Z');

  const run = (period: string, key: string) =>
    request(http)
      .post('/billing/runs')
      .set('authorization', `Bearer ${finance}`)
      .send({ period, idempotencyKey: `${key}-${RUN}` });

  beforeAll(async () => {
    app = await createApp({ clock });
    http = app.getHttpServer();
    [esm, ops, finance] = await Promise.all([
      login(app, 'esm@dev.local'),
      login(app, 'ops@dev.local'),
      login(app, 'finance@dev.local'),
    ]);
  });
  afterAll(async () => {
    await teardown(app);
  });

  describe('what the database allows', () => {
    const PERIOD = '2097-01';

    it('facts still cannot be edited or deleted', async () => {
      const { placementId } = await seedBillablePlacement(PERIOD);
      const fact = await currentFact(placementId, PERIOD);
      await expect(
        db().verification.update({
          where: { id: fact.id },
          data: { outcome: 'LEFT' },
        }),
      ).rejects.toThrow(/append-only/);
      await expect(
        db().verification.delete({ where: { id: fact.id } }),
      ).rejects.toThrow(/append-only/);
    });

    it('a superseding fact becomes the current one; the original stays', async () => {
      const { placementId } = await seedBillablePlacement(PERIOD);
      const original = await currentFact(placementId, PERIOD);
      const corrected = await seedSupersedingFact(placementId, PERIOD, 'LEFT');
      expect(corrected.revision).toBe(2);
      expect((await currentFact(placementId, PERIOD)).id).toBe(corrected.id);
      const all = await db().verification.findMany({
        where: { placementId, period: PERIOD },
        orderBy: { revision: 'asc' },
      });
      expect(all.map((f) => [f.id, f.outcome])).toEqual([
        [original.id, 'ACTIVE'],
        [corrected.id, 'LEFT'],
      ]);
    });

    it('a fact can be superseded only once', async () => {
      const { placementId } = await seedBillablePlacement(PERIOD);
      const original = await currentFact(placementId, PERIOD);
      await seedSupersedingFact(placementId, PERIOD, 'LEFT');
      // A second, otherwise valid, correction of the same original fact.
      const second = await db().verificationCorrection.create({
        data: {
          placementId,
          period: PERIOD,
          targetVerificationId: original.id,
          fromOutcome: 'ACTIVE',
          toOutcome: 'WON_BACK',
          direction: 'NEUTRAL',
          status: 'APPLIED',
          reasonCode: 'DATA_ENTRY_ERROR',
          requestedById: original.submittedById,
          idempotencyKey: `sup-twice-${RUN}`,
        },
      });
      await expect(
        db().verification.create({
          data: {
            placementId,
            period: PERIOD,
            outcome: 'WON_BACK',
            submittedById: original.submittedById,
            revision: 2,
            supersedesId: original.id, // already superseded
            correctionId: second.id,
          },
        }),
      ).rejects.toMatchObject({ code: 'P2002' });
    });

    it('a superseding fact must continue its own chain', async () => {
      const a = await seedBillablePlacement(PERIOD);
      const b = await seedBillablePlacement(PERIOD);
      const factA = await currentFact(a.placementId, PERIOD);
      const base = {
        period: PERIOD,
        submittedById: factA.submittedById,
        supersedesId: factA.id,
      };
      // Another placement's fact.
      await expect(
        db().verification.create({
          data: {
            ...base,
            placementId: b.placementId,
            outcome: 'LEFT',
            revision: 2,
          },
        }),
      ).rejects.toThrow(/same placement and period/);
      // Another period.
      await expect(
        db().verification.create({
          data: {
            ...base,
            placementId: a.placementId,
            period: '2097-02',
            outcome: 'LEFT',
            revision: 2,
          },
        }),
      ).rejects.toThrow(/same placement and period/);
      // Skipping a revision.
      await expect(
        db().verification.create({
          data: {
            ...base,
            placementId: a.placementId,
            outcome: 'LEFT',
            revision: 3,
          },
        }),
      ).rejects.toThrow(/revision must be 2/);
      // Not actually changing anything.
      await expect(
        db().verification.create({
          data: {
            ...base,
            placementId: a.placementId,
            outcome: 'ACTIVE',
            revision: 2,
          },
        }),
      ).rejects.toThrow(/must change the outcome/);
      // A later revision that supersedes nothing.
      await expect(
        db().verification.create({
          data: {
            placementId: a.placementId,
            period: PERIOD,
            outcome: 'LEFT',
            submittedById: factA.submittedById,
            revision: 2,
          },
        }),
      ).rejects.toThrow(/Verification_revision_shape/);
    });
  });

  describe('readers use the current fact', () => {
    it('billing: an ACTIVE corrected to LEFT is not billed', async () => {
      const PERIOD = '2097-02';
      const { placementId } = await seedBillablePlacement(PERIOD);
      await seedSupersedingFact(placementId, PERIOD, 'LEFT');
      const res = await run(PERIOD, 'sup-down').expect(201);
      expect((res.body as { linesWritten: number }).linesWritten).toBe(0);
      expect(await db().ledgerEntry.count({ where: { period: PERIOD } })).toBe(
        0,
      );
    });

    it('billing: a LEFT corrected to ACTIVE is billed once', async () => {
      const PERIOD = '2097-03';
      const { placementId } = await seedBillablePlacement(PERIOD, {
        outcome: 'LEFT',
      });
      await seedSupersedingFact(placementId, PERIOD, 'ACTIVE');
      const res = await run(PERIOD, 'sup-up').expect(201);
      expect((res.body as { linesWritten: number }).linesWritten).toBe(2);
      expect(
        await db().ledgerEntry.count({
          where: { period: PERIOD, placementId },
        }),
      ).toBe(2);
    });

    it('win-back list follows corrections, including a corrected-away WON_BACK', async () => {
      const LEFT_IN = '2097-04';
      const LATER = '2097-05';
      const winback = async (): Promise<string[]> => {
        const res = await request(http)
          .get(`/verifications/winback?period=${LEFT_IN}`)
          .set('authorization', `Bearer ${esm}`)
          .expect(200);
        return (res.body as { items: { placementId: string }[] }).items.map(
          (i) => i.placementId,
        );
      };

      // LEFT corrected to ACTIVE: never left.
      const stayed = await seedBillablePlacement(LEFT_IN, { outcome: 'LEFT' });
      await seedSupersedingFact(stayed.placementId, LEFT_IN, 'ACTIVE');
      // ACTIVE corrected to LEFT: did leave.
      const left = await seedBillablePlacement(LEFT_IN);
      await seedSupersedingFact(left.placementId, LEFT_IN, 'LEFT');
      // LEFT, then WON_BACK next month that was corrected to LEFT: still gone.
      const notBack = await seedBillablePlacement(LEFT_IN, { outcome: 'LEFT' });
      const fact = await currentFact(notBack.placementId, LEFT_IN);
      await db().verification.create({
        data: {
          placementId: notBack.placementId,
          period: LATER,
          outcome: 'WON_BACK',
          submittedById: fact.submittedById,
        },
      });
      expect(await winback()).not.toContain(notBack.placementId); // won back
      await seedSupersedingFact(notBack.placementId, LATER, 'LEFT');

      const list = await winback();
      expect(list).not.toContain(stayed.placementId);
      expect(list).toContain(left.placementId);
      expect(list).toContain(notBack.placementId);
    });

    it('due list: a corrected month still counts as verified', async () => {
      const PERIOD = '2097-06';
      const { placementId } = await seedBillablePlacement(PERIOD);
      await seedSupersedingFact(placementId, PERIOD, 'LEFT');
      const res = await request(http)
        .get(`/verifications/due?period=${PERIOD}`)
        .set('authorization', `Bearer ${esm}`)
        .expect(200);
      const ids = (res.body as { items: { id: string }[] }).items.map(
        (p) => p.id,
      );
      expect(ids).not.toContain(placementId);
    });

    it('analytics counts a corrected person-month once, under its latest outcome', async () => {
      const PERIOD = '2097-07';
      const { placementId } = await seedBillablePlacement(PERIOD);
      await seedSupersedingFact(placementId, PERIOD, 'LEFT');
      await seedBillablePlacement(PERIOD); // an untouched ACTIVE
      const res = await request(http)
        .get(`/analytics/overview?period=${PERIOD}`)
        .set('authorization', `Bearer ${ops}`)
        .expect(200);
      const byOutcome = Object.fromEntries(
        (
          res.body as {
            verification: { thisPeriod: { outcome: string; _count: number }[] };
          }
        ).verification.thisPeriod.map((r) => [r.outcome, r._count]),
      );
      expect(byOutcome).toEqual({ ACTIVE: 1, LEFT: 1 });
    });

    it('centre summary counts a corrected person-month once', async () => {
      const PERIOD = '2097-08';
      const { centreId } = await seedIds();
      const count = async (): Promise<number> => {
        const res = await request(http)
          .get(`/centres/${centreId}/summary`)
          .set('authorization', `Bearer ${ops}`)
          .expect(200);
        return (res.body as { verifications: number }).verifications;
      };
      const before = await count();
      const { placementId } = await seedBillablePlacement(PERIOD);
      await seedSupersedingFact(placementId, PERIOD, 'LEFT');
      expect(await count()).toBe(before + 1);
    });

    it('anomaly view still answers with superseded facts present', async () => {
      await request(http)
        .get('/audit/anomalies')
        .set('authorization', `Bearer ${ops}`)
        .expect(200);
    });
  });

  describe('the period lock', () => {
    it('a billing run waits while the period is locked, then proceeds', async () => {
      const PERIOD = '2097-09';
      await seedBillablePlacement(PERIOD);
      const lock = await holdPeriodLock(PERIOD);
      let settled = false;
      const pending = run(PERIOD, 'sup-lock').then((res) => {
        settled = true;
        return res;
      });
      await sleep(700);
      expect(settled).toBe(false);
      expect(await db().ledgerEntry.count({ where: { period: PERIOD } })).toBe(
        0,
      );
      await lock.release();
      const res = await pending;
      expect(res.status).toBe(201);
      expect((res.body as { linesWritten: number }).linesWritten).toBe(2);
    });

    it('a lock on one period does not hold up another', async () => {
      const lock = await holdPeriodLock('2097-10');
      try {
        await seedBillablePlacement('2097-09');
        await run('2097-09', 'sup-other').expect(201);
      } finally {
        await lock.release();
      }
    });
  });
});
