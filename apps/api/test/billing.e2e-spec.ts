import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import type { Prisma } from '@ursainyk/db';
import { AuditService } from '../src/modules/audit/audit.service';
import {
  createApp,
  db,
  FakeClock,
  login,
  RUN,
  seedBillablePlacement,
  teardown,
} from './helpers';

interface Totals {
  invoicedPaise: string;
  payoutPaise: string;
}
interface RunBody {
  runId: string;
  period: string;
  linesWritten: number;
  linesSkipped: number;
  writtenTotals: Totals;
  periodLedgerTotals: Totals;
  totals: Totals;
}

// Seed rates: Rs 2000 per active head, centre share 30%.
const PRICE = 200_000n;
const SHARE = 60_000n;
const SEED_RATES = { pricePerActiveHeadPaise: 200000, esmShareBp: 3000 };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * ADR-0013: the ledger holds one line per placement, period and kind. These
 * tests pin the money behaviour of POST /billing/runs: a month can be rerun
 * any number of times, by anyone, with any key, and each placement is billed
 * exactly once. Every test owns its period (2098-xx; flow.e2e-spec uses
 * 2099-01), so the suites stay independent in a shared database.
 */
describe('billing runs: one line per placement, period and kind (e2e)', () => {
  let app: INestApplication<App>;
  let http: App;
  let finance: string;

  const run = (period: string, idempotencyKey: string) =>
    request(http)
      .post('/billing/runs')
      .set('authorization', `Bearer ${finance}`)
      .send({ period, idempotencyKey });

  const ledger = (period: string) =>
    db().ledgerEntry.findMany({
      where: { period },
      orderBy: { id: 'asc' },
    });

  const outboxCount = (period: string) =>
    db().outbox.count({
      where: {
        eventType: 'billing.run_completed',
        payload: { path: ['period'], equals: period },
      },
    });

  const setRates = (value: Prisma.InputJsonValue) =>
    db().systemConfig.update({
      where: { key: 'billing.rates' },
      data: { value },
    });

  beforeAll(async () => {
    // Every 2098 month below has ended; 2099-01 is the month in progress.
    app = await createApp({ clock: new FakeClock('2099-01-15T06:00:00Z') });
    http = app.getHttpServer();
    finance = await login(app, 'finance@dev.local');
  });
  afterAll(async () => {
    await setRates(SEED_RATES);
    await teardown(app);
  });

  describe('reruns of one month', () => {
    const PERIOD = '2098-01';
    const keyA = `e2e-a-${RUN}`;

    it('first run bills every verified placement once', async () => {
      await seedBillablePlacement(PERIOD);
      await seedBillablePlacement(PERIOD);
      const res = await run(PERIOD, keyA).expect(201);
      const body = res.body as RunBody;
      expect(body.linesWritten).toBe(4); // 2 invoice + 2 payout
      expect(body.linesSkipped).toBe(0);
      expect(body.writtenTotals).toEqual({
        invoicedPaise: (2n * PRICE).toString(),
        payoutPaise: (2n * SHARE).toString(),
      });
      expect(body.periodLedgerTotals).toEqual(body.writtenTotals);
    });

    it('replay with the same key writes nothing', async () => {
      const res = await run(PERIOD, keyA).expect(201);
      const body = res.body as RunBody;
      expect(body.linesWritten).toBe(0);
      expect(body.linesSkipped).toBe(4);
    });

    it('rerun with a NEW key writes nothing (no double billing)', async () => {
      const res = await run(PERIOD, `e2e-b-${RUN}`).expect(201);
      const body = res.body as RunBody;
      expect(body.linesWritten).toBe(0);
      expect(body.linesSkipped).toBe(4);
      expect(body.writtenTotals).toEqual({
        invoicedPaise: '0',
        payoutPaise: '0',
      });
      expect(body.periodLedgerTotals.invoicedPaise).toBe(
        (2n * PRICE).toString(),
      );

      const invoices = await request(http)
        .get(`/billing/invoices?period=${PERIOD}`)
        .set('authorization', `Bearer ${finance}`)
        .expect(200);
      const rows = invoices.body as { totalPaise: string; lines: number }[];
      expect(rows).toHaveLength(1);
      expect(rows[0].totalPaise).toBe((2n * PRICE).toString());
      expect(rows[0].lines).toBe(2);
    });

    it('late verification: rerun bills only the new placement', async () => {
      const late = await seedBillablePlacement(PERIOD);
      const res = await run(PERIOD, `e2e-c-${RUN}`).expect(201);
      const body = res.body as RunBody;
      expect(body.linesWritten).toBe(2);
      expect(body.linesSkipped).toBe(4);
      expect(body.writtenTotals).toEqual({
        invoicedPaise: PRICE.toString(),
        payoutPaise: SHARE.toString(),
      });
      const rows = await ledger(PERIOD);
      expect(rows).toHaveLength(6);
      expect(
        rows.filter((r) => r.placementId === late.placementId),
      ).toHaveLength(2);
    });

    it('rate change: existing lines keep their amount, late lines use the current rate', async () => {
      const NEW_PRICE = 300_000n;
      const NEW_SHARE = 90_000n;
      await setRates({ pricePerActiveHeadPaise: 300000, esmShareBp: 3000 });
      try {
        const late = await seedBillablePlacement(PERIOD);
        const res = await run(PERIOD, `e2e-d-${RUN}`).expect(201);
        const body = res.body as RunBody;
        expect(body.linesWritten).toBe(2);
        expect(body.writtenTotals).toEqual({
          invoicedPaise: NEW_PRICE.toString(),
          payoutPaise: NEW_SHARE.toString(),
        });
        expect(body.periodLedgerTotals).toEqual({
          invoicedPaise: (3n * PRICE + NEW_PRICE).toString(),
          payoutPaise: (3n * SHARE + NEW_SHARE).toString(),
        });
        const invoiceLines = (await ledger(PERIOD)).filter(
          (r) => r.kind === 'INVOICE_LINE',
        );
        const old = invoiceLines.filter(
          (r) => r.placementId !== late.placementId,
        );
        expect(old).toHaveLength(3);
        expect(old.every((r) => r.amountPaise === PRICE)).toBe(true);
      } finally {
        await setRates(SEED_RATES);
      }
    });

    it('the database itself rejects a second line for the same placement, period and kind', async () => {
      const [existing] = await ledger(PERIOD);
      await expect(
        db().ledgerEntry.create({
          data: {
            runId: existing.runId,
            period: existing.period,
            kind: existing.kind,
            amountPaise: existing.amountPaise,
            orgId: existing.orgId,
            centreId: existing.centreId,
            placementId: existing.placementId,
            idempotencyKey: `e2e-direct-${RUN}`, // fresh key: only the tuple collides
          },
        }),
      ).rejects.toMatchObject({ code: 'P2002' });
    });

    it('a key already used for one month still bills another month', async () => {
      const OTHER = '2098-02';
      await seedBillablePlacement(OTHER);
      const res = await run(OTHER, keyA).expect(201);
      expect((res.body as RunBody).linesWritten).toBe(2);
    });
  });

  describe('concurrency', () => {
    it('a run waits for an uncommitted line, then skips it', async () => {
      const PERIOD = '2098-03';
      const seeded = await seedBillablePlacement(PERIOD);

      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let inserted!: () => void;
      const insertedSignal = new Promise<void>((r) => (inserted = r));

      // Transaction A: writes the invoice line and stays open.
      const txA = db().$transaction(async (tx) => {
        await tx.ledgerEntry.create({
          data: {
            runId: '00000000-0000-7000-8000-000000000000',
            period: PERIOD,
            kind: 'INVOICE_LINE',
            amountPaise: PRICE,
            orgId: seeded.orgId,
            placementId: seeded.placementId,
            idempotencyKey: `e2e-race-${RUN}`,
          },
        });
        inserted();
        await gate;
      });
      await insertedSignal;

      // Run B must block on A's uncommitted index entry.
      let settled = false;
      const runB = run(PERIOD, `e2e-race-b-${RUN}`).then((res) => {
        settled = true;
        return res;
      });
      await sleep(700);
      expect(settled).toBe(false);

      release();
      await txA;
      const res = await runB;
      expect(res.status).toBe(201);
      const body = res.body as RunBody;
      expect(body.linesWritten).toBe(1); // payout only: the invoice line was A's
      expect(body.linesSkipped).toBe(1);

      const rows = await ledger(PERIOD);
      expect(rows.map((r) => r.kind).sort()).toEqual([
        'INVOICE_LINE',
        'PAYOUT_LINE',
      ]);
    });

    it('two runs racing with different keys bill each placement once and keep the audit chain intact', async () => {
      const PERIOD = '2098-04';
      await Promise.all([
        seedBillablePlacement(PERIOD),
        seedBillablePlacement(PERIOD),
        seedBillablePlacement(PERIOD),
      ]);
      const [a, b] = await Promise.all([
        run(PERIOD, `e2e-par-a-${RUN}`),
        run(PERIOD, `e2e-par-b-${RUN}`),
      ]);
      expect(a.status).toBe(201);
      expect(b.status).toBe(201);
      const written =
        (a.body as RunBody).linesWritten + (b.body as RunBody).linesWritten;
      expect(written).toBe(6);
      expect(await ledger(PERIOD)).toHaveLength(6);

      const [row] = await db().$queryRaw<
        { broken: bigint | null }[]
      >`SELECT audit_chain_verify() AS broken`;
      expect(row.broken).toBeNull();
    });
  });

  describe('atomicity', () => {
    it('a failed audit write rolls back the ledger lines and the outbox event', async () => {
      const PERIOD = '2098-05';
      await seedBillablePlacement(PERIOD);
      const spy = jest
        .spyOn(app.get(AuditService), 'record')
        .mockRejectedValueOnce(new Error('audit unavailable'));
      try {
        await run(PERIOD, `e2e-atomic-a-${RUN}`).expect(500);
      } finally {
        spy.mockRestore();
      }
      expect(await ledger(PERIOD)).toHaveLength(0);
      expect(await outboxCount(PERIOD)).toBe(0);

      // Nothing half-written: the next run bills the month in full.
      const res = await run(PERIOD, `e2e-atomic-b-${RUN}`).expect(201);
      expect((res.body as RunBody).linesWritten).toBe(2);
    });

    it('one outbox event per run that wrote lines, none for a zero-write rerun', async () => {
      const PERIOD = '2098-06';
      await seedBillablePlacement(PERIOD);
      await run(PERIOD, `e2e-outbox-a-${RUN}`).expect(201);
      expect(await outboxCount(PERIOD)).toBe(1);
      await run(PERIOD, `e2e-outbox-b-${RUN}`).expect(201);
      expect(await outboxCount(PERIOD)).toBe(1);

      const audit = await db().auditLog.findFirst({
        where: { action: 'billing.run' },
        orderBy: { id: 'desc' },
      });
      expect(audit?.data).toMatchObject({
        period: PERIOD,
        lines: 0,
        skipped: 2,
        clientKey: `e2e-outbox-b-${RUN}`,
        rates: { pricePerActiveHeadPaise: '200000', esmShareBp: '3000' },
      });
    });
  });

  describe('edges', () => {
    it('a month with only LEFT facts writes no lines', async () => {
      const PERIOD = '2098-07';
      await seedBillablePlacement(PERIOD, { outcome: 'LEFT' });
      const res = await run(PERIOD, `e2e-left-${RUN}`).expect(201);
      const body = res.body as RunBody;
      expect(body.linesWritten).toBe(0);
      expect(body.linesSkipped).toBe(0);
      expect(body.periodLedgerTotals).toEqual({
        invoicedPaise: '0',
        payoutPaise: '0',
      });
      expect(await ledger(PERIOD)).toHaveLength(0);
    });

    it('a placement without a centre is invoiced with no payout line', async () => {
      const PERIOD = '2098-08';
      await seedBillablePlacement(PERIOD, { withCentre: false });
      const res = await run(PERIOD, `e2e-nocentre-${RUN}`).expect(201);
      const body = res.body as RunBody;
      expect(body.linesWritten).toBe(1);
      expect(body.writtenTotals).toEqual({
        invoicedPaise: PRICE.toString(),
        payoutPaise: '0',
      });
    });

    it('the month in progress and future months are refused', async () => {
      await seedBillablePlacement('2099-01');
      await run('2099-01', `e2e-running-${RUN}`).expect(400);
      await run('2099-05', `e2e-future-${RUN}`).expect(400);
      expect(await ledger('2099-01')).toHaveLength(0);
    });

    it('a month with no verification facts is refused', async () => {
      await run('2098-12', `e2e-empty-${RUN}`).expect(409);
    });
  });
});
