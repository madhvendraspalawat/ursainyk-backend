import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { withGlobalScope } from '@ursainyk/db';
import { addDays, istDate } from '@ursainyk/engine-billing';
import { AuditService } from '../src/modules/audit/audit.service';
import {
  createApp,
  db,
  FakeClock,
  login,
  seedPlaceablePair,
  teardown,
} from './helpers';

const NOW = '2099-03-15T06:00:00Z'; // mid-March 2099, India time
const THIS_MONTH = '2099-03';

/**
 * A verification fact becomes an invoice line and a payout line, so it may
 * only be recorded for a month the person could have worked: the placement
 * is JOINED, the month is not in the future, and it is not before the month
 * of joining. The joining date is the centre's click, or the real date when
 * the centre records it late (bounded look-back).
 */
describe('verification: which months can be recorded (e2e)', () => {
  let app: INestApplication<App>;
  let http: App;
  let esm: string;
  const clock = new FakeClock(NOW);
  // Rows are created at the real time, whatever the fake clock says.
  const createdOn = istDate(new Date());

  /** A fresh placement advanced to `stage`. */
  const placementAt = async (
    stage: 'PLACED' | 'JOINED',
    joinedOn?: string,
  ): Promise<string> => {
    const pair = await seedPlaceablePair();
    const created = await request(http)
      .post('/placements')
      .set('authorization', `Bearer ${esm}`)
      .send({
        candidateId: pair.candidateId,
        requirementId: pair.requirementId,
      })
      .expect(201);
    const id = (created.body as { id: string }).id;
    await setStage(id, stage, joinedOn).expect(200);
    return id;
  };

  const setStage = (id: string, stage: string, joinedOn?: string) =>
    request(http)
      .patch(`/placements/${id}/stage`)
      .set('authorization', `Bearer ${esm}`)
      .send({ stage, ...(joinedOn !== undefined && { joinedOn }) });

  const verify = (placementId: string, period: string) =>
    request(http)
      .post('/verifications')
      .set('authorization', `Bearer ${esm}`)
      .send({ placementId, period, outcome: 'ACTIVE' });

  const due = (period: string) =>
    request(http)
      .get(`/verifications/due?period=${period}`)
      .set('authorization', `Bearer ${esm}`);

  const dueIds = async (period: string): Promise<string[]> => {
    const res = await due(period).expect(200);
    return (res.body as { items: { id: string }[] }).items.map((p) => p.id);
  };

  const joinedAtOf = async (id: string): Promise<Date | null> =>
    (
      await withGlobalScope(db(), (tx) =>
        tx.placement.findUniqueOrThrow({ where: { id } }),
      )
    ).joinedAt;

  beforeAll(async () => {
    app = await createApp({ clock });
    http = app.getHttpServer();
    esm = await login(app, 'esm@dev.local');
  });
  beforeEach(() => clock.set(NOW));
  afterAll(async () => {
    await teardown(app);
  });

  describe('submitting a fact', () => {
    it('the month in progress can be verified for someone who joined today', async () => {
      const id = await placementAt('JOINED');
      expect((await joinedAtOf(id))?.toISOString()).toBe(
        '2099-03-15T06:00:00.000Z',
      );
      await verify(id, THIS_MONTH).expect(201);
    });

    it('a future month is refused', async () => {
      const id = await placementAt('JOINED');
      await verify(id, '2099-04').expect(400);
    });

    it('a month before the person joined is refused', async () => {
      const id = await placementAt('JOINED');
      await verify(id, '2099-02').expect(400);
    });

    it('someone PLACED but not yet JOINED cannot be verified', async () => {
      const id = await placementAt('PLACED');
      await verify(id, THIS_MONTH).expect(400);
    });

    it('the month changes at India midnight, not UTC midnight', async () => {
      const id = await placementAt('JOINED');
      clock.set('2099-03-31T18:29:59Z'); // 23:59:59 on 31 March in India
      await verify(id, '2099-04').expect(400);
      clock.set('2099-03-31T18:30:00Z'); // 00:00:00 on 1 April in India
      await verify(id, '2099-04').expect(201);
    });

    it('a failed audit write rolls the fact back', async () => {
      const id = await placementAt('JOINED');
      const spy = jest
        .spyOn(app.get(AuditService), 'record')
        .mockRejectedValueOnce(new Error('audit unavailable'));
      try {
        await verify(id, THIS_MONTH).expect(500);
      } finally {
        spy.mockRestore();
      }
      expect(
        await db().verification.count({ where: { placementId: id } }),
      ).toBe(0);
      await verify(id, THIS_MONTH).expect(201); // nothing half-written
      expect(
        await db().auditLog.count({
          where: { action: 'verification.submit', entityId: id },
        }),
      ).toBe(1);
    });
  });

  describe('the joining date', () => {
    it('a joining recorded late can carry the real date, stored as India noon', async () => {
      const joinedOn = addDays(createdOn, -20);
      const id = await placementAt('JOINED', joinedOn);
      const joinedAt = await joinedAtOf(id);
      expect(istDate(joinedAt!)).toBe(joinedOn);
      expect(joinedAt!.toISOString().slice(11)).toBe('06:30:00.000Z');

      const joinedMonth = joinedOn.slice(0, 7);
      await verify(id, joinedMonth).expect(201); // now verifiable
      const monthBefore = addDays(`${joinedMonth}-01`, -1).slice(0, 7);
      await verify(id, monthBefore).expect(400);

      const audit = await db().auditLog.findFirst({
        where: { action: 'placement.stage', entityId: id },
        orderBy: { id: 'desc' },
      });
      expect(audit?.data).toMatchObject({ stage: 'JOINED', joinedOn });
    });

    it('exactly 31 days before entry is allowed, 32 is refused', async () => {
      const allowed = await placementAt('PLACED');
      await setStage(allowed, 'JOINED', addDays(createdOn, -31)).expect(200);
      const refused = await placementAt('PLACED');
      await setStage(refused, 'JOINED', addDays(createdOn, -32)).expect(400);
      expect(await joinedAtOf(refused)).toBeNull();
    });

    it('a joining date in the future is refused; today is allowed', async () => {
      const id = await placementAt('PLACED');
      await setStage(id, 'JOINED', '2099-03-16').expect(400);
      await setStage(id, 'JOINED', '2099-03-15').expect(200);
    });

    it('a joining date is only accepted with JOINED, and must be a real date', async () => {
      const pair = await seedPlaceablePair();
      const created = await request(http)
        .post('/placements')
        .set('authorization', `Bearer ${esm}`)
        .send({
          candidateId: pair.candidateId,
          requirementId: pair.requirementId,
        })
        .expect(201);
      const id = (created.body as { id: string }).id;
      await setStage(id, 'PLACED', createdOn).expect(400);
      await setStage(id, 'JOINED', '2026-02-30').expect(400);
      await setStage(id, 'JOINED', '15/03/2099').expect(400);
    });
  });

  describe('the due list', () => {
    it('lists who had joined by the end of the month and is still unverified', async () => {
      const joinedNow = await placementAt('JOINED'); // joined March 2099
      const placedOnly = await placementAt('PLACED');

      const march = await dueIds(THIS_MONTH);
      expect(march).toContain(joinedNow);
      expect(march).not.toContain(placedOnly);

      // Not yet joined in February: not due then, and submit agrees.
      expect(await dueIds('2099-02')).not.toContain(joinedNow);
      await verify(joinedNow, '2099-02').expect(400);

      await verify(joinedNow, THIS_MONTH).expect(201);
      expect(await dueIds(THIS_MONTH)).not.toContain(joinedNow);
    });

    it('a future month is refused', async () => {
      await due('2099-04').expect(400);
    });
  });
});
