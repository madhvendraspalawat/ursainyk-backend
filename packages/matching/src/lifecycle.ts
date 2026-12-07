import { withGlobalScope, type Db, type Prisma } from '@ursainyk/db';

/**
 * Why the matcher took a suggestion back. The first group lies outside the
 * suggestion: it says nothing about whether the pair was a good one, so
 * those exposures are left out of learning (ADR-0021).
 */
export const WITHDRAW_REASONS = [
  'REQUIREMENT_CLOSED',
  'REQUIREMENT_FILLED',
  'REQUIREMENT_MOVED',
  'CANDIDATE_PLACED',
  'CANDIDATE_INELIGIBLE',
  'MATCHING_STOPPED',
] as const;
export type WithdrawReason = (typeof WITHDRAW_REASONS)[number];

/**
 * Close the matcher's open suggestions that match `where`, and record the
 * outcome on the exposure each stands for. Suggestions a person made are
 * never touched: they are theirs to decide.
 *
 * @returns how many were closed
 */
export async function closeOpenAutoSuggestions(
  tx: Prisma.TransactionClient,
  where: Prisma.MatchSuggestionWhereInput,
  status: 'EXPIRED' | 'WITHDRAWN',
  reason: WithdrawReason | null,
  now: Date,
): Promise<number> {
  const open = await tx.matchSuggestion.findMany({
    where: { ...where, status: 'SUGGESTED', source: 'AUTO' },
    select: { id: true, currentExposureId: true },
  });
  let closed = 0;
  for (const s of open) {
    // Conditional: a centre may have decided it in the meantime.
    const { count } = await tx.matchSuggestion.updateMany({
      where: { id: s.id, status: 'SUGGESTED' },
      data: {
        status,
        ...(status === 'WITHDRAWN' && { withdrawReasonCode: reason }),
      },
    });
    if (count === 0) continue;
    closed++;
    if (s.currentExposureId)
      await tx.matchExposure.updateMany({
        where: { id: s.currentExposureId, outcome: 'OPEN' },
        data: {
          outcome: status,
          outcomeAt: now,
          ...(status === 'WITHDRAWN' && { reasonCode: reason }),
        },
      });
  }
  return closed;
}

/** Suggestions nobody decided before their time ran out become EXPIRED. */
export async function expireDueSuggestions(db: Db, now: Date): Promise<number> {
  return withGlobalScope(
    db,
    (tx) => closeOpenAutoSuggestions(tx, { expiresAt: { lte: now } }, 'EXPIRED', null, now),
    { timeout: 20_000, maxWait: 20_000 },
  );
}

/**
 * Someone has joined a job: the matcher's other open suggestions for them
 * are taken back, with the reason. Left alone they would sit until they
 * lapsed and be read as "ignored by the centre", when in truth the person
 * was no longer available; and a centre could still accept one.
 *
 * @returns the requirements that lost a suggestion, to be looked at again
 */
export async function withdrawForPlacedCandidate(
  db: Db,
  candidateId: string,
  exceptRequirementId: string,
  now: Date,
): Promise<string[]> {
  return withGlobalScope(db, async (tx) => {
    const others = await tx.matchSuggestion.findMany({
      where: {
        candidateId,
        requirementId: { not: exceptRequirementId },
        status: 'SUGGESTED',
        source: 'AUTO',
      },
      select: { requirementId: true },
    });
    if (others.length === 0) return [];
    await closeOpenAutoSuggestions(
      tx,
      { candidateId, requirementId: { not: exceptRequirementId } },
      'WITHDRAWN',
      'CANDIDATE_PLACED',
      now,
    );
    return others.map((s) => s.requirementId);
  });
}

/** Ask for a requirement's suggestions to be looked at again. Idempotent. */
export async function requestRefresh(
  db: Db | Prisma.TransactionClient,
  requirementId: string,
  reason: string,
  now: Date,
): Promise<void> {
  await db.matchRefreshRequest.upsert({
    where: { requirementId },
    create: { requirementId, reason, requestedAt: now },
    update: { reason, requestedAt: now },
  });
}
