import { Injectable, NotFoundException } from '@nestjs/common';
import type { ScoreOverride, ScoringPresetPut } from '@ursainyk/contracts';
import { withGlobalScope, type Prisma } from '@ursainyk/db';
import { computeScore, type ScoringWeights } from '@ursainyk/engine-scoring';
import { AuditService } from '../audit/audit.service';
import { DecisionService } from '../audit/decision.service';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthUser } from '../identity/auth-user';

/**
 * Ops surface for the scoring engine: preset weights (config, audited) and
 * manual overrides (SCORING_OVERRIDE DecisionEvents — calibration training).
 * The engine itself is pure (@ursainyk/engine-scoring, pinned tests).
 */
@Injectable()
export class ScoringService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly decisions: DecisionService,
  ) {}

  async activePreset(tx: Prisma.TransactionClient = this.prisma.db) {
    const preset = await tx.scoringPreset.findFirst({
      where: { active: true },
    });
    if (!preset) throw new NotFoundException('no active scoring preset');
    return preset;
  }

  listPresets() {
    return this.prisma.db.scoringPreset.findMany({
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * New active preset; the old one stays for recomputability of old scores.
   *
   * Approved candidates with no score are scored with the new preset in the
   * same transaction. An approval always scores, so such rows can only be
   * left over from a preset that could not produce one.
   */
  async putPreset(actor: AuthUser, input: ScoringPresetPut) {
    const { created, rescored } = await withGlobalScope(
      this.prisma.db,
      async (tx) => {
        await tx.scoringPreset.updateMany({
          where: { active: true },
          data: { active: false },
        });
        const preset = await tx.scoringPreset.create({
          data: { ...input, active: true },
        });
        const unscored = await tx.candidate.findMany({
          where: { status: 'APPROVED', score: null },
          select: { id: true },
        });
        for (const { id } of unscored) await this.scoreCandidateInTx(tx, id);
        return { created: preset, rescored: unscored.length };
      },
    );
    await this.audit.record({
      actorType: 'user',
      actorId: actor.userId,
      action: 'scoring.preset_update',
      entity: 'ScoringPreset',
      entityId: created.id,
      data: { name: input.name, rescored },
    });
    return created;
  }

  /**
   * Compute and store a candidate's score with the active preset, inside the
   * caller's transaction: the approval and its score commit together or not
   * at all. The transaction must carry a scope that can see the candidate.
   */
  async scoreCandidateInTx(
    tx: Prisma.TransactionClient,
    candidateId: string,
  ): Promise<void> {
    const preset = await this.activePreset(tx);
    const c = await tx.candidate.findUniqueOrThrow({
      where: { id: candidateId },
    });
    const { score, breakdown } = computeScore(
      c,
      preset.weights as unknown as ScoringWeights,
    );
    await tx.candidate.update({
      where: { id: candidateId },
      data: { score, scoreBreakdown: { presetId: preset.id, ...breakdown } },
    });
  }

  /** Manual adjustment — calibration signal for the scoring model (ADR-0012). */
  async override(actor: AuthUser, candidateId: string, input: ScoreOverride) {
    const updated = await withGlobalScope(this.prisma.db, async (tx) => {
      const current = await tx.candidate.findUnique({
        where: { id: candidateId },
      });
      if (!current) throw new NotFoundException('candidate not found');
      const row = await tx.candidate.update({
        where: { id: candidateId },
        data: { score: input.score },
      });
      return { before: current.score, row };
    });
    await this.audit.record({
      actorType: 'user',
      actorId: actor.userId,
      action: 'scoring.override',
      entity: 'Candidate',
      entityId: candidateId,
      data: { score: input.score },
    });
    await this.decisions.recordDecision({
      decisionType: 'SCORING_OVERRIDE',
      subjectType: 'candidate',
      subjectId: candidateId,
      actorRole: 'OPS',
      actorId: actor.userId,
      input: { presetScore: updated.before },
      output: { overriddenScore: input.score },
      rationale: input.rationale,
      label: 'override',
      consentBasis: 'consent:v1',
    });
    return updated.row;
  }
}
