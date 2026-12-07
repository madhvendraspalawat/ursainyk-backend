import { randomBytes } from 'node:crypto';
import { withGlobalScope, type Db, type Prisma } from '@ursainyk/db';
import { periodOf } from '@ursainyk/engine-billing';
import {
  alphaFor,
  alphaForLook,
  artefactScorer,
  buildArtefact,
  evaluatePolicy,
  fitResidualLogit,
  GATE_V1,
  promotionGate,
  type Evaluation,
  type FitRow,
  type LinearArtefact,
  type LoggedItem,
  type LoggedSlate,
} from '@ursainyk/engine-learning';
import { FEATURE_KEYS, FEATURE_SCHEMA_VERSION } from '@ursainyk/engine-matching';
import { artefactHash, sha256, syncModelStatus } from './models';
import { changePolicyAsMatcher, lockTerritoryRow, MATCHER_ACTOR } from './policy';
import { computeRewards } from './rewards';

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

/**
 * A showing is judged only once it is this old, by when its label is FINAL
 * whatever happened: up to 30 days to be decided (the longest a suggestion
 * may stay open), up to 60 to join, the rest of three calendar months (at
 * most 92 days), and 60 more in which those months can still be corrected.
 * 30 + 60 + 92 + 60 = 242. Judging sooner would drop exactly the showings
 * that led to a late join, and read as settled months that can still change.
 */
export const MATURITY_DAYS = 245;
/**
 * The stretch of matured showings a model is judged on at the first look;
 * never fitted on. It grows by EVAL_WINDOW_STEP_DAYS with each look, up to
 * EVAL_WINDOW_MAX_DAYS: the level tested at falls with every look, so each
 * look must bring more evidence or a good model would get less likely to
 * pass the longer it waited.
 */
export const EVAL_WINDOW_DAYS = 90;
export const EVAL_WINDOW_STEP_DAYS = 30;
export const EVAL_WINDOW_MAX_DAYS = 365;
/** A claimed run with no result after this long is taken to have died. */
export const RUN_STALE_MS = 6 * 60 * 60 * 1000;
/** Below this many fitted rows there is nothing worth judging. */
export const MIN_TRAIN_ROWS = 200;
export const TRAINER_VERSION = 'linear-residual-v1';
/** Ridge penalty: the price of departing from the rules. */
export const TRAIN_L2 = 5;
/** After an automatic rollback a territory is left on rules this long. */
export const ROLLBACK_COOLDOWN_DAYS = 14;
/** After this many automatic rollbacks a person must approve again. */
export const ROLLBACKS_BEFORE_APPROVAL = 2;

export type LearningOutcome =
  | { status: 'already-run'; period: string }
  | { status: 'not-enough-data'; period: string; trainRows: number }
  | {
      status: 'evaluated';
      period: string;
      modelId: string;
      evaluationId: string;
      look: number;
      passed: boolean;
      reasons: string[];
      /** Territories asked to approve, promoted, or given the new model. */
      requested: number;
      promoted: number;
      updated: number;
    };

interface LoadedSlate extends LoggedSlate {
  generatedAt: Date;
  rowKeys: string[];
}

/**
 * Take a once-per-period job. True if this caller should run it: nobody has,
 * or whoever started it left no result for long enough to be presumed dead.
 * Without the second case a crash after the claim would lose the month.
 */
export async function claimRun(db: Db, kind: string, period: string, now: Date): Promise<boolean> {
  const { count } = await db.matchRun.createMany({
    data: [{ kind, period, startedAt: now }],
    skipDuplicates: true,
  });
  if (count === 1) return true;
  const stale = await db.matchRun.updateMany({
    where: {
      kind,
      period,
      finishedAt: null,
      startedAt: { lt: new Date(now.getTime() - RUN_STALE_MS) },
    },
    data: { startedAt: now },
  });
  return stale.count === 1;
}

/** Every slate older than `before`, as the learner and the judge see it. */
async function loadLog(db: Db, before: Date): Promise<LoadedSlate[]> {
  const slates = await withGlobalScope(db, (tx) =>
    tx.matchSlate.findMany({
      where: { generatedAt: { lt: before }, featureSchemaVersion: FEATURE_SCHEMA_VERSION },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        territoryId: true,
        generatedAt: true,
        k: true,
        items: {
          orderBy: { baseRank: 'asc' },
          select: {
            baseRank: true,
            propensity: true,
            shown: true,
            ruleScore: true,
            features: true,
            subjectKey: true,
            exposure: {
              select: {
                id: true,
                outcome: true,
                reward: {
                  select: { reward: true, status: true, censored: true, joined: true, labelVersion: true },
                },
              },
            },
          },
        },
      },
    }),
  );
  return slates.map((s) => {
    const rowKeys: string[] = [];
    const items: LoggedItem[] = [];
    for (const item of s.items) {
      // An erased item has no features: it cannot be scored, so it is not
      // part of what the learner or the judge sees.
      if (item.features === null || item.ruleScore === null) continue;
      const f = item.features as Record<string, number>;
      const label = item.exposure?.reward;
      // FINAL only: a provisional label can still change, and counts a
      // month nobody has verified yet as not worked.
      const observed =
        item.shown && !!label && label.status === 'FINAL' && !label.censored && label.reward !== null;
      if (observed) rowKeys.push(`${item.exposure!.id}:${label!.labelVersion}:${label!.reward}`);
      items.push({
        features: FEATURE_KEYS.map((k) => f[k] ?? 0),
        ruleScore: item.ruleScore,
        baseRank: item.baseRank,
        propensity: item.propensity,
        shown: item.shown,
        reward: observed ? label!.reward : null,
        accepted: item.exposure?.outcome === 'ACCEPTED',
        joined: label?.joined ?? false,
        subject: item.subjectKey,
      });
    }
    return {
      // Showings in one territory and week share centres, candidates and
      // requirements: they are resampled together.
      cluster: `${s.territoryId}:${Math.floor(s.generatedAt.getTime() / WEEK_MS)}`,
      territoryId: s.territoryId,
      k: s.k,
      items,
      generatedAt: s.generatedAt,
      rowKeys,
    };
  });
}

/**
 * The share of a learned correction each territory serves: by its settled,
 * counted outcomes (ADR-0021). The generator and the judge both use this.
 */
export async function servedShares(db: Db): Promise<Map<string, number>> {
  const counts = await withGlobalScope(db, (tx) =>
    tx.matchReward.groupBy({
      by: ['territoryId'],
      where: { status: 'FINAL', censored: false },
      _count: true,
    }),
  );
  return new Map(counts.map((c) => [c.territoryId, alphaFor(c._count)]));
}

/** The figures a verdict rests on, without the per-item detail. */
function summary(e: Evaluation): Prisma.InputJsonObject {
  return {
    slates: e.slates,
    observed: e.observed,
    joined: e.joined,
    target: { ...e.target },
    rules: { ...e.rules },
    uplift: e.uplift,
    upliftRel: e.upliftRel,
    // JSON has no infinity: an empty window has no bound.
    upliftSe: Number.isFinite(e.upliftSe) ? e.upliftSe : null,
    upliftLowerBound: Number.isFinite(e.upliftLowerBound) ? e.upliftLowerBound : null,
    drUplift: e.drUplift,
    disagreement: { ...e.disagreement },
    reach: { ...e.reach },
    perTerritory: e.perTerritory.map((t) => ({
      ...t,
      upliftSe: Number.isFinite(t.upliftSe) ? t.upliftSe : null,
    })),
  };
}

/**
 * The monthly learning cycle (ADR-0021). At most once per calendar month:
 *
 *   1. labels brought up to date;
 *   2. a model fitted on every matured showing OLDER than the evaluation
 *      window;
 *   3. that model judged against rules on the window, which it has never
 *      seen, at this look's level;
 *   4. the verdict recorded, pass or fail;
 *   5. on a pass: territories on rules are asked for approval, or promoted
 *      without asking if a person has approved there before; territories
 *      already on a learned ranker get the new model.
 *
 * Looks are counted across all models: the level tested at falls with every
 * evaluation ever made, so that trying again each month cannot promote a
 * useless ranker by persistence.
 */
export async function runLearningCycle(
  db: Db,
  opts: { now: Date; seed?: string },
): Promise<LearningOutcome> {
  const { now } = opts;
  const period = periodOf(now);
  if (!(await claimRun(db, 'learning', period, now)))
    return { status: 'already-run', period };
  const finish = async (outcome: LearningOutcome): Promise<LearningOutcome> => {
    await db.matchRun.update({
      where: { kind_period: { kind: 'learning', period } },
      data: { finishedAt: now, result: outcome as unknown as Prisma.InputJsonObject },
    });
    return outcome;
  };

  await computeRewards(db, now);

  const look = (await db.matchEvaluation.count()) + 1;
  const windowDays = Math.min(
    EVAL_WINDOW_MAX_DAYS,
    EVAL_WINDOW_DAYS + EVAL_WINDOW_STEP_DAYS * (look - 1),
  );
  const windowTo = new Date(now.getTime() - MATURITY_DAYS * DAY_MS);
  const windowFrom = new Date(windowTo.getTime() - windowDays * DAY_MS);
  const log = await loadLog(db, windowTo);
  const past = log.filter((s) => s.generatedAt < windowFrom);
  const window = log.filter((s) => s.generatedAt >= windowFrom);

  const rows: FitRow[] = [];
  for (const slate of past)
    for (const item of slate.items)
      if (item.shown && item.reward !== null)
        rows.push({ x: item.features, offset: item.ruleScore, y: item.reward / 3 });
  if (rows.length < MIN_TRAIN_ROWS)
    return finish({ status: 'not-enough-data', period, trainRows: rows.length });

  const fit = fitResidualLogit(rows, { l2: TRAIN_L2 });
  // A fit that did not settle is not a model: nothing is stored or judged.
  if (!fit.converged) return finish({ status: 'not-enough-data', period, trainRows: rows.length });
  const artefact: LinearArtefact = buildArtefact(fit, TRAIN_L2, rows.length);
  const model = await db.matchModel.create({
    data: {
      createdAt: now,
      kind: artefact.kind,
      trainerVersion: TRAINER_VERSION,
      featureSchemaVersion: FEATURE_SCHEMA_VERSION,
      dataCutoff: windowFrom,
      trainRows: rows.length,
      datasetHash: sha256(past.flatMap((s) => s.rowKeys).join('|')),
      artefact: artefact as unknown as Prisma.InputJsonObject,
      artefactSha256: artefactHash(artefact),
    },
  });

  const alpha = alphaForLook(look, GATE_V1.alphaTotal);
  // What is judged is what would be served: in each territory the rules
  // plus that territory's share of the correction, by its own settled
  // outcomes. A territory with few of them serves, and is judged on, a
  // ranker that barely differs from rules.
  const share = await servedShares(db);
  const evaluation = evaluatePolicy(
    window,
    (slate) => artefactScorer(artefact, share.get(slate.territoryId) ?? 0),
    {
      alpha,
      seed: opts.seed ?? randomBytes(16).toString('hex'),
      l2: TRAIN_L2,
    },
  );
  const verdict = promotionGate(evaluation, GATE_V1);
  const recorded = await db.matchEvaluation.create({
    data: {
      at: now,
      modelId: model.id,
      look,
      windowFrom,
      windowTo,
      alpha,
      gateVersion: verdict.gateVersion,
      passed: verdict.passed,
      reasons: verdict.reasons,
      result: summary(evaluation),
    },
  });

  // A request rests on the latest look. One that a newer look does not
  // support is withdrawn, so that nobody approves evidence that has since
  // been contradicted.
  if (!verdict.passed)
    await db.matchPromotion.updateMany({
      where: { status: 'PENDING' },
      data: { status: 'SUPERSEDED', decidedAt: now, openKey: null },
    });
  const applied = verdict.passed
    ? await applyPassedModel(db, model.id, recorded.id, now)
    : { requested: 0, promoted: 0, updated: 0 };
  return finish({
    status: 'evaluated',
    period,
    modelId: model.id,
    evaluationId: recorded.id,
    look,
    passed: verdict.passed,
    reasons: verdict.reasons,
    ...applied,
  });
}

/**
 * A model has passed the gate. Each territory where the matcher runs is
 * handled in its own transaction, under its row lock:
 *
 *  - on a learned ranker already: it gets the new model;
 *  - on rules, never approved by a person, or rolled back twice since:
 *    a request is left for Ops (replacing an older undecided one);
 *  - on rules, approved before: promoted without asking, unless it was
 *    rolled back within the last fortnight.
 *
 * A stopped territory (kill switch) is asked or promoted like any other;
 * the switch still stops generation until someone lifts it.
 */
async function applyPassedModel(
  db: Db,
  modelId: string,
  evaluationId: string,
  now: Date,
): Promise<{ requested: number; promoted: number; updated: number }> {
  const out = { requested: 0, promoted: 0, updated: 0 };
  const territories = await db.matchPolicyState.findMany({
    where: { mode: { not: 'OFF' } },
    select: { territoryId: true },
  });
  for (const { territoryId } of territories) {
    await db.$transaction(async (tx) => {
      await lockTerritoryRow(tx, territoryId);
      const state = await tx.matchPolicyState.findUnique({ where: { territoryId } });
      if (!state || state.mode === 'OFF') return;

      if (state.mode === 'LEARNED') {
        if (state.activeModelId === modelId) return;
        await changePolicyAsMatcher(tx, state, {
          data: { activeModelId: modelId },
          kind: 'MODEL_UPDATED',
          detail: { modelId, evaluationId },
        });
        await syncModelStatus(tx, modelId);
        await syncModelStatus(tx, state.activeModelId);
        out.updated++;
        return;
      }

      const coolingDown =
        state.lastRollbackAt !== null &&
        now.getTime() - state.lastRollbackAt.getTime() < ROLLBACK_COOLDOWN_DAYS * DAY_MS;
      if (coolingDown) return;

      const needsPerson =
        state.firstPromotionApprovedAt === null ||
        state.rollbackCount >= ROLLBACKS_BEFORE_APPROVAL;
      if (!needsPerson) {
        await changePolicyAsMatcher(tx, state, {
          data: { mode: 'LEARNED', activeModelId: modelId },
          kind: 'PROMOTED_AUTO',
          detail: { modelId, evaluationId },
        });
        await syncModelStatus(tx, modelId);
        out.promoted++;
        return;
      }

      // One open request per territory: a newer model replaces an older ask.
      await tx.matchPromotion.updateMany({
        where: { territoryId, status: 'PENDING' },
        data: { status: 'SUPERSEDED', decidedAt: now, openKey: null },
      });
      const promotion = await tx.matchPromotion.create({
        data: {
          territoryId,
          modelId,
          evaluationId,
          openKey: `promo:${territoryId}`,
          requestedAt: now,
        },
      });
      await tx.matchPolicyEvent.create({
        data: {
          territoryId,
          kind: 'PROMOTION_REQUESTED',
          actorType: 'service',
          actorId: MATCHER_ACTOR,
          note: null,
        },
      });
      await tx.auditLog.create({
        data: {
          actorType: 'service',
          actorId: MATCHER_ACTOR,
          action: 'matching.promotion_requested',
          entity: 'MatchPromotion',
          entityId: promotion.id,
          data: { territoryId, modelId, evaluationId },
          visibility: 'ADMIN',
        },
      });
      out.requested++;
    });
  }
  return out;
}
