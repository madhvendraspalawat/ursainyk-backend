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
  computeBillingRun,
  currentPeriod,
  type BillingRates,
  type VerificationFact,
} from '@ursainyk/engine-billing';
import { scopeOf } from '@ursainyk/rbac';
import { Clock } from '../../common/clock';
import { AuditService } from '../audit/audit.service';
import { OutboxService } from '../notifications/outbox.service';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthUser } from '../identity/auth-user';

/**
 * Server-built ledger key (ADR-0013). Derived only from what the line is, so
 * it can never disagree with the (placementId, period, kind) constraint and
 * never depends on what key the caller sent.
 */
function ledgerKey(period: string, placementId: string, kind: string): string {
  return `bill:v1:${period}:${placementId}:${kind}`;
}

/** Billing writes a few statements; fail fast rather than hold locks. */
const RUN_TX_TIMEOUT_MS = 10_000;

type LineKind = 'INVOICE_LINE' | 'PAYOUT_LINE';
interface LineAmount {
  kind: LineKind;
  amountPaise: bigint;
}

function byPlacement<T extends { placementId: string }>(a: T, b: T): number {
  return a.placementId < b.placementId
    ? -1
    : a.placementId > b.placementId
      ? 1
      : 0;
}

function sumByKind(lines: LineAmount[]) {
  let invoiced = 0n;
  let payout = 0n;
  for (const l of lines) {
    if (l.kind === 'INVOICE_LINE') invoiced += l.amountPaise;
    else payout += l.amountPaise;
  }
  return { invoicedPaise: invoiced.toString(), payoutPaise: payout.toString() };
}

/**
 * Manual-assisted billing runs (R1): a Finance human triggers, the pure
 * engine computes, the ledger records append-only lines (ADR-0005).
 *
 * What stops a month being billed twice is the database (ADR-0013): the
 * ledger holds at most one line per placement, period and kind, so a rerun,
 * whatever key it carries, appends only the lines that are missing (late
 * verification facts) and never touches or reprices existing ones.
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
        // Insert order is contractual (ADR-0013): invoice lines then payout
        // lines, each by placementId. Two concurrent runs then take index
        // locks in the same order and cannot deadlock.
        const rows: Prisma.LedgerEntryCreateManyInput[] = [
          ...[...result.invoiceLines]
            .sort(byPlacement)
            .map((l): Prisma.LedgerEntryCreateManyInput => ({
              runId,
              period,
              kind: 'INVOICE_LINE',
              amountPaise: l.amountPaise,
              orgId: l.orgId,
              placementId: l.placementId,
              idempotencyKey: ledgerKey(period, l.placementId, 'INVOICE_LINE'),
            })),
          ...[...result.payoutLines]
            .sort(byPlacement)
            .map((l): Prisma.LedgerEntryCreateManyInput => ({
              runId,
              period,
              kind: 'PAYOUT_LINE',
              amountPaise: l.amountPaise,
              centreId: l.centreId,
              placementId: l.placementId,
              idempotencyKey: ledgerKey(period, l.placementId, 'PAYOUT_LINE'),
            })),
        ];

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
        // this period. Anything else would be a silent under-bill — roll back.
        const ledger = await tx.ledgerEntry.findMany({
          where: { period },
          select: { placementId: true, kind: true, amountPaise: true },
        });
        const present = new Set(
          ledger.map((l) => `${l.placementId}:${l.kind}`),
        );
        const missing = rows.filter(
          (r) => !present.has(`${r.placementId}:${r.kind}`),
        );
        if (missing.length > 0)
          throw new InternalServerErrorException(
            `billing run aborted: ${missing.length} computed line(s) absent from the ledger for ${period}`,
          );

        const writtenTotals = sumByKind(written);
        const periodLedgerTotals = sumByKind(ledger);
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

  /** Invoice projection, grouped per org. Contractor sees own org only. */
  async invoices(actor: AuthUser, q: LedgerQuery) {
    const orgFilter =
      scopeOf(actor.roles, 'invoice', 'read') === 'org'
        ? { orgId: { in: actor.orgIds } }
        : q.orgId
          ? { orgId: q.orgId }
          : {};
    const groups = await this.prisma.db.ledgerEntry.groupBy({
      by: ['orgId', 'period'],
      where: {
        kind: 'INVOICE_LINE',
        ...(q.period && { period: q.period }),
        ...orgFilter,
      },
      _sum: { amountPaise: true },
      _count: true,
    });
    return groups.map((g) => ({
      orgId: g.orgId,
      period: g.period,
      totalPaise: (g._sum.amountPaise ?? 0n).toString(),
      lines: g._count,
    }));
  }

  /** Payout projection, grouped per centre. ESM sees own centres only. */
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
      by: ['centreId', 'period'],
      where: {
        kind: 'PAYOUT_LINE',
        ...(q.period && { period: q.period }),
        ...centreFilter,
      },
      _sum: { amountPaise: true },
      _count: true,
    });
    return groups.map((g) => ({
      centreId: g.centreId,
      period: g.period,
      totalPaise: (g._sum.amountPaise ?? 0n).toString(),
      lines: g._count,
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
