import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { VerificationCreate } from '@ursainyk/contracts';
import {
  CURRENT_FACT,
  withTerritoryScope,
  type Verification,
} from '@ursainyk/db';
import {
  currentPeriod,
  nextPeriodStart,
  periodOf,
} from '@ursainyk/engine-billing';
import { Clock } from '../../common/clock';
import { AuditService } from '../audit/audit.service';
import { DecisionService } from '../audit/decision.service';
import { OutboxService } from '../notifications/outbox.service';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthUser } from '../identity/auth-user';

/**
 * Monthly active-verification (the business heartbeat): immutable facts
 * (ADR-0005 — DB trigger blocks UPDATE/DELETE) that drive contractor invoices
 * AND ESM payouts. Every outcome is also a VERIFICATION_OUTCOME DecisionEvent
 * (churn-prediction training).
 *
 * A fact can only be recorded for a month the person could have worked:
 * the placement is JOINED, the month is not in the future, and it is not
 * before the month of joining (India time). Billing prices every billable
 * fact it finds, so these checks are what keeps a never-joined or
 * not-yet-happened month off an invoice.
 */
@Injectable()
export class VerificationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly decisions: DecisionService,
    private readonly outbox: OutboxService,
    private readonly clock: Clock,
  ) {}

  async submit(
    actor: AuthUser,
    input: VerificationCreate,
  ): Promise<Verification> {
    if (input.period > currentPeriod(this.clock.now()))
      throw new BadRequestException('period is in the future');
    // Outside the transaction on purpose, see DecisionService.pseudonymFor.
    const subjectKey = await this.decisions.pseudonymFor(
      'placement',
      input.placementId,
    );
    return withTerritoryScope(
      this.prisma.db,
      actor.territoryIds,
      async (tx) => {
        const placement = await tx.placement.findFirst({
          where: {
            id: input.placementId,
            territoryId: { in: actor.territoryIds },
          },
        });
        if (!placement) throw new NotFoundException('placement not found');
        if (placement.stage !== 'JOINED' || !placement.joinedAt)
          throw new BadRequestException(
            'only JOINED placements are verifiable',
          );
        if (input.period < periodOf(placement.joinedAt))
          throw new BadRequestException(
            `period is before the joining month (${periodOf(placement.joinedAt)})`,
          );
        let row: Verification;
        try {
          row = await tx.verification.create({
            data: { ...input, submittedById: actor.userId },
          });
        } catch (e) {
          if ((e as { code?: string }).code === 'P2002')
            throw new ConflictException(
              'verification already recorded for this period',
            ); // immutable fact
          throw e;
        }
        await this.outbox.emit(
          'verification.completed',
          {
            placementId: input.placementId,
            period: input.period,
            outcome: input.outcome,
          },
          tx,
        );
        // Audit and decision rows last, in the same transaction as the fact:
        // a money fact must never exist without its audit row. The chain
        // lock is held from here to commit.
        await this.audit.record(
          {
            actorType: 'user',
            actorId: actor.userId,
            action: 'verification.submit',
            entity: 'Placement',
            entityId: input.placementId,
            data: { period: input.period, outcome: input.outcome },
          },
          tx,
        );
        await this.decisions.recordDecision(
          {
            decisionType: 'VERIFICATION_OUTCOME',
            subjectType: 'placement',
            subjectId: input.placementId,
            actorRole: 'ESM_CENTRE',
            actorId: actor.userId,
            output: {
              period: input.period,
              outcome: input.outcome,
              revision: 1,
            },
            label: input.outcome.toLowerCase(),
            consentBasis: 'consent:v1',
          },
          { tx, subjectKey },
        );
        return row;
      },
    );
  }

  /** Retention list ("these N left — call them"): LEFT in `period`, not since won back. */
  async winback(actor: AuthUser, period: string) {
    const rows = await withTerritoryScope(
      this.prisma.db,
      actor.territoryIds,
      (tx) =>
        tx.verification.findMany({
          where: {
            period,
            outcome: 'LEFT',
            ...CURRENT_FACT, // a LEFT that was corrected away is not a leaver
            placement: {
              territoryId: { in: actor.territoryIds },
              verifications: {
                none: {
                  outcome: 'WON_BACK',
                  period: { gt: period },
                  ...CURRENT_FACT, // nor does a corrected-away WON_BACK count
                },
              },
            },
          },
          include: {
            placement: {
              include: {
                candidate: { select: { id: true, name: true, phone: true } },
              },
            },
          },
          orderBy: { createdAt: 'asc' },
          take: 200,
        }),
    );
    return {
      period,
      items: rows.map((v) => ({
        placementId: v.placementId,
        candidate: v.placement.candidate,
        leftInPeriod: v.period,
      })),
    };
  }

  /**
   * Work-list: placements in the caller's territories that had joined by the
   * end of `period` and are missing its fact. Same rules as `submit`, so
   * everything listed can actually be verified. Any fact counts, current or
   * superseded: a corrected month has still been verified.
   */
  async due(actor: AuthUser, period: string) {
    if (period > currentPeriod(this.clock.now()))
      throw new BadRequestException('period is in the future');
    const rows = await withTerritoryScope(
      this.prisma.db,
      actor.territoryIds,
      (tx) =>
        tx.placement.findMany({
          where: {
            territoryId: { in: actor.territoryIds },
            stage: 'JOINED',
            joinedAt: { lt: nextPeriodStart(period) },
            verifications: { none: { period } },
          },
          orderBy: { id: 'asc' },
          take: 200,
        }),
    );
    return { period, items: rows };
  }
}
