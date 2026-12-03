import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import type { Prisma } from '@ursainyk/db';
import type { Outcome } from '@ursainyk/engine-billing';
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

interface NoteBody {
  id: string;
  status: string;
  cycle: number;
  invoicePaise: string;
  payoutPaise: string | null;
  code?: string;
  creditNoteId?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SEED_RATES = { pricePerActiveHeadPaise: 200000, esmShareBp: 3000 };

// Mid-August 2094. July has ended (billable) and is inside its 60-day
// correction window; March's window closed long ago.
const NOW = '2094-08-15T06:00:00Z';
const JULY = '2094-07';
const MARCH = '2094-03';

/**
 * ADR-0016: a billed person-month is reversed only by a credit note that
 * Finance issues and a second person approves. Approval reverses the invoice
 * line, claws back the payout and supersedes the fact with LEFT in one step.
 * Periods: 2094-xx, owned by this suite. Billing runs here bill whatever is
 * current for the month, so assertions are always per placement.
 */
describe('credit notes (e2e)', () => {
  let app: INestApplication<App>;
  let http: App;
  let finance: string; // issues
  let finance2: string; // a second Finance user, approves
  let ops: string; // approves
  let manager: string;
  let esm: string;
  let financeUserId: string;
  let esmUserId: string;
  const clock = new FakeClock(NOW);
  let keyCounter = 0;
  const key = () => `cn-${RUN}-${String(++keyCounter).padStart(4, '0')}`;

  const issue = (
    token: string,
    placementId: string,
    period: string,
    opts: {
      idempotencyKey?: string;
      reasonCode?: string;
      reason?: string;
    } = {},
  ) =>
    request(http)
      .post('/credit-notes')
      .set('authorization', `Bearer ${token}`)
      .send({
        placementId,
        period,
        reasonCode: opts.reasonCode ?? 'LEFT_CONFIRMED_LATE',
        ...(opts.reason !== undefined && { reason: opts.reason }),
        idempotencyKey: opts.idempotencyKey ?? key(),
      });

  const approve = (token: string, id: string) =>
    request(http)
      .post(`/credit-notes/${id}/approve`)
      .set('authorization', `Bearer ${token}`)
      .send({});

  const reject = (token: string, id: string, note = 'not convinced') =>
    request(http)
      .post(`/credit-notes/${id}/reject`)
      .set('authorization', `Bearer ${token}`)
      .send({ note });

  const correct = (token: string, factId: string, toOutcome: Outcome) =>
    request(http)
      .post(`/verifications/${factId}/corrections`)
      .set('authorization', `Bearer ${token}`)
      .send({
        toOutcome,
        reasonCode: 'DATA_ENTRY_ERROR',
        idempotencyKey: key(),
      });

  const bill = (period: string) =>
    request(http)
      .post('/billing/runs')
      .set('authorization', `Bearer ${finance}`)
      .send({ period, idempotencyKey: key() })
      .expect(201);

  const shape = async (placementId: string, period: string) =>
    (
      await db().ledgerEntry.findMany({
        where: { placementId, period },
        orderBy: { id: 'asc' },
      })
    ).map((l) => `${l.kind}#${l.cycle}:${l.amountPaise}`);

  const setRates = (value: Prisma.InputJsonValue) =>
    db().systemConfig.update({
      where: { key: 'billing.rates' },
      data: { value },
    });

  const correctionsOf = (placementId: string) =>
    db().verificationCorrection.findMany({
      where: { placementId },
      orderBy: { createdAt: 'asc' },
    });

  /** A placement billed for `period` (invoice 200000, payout 60000). */
  const billed = async (period = JULY, withCentre = true) => {
    const { placementId } = await seedBillablePlacement(period, { withCentre });
    await bill(period);
    return placementId;
  };

  /** A billed placement with a pending credit note issued by the seed Finance user. */
  const pendingNote = async (period = JULY) => {
    const placementId = await billed(period);
    const res = await issue(finance, placementId, period).expect(201);
    return { placementId, noteId: (res.body as NoteBody).id };
  };

  beforeAll(async () => {
    app = await createApp({ clock });
    http = app.getHttpServer();
    // Its own ESM Manager: the auth suite switches two-factor login on for
    // the seed one, which would make this suite depend on run order.
    const ownManager = await seedPortalUser({ roles: ['ESM_MANAGER'] });
    const second = await seedPortalUser({ roles: ['FINANCE'] });
    [finance, finance2, ops, manager, esm] = await Promise.all([
      login(app, 'finance@dev.local'),
      login(app, second.email),
      login(app, 'ops@dev.local'),
      login(app, ownManager.email),
      login(app, 'esm@dev.local'),
    ]);
    const idOf = async (email: string) =>
      (await db().user.findUniqueOrThrow({ where: { email } })).id;
    financeUserId = await idOf('finance@dev.local');
    esmUserId = await idOf('esm@dev.local');
  });
  beforeEach(() => clock.set(NOW));
  afterAll(async () => {
    await setRates(SEED_RATES);
    await teardown(app);
  });

  describe('bill, credit, bill again, credit again', () => {
    let placementId: string;
    let blockedId: string;

    it('the centre’s downward correction of a billed month is parked', async () => {
      placementId = await billed();
      const fact = await currentFact(placementId, JULY);
      const res = await correct(esm, fact.id, 'LEFT').expect(409);
      expect((res.body as NoteBody).code).toBe('PERSON_MONTH_BILLED');
      blockedId = (res.body as { correctionId: string }).correctionId;
    });

    it('issuing a credit note changes nothing yet', async () => {
      const res = await issue(finance, placementId, JULY).expect(201);
      expect(res.body).toMatchObject({
        status: 'PENDING',
        cycle: 1,
        invoicePaise: '200000',
        payoutPaise: '60000',
        issuedById: financeUserId,
        decidedById: null,
      });
      expect(await shape(placementId, JULY)).toHaveLength(2);
      expect((await currentFact(placementId, JULY)).outcome).toBe('ACTIVE');
      // A billing run in the meantime still sees an open, billed head.
      await bill(JULY);
      expect(await shape(placementId, JULY)).toHaveLength(2);
    });

    it('approval reverses the invoice, claws back the payout and sets the fact to LEFT, in one step', async () => {
      const [note] = await db().creditNote.findMany({ where: { placementId } });
      const res = await approve(ops, note.id).expect(200);
      expect((res.body as NoteBody).status).toBe('APPROVED');

      expect(await shape(placementId, JULY)).toEqual([
        'INVOICE_LINE#1:200000',
        'PAYOUT_LINE#1:60000',
        'INVOICE_CREDIT#1:-200000',
        'PAYOUT_CLAWBACK#1:-60000',
      ]);
      const reversals = await db().ledgerEntry.findMany({
        where: { placementId, creditNoteId: note.id },
      });
      expect(reversals).toHaveLength(2);

      const fact = await currentFact(placementId, JULY);
      expect(fact.outcome).toBe('LEFT');
      expect(fact.revision).toBe(2);
      expect(fact.submittedById).toBe(financeUserId);

      // The centre's parked request is answered by this credit note.
      const blocked = await db().verificationCorrection.findUniqueOrThrow({
        where: { id: blockedId },
      });
      expect(blocked.status).toBe('CREDITED');
      expect(blocked.creditNoteId).toBe(note.id);
      expect(blocked.openKey).toBeNull();

      // Nothing more to bill: the fact is LEFT.
      await bill(JULY);
      expect(await shape(placementId, JULY)).toHaveLength(4);
    });

    it('if the person was active after all, an approved upward correction lets the month be billed again', async () => {
      const left = await currentFact(placementId, JULY);
      const filed = await correct(esm, left.id, 'ACTIVE').expect(202);
      await request(http)
        .post(
          `/verification-corrections/${(filed.body as NoteBody).id}/approve`,
        )
        .set('authorization', `Bearer ${finance}`)
        .send({})
        .expect(200);
      await setRates({ pricePerActiveHeadPaise: 300000, esmShareBp: 3000 });
      try {
        await bill(JULY);
      } finally {
        await setRates(SEED_RATES);
      }
      expect((await shape(placementId, JULY)).slice(4)).toEqual([
        'INVOICE_LINE#2:300000', // the rate on the day of the rerun
        'PAYOUT_LINE#2:90000',
      ]);
    });

    it('a second credit note reverses exactly what cycle 2 wrote, whatever the rate is now', async () => {
      const res = await issue(finance, placementId, JULY).expect(201);
      expect(res.body).toMatchObject({
        cycle: 2,
        invoicePaise: '300000',
        payoutPaise: '90000',
      });
      await approve(finance2, (res.body as NoteBody).id).expect(200);
      expect((await shape(placementId, JULY)).slice(6)).toEqual([
        'INVOICE_CREDIT#2:-300000',
        'PAYOUT_CLAWBACK#2:-90000',
      ]);
      const fact = await currentFact(placementId, JULY);
      expect([fact.outcome, fact.revision]).toEqual(['LEFT', 4]);
      // Net for this person-month is exactly zero on both sides.
      const sum = await db().ledgerEntry.aggregate({
        where: { placementId, period: JULY },
        _sum: { amountPaise: true },
      });
      expect(sum._sum.amountPaise).toBe(0n);
    });
  });

  describe('retries', () => {
    it('issuing is replay-safe; the key cannot be reused; one note per person-month at a time', async () => {
      const placementId = await billed();
      const other = await billed();
      const k = key();
      const first = await issue(finance, placementId, JULY, {
        idempotencyKey: k,
      }).expect(201);
      const replay = await issue(finance, placementId, JULY, {
        idempotencyKey: k,
      }).expect(200);
      expect((replay.body as NoteBody).id).toBe((first.body as NoteBody).id);

      const reused = await issue(finance, other, JULY, {
        idempotencyKey: k,
      }).expect(409);
      expect((reused.body as NoteBody).code).toBe('IDEMPOTENCY_KEY_REUSED');

      const second = await issue(finance2, placementId, JULY).expect(409);
      expect(second.body).toMatchObject({
        code: 'CREDIT_NOTE_ALREADY_PENDING',
        creditNoteId: (first.body as NoteBody).id,
      });
      expect(await db().creditNote.count({ where: { placementId } })).toBe(1);
    });

    it('approving is replay-safe for the same approver, a conflict for another', async () => {
      const { placementId, noteId } = await pendingNote();
      await approve(ops, noteId).expect(200);
      await approve(ops, noteId).expect(200);
      const other = await approve(finance2, noteId).expect(409);
      expect((other.body as NoteBody).code).toBe('CREDIT_NOTE_ALREADY_DECIDED');
      expect(await shape(placementId, JULY)).toHaveLength(4);
      expect(
        await db().verification.count({ where: { placementId, period: JULY } }),
      ).toBe(2);
    });
  });

  describe('who may decide', () => {
    it('the issuer cannot approve or reject their own note; another Finance user can', async () => {
      const { noteId } = await pendingNote();
      await approve(finance, noteId).expect(403);
      await reject(finance, noteId).expect(403);
      await approve(finance2, noteId).expect(200);
    });

    it('nobody with a stake: not a member of the contractor credited, nor of the centre clawed back', async () => {
      const { centreId, orgId } = await seedIds();
      const contractorSide = await seedPortalUser({
        roles: ['FINANCE'],
        orgId,
      });
      const centreSide = await seedPortalUser({ roles: ['FINANCE'], centreId });
      const [contractorToken, centreToken] = await Promise.all([
        login(app, contractorSide.email),
        login(app, centreSide.email),
      ]);
      const { placementId, noteId } = await pendingNote();
      for (const token of [contractorToken, centreToken]) {
        await approve(token, noteId).expect(403);
        await reject(token, noteId).expect(403);
      }
      expect(await shape(placementId, JULY)).toHaveLength(2);
      await approve(ops, noteId).expect(200);
    });

    it('the person who filed the centre’s request cannot decide the note that answers it', async () => {
      // A second centre working the same territory: its staff can file for
      // this placement, but are not members of the centre that is paid.
      const { territoryId } = await seedIds();
      const neighbour = await seedOtherCentre({ territoryId });
      const filer = await seedPortalUser({
        roles: ['ESM_CENTRE', 'OPS'],
        centreId: neighbour.centreId,
      });
      const filerToken = await login(app, filer.email);

      const placementId = await billed();
      const fact = await currentFact(placementId, JULY);
      await correct(filerToken, fact.id, 'LEFT').expect(409); // parked
      const res = await issue(finance, placementId, JULY).expect(201);
      const noteId = (res.body as NoteBody).id;

      const refused = await approve(filerToken, noteId).expect(403);
      expect((refused.body as { message: string }).message).toMatch(
        /filed the correction request/,
      );
      await approve(ops, noteId).expect(200);
    });

    it('ESM Manager and centres cannot issue or decide; centres cannot even list', async () => {
      const { placementId, noteId } = await pendingNote();
      await issue(manager, placementId, JULY).expect(403);
      await approve(manager, noteId).expect(403);
      await issue(esm, placementId, JULY).expect(403);
      await approve(esm, noteId).expect(403);
      await request(http)
        .get('/credit-notes')
        .set('authorization', `Bearer ${esm}`)
        .expect(403);
      await request(http)
        .get(`/credit-notes?placementId=${placementId}`)
        .set('authorization', `Bearer ${manager}`)
        .expect(200);
    });
  });

  describe('rules', () => {
    it('only a billed person-month can be credited', async () => {
      const { placementId } = await seedBillablePlacement('2094-06');
      const res = await issue(finance, placementId, '2094-06').expect(409);
      expect((res.body as NoteBody).code).toBe('PERSON_MONTH_NOT_BILLED');
      await issue(finance, randomUUID(), JULY).expect(404);
    });

    it('a credit note is not bound by the 60-day window', async () => {
      const placementId = await billed(MARCH);
      const fact = await currentFact(placementId, MARCH);
      // Too late for the centre...
      const late = await correct(esm, fact.id, 'LEFT').expect(409);
      expect((late.body as NoteBody).code).toBe('CORRECTION_WINDOW_CLOSED');
      // ...not for Finance.
      const res = await issue(finance, placementId, MARCH).expect(201);
      await approve(ops, (res.body as NoteBody).id).expect(200);
      expect((await currentFact(placementId, MARCH)).outcome).toBe('LEFT');
    });

    it('a rejected note reverses nothing and leaves the centre’s request open for a new note', async () => {
      const placementId = await billed();
      const fact = await currentFact(placementId, JULY);
      const parked = await correct(esm, fact.id, 'LEFT').expect(409);
      const blockedId = (parked.body as { correctionId: string }).correctionId;
      const first = await issue(finance, placementId, JULY).expect(201);
      await request(http)
        .post(`/credit-notes/${(first.body as NoteBody).id}/reject`)
        .set('authorization', `Bearer ${ops}`)
        .send({})
        .expect(400); // a note is required
      await reject(ops, (first.body as NoteBody).id).expect(200);
      expect(await shape(placementId, JULY)).toHaveLength(2);
      expect(
        (
          await db().verificationCorrection.findUniqueOrThrow({
            where: { id: blockedId },
          })
        ).status,
      ).toBe('BLOCKED_BILLED');
      await issue(finance, placementId, JULY).expect(201);
    });

    it('a money-neutral correction between issue and approval does not stop the credit', async () => {
      const { placementId, noteId } = await pendingNote();
      const fact = await currentFact(placementId, JULY);
      await correct(esm, fact.id, 'WON_BACK').expect(201);
      await approve(ops, noteId).expect(200);
      const chain = await db().verification.findMany({
        where: { placementId, period: JULY },
        orderBy: { revision: 'asc' },
      });
      expect(chain.map((f) => f.outcome)).toEqual([
        'ACTIVE',
        'WON_BACK',
        'LEFT',
      ]);
      expect(await shape(placementId, JULY)).toHaveLength(4);
    });

    it('if the bill no longer matches what the issuer saw, approval is refused', async () => {
      const { centreId } = await seedIds();
      // Billed with no centre: the note records "no payout line".
      const placementId = await billed(JULY, false);
      const res = await issue(finance, placementId, JULY).expect(201);
      expect((res.body as NoteBody).payoutPaise).toBeNull();
      // A payout line appears afterwards.
      await db().ledgerEntry.create({
        data: {
          runId: randomUUID(),
          period: JULY,
          kind: 'PAYOUT_LINE',
          amountPaise: 60000n,
          centreId,
          placementId,
          idempotencyKey: key(),
        },
      });
      const stale = await approve(ops, (res.body as NoteBody).id).expect(409);
      expect((stale.body as NoteBody).code).toBe('CREDIT_NOTE_STALE');
      expect(await shape(placementId, JULY)).toHaveLength(2);
      expect((await currentFact(placementId, JULY)).outcome).toBe('ACTIVE');
    });

    it('a failed audit write rolls the whole approval back', async () => {
      const { placementId, noteId } = await pendingNote();
      const spy = jest
        .spyOn(app.get(AuditService), 'record')
        .mockRejectedValueOnce(new Error('audit unavailable'));
      try {
        await approve(ops, noteId).expect(500);
      } finally {
        spy.mockRestore();
      }
      expect(await shape(placementId, JULY)).toHaveLength(2);
      expect((await currentFact(placementId, JULY)).outcome).toBe('ACTIVE');
      expect(
        (await db().creditNote.findUniqueOrThrow({ where: { id: noteId } }))
          .status,
      ).toBe('PENDING');
      await approve(ops, noteId).expect(200); // nothing half-written
    });
  });

  describe('closing a centre’s request without a credit', () => {
    const dismiss = (token: string, id: string, note?: string) =>
      request(http)
        .post(`/verification-corrections/${id}/dismiss`)
        .set('authorization', `Bearer ${token}`)
        .send(note === undefined ? {} : { note });

    it('Finance or Ops can dismiss with a note; the month stays billed and can still be credited later', async () => {
      const placementId = await billed();
      const fact = await currentFact(placementId, JULY);
      const parked = await correct(esm, fact.id, 'LEFT').expect(409);
      const blockedId = (parked.body as { correctionId: string }).correctionId;

      await dismiss(ops, blockedId).expect(400); // note required
      await dismiss(esm, blockedId, 'please').expect(403);
      await dismiss(manager, blockedId, 'looks fine').expect(403);
      const res = await dismiss(
        ops,
        blockedId,
        'Site register shows him present',
      ).expect(200);
      expect((res.body as NoteBody).status).toBe('DISMISSED');
      await dismiss(ops, blockedId, 'again').expect(200); // replay
      await dismiss(finance2, blockedId, 'me too').expect(409);

      expect(await shape(placementId, JULY)).toHaveLength(2);
      expect((await currentFact(placementId, JULY)).outcome).toBe('ACTIVE');
      // The centre can raise it again, and Finance can still credit it.
      await correct(esm, fact.id, 'LEFT').expect(409);
      await issue(finance, placementId, JULY).expect(201);
    });

    it('only a blocked request can be dismissed', async () => {
      const { placementId } = await seedBillablePlacement(JULY, {
        outcome: 'LEFT',
      });
      const fact = await currentFact(placementId, JULY);
      const pending = await correct(esm, fact.id, 'ACTIVE').expect(202);
      const res = await dismiss(
        ops,
        (pending.body as NoteBody).id,
        'not blocked',
      ).expect(409);
      expect((res.body as NoteBody).code).toBe('CORRECTION_NOT_BLOCKED');
    });
  });

  describe('what the centre and the contractor see', () => {
    it('the centre sees its request credited and its payout clawed back, and no head-office or contractor identity', async () => {
      const { centreId } = await seedIds();
      const placementId = await billed();
      const fact = await currentFact(placementId, JULY);
      await correct(esm, fact.id, 'LEFT').expect(409);
      const issued = await issue(finance, placementId, JULY).expect(201);
      const noteId = (issued.body as NoteBody).id;
      const approver = await seedPortalUser({ roles: ['FINANCE'] });
      await approve(await login(app, approver.email), noteId).expect(200);

      const list = await request(http)
        .get(`/verification-corrections?placementId=${placementId}`)
        .set('authorization', `Bearer ${esm}`)
        .expect(200);
      const items = (
        list.body as { items: { status: string; requestedById?: string }[] }
      ).items;
      expect(items.map((c) => c.status).sort()).toEqual([
        'APPLIED',
        'CREDITED',
      ]);
      // Its own request still names its own filer; the head-office row names nobody.
      expect(items.find((c) => c.status === 'CREDITED')!.requestedById).toBe(
        esmUserId,
      );
      expect(
        items.find((c) => c.status === 'APPLIED')!.requestedById,
      ).toBeUndefined();
      const raw = JSON.stringify(list.body);
      for (const hidden of [
        noteId,
        financeUserId,
        approver.id,
        'creditNoteId',
        'orgId',
      ])
        expect(raw).not.toContain(hidden);

      const payouts = await request(http)
        .get(`/payouts?period=${JULY}`)
        .set('authorization', `Bearer ${esm}`)
        .expect(200);
      const mine = (
        payouts.body as { centreId: string; clawedBackPaise: string }[]
      ).find((p) => p.centreId === centreId)!;
      expect(BigInt(mine.clawedBackPaise)).toBeGreaterThanOrEqual(60000n);
      const payoutsRaw = JSON.stringify(payouts.body);
      for (const hidden of ['orgId', 'creditNote', noteId])
        expect(payoutsRaw).not.toContain(hidden);

      // Head office sees who filed the credit-note correction.
      const wide = await request(http)
        .get(
          `/verification-corrections?placementId=${placementId}&status=APPLIED`,
        )
        .set('authorization', `Bearer ${ops}`)
        .expect(200);
      expect(
        (wide.body as { items: { requestedById: string }[] }).items[0]
          .requestedById,
      ).toBe(financeUserId);
    });

    it('the anomaly view counts the centre’s request once, and no billed month has a LEFT fact', async () => {
      const res = await request(http)
        .get('/audit/anomalies')
        .set('authorization', `Bearer ${ops}`)
        .expect(200);
      const c = (
        res.body as {
          corrections: {
            creditNotes: {
              billedButLeft: number;
              pendingOlderThanDays: { days: number; count: number };
            };
            byCentre: { status: string; direction: string; count: number }[];
          };
        }
      ).corrections;
      expect(c.creditNotes.billedButLeft).toBe(0);
      expect(c.creditNotes.pendingOlderThanDays.days).toBe(14);
      // Rows a credit note wrote are head office's doing, not centre activity.
      const appliedDown = c.byCentre
        .filter((r) => r.status === 'APPLIED' && r.direction === 'DOWN')
        .reduce((n, r) => n + r.count, 0);
      expect(appliedDown).toBe(
        await db().verificationCorrection.count({
          where: { status: 'APPLIED', direction: 'DOWN', creditNoteId: null },
        }),
      );
    });
  });

  describe('races and locks', () => {
    it('two approvers racing write one reversal', async () => {
      const { placementId, noteId } = await pendingNote();
      const [a, b] = await Promise.all([
        approve(ops, noteId),
        approve(finance2, noteId),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      expect(await shape(placementId, JULY)).toHaveLength(4);
      expect(
        await db().verification.count({ where: { placementId, period: JULY } }),
      ).toBe(2);
    });

    it('approve racing reject: exactly one decision stands', async () => {
      const { placementId, noteId } = await pendingNote();
      const [a, r] = await Promise.all([
        approve(ops, noteId),
        reject(finance2, noteId),
      ]);
      expect([a.status, r.status].sort()).toEqual([200, 409]);
      const note = await db().creditNote.findUniqueOrThrow({
        where: { id: noteId },
      });
      const lines = await shape(placementId, JULY);
      if (a.status === 200) {
        expect(note.status).toBe('APPROVED');
        expect(lines).toHaveLength(4);
      } else {
        expect(note.status).toBe('REJECTED');
        expect(lines).toHaveLength(2);
      }
    });

    it('an approval waits for a billing run on its period, and answers "retry" behind a long one', async () => {
      const { placementId, noteId } = await pendingNote();
      const short = await holdPeriodLock(JULY);
      let settled = false;
      const waiting = approve(ops, noteId).then((res) => {
        settled = true;
        return res;
      });
      await sleep(700);
      expect(settled).toBe(false);
      await short.release();
      expect((await waiting).status).toBe(200);
      expect(await shape(placementId, JULY)).toHaveLength(4);

      const second = await pendingNote();
      const long = await holdPeriodLock(JULY);
      try {
        const res = await approve(ops, second.noteId);
        expect(res.status).toBe(503);
        expect((res.body as NoteBody).code).toBe('PERIOD_BUSY');
      } finally {
        await long.release();
      }
      expect(await shape(second.placementId, JULY)).toHaveLength(2);
    });
  });

  describe('what the database itself refuses', () => {
    it('a credit note born approved, decided by its issuer, changed after the decision, or deleted', async () => {
      const placementId = await billed();
      const base = {
        placementId,
        period: JULY,
        cycle: 1,
        expectedInvoicePaise: 200000n,
        expectedPayoutPaise: 60000n,
        reasonCode: 'DATA_ENTRY_ERROR',
        issuedById: financeUserId,
      };
      await expect(
        db().creditNote.create({
          data: {
            ...base,
            idempotencyKey: key(),
            status: 'APPROVED',
            decidedById: esmUserId,
            decidedAt: new Date(),
          },
        }),
      ).rejects.toThrow(/cannot be created as APPROVED/);

      const note = await db().creditNote.create({
        data: {
          ...base,
          idempotencyKey: key(),
          openKey: `cn:${placementId}:${JULY}`,
          reason: 'typed by hand',
        },
      });
      const decide = (decidedById: string) =>
        db().creditNote.update({
          where: { id: note.id },
          data: {
            status: 'APPROVED',
            decidedById,
            decidedAt: new Date(),
            openKey: null,
          },
        });
      await expect(decide(financeUserId)).rejects.toThrow(/CreditNote_shape/);
      await decide(esmUserId);

      const change = (data: object) =>
        db().creditNote.update({ where: { id: note.id }, data });
      await expect(change({ status: 'REJECTED' })).rejects.toThrow(
        /is not allowed/,
      );
      await expect(change({ expectedInvoicePaise: 1n })).rejects.toThrow(
        /what was issued cannot change/,
      );
      await expect(change({ reason: 'rewritten' })).rejects.toThrow(
        /reason can only be erased/,
      );
      expect((await change({ reason: null })).reason).toBeNull();
      await expect(
        db().creditNote.delete({ where: { id: note.id } }),
      ).rejects.toThrow(/never deleted/);
    });

    it('reversal lines behind a note that nobody has approved', async () => {
      const { orgId, centreId } = await seedIds();
      const { placementId, noteId } = await pendingNote();
      await expect(
        db().ledgerEntry.createMany({
          data: [
            {
              runId: randomUUID(),
              period: JULY,
              kind: 'INVOICE_CREDIT',
              amountPaise: -200000n,
              orgId,
              placementId,
              idempotencyKey: key(),
              creditNoteId: noteId,
            },
            {
              runId: randomUUID(),
              period: JULY,
              kind: 'PAYOUT_CLAWBACK',
              amountPaise: -60000n,
              centreId,
              placementId,
              idempotencyKey: key(),
              creditNoteId: noteId,
            },
          ],
        }),
      ).rejects.toThrow(/no matching approved credit note/);
      expect(await shape(placementId, JULY)).toHaveLength(2);
    });

    it('a fact becoming LEFT while the month is still billed', async () => {
      const placementId = await billed();
      await expect(
        seedSupersedingFact(placementId, JULY, 'LEFT'),
      ).rejects.toThrow(/cannot become LEFT without a credit note/);
      expect((await currentFact(placementId, JULY)).outcome).toBe('ACTIVE');
    });

    it('a blocked request ending any way but credited or dismissed, or a credit-note link set otherwise', async () => {
      const placementId = await billed();
      const fact = await currentFact(placementId, JULY);
      const parked = await correct(esm, fact.id, 'LEFT').expect(409);
      const blockedId = (parked.body as { correctionId: string }).correctionId;
      const { noteId } = await pendingNote();
      const change = (data: object) =>
        db().verificationCorrection.update({ where: { id: blockedId }, data });
      await expect(
        change({
          status: 'APPROVED',
          decidedById: financeUserId,
          decidedAt: new Date(),
          openKey: null,
        }),
      ).rejects.toThrow(/is not allowed/);
      await expect(change({ creditNoteId: noteId })).rejects.toThrow(
        /credit note link is set only when a blocked request is credited/,
      );
      // CREDITED needs the credit note it was credited by.
      await expect(
        change({
          status: 'CREDITED',
          decidedById: financeUserId,
          decidedAt: new Date(),
          openKey: null,
        }),
      ).rejects.toThrow(/VerificationCorrection_shape/);
      expect((await correctionsOf(placementId))[0].status).toBe(
        'BLOCKED_BILLED',
      );
    });
  });

  it('the audit chain stays intact through credit notes, races and rollbacks', async () => {
    const [row] = await db().$queryRaw<
      { broken: bigint | null }[]
    >`SELECT audit_chain_verify() AS broken`;
    expect(row.broken).toBeNull();
  });
});
