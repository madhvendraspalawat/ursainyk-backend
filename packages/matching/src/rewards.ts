import { CURRENT_FACT, withGlobalScope, type Db } from '@ursainyk/db';
import { isBillable } from '@ursainyk/engine-billing';
import { computeReward } from '@ursainyk/engine-matching';
import { mayLearnFrom } from './generate';
import type { WithdrawReason } from './lifecycle';

/**
 * Withdrawals whose cause lay outside the suggestion: they say nothing about
 * whether the pair was a good one, so the showing is left out of learning.
 *
 * REQUIREMENT_FILLED is deliberately NOT here. A suggestion still undecided
 * when the seat was filled is one the centre passed over for someone else:
 * that is a verdict on it, and it counts as zero. Leaving it out would make
 * a ranker whose picks sit ignored until the seat fills look better than
 * one whose picks are turned down promptly.
 */
export const OUTSIDE_CAUSES: readonly WithdrawReason[] = [
  'REQUIREMENT_CLOSED',
  'REQUIREMENT_MOVED',
  'CANDIDATE_PLACED',
  'CANDIDATE_INELIGIBLE',
  'MATCHING_STOPPED',
];

const PAGE = 200;
/** A page of labels is one transaction: more than Prisma's 5 s default. */
const TX_TIMEOUT_MS = 60_000;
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
          shownAt: true,
          reasonCode: true,
          reward: true,
          suggestion: {
            select: {
              requirementId: true,
              candidateId: true,
              candidate: { select: { matchingDataErasedAt: true } },
            },
          },
        },
      });
      for (const e of exposures) {
        // Erased: no label is kept or made for this person's showings.
        if (!mayLearnFrom(e.suggestion.candidate)) {
          if (e.reward) await tx.matchReward.delete({ where: { exposureId: e.id } });
          continue;
        }
        // An accepted showing may have a join behind it. So may one that
        // lapsed or was withdrawn, if the centre then placed that very
        // person for that very job: the suggestion was taken up after all,
        // only not through the button.
        const placement =
          e.outcome === 'ACCEPTED' || e.outcome === 'EXPIRED' || e.outcome === 'WITHDRAWN'
            ? await tx.placement.findUnique({
                where: {
                  candidateId_requirementId: {
                    candidateId: e.suggestion.candidateId,
                    requirementId: e.suggestion.requirementId,
                  },
                },
                select: {
                  joinedAt: true,
                  createdAt: true,
                  verifications: {
                    where: CURRENT_FACT,
                    select: { period: true, outcome: true },
                  },
                },
              })
            : null;
        const takenUpLater =
          e.outcome !== 'ACCEPTED' && !!placement && placement.createdAt >= e.shownAt;
        const label = computeReward(
          {
            outcome: takenUpLater ? 'ACCEPTED' : e.outcome,
            withdrawnForOutsideCause:
              e.reasonCode !== null &&
              (OUTSIDE_CAUSES as readonly string[]).includes(e.reasonCode),
            decidedAt: takenUpLater ? placement.createdAt : e.outcomeAt,
            joinedAt:
              e.outcome === 'ACCEPTED' || takenUpLater ? (placement?.joinedAt ?? null) : null,
            facts: (e.outcome === 'ACCEPTED' || takenUpLater ? placement : null)?.verifications.map((v) => ({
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
    }, { timeout: TX_TIMEOUT_MS, maxWait: TX_TIMEOUT_MS });
    if (page.length < PAGE) return run;
    cursor = page[page.length - 1].id;
  }
}
