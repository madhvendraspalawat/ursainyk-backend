import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type {
  CreditNoteCreate,
  CreditNoteListQuery,
} from '@ursainyk/contracts';
import {
  CURRENT_FACT,
  lockPersonMonth,
  tryLockPeriodShared,
  withGlobalScope,
  type CreditNote,
  type LedgerEntry,
  type Prisma,
} from '@ursainyk/db';
import {
  isBillable,
  ledgerKey,
  positionOf,
  reversalOf,
} from '@ursainyk/engine-billing';
import { Clock } from '../../common/clock';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { DecisionService } from '../audit/decision.service';
import type { AuthUser } from '../identity/auth-user';
import { OutboxService } from '../notifications/outbox.service';
import { FactWriter } from '../verification/fact-writer';

/** How long a credit note waits for a billing run on its period before answering "retry". */
const PERIOD_LOCK_WAIT_MS = 3_000;
const TX_TIMEOUT_MS = 10_000;

const openKey = (placementId: string, period: string) =>
  `cn:${placementId}:${period}`;
const blockedKey = (placementId: string, period: string) =>
  `blocked:${placementId}:${period}`;

export interface CreditNoteView {
  id: string;
  placementId: string;
  period: string;
  cycle: number;
  status: string;
  reasonCode: string;
  reason: string | null;
  invoicePaise: string;
  payoutPaise: string | null;
  issuedById: string;
  decidedById: string | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  createdAt: Date;
}

function view(n: CreditNote): CreditNoteView {
  return {
    id: n.id,
    placementId: n.placementId,
    period: n.period,
    cycle: n.cycle,
    status: n.status,
    reasonCode: n.reasonCode,
    reason: n.reason,
    invoicePaise: n.expectedInvoicePaise.toString(),
    payoutPaise: n.expectedPayoutPaise?.toString() ?? null,
    issuedById: n.issuedById,
    decidedById: n.decidedById,
    decidedAt: n.decidedAt,
    decisionNote: n.decisionNote,
    createdAt: n.createdAt,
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

type IssueOutcome =
  { kind: 'busy' } | { kind: 'issued' | 'replay'; note: CreditNote };
type DecideOutcome = { kind: 'busy' } | { kind: 'done'; note: CreditNote };

/** The charge lines of one cycle of a placement's month. */
function chargesOf(lines: LedgerEntry[], cycle: number) {
  return {
    invoice: lines.find((l) => l.kind === 'INVOICE_LINE' && l.cycle === cycle),
    payout: lines.find((l) => l.kind === 'PAYOUT_LINE' && l.cycle === cycle),
  };
}

/**
 * Credit notes (ADR-0016): the only way a billed person-month is reversed.
 *
 * Finance issues a note for a placement's month; nothing changes. When a
 * second person approves it, one transaction writes the invoice credit and
 * the payout clawback (each the exact negative of the line it reverses),
 * supersedes the verification fact with LEFT, and resolves the centre's
 * blocked request if there was one. The month can then be billed again if a
 * later, approved, upward correction says the person was active after all.
 *
 * Not bound by the 60-day correction window: Finance acts whenever the
 * error is found, with or without a request from the centre.
 */
@Injectable()
export class CreditNotesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly decisions: DecisionService,
    private readonly outbox: OutboxService,
    private readonly clock: Clock,
    private readonly facts: FactWriter,
  ) {}

  async issue(
    actor: AuthUser,
    input: CreditNoteCreate,
  ): Promise<{ status: 200 | 201; note: CreditNoteView }> {
    const { placementId, period } = input;
    const outcome = await withGlobalScope(
      this.prisma.db,
      async (tx): Promise<IssueOutcome> => {
        if (!(await tryLockPeriodShared(tx, period, PERIOD_LOCK_WAIT_MS)))
          return { kind: 'busy' };
        await lockPersonMonth(tx, placementId, period);

        const placement = await tx.placement.findUnique({
          where: { id: placementId },
          select: { id: true },
        });
        if (!placement) throw new NotFoundException('placement not found');

        // Replay: the same key from the same user returns the first result.
        const prior = await tx.creditNote.findUnique({
          where: {
            issuedById_idempotencyKey: {
              issuedById: actor.userId,
              idempotencyKey: input.idempotencyKey,
            },
          },
        });
        if (prior) {
          if (
            prior.placementId !== placementId ||
            prior.period !== period ||
            prior.reasonCode !== input.reasonCode
          )
            throw conflict(
              'IDEMPOTENCY_KEY_REUSED',
              'this idempotencyKey was already used for a different credit note',
            );
          return { kind: 'replay', note: prior };
        }

        const lines = await tx.ledgerEntry.findMany({
          where: { placementId, period },
        });
        const position = positionOf(lines);
        const fact = await tx.verification.findFirst({
          where: { placementId, period, ...CURRENT_FACT },
        });
        if (!position.open || !fact || !isBillable(fact.outcome))
          throw conflict(
            'PERSON_MONTH_NOT_BILLED',
            'this person-month has no open bill to reverse',
          );
        const pending = await tx.creditNote.findUnique({
          where: { openKey: openKey(placementId, period) },
        });
        if (pending)
          throw conflict(
            'CREDIT_NOTE_ALREADY_PENDING',
            'a credit note for this person-month is already waiting for approval',
            { creditNoteId: pending.id },
          );

        const { invoice, payout } = chargesOf(lines, position.cycle);
        // positionOf says the head is open, so its invoice line exists.
        const note = await tx.creditNote.create({
          data: {
            placementId,
            period,
            cycle: position.cycle,
            expectedInvoicePaise: invoice!.amountPaise,
            expectedPayoutPaise: payout?.amountPaise ?? null,
            reasonCode: input.reasonCode,
            reason: input.reason ?? null,
            issuedById: actor.userId,
            idempotencyKey: input.idempotencyKey,
            openKey: openKey(placementId, period),
          },
        });
        await this.outbox.emit(
          'credit_note.issued',
          { creditNoteId: note.id, placementId, period },
          tx,
        );
        await this.audit.record(
          {
            actorType: 'user',
            actorId: actor.userId,
            action: 'credit_note.issue',
            entity: 'Placement',
            entityId: placementId,
            data: {
              creditNoteId: note.id,
              period,
              cycle: note.cycle,
              reasonCode: note.reasonCode, // code only: free text may hold PII
              invoicePaise: note.expectedInvoicePaise.toString(),
              payoutPaise: note.expectedPayoutPaise?.toString() ?? null,
            },
          },
          tx,
        );
        return { kind: 'issued', note };
      },
      { timeout: TX_TIMEOUT_MS },
    );
    if (outcome.kind === 'busy') throw this.busy(period);
    return {
      status: outcome.kind === 'issued' ? 201 : 200,
      note: view(outcome.note),
    };
  }

  async approve(
    actor: AuthUser,
    id: string,
    decisionNote?: string,
  ): Promise<CreditNoteView> {
    const pre = await this.prisma.db.creditNote.findUnique({
      where: { id },
      select: { placementId: true, period: true },
    });
    if (!pre) throw new NotFoundException('credit note not found');
    const { placementId, period } = pre;
    // Outside the transaction on purpose, see DecisionService.pseudonymFor.
    const subjectKey = await this.decisions.pseudonymFor(
      'placement',
      placementId,
    );
    const now = this.clock.now();

    const outcome = await withGlobalScope(
      this.prisma.db,
      async (tx): Promise<DecideOutcome> => {
        if (!(await tryLockPeriodShared(tx, period, PERIOD_LOCK_WAIT_MS)))
          return { kind: 'busy' };
        await lockPersonMonth(tx, placementId, period);

        const note = await tx.creditNote.findUniqueOrThrow({ where: { id } });
        // Replay of this approver's own approval.
        if (note.status === 'APPROVED' && note.decidedById === actor.userId)
          return { kind: 'done', note };
        if (note.status !== 'PENDING')
          throw conflict(
            'CREDIT_NOTE_ALREADY_DECIDED',
            `this credit note is already ${note.status.toLowerCase()}`,
          );

        const lines = await tx.ledgerEntry.findMany({
          where: { placementId, period },
        });
        const { invoice, payout } = chargesOf(lines, note.cycle);
        const blocked = await tx.verificationCorrection.findUnique({
          where: { openKey: blockedKey(placementId, period) },
        });
        await this.assertMayDecide(tx, actor, note, {
          orgId: invoice?.orgId ?? null,
          centreId: payout?.centreId ?? null,
          blockedRequesterId: blocked?.requestedById ?? null,
        });

        // The approver approves what the issuer saw: the same open head,
        // the same amounts, a fact that is still billable.
        const position = positionOf(lines);
        const fact = await tx.verification.findFirst({
          where: { placementId, period, ...CURRENT_FACT },
        });
        if (
          !position.open ||
          position.cycle !== note.cycle ||
          !invoice ||
          invoice.amountPaise !== note.expectedInvoicePaise ||
          (payout?.amountPaise ?? null) !== note.expectedPayoutPaise ||
          !fact ||
          !isBillable(fact.outcome)
        )
          throw conflict(
            'CREDIT_NOTE_STALE',
            'the bill has changed since this credit note was issued; reject it and issue a new one',
          );

        // Claim. Conditional, as a backstop to the person-month lock.
        const { count } = await tx.creditNote.updateMany({
          where: { id, status: 'PENDING' },
          data: {
            status: 'APPROVED',
            decidedById: actor.userId,
            decidedAt: now,
            decisionNote: decisionNote ?? null,
            openKey: null,
          },
        });
        if (count === 0)
          throw conflict(
            'CREDIT_NOTE_ALREADY_DECIDED',
            'this credit note was decided by someone else',
          );
        const approved = await tx.creditNote.findUniqueOrThrow({
          where: { id },
        });

        // The correction that backs the new fact. Written fresh: the
        // centre's blocked request may predate a later neutral correction
        // and so target a fact that is no longer current.
        const correction = await tx.verificationCorrection.create({
          data: {
            placementId,
            period,
            targetVerificationId: fact.id,
            fromOutcome: fact.outcome,
            toOutcome: 'LEFT',
            direction: 'DOWN',
            status: 'APPLIED',
            reasonCode: approved.reasonCode,
            reason: null, // the free text stays on the credit note
            centreId: payout?.centreId ?? null,
            requestedById: approved.issuedById,
            idempotencyKey: `credit-note:${approved.id}`,
            creditNoteId: approved.id,
          },
        });

        // Both reversal lines in ONE statement (the ledger refuses half a
        // reversal), invoice side first. Each is the exact negative of the
        // line it reverses: rates are never consulted.
        const reversals = [invoice, ...(payout ? [payout] : [])].map((l) => {
          const kind = reversalOf(l.kind as 'INVOICE_LINE' | 'PAYOUT_LINE');
          return {
            runId: approved.id,
            period,
            kind,
            cycle: approved.cycle,
            amountPaise: -l.amountPaise,
            orgId: l.orgId,
            centreId: l.centreId,
            placementId,
            idempotencyKey: ledgerKey(
              period,
              placementId,
              kind,
              approved.cycle,
            ),
            creditNoteId: approved.id,
          } satisfies Prisma.LedgerEntryCreateManyInput;
        });
        const written = await tx.ledgerEntry.createManyAndReturn({
          data: reversals,
          select: { id: true, kind: true, amountPaise: true },
        });

        // The centre's blocked request, if any, is now answered.
        if (blocked) {
          await tx.verificationCorrection.updateMany({
            where: { id: blocked.id, status: 'BLOCKED_BILLED' },
            data: {
              status: 'CREDITED',
              decidedById: actor.userId,
              decidedAt: now,
              openKey: null,
              creditNoteId: approved.id,
            },
          });
          await this.outbox.emit(
            'verification.correction_resolved',
            { correctionId: blocked.id },
            tx,
          );
        }
        await this.outbox.emit(
          'credit_note.decided',
          { creditNoteId: id, decision: 'APPROVED' },
          tx,
        );

        // The fact, last of the writes: the database refuses LEFT while the
        // head is open, and audit rows start here (chain lock to commit).
        await this.facts.supersede(tx, {
          correction,
          previous: fact,
          subjectKey,
          now,
          actorRole: 'FINANCE',
        });
        await this.audit.record(
          {
            actorType: 'user',
            actorId: actor.userId,
            action: 'credit_note.approve',
            entity: 'Placement',
            entityId: placementId,
            data: {
              creditNoteId: id,
              period,
              cycle: approved.cycle,
              lines: written.map((l) => ({
                id: l.id.toString(),
                kind: l.kind,
                amountPaise: l.amountPaise.toString(),
              })),
              ...(blocked && { resolvedCorrectionId: blocked.id }),
            },
          },
          tx,
        );
        return { kind: 'done', note: approved };
      },
      { timeout: TX_TIMEOUT_MS },
    );
    if (outcome.kind === 'busy') throw this.busy(period);
    return view(outcome.note);
  }

  async reject(
    actor: AuthUser,
    id: string,
    decisionNote: string,
  ): Promise<CreditNoteView> {
    const pre = await this.prisma.db.creditNote.findUnique({
      where: { id },
      select: { placementId: true, period: true },
    });
    if (!pre) throw new NotFoundException('credit note not found');
    const { placementId, period } = pre;
    const now = this.clock.now();

    const outcome = await withGlobalScope(
      this.prisma.db,
      async (tx): Promise<DecideOutcome> => {
        if (!(await tryLockPeriodShared(tx, period, PERIOD_LOCK_WAIT_MS)))
          return { kind: 'busy' };
        await lockPersonMonth(tx, placementId, period);

        const note = await tx.creditNote.findUniqueOrThrow({ where: { id } });
        if (note.status === 'REJECTED' && note.decidedById === actor.userId)
          return { kind: 'done', note };
        if (note.status !== 'PENDING')
          throw conflict(
            'CREDIT_NOTE_ALREADY_DECIDED',
            `this credit note is already ${note.status.toLowerCase()}`,
          );
        const lines = await tx.ledgerEntry.findMany({
          where: { placementId, period },
        });
        const { invoice, payout } = chargesOf(lines, note.cycle);
        const blocked = await tx.verificationCorrection.findUnique({
          where: { openKey: blockedKey(placementId, period) },
        });
        await this.assertMayDecide(tx, actor, note, {
          orgId: invoice?.orgId ?? null,
          centreId: payout?.centreId ?? null,
          blockedRequesterId: blocked?.requestedById ?? null,
        });

        const { count } = await tx.creditNote.updateMany({
          where: { id, status: 'PENDING' },
          data: {
            status: 'REJECTED',
            decidedById: actor.userId,
            decidedAt: now,
            decisionNote,
            openKey: null,
          },
        });
        if (count === 0)
          throw conflict(
            'CREDIT_NOTE_ALREADY_DECIDED',
            'this credit note was decided by someone else',
          );
        const rejected = await tx.creditNote.findUniqueOrThrow({
          where: { id },
        });
        await this.outbox.emit(
          'credit_note.decided',
          { creditNoteId: id, decision: 'REJECTED' },
          tx,
        );
        await this.audit.record(
          {
            actorType: 'user',
            actorId: actor.userId,
            action: 'credit_note.reject',
            entity: 'Placement',
            entityId: placementId,
            data: { creditNoteId: id, period, cycle: rejected.cycle },
          },
          tx,
        );
        return { kind: 'done', note: rejected };
      },
      { timeout: TX_TIMEOUT_MS },
    );
    if (outcome.kind === 'busy') throw this.busy(period);
    return view(outcome.note);
  }

  /** Head-office roles only (rbac); credit notes are never listed to a centre or contractor. */
  async list(q: CreditNoteListQuery) {
    const rows = await this.prisma.db.creditNote.findMany({
      where: {
        ...(q.status && { status: q.status }),
        ...(q.period && { period: q.period }),
        ...(q.placementId && { placementId: q.placementId }),
        ...(q.cursor && { id: { gt: q.cursor } }),
      },
      orderBy: { id: 'asc' },
      take: q.limit,
    });
    return {
      items: rows.map(view),
      nextCursor: rows.length === q.limit ? rows[rows.length - 1].id : null,
    };
  }

  /**
   * Maker-checker. A credit note moves money from the centre back to the
   * contractor, so nobody with a stake on either side decides it, nor the
   * person who issued it, nor the person whose blocked request it answers.
   * Checked live, inside the transaction: a token is up to 15 minutes old.
   */
  private async assertMayDecide(
    tx: Prisma.TransactionClient,
    actor: AuthUser,
    note: CreditNote,
    parties: {
      orgId: string | null;
      centreId: string | null;
      blockedRequesterId: string | null;
    },
  ): Promise<void> {
    if (note.issuedById === actor.userId)
      throw new ForbiddenException(
        'you cannot decide a credit note you issued',
      );
    if (parties.blockedRequesterId === actor.userId)
      throw new ForbiddenException(
        'you filed the correction request this credit note answers',
      );
    if (parties.orgId) {
      const member = await tx.contractorMembership.findFirst({
        where: { userId: actor.userId, orgId: parties.orgId },
        select: { userId: true },
      });
      if (member)
        throw new ForbiddenException(
          'a member of the contractor being credited cannot decide this credit note',
        );
    }
    if (parties.centreId) {
      const member = await tx.centreMembership.findFirst({
        where: { userId: actor.userId, centreId: parties.centreId },
        select: { userId: true },
      });
      if (member)
        throw new ForbiddenException(
          'a member of the centre being clawed back cannot decide this credit note',
        );
    }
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
