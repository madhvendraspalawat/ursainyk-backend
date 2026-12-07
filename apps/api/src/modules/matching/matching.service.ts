import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type {
  SuggestionDismiss,
  SuggestionListQuery,
} from '@ursainyk/contracts';
import {
  Prisma,
  withGlobalScope,
  withTerritoryScope,
  type MatchSuggestion,
} from '@ursainyk/db';
import { requestRefresh } from '@ursainyk/matching';
import { scopeOf } from '@ursainyk/rbac';
import { AuditService } from '../audit/audit.service';
import { DecisionService } from '../audit/decision.service';
import { PlacementsService } from '../placements/placements.service';
import { Clock } from '../../common/clock';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthUser } from '../identity/auth-user';

/** A decided suggestion plus the placement an accept produced or found. */
export type DecisionResult = MatchSuggestion & { placementId: string | null };

/**
 * Phase-1 manual-assisted matching: Ops proposes (placement:read only per the
 * matrix — proposing is not placing), ESM accepts into their own pipeline.
 * Every step is a MATCHING DecisionEvent (ADR-0012) — the future auto-matcher
 * trains on exactly these accept/dismiss signals.
 */
@Injectable()
export class MatchingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly decisions: DecisionService,
    private readonly placements: PlacementsService,
    private readonly clock: Clock,
  ) {}

  /**
   * Ops proposes a pair. One row per pair: proposing it again returns the
   * existing suggestion and records nothing, unless that suggestion had
   * lapsed or been withdrawn, in which case it is opened again. A decided
   * suggestion (accepted or dismissed) stays decided.
   *
   * The pair must share a territory. A centre can only accept inside its own
   * territories (see accept), so a suggestion across territories, or for a
   * candidate or requirement that has none, could never be acted on.
   */
  async suggest(
    actor: AuthUser,
    requirementId: string,
    candidateId: string,
  ): Promise<MatchSuggestion> {
    // Outside the transaction on purpose, see DecisionService.pseudonymFor.
    const subjectKey = await this.decisions.pseudonymFor(
      'candidate',
      candidateId,
    );
    return withGlobalScope(this.prisma.db, async (tx) => {
      const [requirement, candidate] = await Promise.all([
        tx.requirement.findFirst({
          where: { id: requirementId, status: 'OPEN' },
        }),
        tx.candidate.findFirst({
          where: { id: candidateId, status: 'APPROVED' },
        }),
      ]);
      if (!requirement)
        throw new NotFoundException('open requirement not found');
      if (!candidate)
        throw new NotFoundException('approved candidate not found');
      if (
        !requirement.territoryId ||
        requirement.territoryId !== candidate.territoryId
      )
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'TERRITORY_MISMATCH',
          message:
            'the candidate and the requirement must be in the same territory',
        });

      // ON CONFLICT DO NOTHING: `count` says whether THIS call created the
      // row, which an upsert cannot.
      const { count: created } = await tx.matchSuggestion.createMany({
        data: [
          {
            requirementId,
            candidateId,
            suggestedById: actor.userId,
            territoryId: requirement.territoryId,
          },
        ],
        skipDuplicates: true,
      });
      // A lapsed or withdrawn suggestion is opened again as this person's
      // proposal. The claim is conditional, so of two racing only one opens it.
      const { count: reopened } =
        created === 1
          ? { count: 0 }
          : await tx.matchSuggestion.updateMany({
              where: {
                requirementId,
                candidateId,
                status: { in: ['EXPIRED', 'WITHDRAWN'] },
              },
              data: {
                status: 'SUGGESTED',
                source: 'MANUAL',
                suggestedById: actor.userId,
                territoryId: requirement.territoryId,
                rank: null,
                expiresAt: null,
                explanation: Prisma.DbNull,
                withdrawReasonCode: null,
                // A person's proposal is not a showing by the matcher.
                currentExposureId: null,
              },
            });
      const row = await tx.matchSuggestion.findUniqueOrThrow({
        where: { requirementId_candidateId: { requirementId, candidateId } },
      });
      // Audit rows last, and only when this call proposed something: they
      // commit or roll back with the suggestion, and a repeat adds none.
      if (created === 1 || reopened === 1) {
        await this.audit.record(
          {
            actorType: 'user',
            actorId: actor.userId,
            action: 'match.suggest',
            entity: 'MatchSuggestion',
            entityId: row.id,
            ...(reopened === 1 && { data: { reopened: true } }),
          },
          tx,
        );
        await this.recordMatchingDecision(actor, row, 'suggested', {
          tx,
          subjectKey,
        });
      }
      return row;
    });
  }

  decide(
    actor: AuthUser,
    id: string,
    decision: 'accept' | 'dismiss',
    why: SuggestionDismiss = {},
  ) {
    return decision === 'accept'
      ? this.accept(actor, id)
      : this.dismiss(actor, id, why);
  }

  /**
   * ESM accepts: one territory-scoped transaction claims the suggestion and
   * creates-or-gets the placement (ADR-0014), so a retry, a double click or
   * two centres' staff racing can never leave two placements, or a placement
   * with a suggestion still open. Accepting an already-accepted suggestion is
   * a replay and returns the same result.
   */
  private async accept(actor: AuthUser, id: string): Promise<DecisionResult> {
    // A short scoped read to learn the pair. Row security hides a suggestion
    // outside the actor's territories, so that is a plain 404.
    const suggestion = await withTerritoryScope(
      this.prisma.db,
      actor.territoryIds,
      (tx) => tx.matchSuggestion.findUnique({ where: { id } }),
    );
    if (!suggestion) throw new NotFoundException('suggestion not found');
    // Outside the transaction on purpose, see DecisionService.pseudonymFor.
    const subjectKey = await this.decisions.pseudonymFor(
      'candidate',
      suggestion.candidateId,
    );

    return withTerritoryScope(
      this.prisma.db,
      actor.territoryIds,
      async (tx) => {
        // Territory fence: the suggestion must be workable by THIS centre.
        const candidate = await tx.candidate.findFirst({
          where: {
            id: suggestion.candidateId,
            territoryId: { in: actor.territoryIds },
          },
          select: { id: true },
        });
        if (!candidate) throw new NotFoundException('suggestion not found');

        // Claim. The row lock serialises concurrent accepts and dismisses:
        // the loser re-evaluates the WHERE after the winner commits.
        const { count } = await tx.matchSuggestion.updateMany({
          where: { id, status: 'SUGGESTED' },
          data: {
            status: 'ACCEPTED',
            decidedById: actor.userId,
            decidedAt: this.clock.now(),
          },
        });
        const current = await tx.matchSuggestion.findUniqueOrThrow({
          where: { id },
        });
        if (count === 0 && current.status !== 'ACCEPTED')
          throw new BadRequestException(
            `already ${current.status.toLowerCase()}`,
          );

        // Throws (and rolls the claim back) if the pair is not placeable.
        const { placement, created } = await this.placements.createInTx(
          tx,
          actor,
          suggestion.candidateId,
          suggestion.requirementId,
        );

        // Audit rows last, and only for what really changed: the chain lock
        // is held from the first one until commit.
        if (created)
          await this.placements.auditCreated(actor, placement.id, tx);
        if (count === 1) {
          await this.closeExposure(tx, current, 'ACCEPTED');
          await this.audit.record(
            {
              actorType: 'user',
              actorId: actor.userId,
              action: 'match.accept',
              entity: 'MatchSuggestion',
              entityId: id,
              data: { placementId: placement.id },
            },
            tx,
          );
          await this.recordMatchingDecision(actor, current, 'accepted', {
            tx,
            subjectKey,
          });
        }
        return { ...current, placementId: placement.id };
      },
    );
  }

  /**
   * Dismiss stays on the global scope: Ops may dismiss and has no
   * territories. The conditional claim means a dismiss can never overwrite a
   * suggestion that was accepted in the meantime. The same person
   * dismissing again is a replay: same result, nothing written, and the
   * reason first given stands.
   */
  private async dismiss(
    actor: AuthUser,
    id: string,
    why: SuggestionDismiss,
  ): Promise<DecisionResult> {
    const suggestion = await withGlobalScope(this.prisma.db, (tx) =>
      tx.matchSuggestion.findUnique({
        where: { id },
        include: { candidate: { select: { territoryId: true } } },
      }),
    );
    if (!suggestion) throw new NotFoundException('suggestion not found');
    // Territory fence: the suggestion must be workable by THIS centre.
    if (
      scopeOf(actor.roles, 'match_suggestion', 'update') === 'territory' &&
      (!suggestion.candidate.territoryId ||
        !actor.territoryIds.includes(suggestion.candidate.territoryId))
    )
      throw new NotFoundException('suggestion not found');
    const subjectKey = await this.decisions.pseudonymFor(
      'candidate',
      suggestion.candidateId,
    );

    return withGlobalScope(this.prisma.db, async (tx) => {
      const { count } = await tx.matchSuggestion.updateMany({
        where: { id, status: 'SUGGESTED' },
        data: {
          status: 'DISMISSED',
          decidedById: actor.userId,
          decidedAt: this.clock.now(),
          dismissReasonCode: why.reasonCode ?? null,
          dismissNote: why.note ?? null,
        },
      });
      const current = await tx.matchSuggestion.findUniqueOrThrow({
        where: { id },
      });
      if (count === 0) {
        if (
          current.status === 'DISMISSED' &&
          current.decidedById === actor.userId
        )
          return { ...current, placementId: null };
        throw new BadRequestException(
          `already ${current.status.toLowerCase()}`,
        );
      }
      await this.closeExposure(tx, current, 'DISMISSED');
      await this.audit.record(
        {
          actorType: 'user',
          actorId: actor.userId,
          action: 'match.dismiss',
          entity: 'MatchSuggestion',
          entityId: id,
          // The code only: the note is free text and may identify someone.
          ...(why.reasonCode && { data: { reasonCode: why.reasonCode } }),
        },
        tx,
      );
      await this.recordMatchingDecision(actor, current, 'dismissed', {
        tx,
        subjectKey,
      });
      return { ...current, placementId: null };
    });
  }

  async list(actor: AuthUser, q: SuggestionListQuery) {
    const territory =
      scopeOf(actor.roles, 'match_suggestion', 'read') === 'territory';
    const find = (tx: Prisma.TransactionClient) =>
      tx.matchSuggestion.findMany({
        where: {
          ...(q.requirementId && { requirementId: q.requirementId }),
          // Lapsed and withdrawn suggestions are history: listed only
          // when asked for by status.
          status: q.status ?? { in: ['SUGGESTED', 'ACCEPTED', 'DISMISSED'] },
          ...(q.source && { source: q.source }),
          ...(q.cursor && { id: { gt: q.cursor } }),
          ...(territory && { territoryId: { in: actor.territoryIds } }),
        },
        orderBy: { id: 'asc' },
        take: q.limit,
      });
    const rows = await (territory
      ? withTerritoryScope(this.prisma.db, actor.territoryIds, find)
      : withGlobalScope(this.prisma.db, find));
    return {
      items: rows,
      nextCursor: rows.length === q.limit ? rows[rows.length - 1].id : null,
    };
  }

  /**
   * Record the outcome on the showing this suggestion stands for, if the
   * matcher made it (ADR-0021). The outcome is written once.
   */
  private async closeExposure(
    tx: Prisma.TransactionClient,
    suggestion: MatchSuggestion,
    outcome: 'ACCEPTED' | 'DISMISSED',
  ): Promise<void> {
    if (!suggestion.currentExposureId) return;
    await tx.matchExposure.updateMany({
      where: { id: suggestion.currentExposureId, outcome: 'OPEN' },
      data: { outcome, outcomeAt: suggestion.decidedAt ?? this.clock.now() },
    });
  }

  /**
   * Ask the matcher to look at a requirement again. It only leaves a note:
   * the matcher picks it up on its next round, and decides for itself
   * whether anything is to be done.
   */
  async refresh(requirementId: string): Promise<{ requested: true }> {
    const found = await withGlobalScope(this.prisma.db, (tx) =>
      tx.requirement.findUnique({
        where: { id: requirementId },
        select: { id: true },
      }),
    );
    if (!found) throw new NotFoundException('requirement not found');
    await requestRefresh(
      this.prisma.db,
      requirementId,
      'manual',
      this.clock.now(),
    );
    return { requested: true };
  }

  /** Territory-level counts: open demand vs approved supply — Ops overview. */
  async overview() {
    return withGlobalScope(this.prisma.db, async (tx) => {
      const [openRequirements, approvedCandidates, openSuggestions] =
        await Promise.all([
          tx.requirement.groupBy({
            by: ['territoryId'],
            where: { status: 'OPEN' },
            _sum: { headcount: true },
          }),
          tx.candidate.groupBy({
            by: ['territoryId'],
            where: { status: 'APPROVED' },
            _count: true,
          }),
          tx.matchSuggestion.count({ where: { status: 'SUGGESTED' } }),
        ]);
      return { openRequirements, approvedCandidates, openSuggestions };
    });
  }

  private async recordMatchingDecision(
    actor: AuthUser,
    suggestion: MatchSuggestion,
    label: string,
    opts?: { tx: Prisma.TransactionClient; subjectKey: string },
  ) {
    await this.decisions.recordDecision(
      {
        decisionType: 'MATCHING',
        subjectType: 'candidate',
        subjectId: suggestion.candidateId,
        actorRole: actor.roles[0],
        actorId: actor.userId,
        context: {
          requirementId: suggestion.requirementId,
          source: suggestion.source,
          ...(suggestion.rank !== null && { rank: suggestion.rank }),
          ...(suggestion.dismissReasonCode && {
            reasonCode: suggestion.dismissReasonCode,
          }),
        },
        label,
        consentBasis: 'consent:v1',
      },
      opts,
    );
  }
}
