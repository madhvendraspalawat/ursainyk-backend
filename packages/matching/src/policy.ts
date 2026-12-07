import type { MatchPolicyState, Prisma } from '@ursainyk/db';

/** The matcher's own name in audit rows and policy events. */
export const MATCHER_ACTOR = 'worker:matcher';

const SETTINGS = [
  'mode',
  'killSwitch',
  'activeModelId',
  'explorationRate',
  'holdoutRate',
  'maxOpenPerCandidate',
  'suggestionTtlDays',
  'cooldownDays',
  'rollbackCount',
] as const;

const snapshot = (s: MatchPolicyState) =>
  Object.fromEntries(SETTINGS.map((k) => [k, s[k]])) as Prisma.InputJsonObject;

/**
 * A change to a territory's matcher state made by the matcher itself
 * (promotion, model update, rollback): the state, a MatchPolicyEvent with
 * the settings before and after, and the audit row last, in the caller's
 * transaction. The caller holds the territory row lock.
 *
 * The audit row is written at ADMIN visibility on purpose: Ops acts on
 * these, so Ops must be able to see them.
 */
export async function changePolicyAsMatcher(
  tx: Prisma.TransactionClient,
  state: MatchPolicyState,
  change: {
    data: Prisma.MatchPolicyStateUncheckedUpdateInput;
    /** Event kind, e.g. ROLLED_BACK. Its lower-case form is the audit action. */
    kind: string;
    /** Codes and ids only. */
    detail?: Prisma.InputJsonObject;
    note?: string;
  },
): Promise<MatchPolicyState> {
  const saved = await tx.matchPolicyState.update({
    where: { territoryId: state.territoryId },
    data: { ...change.data, version: state.version + 1 },
  });
  await tx.matchPolicyEvent.create({
    data: {
      territoryId: state.territoryId,
      kind: change.kind,
      actorType: 'service',
      actorId: MATCHER_ACTOR,
      before: snapshot(state),
      after: snapshot(saved),
      note: change.note ?? null,
    },
  });
  await tx.auditLog.create({
    data: {
      actorType: 'service',
      actorId: MATCHER_ACTOR,
      action: `matching.${change.kind.toLowerCase()}`,
      entity: 'MatchPolicy',
      entityId: state.territoryId,
      data: change.detail,
      visibility: 'ADMIN',
    },
  });
  return saved;
}

/** Lock a territory's row: changes to its matcher state run one at a time. */
export async function lockTerritoryRow(
  tx: Prisma.TransactionClient,
  territoryId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM "Territory" WHERE "id" = ${territoryId} FOR NO KEY UPDATE`;
}
