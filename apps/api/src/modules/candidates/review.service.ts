import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  normaliseLanguages,
  type ReviewApprove,
  type ReviewQueueQuery,
} from '@ursainyk/contracts';
import { withGlobalScope, type Candidate, type Prisma } from '@ursainyk/db';
import { AuditService } from '../audit/audit.service';
import { DecisionService } from '../audit/decision.service';
import { OutboxService } from '../notifications/outbox.service';
import { ScoringService } from '../scoring/scoring.service';
import { Clock } from '../../common/clock';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthUser } from '../identity/auth-user';

/** Consent basis stamped on training rows until the consent workstream versions it. */
const CONSENT_BASIS = 'consent:v1';

/**
 * The Reviewer gate (ADR-0008): nothing enters the candidate pool unreviewed.
 * Every verdict is captured as a REVIEWER_CORRECTION DecisionEvent — the
 * before/after diff is the in-house parser's future training set (ADR-0012).
 */
@Injectable()
export class ReviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly decisions: DecisionService,
    private readonly outbox: OutboxService,
    private readonly scoring: ScoringService,
    private readonly clock: Clock,
  ) {}

  /** Oldest-first queue of PENDING_REVIEW candidates, platform-wide. */
  async queue(q: ReviewQueueQuery) {
    const rows = await withGlobalScope(this.prisma.db, (tx) =>
      tx.candidate.findMany({
        where: {
          status: 'PENDING_REVIEW',
          ...(q.cursor && { id: { gt: q.cursor } }),
        },
        orderBy: { id: 'asc' },
        take: q.limit,
      }),
    );
    return {
      items: rows,
      nextCursor: rows.length === q.limit ? rows[rows.length - 1].id : null,
    };
  }

  async approve(
    actor: AuthUser,
    candidateId: string,
    input: ReviewApprove,
  ): Promise<Candidate> {
    return this.decide(
      actor,
      candidateId,
      'APPROVED',
      input.corrections,
      input.rationale,
      input.territoryId,
    );
  }

  async reject(
    actor: AuthUser,
    candidateId: string,
    rationale: string,
  ): Promise<Candidate> {
    return this.decide(actor, candidateId, 'REJECTED', undefined, rationale);
  }

  private async decide(
    actor: AuthUser,
    candidateId: string,
    verdict: 'APPROVED' | 'REJECTED',
    corrections?: ReviewApprove['corrections'],
    rationale?: string,
    territoryId?: string,
  ): Promise<Candidate> {
    const { before, after } = await withGlobalScope(
      this.prisma.db,
      async (tx) => {
        const current = await tx.candidate.findUnique({
          where: { id: candidateId },
        });
        if (!current) throw new NotFoundException('candidate not found');
        if (current.status !== 'PENDING_REVIEW')
          throw new BadRequestException(
            `cannot decide from status ${current.status}`,
          );
        const assignTerritory =
          verdict === 'APPROVED'
            ? await this.territoryToAssign(tx, current, territoryId)
            : null;
        let updated = await tx.candidate.update({
          where: { id: candidateId },
          data: {
            ...(corrections ?? {}),
            ...(corrections?.languages && {
              languages: normaliseLanguages(corrections.languages),
            }),
            status: verdict,
            ...(verdict === 'APPROVED' && { approvedAt: this.clock.now() }),
            ...(assignTerritory && { territoryId: assignTerritory }),
          },
        });
        if (verdict === 'APPROVED') {
          // Scored at the gate with the active preset (pure engine), in this
          // transaction: a candidate is never approved without a score, and
          // whoever reads candidate.approved finds the score already there.
          await this.scoring.scoreCandidateInTx(tx, candidateId);
          updated = await tx.candidate.findUniqueOrThrow({
            where: { id: candidateId },
          });
        }
        await this.outbox.emit(
          verdict === 'APPROVED' ? 'candidate.approved' : 'candidate.rejected',
          { candidateId },
          tx,
        );
        return { before: current, after: updated };
      },
    );

    await this.audit.record({
      actorType: 'user',
      actorId: actor.userId,
      action: verdict === 'APPROVED' ? 'candidate.approve' : 'candidate.reject',
      entity: 'Candidate',
      entityId: candidateId,
      ...(before.territoryId !== after.territoryId && {
        data: { territoryAssigned: after.territoryId },
      }),
    });
    // Training capture (ADR-0012): pseudonymized, PII-light snapshots.
    await this.decisions.recordDecision({
      decisionType: 'REVIEWER_CORRECTION',
      subjectType: 'candidate',
      subjectId: candidateId,
      actorRole: 'REVIEWER',
      actorId: actor.userId,
      input: this.snapshot(before),
      output: this.snapshot(after),
      label: verdict.toLowerCase(),
      rationale,
      context: {
        territoryId: after.territoryId,
        source: before.createdById ? 'walk_in' : 'self',
        city: before.city,
      },
      consentBasis: CONSENT_BASIS,
    });
    return after;
  }

  /** Profile fields only — never name/phone (direct identifiers stay out of training rows). */
  /**
   * The territory to set at approval, or null to leave it alone.
   *
   * A candidate who came through a centre already has one, and approval does
   * not move them. A candidate who registered in the app has none: the
   * Reviewer must name an active territory, or the approval is refused.
   */
  private async territoryToAssign(
    tx: Prisma.TransactionClient,
    current: Candidate,
    requested: string | undefined,
  ): Promise<string | null> {
    if (current.territoryId) {
      if (requested && requested !== current.territoryId)
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'TERRITORY_ALREADY_SET',
          message: 'the candidate already belongs to a territory',
        });
      return null;
    }
    if (!requested)
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'TERRITORY_REQUIRED',
        message:
          'the candidate has no territory: choose one to approve the profile',
      });
    const territory = await tx.territory.findUnique({
      where: { id: requested },
    });
    if (!territory || !territory.active)
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'TERRITORY_UNKNOWN',
        message: 'no active territory with that id',
      });
    return territory.id;
  }

  private snapshot(c: Candidate) {
    return {
      languages: c.languages,
      qualification: c.qualification,
      educationLevel: c.educationLevel,
      totalExpMonths: c.totalExpMonths,
      relevantExpMonths: c.relevantExpMonths,
      city: c.city,
      locationFlexible: c.locationFlexible,
    };
  }
}
