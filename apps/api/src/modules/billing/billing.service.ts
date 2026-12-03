import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  BillingRun,
  BillingRunResult,
  LedgerQuery,
} from '@ursainyk/contracts';
import {
  CURRENT_FACT,
  lockPeriod,
  withGlobalScope,
  type Prisma,
} from '@ursainyk/db';
import {
  billingCycle,
  computeBillingRun,
  currentPeriod,
  isReversal,
  ledgerKey,
  netBySide,
  positionOf,
  type LedgerKind,
  type BillingRates,
  type VerificationFact,
} from '@ursainyk/engine-billing';
import { scopeOf } from '@ursainyk/rbac';
import { Clock } from '../../common/clock';
import { AuditService } from '../audit/audit.service';
import { OutboxService } from '../notifications/outbox.service';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthUser } from '../identity/auth-user';

/** Billing writes a few statements; fail fast rather than hold locks. */
const RUN_TX_TIMEOUT_MS = 10_000;

function byPlacement<T extends { placementId: string }>(a: T, b: T): number {
  return a.placementId < b.placementId
    ? -1
    : a.placementId > b.placementId
      ? 1
      : 0;
}

/** Net totals per side as paise strings. Reversals are negative, so a sum is the net. */
function totalsOf(lines: { kind: LedgerKind; amountPaise: bigint }[]) {
  const net = netBySide(lines);
  return {
    invoicedPaise: net.invoicePaise.toString(),
    payoutPaise: net.payoutPaise.toString(),
  };
}

/**
 * Fold (party, period, kind) groups into one row per party and period:
 * net amount, the reversed amount as a positive figure, and the number of
 * charges (reversal lines are not counted as lines billed).
 */
function foldProjection<
  G extends {
    period: string;
    kind: LedgerKind;
    _sum: { amountPaise: bigint | null };
    _count: number;
  },
>(groups: G[], partyOf: (g: G) => string | null) {
  const out = new Map<
    string,
    {
      party: string | null;
      period: string;
      netPaise: bigint;
      reversedPaise: bigint;
      charges: number;
    }
  >();
  for (const g of groups) {
    const party = partyOf(g);
    const key = `${party}:${g.period}`;
    const row = out.get(key) ?? {
      party,
      period: g.period,
      netPaise: 0n,
      reversedPaise: 0n,
      charges: 0,
    };
    const sum = g._sum.amountPaise ?? 0n;
    row.netPaise += sum;
    if (isReversal(g.kind)) row.reversedPaise -= sum;
    else row.charges += g._count;
    out.set(key, row);
  }
  return [...out.values()];
}

/**
 * Manual-assisted billing runs (R1): a Finance human triggers, the pure
 * engine computes, the ledger records append-only lines (ADR-0005).
 *
 * What stops a month being billed twice is the database (ADR-0013,
 * ADR-0016): the ledger holds at most one line per placement, period, kind
 * and cycle, and at most one uncredited invoice line per placement and
 * period. So a rerun, whatever key it carries, appends only the lines that
 * are missing (late verification facts, or a month billed again after a
 * credit) and never touches or reprices existing ones.
 * Invoices/payouts are GROUP BY projections over the ledger — never stored,
 * never edited.
 */
@Injectable()
export class BillingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly clock: Clock,
  ) {}

  async run(actor: AuthUser, input: BillingRun): Promise<BillingRunResult> {
    const { period } = input;
    // Only months that have ended (India time). A fact for the running month
    // can still turn out wrong, and a billed line cannot be taken back.
    if (period >= currentPeriod(this.clock.now()))
      throw new BadRequestException(
        'billing runs only for months that have ended',
      );
    const rates = await this.rates();
    const runId = randomUUID();

    // One transaction: ledger lines, outbox event and audit row commit
    // together or not at all.
    return withGlobalScope(
      this.prisma.db,
      async (tx) => {
        // Exclusive for the whole run (ADR-0015): no fact for this period
        // can be superseded between reading it and writing its lines, and
        // runs for one period go one at a time.
        await lockPeriod(tx, period, 'exclusive');
        const facts = await this.factsForPeriod(tx, period);
        if (facts.length === 0)
          throw new ConflictException('no verification facts for period');

        const result = computeBillingRun(facts, rates);

        // Where each placement's month stands (ADR-0016): an open head is
        // already billed and its lines will collide and be skipped; a
        // credited one is billed again in the next cycle.
        const before = await tx.ledgerEntry.findMany({
          where: { period },
          select: { placementId: true, kind: true, cycle: true },
        });
        const linesOf = new Map<
          string,
          { kind: LedgerKind; cycle: number }[]
        >();
        for (const l of before) {
          const list = linesOf.get(l.placementId) ?? [];
          list.push(l);
          linesOf.set(l.placementId, list);
        }
        const cycleFor = (placementId: string) =>
          billingCycle(positionOf(linesOf.get(placementId) ?? []));

        // Insert order is contractual (ADR-0013): invoice lines then payout
        // lines, each by placementId. Two concurrent runs then take index
        // locks in the same order and cannot deadlock. The payout guard also
        // needs its invoice line to come first.
        const rows = [
          ...[...result.invoiceLines].sort(byPlacement).map((l) => {
            const cycle = cycleFor(l.placementId);
            return {
              runId,
              period,
              kind: 'INVOICE_LINE' as const,
              cycle,
              amountPaise: l.amountPaise,
              orgId: l.orgId,
              placementId: l.placementId,
              idempotencyKey: ledgerKey(
                period,
                l.placementId,
                'INVOICE_LINE',
                cycle,
              ),
            };
          }),
          ...[...result.payoutLines].sort(byPlacement).map((l) => {
            const cycle = cycleFor(l.placementId);
            return {
              runId,
              period,
              kind: 'PAYOUT_LINE' as const,
              cycle,
              amountPaise: l.amountPaise,
              centreId: l.centreId,
              placementId: l.placementId,
              idempotencyKey: ledgerKey(
                period,
                l.placementId,
                'PAYOUT_LINE',
                cycle,
              ),
            };
          }),
        ] satisfies Prisma.LedgerEntryCreateManyInput[];

        // ON CONFLICT DO NOTHING: lines already in the ledger are skipped; a
        // concurrent run for the same period waits for ours, then skips.
        const written =
          rows.length === 0
            ? []
            : await tx.ledgerEntry.createManyAndReturn({
                data: rows,
                skipDuplicates: true,
                select: { kind: true, amountPaise: true },
              });

        // A skip does not say which constraint caused it, so prove the
        // outcome instead: every computed line must now be in the ledger for
        // this period, in its cycle. Anything else would be a silent
        // under-bill — roll back.
        const ledger = await tx.ledgerEntry.findMany({
          where: { period },
          select: {
            placementId: true,
            kind: true,
            cycle: true,
            amountPaise: true,
          },
        });
        const present = new Set(
          ledger.map((l) => `${l.placementId}:${l.kind}:${l.cycle}`),
        );
        const missing = rows.filter(
          (r) => !present.has(`${r.placementId}:${r.kind}:${r.cycle}`),
        );
        if (missing.length > 0)
          throw new InternalServerErrorException(
            `billing run aborted: ${missing.length} computed line(s) absent from the ledger for ${period}`,
          );

        const writtenTotals = totalsOf(written);
        // Net of any credits: what the ledger says is owed for the month.
        const periodLedgerTotals = totalsOf(ledger);
        const linesSkipped = rows.length - written.length;

        if (written.length > 0)
          await this.outbox.emit(
            'billing.run_completed',
            { runId, period },
            tx,
          );
        // Last statement: the audit chain lock is held from here to commit.
        await this.audit.record(
          {
            actorType: 'user',
            actorId: actor.userId,
            action: 'billing.run',
            entity: 'LedgerEntry',
            entityId: runId,
            data: {
              period,
              lines: written.length,
              skipped: linesSkipped,
              clientKey: input.idempotencyKey,
              rates: {
                pricePerActiveHeadPaise:
                  rates.pricePerActiveHeadPaise.toString(),
                esmShareBp: rates.esmShareBp.toString(),
              },
              writtenTotals,
            },
          },
          tx,
        );

        return {
          runId,
          period,
          linesWritten: written.length,
          linesSkipped,
          writtenTotals,
          periodLedgerTotals,
          totals: {
            invoicedPaise: result.totals.invoicedPaise.toString(),
            payoutPaise: result.totals.payoutPaise.toString(),
          },
        };
      },
      { timeout: RUN_TX_TIMEOUT_MS },
    );
  }

  /**
   * Invoice projection per contractor and month. `totalPaise` is NET of
   * credit notes: what the contractor owes. Contractor sees own org only.
   */
  async invoices(actor: AuthUser, q: LedgerQuery) {
    const orgFilter =
      scopeOf(actor.roles, 'invoice', 'read') === 'org'
        ? { orgId: { in: actor.orgIds } }
        : q.orgId
          ? { orgId: q.orgId }
          : {};
    const groups = await this.prisma.db.ledgerEntry.groupBy({
      by: ['orgId', 'period', 'kind'],
      where: {
        kind: { in: ['INVOICE_LINE', 'INVOICE_CREDIT'] },
        ...(q.period && { period: q.period }),
        ...orgFilter,
      },
      _sum: { amountPaise: true },
      _count: true,
      orderBy: [{ period: 'asc' }, { orgId: 'asc' }],
    });
    return foldProjection(groups, (g) => g.orgId).map((p) => ({
      orgId: p.party,
      period: p.period,
      totalPaise: p.netPaise.toString(),
      creditedPaise: p.reversedPaise.toString(),
      lines: p.charges,
    }));
  }

  /**
   * Payout projection per centre and month. `totalPaise` is NET of
   * clawbacks: what the centre is due. ESM sees own centres only. Carries
   * no contractor or credit-note identity (ADR-0007).
   */
  async payouts(actor: AuthUser, q: LedgerQuery) {
    let centreFilter: object = q.centreId ? { centreId: q.centreId } : {};
    if (scopeOf(actor.roles, 'payout', 'read') === 'own') {
      const memberships = await this.prisma.db.centreMembership.findMany({
        where: { userId: actor.userId },
        select: { centreId: true },
      });
      centreFilter = { centreId: { in: memberships.map((m) => m.centreId) } };
    }
    const groups = await this.prisma.db.ledgerEntry.groupBy({
      by: ['centreId', 'period', 'kind'],
      where: {
        kind: { in: ['PAYOUT_LINE', 'PAYOUT_CLAWBACK'] },
        ...(q.period && { period: q.period }),
        ...centreFilter,
      },
      _sum: { amountPaise: true },
      _count: true,
      orderBy: [{ period: 'asc' }, { centreId: 'asc' }],
    });
    return foldProjection(groups, (g) => g.centreId).map((p) => ({
      centreId: p.party,
      period: p.period,
      totalPaise: p.netPaise.toString(),
      clawedBackPaise: p.reversedPaise.toString(),
      lines: p.charges,
    }));
  }

  private async rates(): Promise<BillingRates> {
    const cfg = await this.prisma.db.systemConfig.findUnique({
      where: { key: 'billing.rates' },
    });
    if (!cfg) throw new NotFoundException('billing.rates config missing');
    const value = cfg.value as {
      pricePerActiveHeadPaise: number;
      esmShareBp: number;
    };
    return {
      pricePerActiveHeadPaise: BigInt(value.pricePerActiveHeadPaise),
      esmShareBp: BigInt(value.esmShareBp),
    };
  }

  private async factsForPeriod(
    tx: Prisma.TransactionClient,
    period: string,
  ): Promise<VerificationFact[]> {
    // Current facts only: a corrected person-month is billed on its latest
    // outcome, never on a superseded one (ADR-0015).
    const rows = await tx.verification.findMany({
      where: { period, ...CURRENT_FACT },
      include: { placement: { include: { requirement: true } } },
    });
    return rows.map((v) => ({
      placementId: v.placementId,
      orgId: v.placement.requirement.orgId,
      centreId: v.placement.centreId,
      outcome: v.outcome,
    }));
  }
}
