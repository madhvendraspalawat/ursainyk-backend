import { Injectable } from '@nestjs/common';
import { Prisma, withGlobalScope, type DecisionType } from '@ursainyk/db';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from './audit.service';

export interface DecisionInput {
  decisionType: DecisionType;
  /** e.g. 'candidate', 'placement'. */
  subjectType: string;
  /** Raw internal id — pseudonymized before storage, never persisted on the event. */
  subjectId: string;
  actorRole?: string;
  actorId?: string;
  /** Verbose features (location, language, salary band…). PII-tokenized by the caller. */
  context?: Prisma.InputJsonValue;
  input?: Prisma.InputJsonValue;
  output?: Prisma.InputJsonValue;
  label?: string;
  rationale?: string;
  /** Consent basis under which this row may be used for training. */
  consentBasis: string;
}

/**
 * AI-training decision capture (ADR-0012). Payloads are erasable and
 * pseudonymized; the tamper-evident fact that the decision happened is a
 * chained AuditLog row referencing only the pseudonym.
 */
@Injectable()
export class DecisionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /**
   * The opaque key standing in for a subject in decision rows. Idempotent.
   * Callers that record a decision inside their own transaction fetch this
   * BEFORE opening it: a concurrent first-time upsert can hit a unique
   * conflict, which inside a transaction would abort the whole thing.
   */
  async pseudonymFor(subjectType: string, subjectId: string): Promise<string> {
    const where = { subjectType_subjectId: { subjectType, subjectId } };
    const existing = await this.prisma.db.subjectPseudonym.findUnique({
      where,
    });
    if (existing) return existing.key;
    // Two requests about a subject seen for the first time can both get
    // here. ON CONFLICT DO NOTHING lets the second one lose quietly and read
    // the winner's row; an upsert would fail it with a unique violation.
    await this.prisma.db.subjectPseudonym.createMany({
      data: [{ subjectType, subjectId }],
      skipDuplicates: true,
    });
    const pseudonym = await this.prisma.db.subjectPseudonym.findUniqueOrThrow({
      where,
    });
    return pseudonym.key;
  }

  /**
   * @param opts.tx         transaction client of the surrounding state change,
   *                        so the decision commits or rolls back with it. The
   *                        audit row inside takes the chain lock until commit:
   *                        call this at the end of the transaction.
   * @param opts.subjectKey pseudonym from `pseudonymFor`, required with `tx`.
   */
  async recordDecision(
    d: DecisionInput,
    opts: { tx?: Prisma.TransactionClient; subjectKey?: string } = {},
  ): Promise<string> {
    const { subjectId, ...rest } = d;
    if (opts.tx && !opts.subjectKey)
      throw new Error('recordDecision: subjectKey is required with tx');
    const subjectKey =
      opts.subjectKey ?? (await this.pseudonymFor(d.subjectType, subjectId));
    const auditLogId = await this.audit.record(
      {
        actorType: d.actorId ? 'user' : 'service',
        actorId: d.actorId,
        action: `decision.${d.decisionType.toLowerCase()}`,
        entity: d.subjectType,
        entityId: subjectKey, // pseudonym, never the raw id — the chain is PII-free
        data: { decisionType: d.decisionType },
      },
      opts.tx,
    );
    const client = opts.tx ?? this.prisma.db;
    const event = await client.decisionEvent.create({
      data: { ...rest, subjectKey, auditLogId },
    });
    return event.id;
  }

  /**
   * DPDP erasure: null the payloads, tombstone the events, delete the
   * pseudonym mapping. The audit chain is untouched — it never held PII.
   */
  async eraseSubject(
    subjectType: string,
    subjectId: string,
    requestedBy: string,
  ): Promise<number> {
    // What the matcher holds about the person (ADR-0021). This runs before
    // the pseudonym lookup: it must happen even for someone the decision
    // log has never seen.
    if (subjectType === 'candidate')
      await withGlobalScope(this.prisma.db, async (tx) => {
        // From now on the matcher logs nothing derived from them and learns
        // nothing from them. They can still be suggested for jobs.
        await tx.candidate.updateMany({
          where: { id: subjectId, matchingDataErasedAt: null },
          data: { matchingDataErasedAt: new Date() },
        });
        // Free text about them, and the reasons shown with their
        // suggestions (derived from their profile).
        await tx.matchSuggestion.updateMany({
          where: { candidateId: subjectId },
          data: { dismissNote: null, explanation: Prisma.DbNull },
        });
        // Their labels: how long they stayed in each job they were shown for.
        await tx.matchReward.deleteMany({
          where: { exposure: { suggestion: { candidateId: subjectId } } },
        });
      });

    const pseudonym = await this.prisma.db.subjectPseudonym.findUnique({
      where: { subjectType_subjectId: { subjectType, subjectId } },
    });
    if (!pseudonym) return 0;

    const { count } = await this.prisma.db.decisionEvent.updateMany({
      where: { subjectType, subjectKey: pseudonym.key, erasedAt: null },
      data: {
        context: Prisma.DbNull,
        input: Prisma.DbNull,
        output: Prisma.DbNull,
        rationale: null,
        erasedAt: new Date(),
      },
    });
    // What the matcher logged about the person (ADR-0021): the features and
    // scores go. The rows stay, keyed by a pseudonym that after the delete
    // below leads to nobody.
    if (subjectType === 'candidate')
      await withGlobalScope(this.prisma.db, (tx) =>
        tx.matchSlateItem.updateMany({
          where: { subjectKey: pseudonym.key, erasedAt: null },
          data: {
            features: Prisma.DbNull,
            ruleScore: null,
            policyScore: null,
            erasedAt: new Date(),
          },
        }),
      );
    await this.prisma.db.subjectPseudonym.delete({
      where: { subjectType_subjectId: { subjectType, subjectId } },
    });
    await this.audit.record({
      actorType: 'user',
      actorId: requestedBy,
      action: 'decision.erase',
      entity: subjectType,
      entityId: pseudonym.key,
      data: { erasedEvents: count },
    });
    return count;
  }
}
