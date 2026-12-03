import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { lockPeriod } from '@ursainyk/db';
import { correctionDirection, type Outcome } from '@ursainyk/engine-billing';
import { AuditService } from '../src/modules/audit/audit.service';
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
  seedOtherCentre,
  seedPortalUser,
  seedSupersedingFact,
  teardown,
} from './helpers';

interface CorrectionBody {
  id: string;
  status: string;
  direction: string;
  code?: string;
  correctionId?: string;
  decidedById?: string | null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Mid-August 2096. July has ended and can be billed; June's 60-day
// correction window is still open (until 29 August); May's has closed.
const NOW = '2096-08-15T06:00:00Z';
const JULY = '2096-07';
const JUNE = '2096-06';
const MAY = '2096-05';

/**
 * ADR-0015: correcting a verification fact. Downward and money-neutral
 * corrections apply at once; upward ones wait for a second person; a billed
 * month cannot be corrected downward. Periods: 2096-xx, owned by this suite.
 * Billing runs here bill whatever is current for the month, so assertions
 * are always per placement.
 */
describe('verification corrections (e2e)', () => {
  let app: INestApplication<App>;
  let http: App;
  let esm: string;
  let finance: string;
  let ops: string;
  let manager: string;
  let esmUserId: string;
  let financeUserId: string;
  const clock = new FakeClock(NOW);
  let keyCounter = 0;
  const key = () => `corr-${RUN}-${String(++keyCounter).padStart(4, '0')}`;

  const correct = (
    token: string,
    factId: string,
    toOutcome: Outcome,
    opts: {
      idempotencyKey?: string;
      reasonCode?: string;
      reason?: string;
    } = {},
  ) =>
    request(http)
      .post(`/verifications/${factId}/corrections`)
      .set('authorization', `Bearer ${token}`)
      .send({
        toOutcome,
        reasonCode: opts.reasonCode ?? 'DATA_ENTRY_ERROR',
        ...(opts.reason !== undefined && { reason: opts.reason }),
        idempotencyKey: opts.idempotencyKey ?? key(),
      });

  const approve = (token: string, id: string) =>
    request(http)
      .post(`/verification-corrections/${id}/approve`)
      .set('authorization', `Bearer ${token}`)
      .send({});

  const reject = (token: string, id: string, note?: string) =>
    request(http)
      .post(`/verification-corrections/${id}/reject`)
      .set('authorization', `Bearer ${token}`)
      .send(note === undefined ? {} : { note });

  const bill = (period: string) =>
    request(http)
      .post('/billing/runs')
      .set('authorization', `Bearer ${finance}`)
      .send({ period, idempotencyKey: key() })
      .expect(201);

  const ledgerLines = (placementId: string, period: string) =>
    db().ledgerEntry.count({ where: { placementId, period } });

  const facts = (placementId: string, period: string) =>
    db().verification.findMany({
      where: { placementId, period },
      orderBy: { revision: 'asc' },
    });

  const corrections = (placementId: string) =>
    db().verificationCorrection.findMany({
      where: { placementId },
      orderBy: { createdAt: 'asc' },
    });

  /** A placement with one fact, and that fact's id. */
  const seeded = async (period: string, outcome: Outcome = 'ACTIVE') => {
    const { placementId } = await seedBillablePlacement(period, { outcome });
    return { placementId, factId: (await currentFact(placementId, period)).id };
  };

  /** A pending upward request filed by the seed centre user. */
  const pendingRequest = async (period = JULY) => {
    const s = await seeded(period, 'LEFT');
    const res = await correct(esm, s.factId, 'ACTIVE').expect(202);
    return { ...s, correctionId: (res.body as CorrectionBody).id };
  };

  beforeAll(async () => {
    app = await createApp({ clock });
    http = app.getHttpServer();
    // Its own ESM Manager: the auth suite switches two-factor login on for
    // the seed one, which would make this suite depend on run order.
    const ownManager = await seedPortalUser({ roles: ['ESM_MANAGER'] });
    [esm, finance, ops, manager] = await Promise.all([
      login(app, 'esm@dev.local'),
      login(app, 'finance@dev.local'),
      login(app, 'ops@dev.local'),
      login(app, ownManager.email),
    ]);
    esmUserId = (
      await db().user.findUniqueOrThrow({ where: { email: 'esm@dev.local' } })
    ).id;
    financeUserId = (
      await db().user.findUniqueOrThrow({
        where: { email: 'finance@dev.local' },
      })
    ).id;
  });
  beforeEach(() => clock.set(NOW));
  afterAll(async () => {
    await teardown(app);
  });

  describe('downward and money-neutral corrections apply at once', () => {
    it('ACTIVE → LEFT supersedes the fact, and the month is not billed', async () => {
      const { placementId, factId } = await seeded(JULY);
      const res = await correct(esm, factId, 'LEFT', {
        reasonCode: 'LEFT_CONFIRMED_LATE',
      }).expect(201);
      const body = res.body as CorrectionBody;
      expect(body.status).toBe('APPLIED');
      expect(body.direction).toBe('DOWN');

      const chain = await facts(placementId, JULY);
      expect(chain.map((f) => [f.revision, f.outcome])).toEqual([
        [1, 'ACTIVE'],
        [2, 'LEFT'],
      ]);
      expect(chain[1].supersedesId).toBe(factId);
      expect(chain[1].correctionId).toBe(body.id);

      await bill(JULY);
      expect(await ledgerLines(placementId, JULY)).toBe(0);
    });

    it('ACTIVE → WON_BACK is allowed on a billed month and moves no money', async () => {
      const { placementId, factId } = await seeded(JULY);
      await bill(JULY);
      expect(await ledgerLines(placementId, JULY)).toBe(2);
      const res = await correct(esm, factId, 'WON_BACK').expect(201);
      expect((res.body as CorrectionBody).direction).toBe('NEUTRAL');
      expect((await currentFact(placementId, JULY)).outcome).toBe('WON_BACK');
      await bill(JULY);
      expect(await ledgerLines(placementId, JULY)).toBe(2);
    });

    it('the fact for the month in progress can be corrected too', async () => {
      const { placementId, factId } = await seeded('2096-08');
      await correct(esm, factId, 'LEFT').expect(201);
      expect((await currentFact(placementId, '2096-08')).outcome).toBe('LEFT');
    });

    it('writes one audit row with the reason code, never the free text', async () => {
      const { placementId, factId } = await seeded(JULY);
      await correct(esm, factId, 'LEFT', {
        reasonCode: 'OTHER',
        reason: 'Spoke to the supervisor on site',
      }).expect(201);
      const rows = await db().auditLog.findMany({
        where: { action: 'verification.correct', entityId: placementId },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0].data).toMatchObject({
        from: 'ACTIVE',
        to: 'LEFT',
        revision: 2,
        direction: 'DOWN',
        reasonCode: 'OTHER',
      });
      expect(JSON.stringify(rows[0].data)).not.toContain('supervisor');
      const outbox = await db().outbox.findMany({
        where: {
          eventType: 'verification.corrected',
          payload: { path: ['placementId'], equals: placementId },
        },
      });
      expect(outbox).toHaveLength(1);
      expect(JSON.stringify(outbox[0].payload)).not.toContain('supervisor');
    });
  });

  describe('upward corrections wait for approval', () => {
    it('LEFT → ACTIVE pends; billing keeps using the old fact; a second request is refused', async () => {
      const { placementId, factId } = await seeded(JULY, 'LEFT');
      const res = await correct(esm, factId, 'ACTIVE').expect(202);
      const body = res.body as CorrectionBody;
      expect(body.status).toBe('PENDING');
      expect(body.direction).toBe('UP');
      expect(await facts(placementId, JULY)).toHaveLength(1);

      await bill(JULY);
      expect(await ledgerLines(placementId, JULY)).toBe(0);

      const again = await correct(esm, factId, 'WON_BACK').expect(409);
      expect(again.body).toMatchObject({
        code: 'CORRECTION_ALREADY_PENDING',
        correctionId: body.id,
      });
    });

    it('approval supersedes the fact; the next billing rerun writes the lines; the rerun prompt appears and clears', async () => {
      const { placementId, correctionId } = await pendingRequest();
      await bill(JULY); // the month has been run with the old fact
      const needsRun = async (): Promise<number> => {
        const res = await request(http)
          .get('/audit/anomalies')
          .set('authorization', `Bearer ${ops}`)
          .expect(200);
        const rows = (
          res.body as {
            corrections: {
              needsBillingRun: { period: string; count: number }[];
            };
          }
        ).corrections.needsBillingRun;
        return rows.find((r) => r.period === JULY)?.count ?? 0;
      };
      expect(await needsRun()).toBe(0);

      const res = await approve(finance, correctionId).expect(200);
      expect(res.body).toMatchObject({
        status: 'APPROVED',
        decidedById: financeUserId,
      });
      const fact = await currentFact(placementId, JULY);
      expect(fact.outcome).toBe('ACTIVE');
      expect(fact.revision).toBe(2);
      expect(fact.submittedById).toBe(esmUserId); // the centre attested it
      expect(await ledgerLines(placementId, JULY)).toBe(0);
      expect(await needsRun()).toBe(1);

      await bill(JULY);
      expect(await ledgerLines(placementId, JULY)).toBe(2);
      expect(await needsRun()).toBe(0);

      // Approving again is a replay for the same approver, a conflict for another.
      await approve(finance, correctionId).expect(200);
      const other = await approve(ops, correctionId).expect(409);
      expect((other.body as CorrectionBody).code).toBe(
        'CORRECTION_ALREADY_DECIDED',
      );
      expect(await facts(placementId, JULY)).toHaveLength(2);
    });

    it('Ops and ESM Manager can approve; a centre cannot', async () => {
      const a = await pendingRequest();
      const b = await pendingRequest();
      await approve(esm, a.correctionId).expect(403);
      await approve(ops, a.correctionId).expect(200);
      await approve(manager, b.correctionId).expect(200);
    });

    it('rejection needs a note, leaves the fact alone, and frees the person-month for a new request', async () => {
      const { placementId, factId, correctionId } = await pendingRequest();
      await reject(finance, correctionId).expect(400);
      const res = await reject(
        finance,
        correctionId,
        'No joining record',
      ).expect(200);
      expect((res.body as CorrectionBody).status).toBe('REJECTED');
      expect(await facts(placementId, JULY)).toHaveLength(1);
      await approve(ops, correctionId).expect(409);
      await correct(esm, factId, 'ACTIVE').expect(202);
    });

    it('nobody decides their own request, and nobody from the centre that would be paid', async () => {
      const { centreId } = await seedIds();
      const dual = await seedPortalUser({
        roles: ['ESM_CENTRE', 'FINANCE'],
        centreId,
      });
      const insider = await seedPortalUser({ roles: ['FINANCE'], centreId });
      const [dualToken, insiderToken] = await Promise.all([
        login(app, dual.email),
        login(app, insider.email),
      ]);

      // Files and tries to approve with the same login.
      const own = await seeded(JULY, 'LEFT');
      const filed = await correct(dualToken, own.factId, 'ACTIVE').expect(202);
      const ownId = (filed.body as CorrectionBody).id;
      await approve(dualToken, ownId).expect(403);
      await reject(dualToken, ownId, 'changed my mind').expect(403);

      // A different person, but a member of the payee centre.
      const { correctionId } = await pendingRequest();
      await approve(insiderToken, correctionId).expect(403);
      await reject(insiderToken, correctionId, 'not convinced').expect(403);

      // Head office with no stake can.
      await approve(finance, ownId).expect(200);
      await approve(finance, correctionId).expect(200);
    });

    it('a mistaken LEFT cannot be undone by the centre alone', async () => {
      const { placementId, factId } = await seeded(JULY);
      await correct(esm, factId, 'LEFT').expect(201);
      const left = await currentFact(placementId, JULY);
      const res = await correct(esm, left.id, 'ACTIVE').expect(202);
      expect((res.body as CorrectionBody).status).toBe('PENDING');
      expect((await currentFact(placementId, JULY)).outcome).toBe('LEFT');
    });
  });

  describe('a billed month cannot be corrected downward', () => {
    it('is refused, recorded once for Finance, and stays refused on retry', async () => {
      const { placementId, factId } = await seeded(JULY);
      await bill(JULY);
      const firstKey = key();
      const first = await correct(esm, factId, 'LEFT', {
        idempotencyKey: firstKey,
      }).expect(409);
      const body = first.body as CorrectionBody;
      expect(body.code).toBe('PERSON_MONTH_BILLED');
      expect(body.correctionId).toBeDefined();

      // The refusal is on record, the fact and the ledger are untouched.
      const rows = await corrections(placementId);
      expect(rows.map((c) => [c.id, c.status])).toEqual([
        [body.correctionId, 'BLOCKED_BILLED'],
      ]);
      expect((await currentFact(placementId, JULY)).outcome).toBe('ACTIVE');
      expect(await ledgerLines(placementId, JULY)).toBe(2);

      // Same key and a fresh key both point at the same backlog item.
      const replay = await correct(esm, factId, 'LEFT', {
        idempotencyKey: firstKey,
      }).expect(409);
      const fresh = await correct(esm, factId, 'LEFT').expect(409);
      expect((replay.body as CorrectionBody).correctionId).toBe(
        body.correctionId,
      );
      expect((fresh.body as CorrectionBody).correctionId).toBe(
        body.correctionId,
      );
      expect(await corrections(placementId)).toHaveLength(1);
      expect(
        await db().auditLog.count({
          where: {
            action: 'verification.correction_blocked',
            entityId: placementId,
          },
        }),
      ).toBe(1);
    });
  });

  describe('rules', () => {
    it('the window closes exactly 60 days after the month ends, India time', async () => {
      const open = await seeded(JUNE);
      clock.set('2096-08-29T18:29:59.999Z'); // last instant of 29 August in India
      await correct(esm, open.factId, 'LEFT').expect(201);

      const closed = await seeded(JUNE);
      clock.set('2096-08-29T18:30:00.000Z'); // 00:00 on 30 August in India
      const res = await correct(esm, closed.factId, 'LEFT').expect(409);
      expect((res.body as CorrectionBody).code).toBe(
        'CORRECTION_WINDOW_CLOSED',
      );
      expect(await corrections(closed.placementId)).toHaveLength(0);
    });

    it('a month whose window has closed is refused', async () => {
      const { factId } = await seeded(MAY);
      const res = await correct(esm, factId, 'LEFT').expect(409);
      expect((res.body as CorrectionBody).code).toBe(
        'CORRECTION_WINDOW_CLOSED',
      );
    });

    it('a request filed in time can still be approved after the window closes', async () => {
      const { placementId, correctionId } = await pendingRequest(JUNE);
      clock.set('2096-09-15T06:00:00Z');
      await approve(finance, correctionId).expect(200);
      expect((await currentFact(placementId, JUNE)).outcome).toBe('ACTIVE');
    });

    it('only the current fact can be corrected', async () => {
      const { placementId, factId } = await seeded(JULY);
      await correct(esm, factId, 'LEFT').expect(201);
      const res = await correct(esm, factId, 'WON_BACK').expect(409);
      expect(res.body).toMatchObject({
        code: 'FACT_NOT_CURRENT',
        currentVerificationId: (await currentFact(placementId, JULY)).id,
      });
    });

    it('the outcome must change, and OTHER needs an explanation', async () => {
      const { factId } = await seeded(JULY);
      await correct(esm, factId, 'ACTIVE').expect(400);
      await correct(esm, factId, 'LEFT', { reasonCode: 'OTHER' }).expect(400);
      await correct(esm, factId, 'LEFT', { reasonCode: 'BECAUSE' }).expect(400);
    });

    it('a replay returns the first result; the key cannot be reused for something else', async () => {
      const { placementId, factId } = await seeded(JULY);
      const k = key();
      const first = await correct(esm, factId, 'LEFT', {
        idempotencyKey: k,
      }).expect(201);
      const replay = await correct(esm, factId, 'LEFT', {
        idempotencyKey: k,
      }).expect(200);
      expect((replay.body as CorrectionBody).id).toBe(
        (first.body as CorrectionBody).id,
      );
      expect(await facts(placementId, JULY)).toHaveLength(2);
      expect(await corrections(placementId)).toHaveLength(1);

      const reused = await correct(esm, factId, 'WON_BACK', {
        idempotencyKey: k,
      }).expect(409);
      expect((reused.body as CorrectionBody).code).toBe(
        'IDEMPOTENCY_KEY_REUSED',
      );
    });

    it('a failed audit write rolls the whole correction back', async () => {
      const { placementId, factId } = await seeded(JULY);
      const spy = jest
        .spyOn(app.get(AuditService), 'record')
        .mockRejectedValueOnce(new Error('audit unavailable'));
      try {
        await correct(esm, factId, 'LEFT').expect(500);
      } finally {
        spy.mockRestore();
      }
      expect(await corrections(placementId)).toHaveLength(0);
      expect(await facts(placementId, JULY)).toHaveLength(1);
      await correct(esm, factId, 'LEFT').expect(201); // nothing half-written
    });
  });

  describe('who sees what', () => {
    it('another centre cannot correct, or see, this centre’s facts and requests', async () => {
      const other = await seedOtherCentre();
      const outsider = await seedPortalUser({
        roles: ['ESM_CENTRE'],
        centreId: other.centreId,
      });
      const outsiderToken = await login(app, outsider.email);
      const { placementId, factId, correctionId } = await pendingRequest();

      await correct(outsiderToken, factId, 'ACTIVE').expect(404);
      const list = await request(http)
        .get(`/verification-corrections?placementId=${placementId}`)
        .set('authorization', `Bearer ${outsiderToken}`)
        .expect(200);
      expect((list.body as { items: unknown[] }).items).toHaveLength(0);
      const factList = await request(http)
        .get(`/verifications?placementId=${placementId}`)
        .set('authorization', `Bearer ${outsiderToken}`)
        .expect(200);
      expect((factList.body as { items: unknown[] }).items).toHaveLength(0);
      await approve(outsiderToken, correctionId).expect(403);
    });

    it('a centre sees its requests without the approver or the contractor; head office sees the approver', async () => {
      const { placementId, correctionId } = await pendingRequest();
      await approve(finance, correctionId).expect(200);

      const mine = await request(http)
        .get(`/verification-corrections?placementId=${placementId}`)
        .set('authorization', `Bearer ${esm}`)
        .expect(200);
      const items = (mine.body as { items: CorrectionBody[] }).items;
      expect(items.map((c) => [c.id, c.status])).toEqual([
        [correctionId, 'APPROVED'],
      ]);
      const raw = JSON.stringify(mine.body);
      expect(raw).not.toContain('decidedById');
      expect(raw).not.toContain('orgId');

      const all = await request(http)
        .get(`/verification-corrections?placementId=${placementId}`)
        .set('authorization', `Bearer ${ops}`)
        .expect(200);
      expect(
        (all.body as { items: CorrectionBody[] }).items[0].decidedById,
      ).toBe(financeUserId);
    });

    it('lists facts with revision, billed flag and the last correctable date', async () => {
      const { placementId, factId } = await seeded(JULY);
      await correct(esm, factId, 'LEFT').expect(201);
      const current = await request(http)
        .get(`/verifications?placementId=${placementId}`)
        .set('authorization', `Bearer ${esm}`)
        .expect(200);
      expect((current.body as { items: object[] }).items).toEqual([
        expect.objectContaining({
          placementId,
          period: JULY,
          outcome: 'LEFT',
          revision: 2,
          isCurrent: true,
          supersedesId: factId,
          billed: false,
          correctableUntil: '2096-09-29',
        }),
      ]);
      const raw = JSON.stringify(current.body);
      for (const hidden of ['orgId', 'notes', 'submittedById'])
        expect(raw).not.toContain(hidden);

      const history = await request(http)
        .get(`/verifications?placementId=${placementId}&includeSuperseded=true`)
        .set('authorization', `Bearer ${finance}`)
        .expect(200);
      expect(
        (
          history.body as { items: { revision: number; isCurrent: boolean }[] }
        ).items.map((f) => [f.revision, f.isCurrent]),
      ).toEqual([
        [1, false],
        [2, true],
      ]);
    });

    it('the anomaly view reports corrections by centre, by contractor, and by approver pair', async () => {
      const { centreId, orgId } = await seedIds();
      const res = await request(http)
        .get('/audit/anomalies')
        .set('authorization', `Bearer ${ops}`)
        .expect(200);
      const c = (
        res.body as {
          corrections: {
            byCentre: { centreId: string; direction: string; count: number }[];
            downwardByContractor: { orgId: string; count: number }[];
            approvalsByPair: { approverId: string; requesterId: string }[];
            billedBacklog: number;
            pendingOlderThanDays: { days: number; count: number };
          };
        }
      ).corrections;
      expect(
        c.byCentre.some(
          (r) => r.centreId === centreId && r.direction === 'DOWN',
        ),
      ).toBe(true);
      // Downward corrections by centres. The row a credit note writes is
      // head office's own doing and is not counted here.
      expect(c.downwardByContractor.find((r) => r.orgId === orgId)!.count).toBe(
        await db().verificationCorrection.count({
          where: {
            direction: 'DOWN',
            NOT: { status: 'APPLIED', creditNoteId: { not: null } },
          },
        }),
      );
      expect(c.approvalsByPair).toContainEqual(
        expect.objectContaining({
          approverId: financeUserId,
          requesterId: esmUserId,
        }),
      );
      expect(c.billedBacklog).toBeGreaterThanOrEqual(1);
      expect(c.pendingOlderThanDays.days).toBe(14);
    });
  });

  describe('corrections and billing never interleave', () => {
    it('a correction waits for a billing run on its period', async () => {
      const { placementId, factId } = await seeded(JULY);
      const lock = await holdPeriodLock(JULY);
      let settled = false;
      const pending = correct(esm, factId, 'LEFT').then((res) => {
        settled = true;
        return res;
      });
      await sleep(700);
      expect(settled).toBe(false);
      await lock.release();
      expect((await pending).status).toBe(201);
      expect((await currentFact(placementId, JULY)).outcome).toBe('LEFT');
    });

    it('if the run billed the person-month meanwhile, the waiting correction is refused', async () => {
      const { placementId, factId } = await seeded(JULY);
      const org = (await seedIds()).orgId;
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let held!: () => void;
      const heldSignal = new Promise<void>((r) => (held = r));
      // Stands in for a billing run: holds the period, writes the line.
      const runTx = db().$transaction(
        async (tx) => {
          await lockPeriod(tx, JULY, 'exclusive');
          await tx.ledgerEntry.create({
            data: {
              runId: '00000000-0000-7000-8000-000000000001',
              period: JULY,
              kind: 'INVOICE_LINE',
              amountPaise: 200_000n,
              orgId: org,
              placementId,
              idempotencyKey: key(),
            },
          });
          held();
          await gate;
        },
        { timeout: 20_000 },
      );
      await heldSignal;
      const pending = correct(esm, factId, 'LEFT');
      // supertest sends on .then(); start it, then let the "run" commit.
      const started = pending.then((res) => res);
      await sleep(500);
      release();
      await runTx;
      const res = await started;
      expect(res.status).toBe(409);
      expect((res.body as CorrectionBody).code).toBe('PERSON_MONTH_BILLED');
      expect((await currentFact(placementId, JULY)).outcome).toBe('ACTIVE');
    });

    it('a correction answers "retry" rather than hang behind a long run', async () => {
      const { placementId, factId } = await seeded(JULY);
      const lock = await holdPeriodLock(JULY);
      try {
        const res = await correct(esm, factId, 'LEFT');
        expect(res.status).toBe(503);
        expect((res.body as CorrectionBody).code).toBe('PERIOD_BUSY');
      } finally {
        await lock.release();
      }
      expect(await corrections(placementId)).toHaveLength(0);
      await correct(esm, factId, 'LEFT').expect(201); // retry succeeds
    });

    it('a billing run waits for an in-flight correction on its period', async () => {
      const { placementId } = await seeded(JULY);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let held!: () => void;
      const heldSignal = new Promise<void>((r) => (held = r));
      // Stands in for a correction: holds the period lock shared.
      const correctionTx = db().$transaction(
        async (tx) => {
          await lockPeriod(tx, JULY, 'shared');
          held();
          await gate;
        },
        { timeout: 20_000 },
      );
      await heldSignal;
      let settled = false;
      const run = request(http)
        .post('/billing/runs')
        .set('authorization', `Bearer ${finance}`)
        .send({ period: JULY, idempotencyKey: key() })
        .then((res) => {
          settled = true;
          return res;
        });
      await sleep(700);
      expect(settled).toBe(false);
      expect(await ledgerLines(placementId, JULY)).toBe(0);
      release();
      await correctionTx;
      expect((await run).status).toBe(201);
      expect(await ledgerLines(placementId, JULY)).toBe(2);
    });
  });

  describe('races on one person-month', () => {
    it('two corrections of the same fact: one wins, the other is told it is stale', async () => {
      const { placementId, factId } = await seeded(JULY);
      const [a, b] = await Promise.all([
        correct(esm, factId, 'LEFT'),
        correct(esm, factId, 'WON_BACK'),
      ]);
      expect([a.status, b.status].sort()).toEqual([201, 409]);
      const loser = a.status === 409 ? a : b;
      expect((loser.body as CorrectionBody).code).toBe('FACT_NOT_CURRENT');
      expect(await facts(placementId, JULY)).toHaveLength(2);
    });

    it('approve racing reject: exactly one decision stands', async () => {
      const { placementId, correctionId } = await pendingRequest();
      const [a, r] = await Promise.all([
        approve(finance, correctionId),
        reject(ops, correctionId, 'not convinced'),
      ]);
      expect([a.status, r.status].sort()).toEqual([200, 409]);
      const row = await db().verificationCorrection.findUniqueOrThrow({
        where: { id: correctionId },
      });
      const chain = await facts(placementId, JULY);
      if (a.status === 200) {
        expect(row.status).toBe('APPROVED');
        expect(chain).toHaveLength(2);
      } else {
        expect(row.status).toBe('REJECTED');
        expect(chain).toHaveLength(1);
      }
    });

    it('two approvers racing produce one fact', async () => {
      const { placementId, correctionId } = await pendingRequest();
      const [a, b] = await Promise.all([
        approve(finance, correctionId),
        approve(manager, correctionId),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      expect(await facts(placementId, JULY)).toHaveLength(2);
    });

    it('a new request racing an approval never leaves a pending request on a superseded fact', async () => {
      const { placementId, factId, correctionId } = await pendingRequest();
      const [approved, late] = await Promise.all([
        approve(finance, correctionId),
        correct(esm, factId, 'WON_BACK'),
      ]);
      expect(approved.status).toBe(200);
      expect(late.status).toBe(409);
      expect(['CORRECTION_ALREADY_PENDING', 'FACT_NOT_CURRENT']).toContain(
        (late.body as CorrectionBody).code,
      );
      const rows = await corrections(placementId);
      expect(rows.filter((c) => c.status === 'PENDING')).toHaveLength(0);
      expect(await facts(placementId, JULY)).toHaveLength(2);
    });
  });

  describe('what the database itself refuses', () => {
    const baseCorrection = (
      placementId: string,
      targetVerificationId: string,
    ) => ({
      placementId,
      period: JULY,
      targetVerificationId,
      reasonCode: 'DATA_ENTRY_ERROR',
      requestedById: esmUserId,
      idempotencyKey: key(),
    });

    it('a superseding fact needs an applied or approved correction that matches it', async () => {
      const a = await seeded(JULY, 'LEFT');
      const b = await seeded(JULY);
      const supersedeA = (correctionId: string | undefined, outcome: Outcome) =>
        db().verification.create({
          data: {
            placementId: a.placementId,
            period: JULY,
            outcome,
            submittedById: esmUserId,
            revision: 2,
            supersedesId: a.factId,
            ...(correctionId && { correctionId }),
          },
        });
      const NO_MATCH = /no matching applied or approved correction/;

      // No correction at all.
      await expect(supersedeA(undefined, 'ACTIVE')).rejects.toThrow(NO_MATCH);

      // A correction of a different fact.
      const forB = await db().verificationCorrection.create({
        data: {
          ...baseCorrection(b.placementId, b.factId),
          fromOutcome: 'ACTIVE',
          toOutcome: 'WON_BACK',
          direction: 'NEUTRAL',
          status: 'APPLIED',
        },
      });
      await expect(supersedeA(forB.id, 'WON_BACK')).rejects.toThrow(NO_MATCH);

      // The hole an approval gate must not have: a "neutral, applied"
      // correction pointed at a LEFT fact would bill it with no approval.
      const disguised = await db().verificationCorrection.create({
        data: {
          ...baseCorrection(a.placementId, a.factId),
          fromOutcome: 'ACTIVE',
          toOutcome: 'WON_BACK',
          direction: 'NEUTRAL',
          status: 'APPLIED',
        },
      });
      await expect(supersedeA(disguised.id, 'WON_BACK')).rejects.toThrow(
        NO_MATCH,
      );

      // An honest upward request that nobody has approved yet.
      const pending = await db().verificationCorrection.create({
        data: {
          ...baseCorrection(a.placementId, a.factId),
          fromOutcome: 'LEFT',
          toOutcome: 'ACTIVE',
          direction: 'UP',
          status: 'PENDING',
          openKey: `pending:${a.placementId}:${JULY}`,
        },
      });
      await expect(supersedeA(pending.id, 'ACTIVE')).rejects.toThrow(NO_MATCH);

      expect(await facts(a.placementId, JULY)).toHaveLength(1);
    });

    it('a correction cannot be born approved, decided by its requester, changed after the decision, or deleted', async () => {
      const a = await seeded(JULY, 'LEFT');
      const up = {
        ...baseCorrection(a.placementId, a.factId),
        fromOutcome: 'LEFT' as const,
        toOutcome: 'ACTIVE' as const,
        direction: 'UP' as const,
      };
      await expect(
        db().verificationCorrection.create({
          data: {
            ...up,
            status: 'APPROVED',
            decidedById: financeUserId,
            decidedAt: new Date(),
          },
        }),
      ).rejects.toThrow(/cannot be created as APPROVED/);

      const pending = await db().verificationCorrection.create({
        data: {
          ...up,
          status: 'PENDING',
          openKey: `pending:${a.placementId}:${JULY}`,
        },
      });
      const decide = (decidedById: string) =>
        db().verificationCorrection.update({
          where: { id: pending.id },
          data: {
            status: 'APPROVED',
            decidedById,
            decidedAt: new Date(),
            openKey: null,
          },
        });
      await expect(decide(esmUserId)).rejects.toThrow(
        /VerificationCorrection_shape/,
      );
      await decide(financeUserId);

      const change = (data: object) =>
        db().verificationCorrection.update({ where: { id: pending.id }, data });
      await expect(change({ status: 'REJECTED' })).rejects.toThrow(
        /is not allowed/,
      );
      await expect(change({ toOutcome: 'WON_BACK' })).rejects.toThrow(
        /what was requested cannot change/,
      );
      await expect(change({ decidedById: esmUserId })).rejects.toThrow(
        /only free text can change/,
      );
      await expect(
        db().verificationCorrection.delete({ where: { id: pending.id } }),
      ).rejects.toThrow(/never deleted/);
    });

    it('free text can be erased, and only erased', async () => {
      const { placementId, factId } = await seeded(JULY);
      await correct(esm, factId, 'LEFT', {
        reasonCode: 'OTHER',
        reason: 'Family emergency, went home',
      }).expect(201);
      const [row] = await corrections(placementId);
      expect(row.reason).toBe('Family emergency, went home');
      await expect(
        db().verificationCorrection.update({
          where: { id: row.id },
          data: { reason: 'rewritten' },
        }),
      ).rejects.toThrow(/reason can only be erased/);
      const erased = await db().verificationCorrection.update({
        where: { id: row.id },
        data: { reason: null },
      });
      expect(erased.reason).toBeNull();
      expect(erased.status).toBe('APPLIED');
    });

    it('the direction rule in the database agrees with the billing engine for every outcome pair', async () => {
      const { placementId, factId } = await seeded(JULY);
      const outcomes: Outcome[] = ['ACTIVE', 'LEFT', 'WON_BACK'];
      let n = 0;
      for (const from of outcomes)
        for (const to of outcomes) {
          if (from === to) continue;
          const truth = correctionDirection(from, to);
          for (const claimed of ['DOWN', 'UP', 'NEUTRAL'] as const) {
            // Status and openKey are chosen to suit the CLAIMED direction,
            // so only the direction rule itself can refuse the row.
            const insert = db().verificationCorrection.create({
              data: {
                ...baseCorrection(placementId, factId),
                fromOutcome: from,
                toOutcome: to,
                direction: claimed,
                status: claimed === 'UP' ? 'PENDING' : 'APPLIED',
                openKey: claimed === 'UP' ? `pending:pin:${RUN}:${n++}` : null,
              },
            });
            if (claimed === truth) await insert;
            else
              await expect(insert).rejects.toThrow(
                /VerificationCorrection_shape/,
              );
          }
        }
    });
  });

  it('facts superseded by direct seeding are still valid under these rules', async () => {
    const { placementId } = await seeded(JULY, 'LEFT');
    const fact = await seedSupersedingFact(placementId, JULY, 'ACTIVE');
    expect(fact.revision).toBe(2);
  });

  it('the audit chain stays intact through corrections, races and rollbacks', async () => {
    const [row] = await db().$queryRaw<
      { broken: bigint | null }[]
    >`SELECT audit_chain_verify() AS broken`;
    expect(row.broken).toBeNull();
  });
});
