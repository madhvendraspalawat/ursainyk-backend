import { withGlobalScope, type Db } from '@ursainyk/db';
import { generateForRequirement, type GenerateOutcome } from './generate';
import { expireDueSuggestions } from './lifecycle';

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
  const requirementIds = await withGlobalScope(db, async (tx) => {
    if (eventType.startsWith('requirement.')) {
      const id = idOf(payload, 'requirementId');
      return id ? [id] : [];
    }
    if (eventType === 'candidate.approved') {
      // A new candidate may suit any open requirement in their territory.
      const id = idOf(payload, 'candidateId');
      if (!id) return [];
      const candidate = await tx.candidate.findUnique({
        where: { id },
        select: { territoryId: true },
      });
      if (!candidate?.territoryId) return [];
      const open = await tx.requirement.findMany({
        where: { territoryId: candidate.territoryId, status: 'OPEN' },
        select: { id: true },
      });
      return open.map((r) => r.id);
    }
    // placement.joined, verification.*: a seat was taken or freed.
    const id = idOf(payload, 'placementId');
    if (!id) return [];
    const placement = await tx.placement.findUnique({
      where: { id },
      select: { requirementId: true },
    });
    return placement ? [placement.requirementId] : [];
  });
  return noteRequirements(db, requirementIds, eventType, now);
}

async function noteRequirements(
  db: Db,
  requirementIds: string[],
  reason: string,
  now: Date,
): Promise<number> {
  if (requirementIds.length === 0) return 0;
  // An existing note stands: the requirement is already due a look.
  const { count } = await db.matchRefreshRequest.createMany({
    data: requirementIds.map((requirementId) => ({ requirementId, reason, requestedAt: now })),
    skipDuplicates: true,
  });
  return count;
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
  opts: { now: Date; limit: number; onError?: (requirementId: string, error: unknown) => void },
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
      outcome = await generateForRequirement(db, note.requirementId, {
        now,
        trigger: note.reason,
      });
    } catch (error) {
      result.failed++;
      opts.onError?.(note.requirementId, error);
      continue;
    }
    result.looked++;
    if (outcome.status === 'generated') result.generated++;
    await db.matchRefreshRequest.deleteMany({
      where: { requirementId: note.requirementId, requestedAt: note.requestedAt },
    });
  }
  return result;
}
