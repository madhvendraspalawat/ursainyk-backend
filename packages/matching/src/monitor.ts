import { withGlobalScope, type Db, type MatchArm, type Prisma } from '@ursainyk/db';
import { periodOf, previousPeriod, nextPeriodStart } from '@ursainyk/engine-billing';
import { rollbackDecision, ROLLBACK_V1, type ArmStats } from '@ursainyk/engine-learning';
import { claimRun, MATURITY_DAYS } from './learning';
import { loadServingModel, ModelUnusableError, syncModelStatus } from './models';
import { changePolicyAsMatcher, lockTerritoryRow } from './policy';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Generation failures are counted over this many days ... */
export const ERROR_WINDOW_DAYS = 7;
/** ... and matter from this many, when they are more than this share of all attempts that either failed or produced a slate. */
export const MIN_FAILURES = 10;
export const MAX_FAILURE_SHARE = 0.05;

export interface MonitorOutcome {
  /** Territories on a learned ranker that were looked at. */
  looked: number;
  rolledBack: { territoryId: string; reasons: string[] }[];
}

const emptyArm = (): ArmStats => ({
  decided: 0,
  accepted: 0,
  lapsed: 0,
  matured: 0,
  rewardSum: 0,
  rewardSumSq: 0,
});

/**
 * A territory's learned arm against its own rules holdout: decisions on
 * showings made in [from, to), and settled rewards on showings made the
 * same length of time ago, once they have matured.
 */
async function armStats(db: Db, territoryId: string, from: Date, to: Date) {
  const stats: Record<'LEARNED' | 'RULES_HOLDOUT', ArmStats> = {
    LEARNED: emptyArm(),
    RULES_HOLDOUT: emptyArm(),
  };
  const arms: MatchArm[] = ['LEARNED', 'RULES_HOLDOUT'];
  const select = {
    outcome: true,
    slateItem: { select: { slate: { select: { arm: true } } } },
    reward: { select: { reward: true, status: true, censored: true } },
  } as const;
  const lag = MATURITY_DAYS * DAY_MS;
  const { recent, matured } = await withGlobalScope(db, async (tx) => ({
    recent: await tx.matchExposure.findMany({
      where: { territoryId, shownAt: { gte: from, lt: to }, slateItem: { slate: { arm: { in: arms } } } },
      select,
    }),
    matured: await tx.matchExposure.findMany({
      where: {
        territoryId,
        shownAt: { gte: new Date(from.getTime() - lag), lt: new Date(to.getTime() - lag) },
        slateItem: { slate: { arm: { in: arms } } },
      },
      select,
    }),
  }));
  for (const e of recent) {
    const s = stats[e.slateItem.slate.arm as 'LEARNED' | 'RULES_HOLDOUT'];
    if (e.outcome === 'ACCEPTED' || e.outcome === 'DISMISSED') s.decided++;
    if (e.outcome === 'ACCEPTED') s.accepted++;
    if (e.outcome === 'EXPIRED') s.lapsed++;
  }
  for (const e of matured) {
    const r = e.reward;
    if (!r || r.status !== 'FINAL' || r.censored || r.reward === null) continue;
    const s = stats[e.slateItem.slate.arm as 'LEARNED' | 'RULES_HOLDOUT'];
    s.matured++;
    s.rewardSum += r.reward;
    s.rewardSumSq += r.reward * r.reward;
  }
  return stats;
}

/**
 * Watch the territories that serve a learned ranker (ADR-0021).
 *
 * Every run: a territory whose model can no longer be trusted (missing,
 * marked corrupt, failing its checksum) goes back to rules at once.
 *
 * Once per calendar month per territory: the learned arm is compared with
 * the territory's own holdout over the month just ended. One comparison per
 * month, on months that do not overlap, so that checking often cannot roll
 * a good ranker back by chance. At a territory's volumes this catches a
 * ranker that is clearly worse, not one that is a little worse; the kill
 * switch is the control to rely on.
 *
 * A rollback puts the territory on rules, counts it, and starts a
 * fortnight in which it is not promoted again.
 */
export async function runMonitor(db: Db, now: Date): Promise<MonitorOutcome> {
  const out: MonitorOutcome = { looked: 0, rolledBack: [] };
  const learned = await db.matchPolicyState.findMany({
    where: { mode: 'LEARNED' },
    select: { territoryId: true },
  });
  const month = previousPeriod(periodOf(now));
  const to = nextPeriodStart(month);
  const from = nextPeriodStart(previousPeriod(month));

  for (const { territoryId } of learned) {
    out.looked++;
    let reasons: string[] = [];

    const state = await db.matchPolicyState.findUnique({ where: { territoryId } });
    if (!state || state.mode !== 'LEARNED') continue;
    try {
      if (!state.activeModelId) throw new ModelUnusableError('no model');
      await loadServingModel(db, state.activeModelId);
    } catch (e) {
      if (!(e instanceof ModelUnusableError)) throw e;
      reasons = ['MODEL_UNUSABLE'];
    }

    // The matcher keeps failing here: too many generations in the last week
    // ended in an error. Whatever the cause, the simpler ranker is safer.
    if (reasons.length === 0) {
      const since = new Date(now.getTime() - ERROR_WINDOW_DAYS * DAY_MS);
      const [failures, slates] = await Promise.all([
        db.matchPolicyEvent.count({
          where: { territoryId, kind: 'GENERATION_FAILED', at: { gte: since } },
        }),
        withGlobalScope(db, (tx) =>
          tx.matchSlate.count({ where: { territoryId, generatedAt: { gte: since } } }),
        ),
      ]);
      if (
        failures >= MIN_FAILURES &&
        failures / (failures + slates) > MAX_FAILURE_SHARE
      )
        reasons = ['GENERATION_ERRORS'];
    }

    // The month's comparison, once. The run is marked finished only AFTER
    // any rollback it calls for has been made: a crash in between leaves it
    // unfinished, and it is done again rather than lost.
    const runKind = `monitor:${territoryId}`;
    let compared: Prisma.InputJsonObject | null = null;
    if (reasons.length === 0 && (await claimRun(db, runKind, month, now))) {
      const stats = await armStats(db, territoryId, from, to);
      const verdict = rollbackDecision(stats.LEARNED, stats.RULES_HOLDOUT, ROLLBACK_V1);
      compared = { ...stats, ...verdict } as unknown as Prisma.InputJsonObject;
      reasons = verdict.reasons;
    }
    const finishRun = async () => {
      if (compared)
        await db.matchRun.update({
          where: { kind_period: { kind: runKind, period: month } },
          data: { finishedAt: now, result: compared },
        });
    };
    if (reasons.length === 0) {
      await finishRun();
      continue;
    }

    const rolledBack = await db.$transaction(async (tx) => {
      await lockTerritoryRow(tx, territoryId);
      const current = await tx.matchPolicyState.findUnique({ where: { territoryId } });
      // Someone took it back by hand in the meantime.
      if (!current || current.mode !== 'LEARNED') return false;
      // A model that failed its check is marked, so that nothing serves it
      // again and a request to promote it is refused.
      if (reasons.includes('MODEL_UNUSABLE') && current.activeModelId)
        await tx.matchModel.updateMany({
          where: { id: current.activeModelId, status: { not: 'CORRUPT' } },
          data: { status: 'CORRUPT' },
        });
      await changePolicyAsMatcher(tx, current, {
        data: {
          mode: 'RULES',
          rollbackCount: current.rollbackCount + 1,
          lastRollbackAt: now,
        },
        kind: 'ROLLED_BACK',
        detail: { reasons, modelId: current.activeModelId },
      });
      await syncModelStatus(tx, current.activeModelId);
      return true;
    });
    await finishRun();
    if (rolledBack) out.rolledBack.push({ territoryId, reasons });
  }
  return out;
}
