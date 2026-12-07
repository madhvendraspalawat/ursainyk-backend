import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { SuggestionListQuery } from '@ursainyk/contracts';
import {
  withGlobalScope,
  withTerritoryScope,
  type MatchSuggestion,
  type Prisma,
} from '@ursainyk/db';
import { scopeOf } from '@ursainyk/rbac';
import { AuditService } from '../audit/audit.service';
import { DecisionService } from '../audit/decision.service';
import { PlacementsService } from '../placements/placements.service';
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
  ) {}

  /**
   * Ops proposes a pair. One row per pair: proposing it again returns the
   * existing suggestion, whatever its status, and records nothing.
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
      const { count } = await tx.matchSuggestion.createMany({
        data: [{ requirementId, candidateId, suggestedById: actor.userId }],
        skipDuplicates: true,
      });
      const row = await tx.matchSuggestion.findUniqueOrThrow({
        where: { requirementId_candidateId: { requirementId, candidateId } },
      });
      // Audit rows last, and only when something was created: they commit
      // or roll back with the suggestion, and a repeat adds none.
      if (count === 1) {
        await this.audit.record(
          {
            actorType: 'user',
            actorId: actor.userId,
            action: 'match.suggest',
            entity: 'MatchSuggestion',
            entityId: row.id,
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

  decide(actor: AuthUser, id: string, decision: 'accept' | 'dismiss') {
    return decision === 'accept'
      ? this.accept(actor, id)
      : this.dismiss(actor, id);
  }

  /**
   * ESM accepts: one territory-scoped transaction claims the suggestion and
   * creates-or-gets the placement (ADR-0014), so a retry, a double click or
   * two centres' staff racing can never leave two placements, or a placement
   * with a suggestion still open. Accepting an already-accepted suggestion is
   * a replay and returns the same result.
   */
  private async accept(actor: AuthUser, id: string): Promise<DecisionResult> {
    // MatchSuggestion carries no row security; read it bare (no relations,
    // which ARE row-secured) to learn the pair.
    const suggestion = await this.prisma.db.matchSuggestion.findUnique({
      where: { id },
    });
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
          data: { status: 'ACCEPTED' },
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
   * suggestion that was accepted in the meantime.
   */
  private async dismiss(actor: AuthUser, id: string): Promise<DecisionResult> {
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
        data: { status: 'DISMISSED' },
      });
      const current = await tx.matchSuggestion.findUniqueOrThrow({
        where: { id },
      });
      if (count === 0)
        throw new BadRequestException(
          `already ${current.status.toLowerCase()}`,
        );
      await this.audit.record(
        {
          actorType: 'user',
          actorId: actor.userId,
          action: 'match.dismiss',
          entity: 'MatchSuggestion',
          entityId: id,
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
          ...(q.status && { status: q.status }),
          ...(q.cursor && { id: { gt: q.cursor } }),
          ...(territory && {
            candidate: { territoryId: { in: actor.territoryIds } },
          }),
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
        context: { requirementId: suggestion.requirementId },
        label,
        consentBasis: 'consent:v1',
      },
      opts,
    );
  }
}
