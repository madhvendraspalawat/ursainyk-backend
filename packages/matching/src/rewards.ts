import { CURRENT_FACT, withGlobalScope, type Db } from '@ursainyk/db';
import { isBillable } from '@ursainyk/engine-billing';
import { computeReward } from '@ursainyk/engine-matching';
import type { WithdrawReason } from './lifecycle';

/**
 * Withdrawals whose cause lay outside the suggestion: they say nothing about
 * whether the pair was a good one, so the showing is left out of learning.
 * Today that is every reason the matcher has for taking a suggestion back.
 * A reason that DOES reflect on the pair would be added to WITHDRAW_REASONS
 * and left out of this list.
 */
export const OUTSIDE_CAUSES: readonly WithdrawReason[] = [
  'REQUIREMENT_CLOSED',
  'REQUIREMENT_FILLED',
  'REQUIREMENT_MOVED',
  'CANDIDATE_PLACED',
  'CANDIDATE_INELIGIBLE',
  'MATCHING_STOPPED',
];

const PAGE = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * How far back showings are recomputed. A label settles about five months
 * after a join that can itself come two months after the showing; anything
 * older than this is settled and is not read again.
 */
export const RECOMPUTE_WINDOW_DAYS = 400;

export interface RewardRun {
  looked: number;
  created: number;
  changed: number;
}

/**
 * Bring every recent showing's label up to date (ADR-0021). Idempotent: a
 * label is rewritten only when it differs, and its version then goes up, so
 * a late correction or credit note shows as a changed label rather than
 * silently replacing what a model was trained on.
 */
export async function computeRewards(db: Db, now: Date): Promise<RewardRun> {
  const run: RewardRun = { looked: 0, created: 0, changed: 0 };
  const since = new Date(now.getTime() - RECOMPUTE_WINDOW_DAYS * DAY_MS);
  let cursor: string | undefined;

  for (;;) {
    const page = await withGlobalScope(db, async (tx) => {
      const exposures = await tx.matchExposure.findMany({
        where: { shownAt: { gte: since }, ...(cursor && { id: { gt: cursor } }) },
        orderBy: { id: 'asc' },
        take: PAGE,
        select: {
          id: true,
          territoryId: true,
          outcome: true,
          outcomeAt: true,
          reasonCode: true,
          reward: true,
          suggestion: { select: { requirementId: true, candidateId: true } },
        },
      });
      for (const e of exposures) {
        // Only an accepted showing can have a join behind it.
        const placement =
          e.outcome === 'ACCEPTED'
            ? await tx.placement.findUnique({
                where: {
                  candidateId_requirementId: {
                    candidateId: e.suggestion.candidateId,
                    requirementId: e.suggestion.requirementId,
                  },
                },
                select: {
                  joinedAt: true,
                  verifications: {
                    where: CURRENT_FACT,
                    select: { period: true, outcome: true },
                  },
                },
              })
            : null;
        const label = computeReward(
          {
            outcome: e.outcome,
            withdrawnForOutsideCause:
              e.reasonCode !== null &&
              (OUTSIDE_CAUSES as readonly string[]).includes(e.reasonCode),
            decidedAt: e.outcomeAt,
            joinedAt: placement?.joinedAt ?? null,
            facts: placement?.verifications.map((v) => ({
              period: v.period,
              billable: isBillable(v.outcome),
            })),
          },
          now,
        );
        const next = {
          reward: label.reward,
          m1: label.months[0] ?? null,
          m2: label.months[1] ?? null,
          m3: label.months[2] ?? null,
          joined: label.joined,
          status: label.status,
          censored: label.censored,
        };
        run.looked++;
        if (!e.reward) {
          await tx.matchReward.create({
            data: { exposureId: e.id, territoryId: e.territoryId, ...next, computedAt: now },
          });
          run.created++;
          continue;
        }
        const same = (Object.keys(next) as (keyof typeof next)[]).every(
          (k) => e.reward![k] === next[k],
        );
        if (same) continue;
        await tx.matchReward.update({
          where: { exposureId: e.id },
          data: { ...next, labelVersion: { increment: 1 }, computedAt: now },
        });
        run.changed++;
      }
      return exposures;
    });
    if (page.length < PAGE) return run;
    cursor = page[page.length - 1].id;
  }
}
