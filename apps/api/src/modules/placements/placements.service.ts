import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { PlacementListQuery } from '@ursainyk/contracts';
import {
  withGlobalScope,
  withTerritoryScope,
  type Placement,
  type Prisma,
} from '@ursainyk/db';
import { addDays, istDate, istNoon } from '@ursainyk/engine-billing';
import { scopeOf } from '@ursainyk/rbac';
import { Clock } from '../../common/clock';
import { AuditService } from '../audit/audit.service';
import { DecisionService } from '../audit/decision.service';
import { OutboxService } from '../notifications/outbox.service';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthUser } from '../identity/auth-user';

const STAGE_ORDER = [
  'MET',
  'SUITABLE',
  'CALLBACK',
  'PLACED',
  'JOINED',
] as const;
type Stage = (typeof STAGE_ORDER)[number];

/** How far before a placement's creation a centre may date the joining (owner decision, 2026-12-02). */
const JOINED_LOOKBACK_DAYS = 31;

/** ESM pipeline (met → suitable → callback → placed → joined). Territory-scoped both layers. */
@Injectable()
export class PlacementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly clock: Clock,
    private readonly decisions: DecisionService,
  ) {}

  /**
   * Create-or-get on the (candidate, requirement) pair (ADR-0014). A repeat
   * request (double click, offline replay, a suggestion accepted after a
   * direct create) returns the existing placement instead of making a second
   * one that would be verified and billed separately.
   */
  async create(
    actor: AuthUser,
    candidateId: string,
    requirementId: string,
  ): Promise<{ placement: Placement; created: boolean }> {
    // Is the centre placing someone it was also suggested? Then this is a
    // decision on that suggestion, and is captured as one (ADR-0012). The
    // pseudonym is fetched before the transaction, as everywhere.
    const suggested = await withTerritoryScope(
      this.prisma.db,
      actor.territoryIds,
      (tx) =>
        tx.matchSuggestion.findFirst({
          where: { candidateId, requirementId, status: 'SUGGESTED' },
          select: { id: true },
        }),
    );
    const subjectKey = suggested
      ? await this.decisions.pseudonymFor('candidate', candidateId)
      : null;
    return withTerritoryScope(
      this.prisma.db,
      actor.territoryIds,
      async (tx) => {
        const result = await this.createInTx(
          tx,
          actor,
          candidateId,
          requirementId,
        );
        // The centre placed someone who was also suggested to it: that is
        // the suggestion accepted, not one left to lapse (ADR-0021).
        const claimed = result.created
          ? await this.claimOpenSuggestion(tx, actor, result.placement)
          : null;
        // Audit rows last: the chain lock is held from here to commit.
        if (result.created)
          await this.auditCreated(actor, result.placement.id, tx);
        if (claimed)
          await this.audit.record(
            {
              actorType: 'user',
              actorId: actor.userId,
              action: 'match.accept',
              entity: 'MatchSuggestion',
              entityId: claimed,
              data: { placementId: result.placement.id, viaPlacement: true },
            },
            tx,
          );
        if (claimed && subjectKey)
          await this.decisions.recordDecision(
            {
              decisionType: 'MATCHING',
              subjectType: 'candidate',
              subjectId: candidateId,
              actorRole: actor.roles[0],
              actorId: actor.userId,
              context: { requirementId, viaPlacement: true },
              label: 'accepted',
              consentBasis: 'consent:v1',
            },
            { tx, subjectKey },
          );
        return result;
      },
    );
  }

  /**
   * Mark the pair's open suggestion, if there is one, as accepted by this
   * actor, and record the outcome on the showing it stands for.
   * @returns the suggestion's id, or null if there was none open
   */
  private async claimOpenSuggestion(
    tx: Prisma.TransactionClient,
    actor: AuthUser,
    placement: Placement,
  ): Promise<string | null> {
    const pair = {
      requirementId: placement.requirementId,
      candidateId: placement.candidateId,
    };
    const now = this.clock.now();
    const { count } = await tx.matchSuggestion.updateMany({
      where: { ...pair, status: 'SUGGESTED' },
      data: { status: 'ACCEPTED', decidedById: actor.userId, decidedAt: now },
    });
    if (count === 0) return null;
    const suggestion = await tx.matchSuggestion.findUniqueOrThrow({
      where: { requirementId_candidateId: pair },
    });
    if (suggestion.currentExposureId)
      await tx.matchExposure.updateMany({
        where: { id: suggestion.currentExposureId, outcome: 'OPEN' },
        data: { outcome: 'ACCEPTED', outcomeAt: now },
      });
    return suggestion.id;
  }

  /** Audit row for a placement that was really created. Call inside the creating transaction. */
  auditCreated(
    actor: AuthUser,
    placementId: string,
    tx: Prisma.TransactionClient,
  ): Promise<bigint> {
    return this.audit.record(
      {
        actorType: 'user',
        actorId: actor.userId,
        action: 'placement.create',
        entity: 'Placement',
        entityId: placementId,
      },
      tx,
    );
  }

  /**
   * The create-or-get itself, for callers that own the transaction (matching
   * accept). `tx` must be territory-scoped to `actor.territoryIds`. Writes no
   * audit row: the caller audits, last, when `created` is true.
   */
  async createInTx(
    tx: Prisma.TransactionClient,
    actor: AuthUser,
    candidateId: string,
    requirementId: string,
  ): Promise<{ placement: Placement; created: boolean }> {
    // Explicit territory filter as well as RLS (ADR-0007: scoped twice).
    const findPair = () =>
      tx.placement.findFirst({
        where: {
          candidateId,
          requirementId,
          territoryId: { in: actor.territoryIds },
        },
      });

    // Before the eligibility checks: a replay must still succeed after the
    // requirement has closed or been filled.
    const existing = await findPair();
    if (existing) return { placement: existing, created: false };

    const candidate = await tx.candidate.findFirst({
      where: { id: candidateId, territoryId: { in: actor.territoryIds } },
    });
    if (!candidate) throw new NotFoundException('candidate not found');
    if (candidate.status !== 'APPROVED')
      throw new BadRequestException('candidate must be APPROVED');
    const requirement = await tx.requirement.findFirst({
      where: {
        id: requirementId,
        territoryId: { in: actor.territoryIds },
        status: 'OPEN',
      },
    });
    if (!requirement) throw new NotFoundException('requirement not found');

    const centre = await tx.centreTerritory.findFirst({
      where: {
        territoryId: candidate.territoryId ?? undefined,
        centre: { members: { some: { userId: actor.userId } } },
      },
      select: { centreId: true },
    });
    // ON CONFLICT DO NOTHING: a concurrent create for the same pair waits for
    // the other transaction, then skips. A caught unique violation would
    // abort this transaction instead.
    const { count } = await tx.placement.createMany({
      data: [
        {
          candidateId,
          requirementId,
          territoryId: candidate.territoryId,
          centreId: centre?.centreId ?? null,
          createdById: actor.userId,
        },
      ],
      skipDuplicates: true,
    });
    const placement = await findPair();
    // Skipped, yet not visible to this caller: the pair exists outside their
    // territories. Say so rather than pretend it was created.
    if (!placement)
      throw new ConflictException(
        'a placement for this candidate and requirement already exists outside your territories',
      );
    return { placement, created: count === 1 };
  }

  /**
   * Forward-only pipeline; JOINED stamps joinedAt and emits placement.joined.
   *
   * `joinedOn` is the real joining date when the centre records it late. The
   * joining month is the first month that can be verified and billed, so the
   * date is bounded: not in the future, and at most JOINED_LOOKBACK_DAYS
   * before the placement was entered. Compared as India calendar dates.
   */
  async setStage(
    actor: AuthUser,
    id: string,
    stage: Stage,
    joinedOn?: string,
  ): Promise<Placement> {
    const now = this.clock.now();
    const updated = await withTerritoryScope(
      this.prisma.db,
      actor.territoryIds,
      async (tx) => {
        const row = await tx.placement.findFirst({
          where: { id, territoryId: { in: actor.territoryIds } },
        });
        if (!row) throw new NotFoundException('placement not found');
        const from = STAGE_ORDER.indexOf(row.stage);
        const to = STAGE_ORDER.indexOf(stage);
        if (to <= from)
          throw new BadRequestException(
            `pipeline is forward-only (${row.stage} → ${stage})`,
          );
        let joinedAt: Date | undefined;
        if (stage === 'JOINED') {
          if (joinedOn !== undefined) {
            if (joinedOn > istDate(now))
              throw new BadRequestException('joinedOn is in the future');
            const earliest = addDays(
              istDate(row.createdAt),
              -JOINED_LOOKBACK_DAYS,
            );
            if (joinedOn < earliest)
              throw new BadRequestException(
                `joinedOn can be at most ${JOINED_LOOKBACK_DAYS} days before the placement was created (earliest ${earliest})`,
              );
            joinedAt = istNoon(joinedOn);
          } else {
            joinedAt = now;
          }
        }
        const next = await tx.placement.update({
          where: { id },
          data: { stage, ...(joinedAt && { joinedAt }) },
        });
        if (stage === 'JOINED')
          await this.outbox.emit('placement.joined', { placementId: id }, tx);
        return next;
      },
    );
    await this.audit.record({
      actorType: 'user',
      actorId: actor.userId,
      action: 'placement.stage',
      entity: 'Placement',
      entityId: id,
      data: { stage, ...(joinedOn !== undefined && { joinedOn }) },
    });
    return updated;
  }

  /** Scope-routed: ESM territory, contractor own-org supplied heads, admin all. */
  async list(actor: AuthUser, q: PlacementListQuery) {
    const scope = scopeOf(actor.roles, 'placement', 'read');
    const base = {
      ...(q.stage && { stage: q.stage }),
      ...(q.requirementId && { requirementId: q.requirementId }),
      ...(q.cursor && { id: { gt: q.cursor } }),
    };
    let rows: Placement[];
    if (scope === 'territory') {
      rows = await withTerritoryScope(
        this.prisma.db,
        actor.territoryIds,
        (tx) =>
          tx.placement.findMany({
            where: { ...base, territoryId: { in: actor.territoryIds } },
            orderBy: { id: 'asc' },
            take: q.limit,
          }),
      );
    } else if (scope === 'org') {
      rows = await withGlobalScope(this.prisma.db, (tx) =>
        tx.placement.findMany({
          where: { ...base, requirement: { orgId: { in: actor.orgIds } } },
          orderBy: { id: 'asc' },
          take: q.limit,
        }),
      );
    } else if (scope === 'all' || scope === 'own') {
      rows = await withGlobalScope(this.prisma.db, (tx) =>
        tx.placement.findMany({
          where:
            scope === 'own'
              ? { ...base, candidate: { userId: actor.userId } } // candidate status tracker
              : base,
          orderBy: { id: 'asc' },
          take: q.limit,
        }),
      );
    } else {
      throw new ForbiddenException('no placement access');
    }
    return {
      items: rows,
      nextCursor: rows.length === q.limit ? rows[rows.length - 1].id : null,
    };
  }
}
