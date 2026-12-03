import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type {
  CorrectionListQuery,
  VerificationCorrectionCreate,
  VerificationListQuery,
} from '@ursainyk/contracts';
import {
  CURRENT_FACT,
  lockPersonMonth,
  tryLockPeriodShared,
  withGlobalScope,
  withTerritoryScope,
  type Prisma,
  type Verification,
  type VerificationCorrection,
} from '@ursainyk/db';
import {
  correctionDirection,
  correctionWindowEnd,
  currentPeriod,
  isBillable,
  lastCorrectableDate,
  positionOf,
} from '@ursainyk/engine-billing';
import { scopeOf } from '@ursainyk/rbac';
import { Clock } from '../../common/clock';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { DecisionService } from '../audit/decision.service';
import { personMonthBilled } from '../billing/person-month-billed';
import type { AuthUser } from '../identity/auth-user';
import { OutboxService } from '../notifications/outbox.service';

/** How long a correction waits for a billing run on its period before answering "retry". */
const PERIOD_LOCK_WAIT_MS = 3_000;
/** Lock wait plus a handful of statements; Prisma's 5 s default is too tight. */
const TX_TIMEOUT_MS = 10_000;

const pendingKey = (placementId: string, period: string) =>
  `pending:${placementId}:${period}`;
const blockedKey = (placementId: string, period: string) =>
  `blocked:${placementId}:${period}`;

/** A correction as the API returns it. `decidedById` only for platform-wide callers. */
export interface CorrectionView {
  id: string;
  placementId: string;
  period: string;
  targetVerificationId: string;
  fromOutcome: string;
  toOutcome: string;
  direction: string;
  status: string;
  reasonCode: string;
  reason: string | null;
  centreId: string | null;
  requestedById: string;
  decidedById?: string | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  createdAt: Date;
}

function view(c: VerificationCorrection, wide: boolean): CorrectionView {
  return {
    id: c.id,
    placementId: c.placementId,
    period: c.period,
    targetVerificationId: c.targetVerificationId,
    fromOutcome: c.fromOutcome,
    toOutcome: c.toOutcome,
    direction: c.direction,
    status: c.status,
    reasonCode: c.reasonCode,
    reason: c.reason,
    centreId: c.centreId,
    requestedById: c.requestedById,
    ...(wide && { decidedById: c.decidedById }),
    decidedAt: c.decidedAt,
    decisionNote: c.decisionNote,
    createdAt: c.createdAt,
  };
}

function conflict(code: string, message: string, extra: object = {}) {
  return new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    code,
    message,
    ...extra,
  });
}

type CorrectOutcome =
  | { kind: 'busy' }
  | {
      kind: 'applied' | 'pending' | 'replay';
      correction: VerificationCorrection;
    }
  | { kind: 'blocked'; correction: VerificationCorrection };

type DecideOutcome =
  { kind: 'busy' } | { kind: 'done'; correction: VerificationCorrection };

/**
 * Corrections of verification facts (ADR-0015). A wrong fact is replaced by
 * a new fact that supersedes it; nothing is edited.
 *
 *  DOWN (billable → LEFT) and NEUTRAL (ACTIVE ↔ WON_BACK): the centre alone,
 *    effective at once.
 *  UP (LEFT → billable): the centre requests; Finance, ESM Manager or Ops
 *    approves. Billing keeps using the old fact until then.
 *  DOWN on a billed person-month: refused and recorded as a backlog item;
 *    reversing a ledger line needs a credit note.
 *
 * Every write runs under the shared period lock (so it cannot interleave
 * with a billing run for that month) and the exclusive person-month lock (so
 * it reads settled state), then writes audit rows last.
 */
@Injectable()
export class CorrectionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly decisions: DecisionService,
    private readonly outbox: OutboxService,
    private readonly clock: Clock,
  ) {}

  // ── Centre: correct a fact, or request an upward correction ───────────────

  async correct(
    actor: AuthUser,
    factId: string,
    input: VerificationCorrectionCreate,
  ): Promise<{ status: 200 | 201 | 202; correction: CorrectionView }> {
    // Verification carries no row security; read it bare to learn which
    // locks to take. Everything that decides anything is re-read under them.
    const pre = await this.prisma.db.verification.findUnique({
      where: { id: factId },
      select: { placementId: true, period: true },
    });
    if (!pre) throw new NotFoundException('verification not found');
    const { placementId, period } = pre;
    // Outside the transaction on purpose, see DecisionService.pseudonymFor.
    const subjectKey = await this.decisions.pseudonymFor(
      'placement',
      placementId,
    );
    const now = this.clock.now();

    const outcome = await withTerritoryScope(
      this.prisma.db,
      actor.territoryIds,
      async (tx): Promise<CorrectOutcome> => {
        if (!(await tryLockPeriodShared(tx, period, PERIOD_LOCK_WAIT_MS)))
          return { kind: 'busy' };
        await lockPersonMonth(tx, placementId, period);

        // Territory fence, explicit as well as by row security (ADR-0007).
        const placement = await tx.placement.findFirst({
          where: { id: placementId, territoryId: { in: actor.territoryIds } },
          select: { centreId: true },
        });
        if (!placement) throw new NotFoundException('verification not found');

        // Replay: the same key from the same user returns the first result.
        const prior = await tx.verificationCorrection.findUnique({
          where: {
            requestedById_idempotencyKey: {
              requestedById: actor.userId,
              idempotencyKey: input.idempotencyKey,
            },
          },
        });
        if (prior) {
          if (
            prior.targetVerificationId !== factId ||
            prior.toOutcome !== input.toOutcome ||
            prior.reasonCode !== input.reasonCode
          )
            throw conflict(
              'IDEMPOTENCY_KEY_REUSED',
              'this idempotencyKey was already used for a different correction',
            );
          return prior.status === 'BLOCKED_BILLED'
            ? { kind: 'blocked', correction: prior }
            : { kind: 'replay', correction: prior };
        }

        const fact = await tx.verification.findUniqueOrThrow({
          where: { id: factId },
          include: { supersededBy: { select: { id: true } } },
        });
        if (fact.supersededBy)
          throw conflict(
            'FACT_NOT_CURRENT',
            'this fact has already been corrected; correct the current one',
            { currentVerificationId: fact.supersededBy.id },
          );
        if (fact.outcome === input.toOutcome)
          throw new BadRequestException('a correction must change the outcome');
        if (now >= correctionWindowEnd(period))
          throw conflict(
            'CORRECTION_WINDOW_CLOSED',
            `${period} could be corrected until ${lastCorrectableDate(period)}`,
          );
        const pending = await tx.verificationCorrection.findUnique({
          where: { openKey: pendingKey(placementId, period) },
        });
        if (pending)
          throw conflict(
            'CORRECTION_ALREADY_PENDING',
            'a correction for this person-month is already waiting for approval',
            { correctionId: pending.id },
          );

        const direction = correctionDirection(fact.outcome, input.toOutcome);
        const base = {
          placementId,
          period,
          targetVerificationId: fact.id,
          fromOutcome: fact.outcome,
          toOutcome: input.toOutcome,
          direction,
          reasonCode: input.reasonCode,
          reason: input.reason ?? null,
          centreId: placement.centreId,
          requestedById: actor.userId,
          idempotencyKey: input.idempotencyKey,
        } satisfies Partial<Prisma.VerificationCorrectionUncheckedCreateInput>;
        const auditData = {
          period,
          from: fact.outcome,
          to: input.toOutcome,
          direction,
          reasonCode: input.reasonCode, // code only: free text may hold PII
        };

        if (direction === 'UP') {
          const correction = await tx.verificationCorrection.create({
            data: {
              ...base,
              status: 'PENDING',
              openKey: pendingKey(placementId, period),
            },
          });
          await this.outbox.emit(
            'verification.correction_requested',
            { correctionId: correction.id, placementId, period },
            tx,
          );
          await this.audit.record(
            {
              actorType: 'user',
              actorId: actor.userId,
              action: 'verification.correction_request',
              entity: 'Placement',
              entityId: placementId,
              data: { ...auditData, correctionId: correction.id },
            },
            tx,
          );
          return { kind: 'pending', correction };
        }

        if (
          direction === 'DOWN' &&
          (await personMonthBilled(tx, placementId, period))
        ) {
          // One backlog item per person-month, however often it is retried.
          const existing = await tx.verificationCorrection.findUnique({
            where: { openKey: blockedKey(placementId, period) },
          });
          if (existing) return { kind: 'blocked', correction: existing };
          const correction = await tx.verificationCorrection.create({
            data: {
              ...base,
              status: 'BLOCKED_BILLED',
              openKey: blockedKey(placementId, period),
            },
          });
          await this.outbox.emit(
            'verification.correction_blocked',
            { correctionId: correction.id, placementId, period },
            tx,
          );
          await this.audit.record(
            {
              actorType: 'user',
              actorId: actor.userId,
              action: 'verification.correction_blocked',
              entity: 'Placement',
              entityId: placementId,
              data: { ...auditData, correctionId: correction.id },
            },
            tx,
          );
          return { kind: 'blocked', correction };
        }

        const correction = await tx.verificationCorrection.create({
          data: { ...base, status: 'APPLIED' },
        });
        await this.applyFact(tx, correction, fact, subjectKey, now);
        return { kind: 'applied', correction };
      },
      { timeout: TX_TIMEOUT_MS },
    );

    if (outcome.kind === 'busy') throw this.busy(period);
    // Raised only now: the backlog row and its audit row are committed, so
    // Finance keeps the record even though the caller gets a refusal.
    if (outcome.kind === 'blocked')
      throw conflict(
        'PERSON_MONTH_BILLED',
        'this person-month is already billed; changing it to LEFT needs a credit note. The request is recorded for Finance.',
        { correctionId: outcome.correction.id },
      );
    return {
      status:
        outcome.kind === 'applied'
          ? 201
          : outcome.kind === 'pending'
            ? 202
            : 200,
      correction: view(outcome.correction, false),
    };
  }

  // ── Head office: approve or reject an upward correction ───────────────────

  async approve(
    actor: AuthUser,
    id: string,
    note?: string,
  ): Promise<CorrectionView> {
    const pre = await this.prisma.db.verificationCorrection.findUnique({
      where: { id },
      select: { placementId: true, period: true },
    });
    if (!pre) throw new NotFoundException('correction not found');
    const subjectKey = await this.decisions.pseudonymFor(
      'placement',
      pre.placementId,
    );
    const now = this.clock.now();

    const outcome = await withGlobalScope(
      this.prisma.db,
      async (tx): Promise<DecideOutcome> => {
        if (!(await tryLockPeriodShared(tx, pre.period, PERIOD_LOCK_WAIT_MS)))
          return { kind: 'busy' };
        await lockPersonMonth(tx, pre.placementId, pre.period);

        const request = await tx.verificationCorrection.findUniqueOrThrow({
          where: { id },
        });
        // Replay of this approver's own approval.
        if (
          request.status === 'APPROVED' &&
          request.decidedById === actor.userId
        )
          return { kind: 'done', correction: request };
        if (request.status !== 'PENDING')
          throw conflict(
            'CORRECTION_ALREADY_DECIDED',
            `this correction is already ${request.status.toLowerCase()}`,
          );
        await this.assertMayDecide(tx, actor, request);

        const fact = await tx.verification.findUniqueOrThrow({
          where: { id: request.targetVerificationId },
          include: { supersededBy: { select: { id: true } } },
        });
        if (fact.supersededBy)
          throw conflict(
            'FACT_NOT_CURRENT',
            'the fact this request targets has since been corrected',
          );

        // Claim. Conditional, as a backstop to the person-month lock.
        const { count } = await tx.verificationCorrection.updateMany({
          where: { id, status: 'PENDING' },
          data: {
            status: 'APPROVED',
            decidedById: actor.userId,
            decidedAt: now,
            decisionNote: note ?? null,
            openKey: null,
          },
        });
        if (count === 0)
          throw conflict(
            'CORRECTION_ALREADY_DECIDED',
            'this correction was decided by someone else',
          );
        const approved = await tx.verificationCorrection.findUniqueOrThrow({
          where: { id },
        });
        await this.outbox.emit(
          'verification.correction_decided',
          { correctionId: id, decision: 'APPROVED' },
          tx,
        );
        await this.applyFact(tx, approved, fact, subjectKey, now);
        await this.audit.record(
          {
            actorType: 'user',
            actorId: actor.userId,
            action: 'verification.correction_approve',
            entity: 'Placement',
            entityId: approved.placementId,
            data: { correctionId: id, period: approved.period },
          },
          tx,
        );
        return { kind: 'done', correction: approved };
      },
      { timeout: TX_TIMEOUT_MS },
    );
    if (outcome.kind === 'busy') throw this.busy(pre.period);
    return view(outcome.correction, true);
  }

  async reject(
    actor: AuthUser,
    id: string,
    note: string,
  ): Promise<CorrectionView> {
    const pre = await this.prisma.db.verificationCorrection.findUnique({
      where: { id },
      select: { placementId: true, period: true },
    });
    if (!pre) throw new NotFoundException('correction not found');
    const now = this.clock.now();

    const outcome = await withGlobalScope(
      this.prisma.db,
      async (tx): Promise<DecideOutcome> => {
        if (!(await tryLockPeriodShared(tx, pre.period, PERIOD_LOCK_WAIT_MS)))
          return { kind: 'busy' };
        await lockPersonMonth(tx, pre.placementId, pre.period);

        const request = await tx.verificationCorrection.findUniqueOrThrow({
          where: { id },
        });
        if (
          request.status === 'REJECTED' &&
          request.decidedById === actor.userId
        )
          return { kind: 'done', correction: request };
        if (request.status !== 'PENDING')
          throw conflict(
            'CORRECTION_ALREADY_DECIDED',
            `this correction is already ${request.status.toLowerCase()}`,
          );
        await this.assertMayDecide(tx, actor, request);

        const { count } = await tx.verificationCorrection.updateMany({
          where: { id, status: 'PENDING' },
          data: {
            status: 'REJECTED',
            decidedById: actor.userId,
            decidedAt: now,
            decisionNote: note,
            openKey: null,
          },
        });
        if (count === 0)
          throw conflict(
            'CORRECTION_ALREADY_DECIDED',
            'this correction was decided by someone else',
          );
        const rejected = await tx.verificationCorrection.findUniqueOrThrow({
          where: { id },
        });
        await this.outbox.emit(
          'verification.correction_decided',
          { correctionId: id, decision: 'REJECTED' },
          tx,
        );
        await this.audit.record(
          {
            actorType: 'user',
            actorId: actor.userId,
            action: 'verification.correction_reject',
            entity: 'Placement',
            entityId: rejected.placementId,
            data: { correctionId: id, period: rejected.period },
          },
          tx,
        );
        return { kind: 'done', correction: rejected };
      },
      { timeout: TX_TIMEOUT_MS },
    );
    if (outcome.kind === 'busy') throw this.busy(pre.period);
    return view(outcome.correction, true);
  }

  // ── Lists ─────────────────────────────────────────────────────────────────

  /** Centre: corrections for placements in its territories. Approvers: all. */
  async list(actor: AuthUser, q: CorrectionListQuery) {
    const wide =
      scopeOf(actor.roles, 'verification_correction', 'read') === 'all';
    const where: Prisma.VerificationCorrectionWhereInput = {
      ...(q.status && { status: q.status }),
      ...(q.period && { period: q.period }),
      ...(q.placementId && { placementId: q.placementId }),
      ...(q.cursor && { id: { gt: q.cursor } }),
      ...(!wide && {
        placement: { territoryId: { in: actor.territoryIds } },
      }),
    };
    const find = (tx: Prisma.TransactionClient) =>
      tx.verificationCorrection.findMany({
        where,
        orderBy: { id: 'asc' },
        take: q.limit,
      });
    const rows = wide
      ? await withGlobalScope(this.prisma.db, find)
      : await withTerritoryScope(this.prisma.db, actor.territoryIds, find);
    return {
      items: rows.map((c) => view(c, wide)),
      nextCursor: rows.length === q.limit ? rows[rows.length - 1].id : null,
    };
  }

  /**
   * Facts, so a client has something to pick a correction target from.
   * Current facts unless `includeSuperseded`. No free text and no contractor
   * id: centre callers must not see either (ADR-0007).
   */
  async listFacts(actor: AuthUser, q: VerificationListQuery) {
    const wide = scopeOf(actor.roles, 'verification', 'read') === 'all';
    const where: Prisma.VerificationWhereInput = {
      ...(q.placementId && { placementId: q.placementId }),
      ...(q.period && { period: q.period }),
      ...(q.cursor && { id: { gt: q.cursor } }),
      ...(!q.includeSuperseded && CURRENT_FACT),
      ...(!wide && {
        placement: { territoryId: { in: actor.territoryIds } },
      }),
    };
    const find = async (tx: Prisma.TransactionClient) => {
      const facts = await tx.verification.findMany({
        where,
        include: { supersededBy: { select: { id: true } } },
        orderBy: { id: 'asc' },
        take: q.limit,
      });
      const lines = await tx.ledgerEntry.findMany({
        where: {
          placementId: { in: facts.map((f) => f.placementId) },
          kind: { in: ['INVOICE_LINE', 'INVOICE_CREDIT'] },
        },
        select: { placementId: true, period: true, kind: true, cycle: true },
      });
      return { facts, lines };
    };
    const { facts, lines } = wide
      ? await withGlobalScope(this.prisma.db, find)
      : await withTerritoryScope(this.prisma.db, actor.territoryIds, find);
    // Billed = an open head for the person-month (ADR-0016).
    const byPersonMonth = new Map<string, typeof lines>();
    for (const l of lines) {
      const key = `${l.placementId}:${l.period}`;
      const list = byPersonMonth.get(key) ?? [];
      list.push(l);
      byPersonMonth.set(key, list);
    }
    const billed = new Set(
      [...byPersonMonth]
        .filter(([, list]) => positionOf(list).open)
        .map(([key]) => key),
    );
    return {
      items: facts.map((f) => ({
        id: f.id,
        placementId: f.placementId,
        period: f.period,
        outcome: f.outcome,
        revision: f.revision,
        isCurrent: f.supersededBy === null,
        supersedesId: f.supersedesId,
        billed: billed.has(`${f.placementId}:${f.period}`),
        correctableUntil: lastCorrectableDate(f.period),
        createdAt: f.createdAt,
      })),
      nextCursor: facts.length === q.limit ? facts[facts.length - 1].id : null,
    };
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  /**
   * Maker-checker. Checked live, inside the transaction: a token is up to
   * 15 minutes old and a membership may have changed since it was issued.
   */
  private async assertMayDecide(
    tx: Prisma.TransactionClient,
    actor: AuthUser,
    request: VerificationCorrection,
  ): Promise<void> {
    if (request.requestedById === actor.userId)
      throw new ForbiddenException('you cannot decide your own request');
    if (request.centreId) {
      const member = await tx.centreMembership.findFirst({
        where: { userId: actor.userId, centreId: request.centreId },
        select: { userId: true },
      });
      if (member)
        throw new ForbiddenException(
          'a member of the centre that would be paid cannot decide this request',
        );
    }
  }

  /**
   * The one place a superseding fact is written, for the immediate and the
   * approved path alike. `correction` must already be APPLIED or APPROVED;
   * the database guard checks it matches. Writes the fact, its outbox event,
   * then the audit and decision rows (chain lock from there to commit).
   */
  private async applyFact(
    tx: Prisma.TransactionClient,
    correction: VerificationCorrection,
    previous: Verification,
    subjectKey: string,
    now: Date,
  ): Promise<Verification> {
    const fact = await tx.verification.create({
      data: {
        placementId: correction.placementId,
        period: correction.period,
        outcome: correction.toOutcome,
        // The centre user attested the corrected outcome; an approver only
        // allowed it to take effect.
        submittedById: correction.requestedById,
        revision: previous.revision + 1,
        supersedesId: previous.id,
        correctionId: correction.id,
      },
    });
    // A newly billable fact for a month that has ended gets its lines only
    // when Finance reruns that month.
    const needsBillingRerun =
      isBillable(fact.outcome) &&
      correction.period < currentPeriod(now) &&
      !(await personMonthBilled(tx, fact.placementId, fact.period));
    await this.outbox.emit(
      'verification.corrected',
      {
        placementId: fact.placementId,
        period: fact.period,
        outcome: fact.outcome,
        revision: fact.revision,
        correctionId: correction.id,
        needsBillingRerun,
      },
      tx,
    );
    await this.audit.record(
      {
        actorType: 'user',
        actorId: correction.requestedById,
        action: 'verification.correct',
        entity: 'Placement',
        entityId: fact.placementId,
        data: {
          correctionId: correction.id,
          period: fact.period,
          from: previous.outcome,
          to: fact.outcome,
          revision: fact.revision,
          direction: correction.direction,
          reasonCode: correction.reasonCode,
        },
      },
      tx,
    );
    await this.decisions.recordDecision(
      {
        decisionType: 'VERIFICATION_OUTCOME',
        subjectType: 'placement',
        subjectId: fact.placementId,
        actorRole: 'ESM_CENTRE',
        actorId: correction.requestedById,
        output: {
          period: fact.period,
          outcome: fact.outcome,
          revision: fact.revision,
          corrects: { revision: previous.revision, outcome: previous.outcome },
          direction: correction.direction,
        },
        label: fact.outcome.toLowerCase(),
        consentBasis: 'consent:v1',
      },
      { tx, subjectKey },
    );
    return fact;
  }

  private busy(period: string) {
    return new ServiceUnavailableException({
      statusCode: 503,
      error: 'Service Unavailable',
      code: 'PERIOD_BUSY',
      message: `billing is running for ${period}; try again shortly`,
    });
  }
}
