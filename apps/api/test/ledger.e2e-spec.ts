import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import type { Prisma } from '@ursainyk/db';
import {
  createApp,
  db,
  FakeClock,
  login,
  RUN,
  seedApprovedCreditNote,
  seedBillablePlacement,
  seedIds,
  seedReversal,
  seedSupersedingFact,
  teardown,
} from './helpers';

interface Totals {
  invoicedPaise: string;
  payoutPaise: string;
}
interface RunBody {
  linesWritten: number;
  linesSkipped: number;
  writtenTotals: Totals;
  periodLedgerTotals: Totals;
}

const SEED_RATES = { pricePerActiveHeadPaise: 200000, esmShareBp: 3000 };

/**
 * ADR-0016: a billed line is undone by a reversal line in the same cycle,
 * and the month can then be billed again in the next cycle. This suite pins
 * what the database allows in the ledger and that every reader of it nets
 * reversals correctly. Reversals are written here by direct insert; the
 * credit-note API has its own suite. Periods: 2095-xx, owned by this suite.
 */
describe('ledger: reversals and billing cycles (e2e)', () => {
  let app: INestApplication<App>;
  let http: App;
  let finance: string;
  let ops: string;
  let esm: string;
  let keyCounter = 0;
  const key = () => `led-${RUN}-${String(++keyCounter).padStart(4, '0')}`;

  const run = async (period: string): Promise<RunBody> => {
    const res = await request(http)
      .post('/billing/runs')
      .set('authorization', `Bearer ${finance}`)
      .send({ period, idempotencyKey: key() })
      .expect(201);
    return res.body as RunBody;
  };

  const lines = (placementId: string, period: string) =>
    db().ledgerEntry.findMany({
      where: { placementId, period },
      orderBy: { id: 'asc' },
    });

  const shape = async (placementId: string, period: string) =>
    (await lines(placementId, period)).map(
      (l) => `${l.kind}#${l.cycle}:${l.amountPaise}`,
    );

  const invoice = async (period: string) => {
    const res = await request(http)
      .get(`/billing/invoices?period=${period}`)
      .set('authorization', `Bearer ${finance}`)
      .expect(200);
    return (
      res.body as {
        totalPaise: string;
        creditedPaise: string;
        lines: number;
      }[]
    )[0];
  };

  const payout = async (period: string) => {
    const res = await request(http)
      .get(`/payouts?period=${period}`)
      .set('authorization', `Bearer ${finance}`)
      .expect(200);
    return (
      res.body as {
        totalPaise: string;
        clawedBackPaise: string;
        lines: number;
      }[]
    )[0];
  };

  const billedFlag = async (placementId: string): Promise<boolean> => {
    const res = await request(http)
      .get(`/verifications?placementId=${placementId}`)
      .set('authorization', `Bearer ${finance}`)
      .expect(200);
    return (res.body as { items: { billed: boolean }[] }).items[0].billed;
  };

  const needsRun = async (period: string): Promise<number> => {
    const res = await request(http)
      .get('/audit/anomalies')
      .set('authorization', `Bearer ${ops}`)
      .expect(200);
    const rows = (
      res.body as {
        corrections: { needsBillingRun: { period: string; count: number }[] };
      }
    ).corrections.needsBillingRun;
    return rows.find((r) => r.period === period)?.count ?? 0;
  };

  const setRates = (value: Prisma.InputJsonValue) =>
    db().systemConfig.update({
      where: { key: 'billing.rates' },
      data: { value },
    });

  /**
   * The person left after all: lines reversed, then the fact to LEFT. In
   * that order: a fact cannot become LEFT while its head is still open.
   */
  const credit = async (placementId: string, period: string) => {
    const reversal = await seedReversal(placementId, period);
    await seedSupersedingFact(placementId, period, 'LEFT');
    return reversal;
  };

  beforeAll(async () => {
    // Every 2095 month used below has ended.
    app = await createApp({ clock: new FakeClock('2095-11-15T06:00:00Z') });
    http = app.getHttpServer();
    [finance, ops, esm] = await Promise.all([
      login(app, 'finance@dev.local'),
      login(app, 'ops@dev.local'),
      login(app, 'esm@dev.local'),
    ]);
  });
  afterAll(async () => {
    await setRates(SEED_RATES);
    await teardown(app);
  });

  describe('bill, credit, bill again, credit again', () => {
    const PERIOD = '2095-01';
    let a: string;
    let b: string;

    it('first run bills cycle 1', async () => {
      a = (await seedBillablePlacement(PERIOD)).placementId;
      b = (await seedBillablePlacement(PERIOD)).placementId;
      const body = await run(PERIOD);
      expect(body.linesWritten).toBe(4);
      expect(await shape(a, PERIOD)).toEqual([
        'INVOICE_LINE#1:200000',
        'PAYOUT_LINE#1:60000',
      ]);
      const [first] = await lines(a, PERIOD);
      expect(first.idempotencyKey).toBe(
        `bill:v2:${PERIOD}:${a}:INVOICE_LINE:1`,
      );
      expect(await invoice(PERIOD)).toEqual(
        expect.objectContaining({
          totalPaise: '400000',
          creditedPaise: '0',
          lines: 2,
        }),
      );
    });

    it('after a credit every reader shows the net, and the month is no longer billed', async () => {
      await credit(a, PERIOD);
      expect(await shape(a, PERIOD)).toEqual([
        'INVOICE_LINE#1:200000',
        'PAYOUT_LINE#1:60000',
        'INVOICE_CREDIT#1:-200000',
        'PAYOUT_CLAWBACK#1:-60000',
      ]);
      expect(await invoice(PERIOD)).toEqual(
        expect.objectContaining({
          totalPaise: '200000',
          creditedPaise: '200000',
          lines: 2, // heads charged; the credit is not a line billed
        }),
      );
      expect(await payout(PERIOD)).toEqual(
        expect.objectContaining({
          totalPaise: '60000',
          clawedBackPaise: '60000',
          lines: 2,
        }),
      );
      expect(await billedFlag(a)).toBe(false);
      expect(await billedFlag(b)).toBe(true);

      const analytics = await request(http)
        .get(`/analytics/overview?period=${PERIOD}`)
        .set('authorization', `Bearer ${ops}`)
        .expect(200);
      expect((analytics.body as { money: object }).money).toEqual({
        INVOICE_LINE: '400000',
        PAYOUT_LINE: '120000',
        INVOICE_CREDIT: '200000', // positive: the amount reversed
        PAYOUT_CLAWBACK: '60000',
      });
    });

    it('a rerun after the credit writes nothing: the fact is LEFT', async () => {
      const body = await run(PERIOD);
      expect(body.linesWritten).toBe(0);
      expect(body.periodLedgerTotals).toEqual({
        invoicedPaise: '200000',
        payoutPaise: '60000',
      });
      expect(await needsRun(PERIOD)).toBe(0);
    });

    it('if the person was active after all, the next run bills cycle 2 at the current rate', async () => {
      await seedSupersedingFact(a, PERIOD, 'ACTIVE');
      expect(await needsRun(PERIOD)).toBe(1);
      await setRates({ pricePerActiveHeadPaise: 300000, esmShareBp: 3000 });
      try {
        const body = await run(PERIOD);
        expect(body.linesWritten).toBe(2);
        expect(body.linesSkipped).toBe(2); // b is still open in cycle 1
        expect(body.writtenTotals).toEqual({
          invoicedPaise: '300000',
          payoutPaise: '90000',
        });
      } finally {
        await setRates(SEED_RATES);
      }
      expect((await shape(a, PERIOD)).slice(4)).toEqual([
        'INVOICE_LINE#2:300000',
        'PAYOUT_LINE#2:90000',
      ]);
      expect(await billedFlag(a)).toBe(true);
      expect(await needsRun(PERIOD)).toBe(0);
      expect(await invoice(PERIOD)).toEqual(
        expect.objectContaining({
          totalPaise: '500000', // 200000 (b) + 300000 (a, cycle 2)
          creditedPaise: '200000',
          lines: 3,
        }),
      );
      // A rerun is still a no-op.
      expect((await run(PERIOD)).linesWritten).toBe(0);
    });

    it('a second credit reverses exactly what cycle 2 wrote, whatever the rate is now', async () => {
      const { cycle } = await credit(a, PERIOD);
      expect(cycle).toBe(2);
      expect((await shape(a, PERIOD)).slice(6)).toEqual([
        'INVOICE_CREDIT#2:-300000',
        'PAYOUT_CLAWBACK#2:-90000',
      ]);
      expect(await invoice(PERIOD)).toEqual(
        expect.objectContaining({
          totalPaise: '200000',
          creditedPaise: '500000',
          lines: 3,
        }),
      );
      expect(await payout(PERIOD)).toEqual(
        expect.objectContaining({
          totalPaise: '60000',
          clawedBackPaise: '150000',
        }),
      );
      expect(await billedFlag(a)).toBe(false);
    });
  });

  it('a centre’s downward correction is refused while the head is open', async () => {
    // October 2095: ended, and still inside its 60-day correction window.
    const PERIOD = '2095-10';
    const { placementId } = await seedBillablePlacement(PERIOD);
    await run(PERIOD);
    const fact = await db().verification.findFirstOrThrow({
      where: { placementId, period: PERIOD, supersededBy: { is: null } },
    });
    const res = await request(http)
      .post(`/verifications/${fact.id}/corrections`)
      .set('authorization', `Bearer ${esm}`)
      .send({
        toOutcome: 'LEFT',
        reasonCode: 'DATA_ENTRY_ERROR',
        idempotencyKey: key(),
      })
      .expect(409);
    expect((res.body as { code: string }).code).toBe('PERSON_MONTH_BILLED');
  });

  describe('edges', () => {
    it('a 0-paise payout line is still a line: it is clawed back and the head closes', async () => {
      const PERIOD = '2095-02';
      const { placementId } = await seedBillablePlacement(PERIOD);
      await setRates({ pricePerActiveHeadPaise: 200000, esmShareBp: 0 });
      try {
        await run(PERIOD);
      } finally {
        await setRates(SEED_RATES);
      }
      expect(await shape(placementId, PERIOD)).toEqual([
        'INVOICE_LINE#1:200000',
        'PAYOUT_LINE#1:0',
      ]);
      expect(await billedFlag(placementId)).toBe(true);
      await credit(placementId, PERIOD);
      expect((await shape(placementId, PERIOD)).slice(2)).toEqual([
        'INVOICE_CREDIT#1:-200000',
        'PAYOUT_CLAWBACK#1:0',
      ]);
      expect(await billedFlag(placementId)).toBe(false);
    });

    it('a placement with no centre is credited and re-billed on the invoice side alone', async () => {
      const PERIOD = '2095-03';
      const { placementId } = await seedBillablePlacement(PERIOD, {
        withCentre: false,
      });
      await run(PERIOD);
      await credit(placementId, PERIOD);
      await seedSupersedingFact(placementId, PERIOD, 'ACTIVE');
      expect((await run(PERIOD)).linesWritten).toBe(1);
      expect(await shape(placementId, PERIOD)).toEqual([
        'INVOICE_LINE#1:200000',
        'INVOICE_CREDIT#1:-200000',
        'INVOICE_LINE#2:200000',
      ]);
    });

    it('a month billed under the old ledger key is not billed again', async () => {
      const PERIOD = '2095-04';
      const { placementId, orgId, centreId } =
        await seedBillablePlacement(PERIOD);
      // Lines as the previous key format wrote them.
      await db().ledgerEntry.createMany({
        data: [
          {
            runId: randomUUID(),
            period: PERIOD,
            kind: 'INVOICE_LINE',
            amountPaise: 200000n,
            orgId,
            placementId,
            idempotencyKey: `bill:v1:${PERIOD}:${placementId}:INVOICE_LINE`,
          },
          {
            runId: randomUUID(),
            period: PERIOD,
            kind: 'PAYOUT_LINE',
            amountPaise: 60000n,
            centreId,
            placementId,
            idempotencyKey: `bill:v1:${PERIOD}:${placementId}:PAYOUT_LINE`,
          },
        ],
      });
      const body = await run(PERIOD);
      expect(body.linesWritten).toBe(0);
      expect(body.linesSkipped).toBe(2);
      expect(await lines(placementId, PERIOD)).toHaveLength(2);
    });
  });

  describe('what the database itself refuses', () => {
    const PERIOD = '2095-05';
    let orgId: string;
    let centreId: string;

    const insert = (
      placementId: string,
      kind:
        'INVOICE_LINE' | 'PAYOUT_LINE' | 'INVOICE_CREDIT' | 'PAYOUT_CLAWBACK',
      amountPaise: bigint,
      opts: {
        cycle?: number;
        orgId?: string;
        centreId?: string;
        creditNoteId?: string;
      } = {},
    ) => {
      const invoiceSide = kind === 'INVOICE_LINE' || kind === 'INVOICE_CREDIT';
      return db().ledgerEntry.create({
        data: {
          runId: randomUUID(),
          period: PERIOD,
          kind,
          cycle: opts.cycle ?? 1,
          amountPaise,
          orgId: invoiceSide ? (opts.orgId ?? orgId) : null,
          centreId: invoiceSide ? null : (opts.centreId ?? centreId),
          placementId,
          idempotencyKey: key(),
          ...(opts.creditNoteId && { creditNoteId: opts.creditNoteId }),
        },
      });
    };

    /** A billed placement in PERIOD (invoice 200000, payout 60000). */
    const billed = async (withCentre = true) => {
      const { placementId } = await seedBillablePlacement(PERIOD, {
        withCentre,
      });
      await run(PERIOD);
      return placementId;
    };

    beforeAll(async () => {
      const ids = await seedIds();
      orgId = ids.orgId;
      centreId = ids.centreId;
    });

    it('a second bill before the first is credited', async () => {
      const p = await billed();
      await expect(
        insert(p, 'INVOICE_LINE', 200000n, { cycle: 2 }),
      ).rejects.toThrow(/cycle 2 cannot be billed before cycle 1 is credited/);
    });

    it('a reversal that is not the exact negative of its line, or names another party', async () => {
      const p = await billed();
      const NEGATE = /must negate exactly the line it reverses/;
      await expect(insert(p, 'INVOICE_CREDIT', -199999n)).rejects.toThrow(
        NEGATE,
      );
      await expect(insert(p, 'INVOICE_CREDIT', 200000n)).rejects.toThrow(
        NEGATE,
      );
      await expect(
        insert(p, 'INVOICE_CREDIT', -200000n, { orgId: randomUUID() }),
      ).rejects.toThrow(NEGATE);
      await expect(
        insert(p, 'PAYOUT_CLAWBACK', -60000n, { centreId: randomUUID() }),
      ).rejects.toThrow(NEGATE);
      expect(await lines(p, PERIOD)).toHaveLength(2);
    });

    it('a reversal with no approved credit note behind it', async () => {
      const p = await billed();
      await expect(insert(p, 'INVOICE_CREDIT', -200000n)).rejects.toThrow(
        /no matching approved credit note/,
      );
      expect(await lines(p, PERIOD)).toHaveLength(2);
    });

    it('half a reversal: a credit without its clawback, or the reverse', async () => {
      const p = await billed();
      const { creditNoteId } = await seedApprovedCreditNote(p, PERIOD);
      const TOGETHER = /must be written together/;
      await expect(
        insert(p, 'INVOICE_CREDIT', -200000n, { creditNoteId }),
      ).rejects.toThrow(TOGETHER);
      await expect(
        insert(p, 'PAYOUT_CLAWBACK', -60000n, { creditNoteId }),
      ).rejects.toThrow(TOGETHER);
      expect(await lines(p, PERIOD)).toHaveLength(2);
      // Both in one statement is the only way in.
      await db().ledgerEntry.createMany({
        data: [
          {
            runId: randomUUID(),
            period: PERIOD,
            kind: 'INVOICE_CREDIT',
            amountPaise: -200000n,
            orgId,
            placementId: p,
            idempotencyKey: key(),
            creditNoteId,
          },
          {
            runId: randomUUID(),
            period: PERIOD,
            kind: 'PAYOUT_CLAWBACK',
            amountPaise: -60000n,
            centreId,
            placementId: p,
            idempotencyKey: key(),
            creditNoteId,
          },
        ],
      });
      expect(await lines(p, PERIOD)).toHaveLength(4);
    });

    it('reversing the same line twice', async () => {
      const p = await billed();
      const { creditNoteId } = await credit(p, PERIOD);
      await expect(
        db().ledgerEntry.createMany({
          data: [
            {
              runId: randomUUID(),
              period: PERIOD,
              kind: 'INVOICE_CREDIT',
              amountPaise: -200000n,
              orgId,
              placementId: p,
              idempotencyKey: key(),
              creditNoteId,
            },
            {
              runId: randomUUID(),
              period: PERIOD,
              kind: 'PAYOUT_CLAWBACK',
              amountPaise: -60000n,
              centreId,
              placementId: p,
              idempotencyKey: key(),
              creditNoteId,
            },
          ],
        }),
      ).rejects.toMatchObject({ code: 'P2002' });
    });

    it('a charge into a cycle that is already credited', async () => {
      const p = await billed(false); // invoice side only
      await credit(p, PERIOD);
      await expect(insert(p, 'PAYOUT_LINE', 60000n)).rejects.toThrow(
        /cycle 1 is already credited/,
      );
    });

    it('a payout with no invoice line, and a reversal of nothing', async () => {
      const { placementId } = await seedBillablePlacement(PERIOD, {
        outcome: 'LEFT',
      });
      await expect(insert(placementId, 'PAYOUT_LINE', 60000n)).rejects.toThrow(
        /payout line without an invoice line/,
      );
      await expect(
        insert(placementId, 'INVOICE_CREDIT', -200000n),
      ).rejects.toThrow(/no line to reverse/);
    });

    it('lines with the wrong sign or the wrong party for their kind', async () => {
      const { placementId } = await seedBillablePlacement(PERIOD, {
        outcome: 'LEFT',
      });
      const SHAPE = /LedgerEntry_shape/;
      await expect(insert(placementId, 'INVOICE_LINE', -1n)).rejects.toThrow(
        SHAPE,
      );
      await expect(
        db().ledgerEntry.create({
          data: {
            runId: randomUUID(),
            period: PERIOD,
            kind: 'INVOICE_LINE',
            amountPaise: 200000n,
            centreId, // an invoice line must name the contractor instead
            placementId,
            idempotencyKey: key(),
          },
        }),
      ).rejects.toThrow(SHAPE);
    });
  });

  it('existing lines and facts are still append-only', async () => {
    const row = await db().ledgerEntry.findFirstOrThrow({
      where: { period: '2095-01' },
    });
    await expect(
      db().ledgerEntry.update({
        where: { id: row.id },
        data: { amountPaise: 1n },
      }),
    ).rejects.toThrow(/append-only/);
    await expect(
      db().ledgerEntry.delete({ where: { id: row.id } }),
    ).rejects.toThrow(/append-only/);
  });
});
