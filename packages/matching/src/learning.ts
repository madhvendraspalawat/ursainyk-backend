import { randomBytes } from 'node:crypto';
import { withGlobalScope, type Db, type Prisma } from '@ursainyk/db';
import { periodOf } from '@ursainyk/engine-billing';
import {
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
import { artefactHash, sha256 } from './models';
import { changePolicyAsMatcher, lockTerritoryRow, MATCHER_ACTOR } from './policy';
import { computeRewards } from './rewards';

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

/**
 * A showing is judged only once it is this old. The longest road from a
 * showing to a settled label is about 160 days (a week to decide, up to 60
 * days to join, then the rest of three calendar months), so by now every
 * showing in the window has its label and nothing is missing for being slow.
 */
export const MATURITY_DAYS = 180;
/** The stretch of matured showings a model is judged on; never fitted on. */
export const EVAL_WINDOW_DAYS = 90;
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
      const observed =
        item.shown && !!label && label.status !== 'OPEN' && !label.censored && label.reward !== null;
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
    upliftLowerBound: Number.isFinite(e.upliftLowerBound) ? e.upliftLowerBound : null,
    drUplift: e.drUplift,
    disagreement: { ...e.disagreement },
    perTerritory: e.perTerritory.map((t) => ({
      ...t,
      upliftUpperBound: Number.isFinite(t.upliftUpperBound) ? t.upliftUpperBound : null,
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
  const { count: claimed } = await db.matchRun.createMany({
    data: [{ kind: 'learning', period, startedAt: now }],
    skipDuplicates: true,
  });
  if (claimed === 0) return { status: 'already-run', period };
  const finish = async (outcome: LearningOutcome): Promise<LearningOutcome> => {
    await db.matchRun.update({
      where: { kind_period: { kind: 'learning', period } },
      data: { finishedAt: now, result: outcome as unknown as Prisma.InputJsonObject },
    });
    return outcome;
  };

  await computeRewards(db, now);

  const windowTo = new Date(now.getTime() - MATURITY_DAYS * DAY_MS);
  const windowFrom = new Date(windowTo.getTime() - EVAL_WINDOW_DAYS * DAY_MS);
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

  const artefact: LinearArtefact = buildArtefact(
    fitResidualLogit(rows, { l2: TRAIN_L2 }),
    TRAIN_L2,
    rows.length,
  );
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

  const look = (await db.matchEvaluation.count()) + 1;
  const alpha = alphaForLook(look, GATE_V1.alphaTotal);
  // The full correction is judged. A territory serves only a share of it at
  // first, which lies between this and rules.
  const evaluation = evaluatePolicy(window, artefactScorer(artefact, 1), {
    alpha,
    seed: opts.seed ?? randomBytes(16).toString('hex'),
    l2: TRAIN_L2,
  });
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
        await tx.matchModel.update({ where: { id: modelId }, data: { status: 'ACTIVE' } });
        await changePolicyAsMatcher(tx, state, {
          data: { activeModelId: modelId },
          kind: 'MODEL_UPDATED',
          detail: { modelId, evaluationId },
        });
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
        await tx.matchModel.update({ where: { id: modelId }, data: { status: 'ACTIVE' } });
        await changePolicyAsMatcher(tx, state, {
          data: { mode: 'LEARNED', activeModelId: modelId },
          kind: 'PROMOTED_AUTO',
          detail: { modelId, evaluationId },
        });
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
