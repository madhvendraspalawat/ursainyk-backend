import { Injectable } from '@nestjs/common';
import { CURRENT_FACT, ORIGINAL_FACT, withGlobalScope } from '@ursainyk/db';
import { currentPeriod } from '@ursainyk/engine-billing';
import { Clock } from '../../common/clock';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthUser } from '../identity/auth-user';

const SPIKE_FACTOR = 3;
const STALE_PENDING_DAYS = 14;
const DAY_MS = 24 * 3600 * 1000;

/**
 * The correction row a credit note writes when approved is head office's
 * own doing, and the centre's blocked request it answers is already
 * counted: leave it out, or one event would count twice (ADR-0016).
 */
const NOT_CREDIT_NOTE_AUTHORED = {
  NOT: { status: 'APPLIED', creditNoteId: { not: null } },
} as const;
const MASK_READS_PER_DAY_THRESHOLD = 20;

/**
 * ADR-0006 R1 anomaly views: the business controls are only as good as the
 * queries watching them.
 *  - verificationSpikes: centres whose recent verification volume is far above
 *    their own baseline, or that report suspiciously zero attrition — the
 *    payout-inflation signal (Quiz 04).
 *  - maskReadPatterns: who is reading masked employer identities and how often —
 *    the disintermediation signal. SUPER-tier data → Super Admin callers only.
 *  - corrections: who corrects verification facts, in which direction, who
 *    approves whom, and what is waiting (ADR-0015).
 */
@Injectable()
export class AnomaliesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
  ) {}

  async overview(actor: AuthUser, days: number) {
    const since = new Date(Date.now() - days * 24 * 3600 * 1000);
    const [verificationSpikes, corrections, maskReadPatterns] =
      await Promise.all([
        this.verificationSpikes(since),
        this.correctionSignals(since),
        actor.roles.includes('SUPER_ADMIN')
          ? this.maskReadPatterns(since)
          : Promise.resolve(undefined),
      ]);
    return {
      windowDays: days,
      verificationSpikes,
      corrections,
      ...(maskReadPatterns && { maskReadPatterns }),
    };
  }

  /**
   * ADR-0015 signals. Downward corrections take effect without approval, so
   * the control is to watch them: by centre (and by contractor, since a
   * centre and a contractor could agree to under-report). Upward corrections
   * are approved by a second person; the pair counts show who approves whom.
   * The rest are work queues that nothing else surfaces.
   */
  private async correctionSignals(since: Date) {
    const now = this.clock.now();
    return withGlobalScope(this.prisma.db, async (tx) => {
      const [byCentre, downward, pairs, stalePending, billedBacklog] =
        await Promise.all([
          tx.verificationCorrection.groupBy({
            by: ['centreId', 'direction', 'status'],
            where: { createdAt: { gte: since }, ...NOT_CREDIT_NOTE_AUTHORED },
            _count: true,
          }),
          tx.verificationCorrection.findMany({
            where: {
              createdAt: { gte: since },
              direction: 'DOWN',
              ...NOT_CREDIT_NOTE_AUTHORED,
            },
            select: {
              placement: {
                select: { requirement: { select: { orgId: true } } },
              },
            },
          }),
          tx.verificationCorrection.groupBy({
            by: ['decidedById', 'requestedById'],
            where: { status: 'APPROVED', decidedAt: { gte: since } },
            _count: true,
          }),
          tx.verificationCorrection.count({
            where: {
              status: 'PENDING',
              createdAt: {
                lt: new Date(Date.now() - STALE_PENDING_DAYS * DAY_MS),
              },
            },
          }),
          tx.verificationCorrection.count({
            where: { status: 'BLOCKED_BILLED' },
          }),
        ]);

      const byContractor = new Map<string, number>();
      for (const d of downward) {
        const orgId = d.placement.requirement.orgId;
        byContractor.set(orgId, (byContractor.get(orgId) ?? 0) + 1);
      }

      // Billable current facts in months that have ended, with no open
      // invoice line: an approved upward correction (or any late fact) waiting for
      // Finance to rerun that month.
      const unbilled = await tx.$queryRaw<{ period: string; count: number }[]>`
        SELECT v.period, count(*)::int AS count
        FROM "Verification" v
        WHERE v.outcome IN ('ACTIVE', 'WON_BACK')
          AND v.period < ${currentPeriod(now)}
          AND NOT EXISTS (
            SELECT 1 FROM "Verification" s WHERE s."supersedesId" = v.id)
          AND NOT EXISTS (
            -- an OPEN head: an invoice line whose cycle has no credit (ADR-0016)
            SELECT 1 FROM "LedgerEntry" l
            WHERE l."placementId" = v."placementId" AND l.period = v.period
              AND l.kind = 'INVOICE_LINE'
              AND NOT EXISTS (
                SELECT 1 FROM "LedgerEntry" c
                WHERE c."placementId" = l."placementId" AND c.period = l.period
                  AND c.kind = 'INVOICE_CREDIT' AND c.cycle = l.cycle))
        GROUP BY v.period
        ORDER BY v.period`;

      // ADR-0016. A fact may not be LEFT while its person-month has an
      // open billed head; the database refuses it. This counts any that
      // exist anyway, so a breach of that rule cannot go unseen. Expect 0.
      const [{ count: billedButLeft }] = await tx.$queryRaw<
        { count: number }[]
      >`
        SELECT count(*)::int AS count
        FROM "Verification" v
        WHERE v.outcome = 'LEFT'
          AND NOT EXISTS (
            SELECT 1 FROM "Verification" s WHERE s."supersedesId" = v.id)
          AND EXISTS (
            SELECT 1 FROM "LedgerEntry" l
            WHERE l."placementId" = v."placementId" AND l.period = v.period
              AND l.kind = 'INVOICE_LINE'
              AND NOT EXISTS (
                SELECT 1 FROM "LedgerEntry" c
                WHERE c."placementId" = l."placementId" AND c.period = l.period
                  AND c.kind = 'INVOICE_CREDIT' AND c.cycle = l.cycle))`;
      const staleCreditNotes = await tx.creditNote.count({
        where: {
          status: 'PENDING',
          createdAt: { lt: new Date(Date.now() - STALE_PENDING_DAYS * DAY_MS) },
        },
      });

      return {
        creditNotes: {
          pendingOlderThanDays: {
            days: STALE_PENDING_DAYS,
            count: staleCreditNotes,
          },
          billedButLeft,
        },
        byCentre: byCentre.map((r) => ({
          centreId: r.centreId,
          direction: r.direction,
          status: r.status,
          count: r._count,
        })),
        downwardByContractor: [...byContractor].map(([orgId, count]) => ({
          orgId,
          count,
        })),
        approvalsByPair: pairs.map((r) => ({
          approverId: r.decidedById,
          requesterId: r.requestedById,
          count: r._count,
        })),
        pendingOlderThanDays: { days: STALE_PENDING_DAYS, count: stalePending },
        billedBacklog,
        needsBillingRun: unbilled,
      };
    });
  }

  private async verificationSpikes(since: Date) {
    return withGlobalScope(this.prisma.db, async (tx) => {
      const recent = await tx.verification.groupBy({
        by: ['placementId'],
        // Volume = facts as first recorded; corrections are counted apart.
        where: { createdAt: { gte: since }, ...ORIGINAL_FACT },
        _count: true,
      });
      const placements = await tx.placement.findMany({
        where: { id: { in: recent.map((r) => r.placementId) } },
        select: { id: true, centreId: true },
      });
      const centreOf = new Map(placements.map((p) => [p.id, p.centreId]));

      const byCentre = new Map<string, { recent: number }>();
      for (const r of recent) {
        const centreId = centreOf.get(r.placementId);
        if (!centreId) continue;
        const entry = byCentre.get(centreId) ?? { recent: 0 };
        entry.recent += r._count;
        byCentre.set(centreId, entry);
      }

      const results: object[] = [];
      for (const [centreId, { recent: recentCount }] of byCentre) {
        const [total, leftEver] = await Promise.all([
          // Totals and attrition on current facts: one per person-month,
          // with its latest outcome.
          tx.verification.count({
            where: { placement: { centreId }, ...CURRENT_FACT },
          }),
          tx.verification.count({
            where: {
              placement: { centreId },
              outcome: 'LEFT',
              ...CURRENT_FACT,
            },
          }),
        ]);
        const baseline = Math.max(1, total - recentCount);
        const flags: string[] = [];
        if (recentCount > SPIKE_FACTOR * baseline) flags.push('volume_spike');
        if (total >= 4 && leftEver === 0) flags.push('zero_attrition'); // nobody ever leaves? (payout inflation)
        if (flags.length)
          results.push({ centreId, recentCount, baseline, leftEver, flags });
      }
      return results;
    });
  }

  private async maskReadPatterns(since: Date) {
    const rows = await this.prisma.db.$queryRaw<
      { actorId: string | null; day: Date; reads: bigint }[]
    >`SELECT "actorId", date_trunc('day', at) AS day, count(*) AS reads
      FROM "AuditLog"
      WHERE action = 'masked_employer.read' AND at >= ${since}
      GROUP BY "actorId", day
      ORDER BY reads DESC
      LIMIT 100`;
    return rows.map((r) => ({
      actorId: r.actorId,
      day: r.day,
      reads: Number(r.reads),
      flagged: Number(r.reads) > MASK_READS_PER_DAY_THRESHOLD,
    }));
  }
}
