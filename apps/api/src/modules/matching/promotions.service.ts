import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type {
  MatchEvaluationListQuery,
  MatchPromotionListQuery,
} from '@ursainyk/contracts';
import type { MatchPromotion, Prisma } from '@ursainyk/db';
import { loadServingModel, ModelUnusableError } from '@ursainyk/matching';
import { canPermission } from '@ursainyk/rbac';
import { Clock } from '../../common/clock';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthUser } from '../identity/auth-user';

const conflict = (code: string, message: string) =>
  new ConflictException({ statusCode: 409, error: 'Conflict', code, message });

/**
 * The one decision about the matcher that a person must make (ADR-0021):
 * whether a territory leaves the rules for a learned ranker, the first
 * time. The matcher asks, with the evidence; Ops approves or rejects.
 *
 * Approval is one transaction under the territory's row lock: the request
 * is claimed, the territory is switched to the learned ranker, the change
 * is recorded with the settings before and after, and the audit row is
 * written last.
 */
@Injectable()
export class MatchPromotionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  /**
   * An evaluation as a reader may see it. Its per-territory figures are
   * exact small counts: whoever may only look gets the pooled figures.
   */
  private view<T extends { result: Prisma.JsonValue }>(
    actor: AuthUser,
    e: T,
  ): T {
    if (canPermission(actor.roles, 'matching_policy:update')) return e;
    const { perTerritory: _withheld, ...pooled } = (e.result ?? {}) as Record<
      string,
      Prisma.JsonValue
    >;
    void _withheld;
    return { ...e, result: pooled };
  }

  async list(actor: AuthUser, q: MatchPromotionListQuery) {
    const rows = await this.prisma.db.matchPromotion.findMany({
      where: {
        ...(q.status && { status: q.status }),
        ...(q.territoryId && { territoryId: q.territoryId }),
        ...(q.cursor && { id: { lt: q.cursor } }),
      },
      include: { evaluation: true },
      orderBy: { id: 'desc' }, // newest first
      take: q.limit,
    });
    return {
      items: rows.map((row) => ({
        id: row.id,
        territoryId: row.territoryId,
        modelId: row.modelId,
        status: row.status,
        requestedAt: row.requestedAt,
        decidedById: row.decidedById,
        decidedAt: row.decidedAt,
        decisionNote: row.decisionNote,
        evaluation: this.view(actor, row.evaluation),
      })),
      nextCursor: rows.length === q.limit ? rows[rows.length - 1].id : null,
    };
  }

  async evaluations(actor: AuthUser, q: MatchEvaluationListQuery) {
    const rows = await this.prisma.db.matchEvaluation.findMany({
      where: { ...(q.cursor && { id: { lt: q.cursor } }) },
      orderBy: { id: 'desc' },
      take: q.limit,
    });
    return {
      items: rows.map((row) => this.view(actor, row)),
      nextCursor: rows.length === q.limit ? rows[rows.length - 1].id : null,
    };
  }

  approve(actor: AuthUser, id: string, note?: string): Promise<MatchPromotion> {
    return this.decide(actor, id, 'APPROVED', note);
  }

  reject(actor: AuthUser, id: string, note: string): Promise<MatchPromotion> {
    return this.decide(actor, id, 'REJECTED', note);
  }

  private async decide(
    actor: AuthUser,
    id: string,
    verdict: 'APPROVED' | 'REJECTED',
    note: string | undefined,
  ): Promise<MatchPromotion> {
    const found = await this.prisma.db.matchPromotion.findUnique({
      where: { id },
    });
    if (!found) throw new NotFoundException('promotion request not found');
    const { territoryId } = found;
    const now = this.clock.now();

    return this.prisma.db.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$queryRaw`SELECT 1 FROM "Territory" WHERE "id" = ${territoryId} FOR UPDATE`;

      // Claim. Of two people deciding at once, one wins; the other is told.
      const { count } = await tx.matchPromotion.updateMany({
        where: { id, status: 'PENDING' },
        data: {
          status: verdict,
          decidedById: actor.userId,
          decidedAt: now,
          decisionNote: note ?? null,
          openKey: null,
        },
      });
      const current = await tx.matchPromotion.findUniqueOrThrow({
        where: { id },
      });
      if (count === 0) {
        // The same person saying the same thing again: the same result.
        if (current.status === verdict && current.decidedById === actor.userId)
          return current;
        throw conflict(
          'PROMOTION_ALREADY_DECIDED',
          `this request is already ${current.status.toLowerCase()}`,
        );
      }

      const state = await tx.matchPolicyState.findUnique({
        where: { territoryId },
      });
      if (verdict === 'APPROVED') {
        // What is approved is a move from rules. Anything else has changed
        // under the request, and it is refused whole.
        if (!state || state.mode !== 'RULES')
          throw conflict(
            'TERRITORY_NOT_ON_RULES',
            'the territory is not running on rules: the request no longer applies',
          );
        try {
          await loadServingModel(tx, current.modelId);
        } catch (e) {
          if (!(e instanceof ModelUnusableError)) throw e;
          throw conflict(
            'MODEL_UNUSABLE',
            'the model in this request can no longer be used',
          );
        }
        await tx.matchModel.update({
          where: { id: current.modelId },
          data: { status: 'ACTIVE' },
        });
        const before = {
          mode: state.mode,
          activeModelId: state.activeModelId,
          rollbackCount: state.rollbackCount,
        };
        const saved = await tx.matchPolicyState.update({
          where: { territoryId },
          data: {
            mode: 'LEARNED',
            activeModelId: current.modelId,
            firstPromotionApprovedAt: now,
            firstPromotionApprovedById: actor.userId,
            // A person has looked: later promotions are automatic again.
            rollbackCount: 0,
            version: state.version + 1,
          },
        });
        await tx.matchPolicyEvent.create({
          data: {
            territoryId,
            kind: 'PROMOTION_APPROVED',
            actorType: 'user',
            actorId: actor.userId,
            before,
            after: {
              mode: saved.mode,
              activeModelId: saved.activeModelId,
              rollbackCount: saved.rollbackCount,
            },
            note: note ?? null,
          },
        });
      } else {
        await tx.matchPolicyEvent.create({
          data: {
            territoryId,
            kind: 'PROMOTION_REJECTED',
            actorType: 'user',
            actorId: actor.userId,
            note: note ?? null,
          },
        });
      }
      await this.audit.record(
        {
          actorType: 'user',
          actorId: actor.userId,
          action:
            verdict === 'APPROVED'
              ? 'matching.promotion_approved'
              : 'matching.promotion_rejected',
          entity: 'MatchPromotion',
          entityId: id,
          data: { territoryId, modelId: current.modelId },
        },
        tx,
      );
      return current;
    });
  }
}
