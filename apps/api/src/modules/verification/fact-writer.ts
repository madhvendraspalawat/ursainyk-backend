import { Injectable } from '@nestjs/common';
import type {
  Prisma,
  Verification,
  VerificationCorrection,
} from '@ursainyk/db';
import { currentPeriod, isBillable } from '@ursainyk/engine-billing';
import { AuditService } from '../audit/audit.service';
import { DecisionService } from '../audit/decision.service';
import { personMonthBilled } from '../billing/person-month-billed';
import { OutboxService } from '../notifications/outbox.service';

/**
 * The one place a superseding verification fact is written (ADR-0015), for
 * a centre's immediate correction, an approved upward request, and a credit
 * note alike.
 *
 * `correction` must already be APPLIED or APPROVED; the database guard
 * checks that it matches the fact. Writes the fact, its outbox event, then
 * the audit and decision rows. The audit chain lock is held from there to
 * commit, so call this after every other write the transaction has to make.
 */
@Injectable()
export class FactWriter {
  constructor(
    private readonly audit: AuditService,
    private readonly decisions: DecisionService,
    private readonly outbox: OutboxService,
  ) {}

  async supersede(
    tx: Prisma.TransactionClient,
    args: {
      correction: VerificationCorrection;
      previous: Verification;
      /** From DecisionService.pseudonymFor('placement', …), fetched before the transaction. */
      subjectKey: string;
      now: Date;
      /** Role under which the corrected outcome was attested, for the decision record. */
      actorRole: 'ESM_CENTRE' | 'FINANCE';
    },
  ): Promise<Verification> {
    const { correction, previous, subjectKey, now, actorRole } = args;
    const fact = await tx.verification.create({
      data: {
        placementId: correction.placementId,
        period: correction.period,
        outcome: correction.toOutcome,
        // Whoever filed the correction attested the outcome; an approver
        // only allowed it to take effect.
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
    const viaCreditNote = correction.creditNoteId !== null;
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
          reasonCode: correction.reasonCode, // code only: free text may hold PII
          ...(viaCreditNote && { creditNoteId: correction.creditNoteId }),
        },
      },
      tx,
    );
    await this.decisions.recordDecision(
      {
        decisionType: 'VERIFICATION_OUTCOME',
        subjectType: 'placement',
        subjectId: fact.placementId,
        actorRole,
        actorId: correction.requestedById,
        output: {
          period: fact.period,
          outcome: fact.outcome,
          revision: fact.revision,
          corrects: { revision: previous.revision, outcome: previous.outcome },
          direction: correction.direction,
          ...(viaCreditNote && { viaCreditNote: true }),
        },
        label: fact.outcome.toLowerCase(),
        consentBasis: 'consent:v1',
      },
      { tx, subjectKey },
    );
    return fact;
  }
}
