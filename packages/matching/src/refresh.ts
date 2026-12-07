import { withGlobalScope, type Db } from '@ursainyk/db';
import { generateForRequirement, type GenerateOutcome } from './generate';
import { expireDueSuggestions, withdrawForPlacedCandidate } from './lifecycle';
import { MATCHER_ACTOR } from './policy';

/**
 * The events that can change who should be suggested for a requirement
 * (ADR-0021). The relay sends these to the matcher; the matcher only notes
 * which requirements to look at again.
 */
export const MATCHING_EVENTS = [
  'requirement.created',
  'requirement.updated',
  'requirement.closed',
  'requirement.reopened',
  'candidate.approved',
  'placement.joined',
  'verification.completed',
  'verification.corrected',
] as const;

export function isMatchingEvent(eventType: string): boolean {
  return (MATCHING_EVENTS as readonly string[]).includes(eventType);
}

const idOf = (payload: unknown, key: string): string | null => {
  const value = (payload as Record<string, unknown> | null)?.[key];
  return typeof value === 'string' ? value : null;
};

/**
 * Note the requirements an event may have changed the suggestions for.
 * Idempotent: an event delivered twice leaves the same notes.
 *
 * @returns how many requirements were noted
 */
export async function noteRequirementsForEvent(
  db: Db,
  eventType: string,
  payload: unknown,
  now: Date,
): Promise<number> {
  const found = await withGlobalScope(
    db,
    async (
      tx,
    ): Promise<{
      ids: string[];
      joined: { candidateId: string; requirementId: string } | null;
    }> => {
      if (eventType.startsWith('requirement.')) {
        const id = idOf(payload, 'requirementId');
        return { ids: id ? [id] : [], joined: null };
      }
      if (eventType === 'candidate.approved') {
        // A new candidate may suit any open requirement in their territory.
        const id = idOf(payload, 'candidateId');
        if (!id) return { ids: [], joined: null };
        const candidate = await tx.candidate.findUnique({
          where: { id },
          select: { territoryId: true },
        });
        if (!candidate?.territoryId) return { ids: [], joined: null };
        const open = await tx.requirement.findMany({
          where: { territoryId: candidate.territoryId, status: 'OPEN' },
          select: { id: true },
        });
        return { ids: open.map((r) => r.id), joined: null };
      }
      // placement.joined, verification.*: a seat was taken or freed.
      const id = idOf(payload, 'placementId');
      if (!id) return { ids: [], joined: null };
      const placement = await tx.placement.findUnique({
        where: { id },
        select: { requirementId: true, candidateId: true },
      });
      if (!placement) return { ids: [], joined: null };
      return {
        ids: [placement.requirementId],
        joined: eventType === 'placement.joined' ? placement : null,
      };
    },
  );
  const requirementIds = [...found.ids];
  // The person is no longer available to anyone else.
  if (found.joined)
    requirementIds.push(
      ...(await withdrawForPlacedCandidate(
        db,
        found.joined.candidateId,
        found.joined.requirementId,
        now,
      )),
    );
  return noteRequirements(db, requirementIds, eventType, now);
}

async function noteRequirements(
  db: Db,
  requirementIds: string[],
  reason: string,
  now: Date,
): Promise<number> {
  const ids = [...new Set(requirementIds)];
  if (ids.length === 0) return 0;
  const existing = await db.matchRefreshRequest.findMany({
    where: { requirementId: { in: ids } },
    select: { requirementId: true },
  });
  // A note that is already there is RENEWED: its time moves forward. A round
  // that is looking at the requirement right now clears only the note it
  // read, so news that arrives meanwhile is not lost with it.
  for (const requirementId of ids)
    await db.matchRefreshRequest.upsert({
      where: { requirementId },
      create: { requirementId, reason, requestedAt: now },
      update: { reason, requestedAt: now },
    });
  return ids.length - existing.length;
}

/**
 * Note every open requirement in a territory where the matcher runs. The
 * nightly sweep: it catches anything an event missed, such as a candidate
 * becoming free, or a rest period ending.
 */
export async function noteAllOpenRequirements(db: Db, now: Date): Promise<number> {
  const ids = await withGlobalScope(db, async (tx) => {
    const running = await tx.matchPolicyState.findMany({
      where: { mode: { not: 'OFF' }, killSwitch: false },
      select: { territoryId: true },
    });
    const open = await tx.requirement.findMany({
      where: { status: 'OPEN', territoryId: { in: running.map((p) => p.territoryId) } },
      select: { id: true },
    });
    return open.map((r) => r.id);
  });
  return noteRequirements(db, ids, 'sweep', now);
}

/**
 * A generation that ended in an error, recorded against the requirement's
 * territory. The monitor reads these: a territory on a learned ranker where
 * the matcher keeps failing is taken back to rules.
 */
async function recordFailure(db: Db, requirementId: string, now: Date): Promise<void> {
  const requirement = await withGlobalScope(db, (tx) =>
    tx.requirement.findUnique({ where: { id: requirementId }, select: { territoryId: true } }),
  );
  if (!requirement?.territoryId) return;
  await db.matchPolicyEvent.create({
    data: {
      territoryId: requirement.territoryId,
      at: now,
      kind: 'GENERATION_FAILED',
      actorType: 'service',
      actorId: MATCHER_ACTOR,
    },
  });
}

/** Tries before a note that keeps failing is dropped. */
export const MAX_NOTE_ATTEMPTS = 5;

export interface RoundResult {
  expired: number;
  looked: number;
  generated: number;
  failed: number;
}

/**
 * One round of the matcher: lapse what is due, then look at up to `limit`
 * noted requirements, oldest note first. Each requirement is its own
 * transaction, so one that fails does not stop the others; its note stays
 * and is tried again next round. A note is removed only if it has not been
 * renewed while the requirement was being looked at.
 *
 * `limit` is also the ramp: a territory switched on with hundreds of open
 * requirements is worked through a few at a time.
 */
export async function runMatchingRound(
  db: Db,
  opts: {
    now: Date;
    limit: number;
    onError?: (requirementId: string, error: unknown) => void;
    /** The generator. Tests pass one that fails. */
    generate?: typeof generateForRequirement;
  },
): Promise<RoundResult> {
  const { now } = opts;
  const result: RoundResult = { expired: 0, looked: 0, generated: 0, failed: 0 };
  result.expired = await expireDueSuggestions(db, now);

  const notes = await db.matchRefreshRequest.findMany({
    orderBy: { requestedAt: 'asc' },
    take: opts.limit,
  });
  for (const note of notes) {
    let outcome: GenerateOutcome;
    try {
      outcome = await (opts.generate ?? generateForRequirement)(db, note.requirementId, {
        now,
        trigger: note.reason,
      });
    } catch (error) {
      result.failed++;
      opts.onError?.(note.requirementId, error);
      await recordFailure(db, note.requirementId, now);
      // A note that keeps failing must not hold up the others: it goes to
      // the back of the line, and after a few tries it is dropped. The
      // nightly sweep will note the requirement again.
      if (note.attempts + 1 >= MAX_NOTE_ATTEMPTS)
        await db.matchRefreshRequest.deleteMany({
          where: { requirementId: note.requirementId, requestedAt: note.requestedAt },
        });
      else
        await db.matchRefreshRequest.updateMany({
          where: { requirementId: note.requirementId, requestedAt: note.requestedAt },
          data: { attempts: { increment: 1 }, requestedAt: now },
        });
      continue;
    }
    result.looked++;
    if (outcome.status === 'generated') result.generated++;
    // Only the note that was read: one renewed meanwhile stays.
    await db.matchRefreshRequest.deleteMany({
      where: { requirementId: note.requirementId, requestedAt: note.requestedAt },
    });
  }
  return result;
}
