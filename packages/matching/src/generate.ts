import { createHash, randomBytes } from 'node:crypto';
import {
  CURRENT_FACT,
  lockMatchTerritory,
  Prisma,
  SYSTEM_MATCHER_ID,
  withGlobalScope,
  type Db,
  type MatchArm,
} from '@ursainyk/db';
import {
  drawSlate,
  explain,
  extractFeatures,
  FEATURE_SCHEMA_VERSION,
  hardFilter,
  newSlots,
  rank,
  remainingHeadcount,
  RETRIEVAL_FACTOR,
  rngFromSeed,
  RULES_V1,
  type CandidateView,
  type FeatureVector,
  type PairState,
  type RequirementView,
  type Scored,
} from '@ursainyk/engine-matching';
import { alphaFor, learnedRanker } from '@ursainyk/engine-learning';
import { closeOpenAutoSuggestions } from './lifecycle';
import { loadServingModel, ModelUnusableError } from './models';
import { MATCHER_ACTOR } from './policy';

const DAY_MS = 24 * 60 * 60 * 1000;
/** A placement at PLACED holds a seat while it moved this recently. */
export const LATE_PIPELINE_DAYS = 30;
/** Generation reads a territory's candidates: more than Prisma's 5 s default. */
const TX_TIMEOUT_MS = 20_000;

export type GenerateOutcome =
  /** Nothing to do, and why. */
  | { status: 'skipped'; reason: SkipReason; withdrawn: number }
  | { status: 'generated'; slateId: string; shown: number; arm: MatchArm; withdrawn: number };

export type SkipReason =
  | 'REQUIREMENT_NOT_FOUND'
  | 'NO_TERRITORY'
  | 'REQUIREMENT_CLOSED'
  | 'MATCHING_OFF'
  | 'KILLED'
  | 'REQUIREMENT_FILLED'
  | 'ENOUGH_OPEN'
  | 'NOBODY_ELIGIBLE';

export interface GenerateOptions {
  now: Date;
  /** What prompted it: an event name, 'sweep', or 'manual'. */
  trigger: string;
  /** 32 hex characters. Random when omitted; tests pass one. */
  seed?: string;
}

interface Row {
  view: CandidateView;
  features: FeatureVector;
  /** The rules' score: what the retrieval set is chosen by, always. */
  ruleScore: number;
  /** For "one profile per phone in a slate" only. Never logged or scored. */
  phone: string;
  /** False once the person's matching data has been erased. */
  learnable: boolean;
}

/**
 * Whether anything derived from this person may be logged and learned from
 * (ADR-0021). The one place that question is answered. A person whose
 * matching data was erased is still suggested for jobs, but their slate
 * items carry no features, scores or reasons, and they get no label.
 */
export function mayLearnFrom(candidate: { matchingDataErasedAt: Date | null }): boolean {
  return candidate.matchingDataErasedAt === null;
}

/**
 * The share of requirements always ranked by rules is decided by a hash of
 * the requirement's id, so it needs no stored state to be repeatable.
 */
function inHoldout(requirementId: string, rate: number): boolean {
  const first = createHash('sha256').update(requirementId).digest().readUInt32BE(0);
  return first / 0x1_0000_0000 < rate;
}

/**
 * Look at one requirement and, if it needs more candidates, suggest some
 * (ADR-0021). One transaction, under the territory's matching lock:
 *
 *   1. requirement open, territory switched on and not stopped;
 *   2. seats left, and new suggestions wanted for them;
 *   3. every approved candidate in the territory through the hard filters;
 *   4. the rest ranked by the rules; one profile per phone;
 *   5. a slate drawn with exploration, each candidate's chance of being
 *      shown computed exactly;
 *   6. the slate, every candidate in its retrieval set, the suggestions
 *      shown and their exposures, written together.
 *
 * A generation that shows nobody new writes nothing. No audit-chain row is
 * written: the slate is its own append-only record, and the chain lock stays
 * out of this path.
 */
export async function generateForRequirement(
  db: Db,
  requirementId: string,
  opts: GenerateOptions,
): Promise<GenerateOutcome> {
  const seed = opts.seed ?? randomBytes(16).toString('hex');
  const { now } = opts;

  return withGlobalScope(
    db,
    async (tx) => {
      const skip = (reason: SkipReason, withdrawn = 0): GenerateOutcome => ({
        status: 'skipped',
        reason,
        withdrawn,
      });

      const first = await tx.requirement.findUnique({
        where: { id: requirementId },
        select: { territoryId: true },
      });
      if (!first) return skip('REQUIREMENT_NOT_FOUND');
      if (!first.territoryId) {
        // It had a territory once, or its suggestions would not exist.
        const withdrawn = await closeOpenAutoSuggestions(tx, { requirementId }, 'WITHDRAWN', 'REQUIREMENT_MOVED', now);
        return skip('NO_TERRITORY', withdrawn);
      }
      await lockMatchTerritory(tx, first.territoryId);

      // Read again under the lock: this is the state the slate is drawn for.
      const requirement = await tx.requirement.findUniqueOrThrow({
        where: { id: requirementId },
        select: {
          id: true,
          territoryId: true,
          status: true,
          headcount: true,
          roleCategory: true,
          requiredLanguages: true,
          minExperienceMonths: true,
          city: true,
        },
      });
      const territoryId = requirement.territoryId;
      if (!territoryId || territoryId !== first.territoryId) return skip('NO_TERRITORY');

      // Open suggestions left over from another territory are no longer
      // workable by the centres that can see them.
      let withdrawn = await closeOpenAutoSuggestions(
        tx,
        { requirementId, territoryId: { not: territoryId } },
        'WITHDRAWN',
        'REQUIREMENT_MOVED',
        now,
      );

      if (requirement.status !== 'OPEN') {
        withdrawn += await closeOpenAutoSuggestions(tx, { requirementId }, 'WITHDRAWN', 'REQUIREMENT_CLOSED', now);
        return skip('REQUIREMENT_CLOSED', withdrawn);
      }

      const policy = await tx.matchPolicyState.findUnique({ where: { territoryId } });
      if (!policy || policy.mode === 'OFF') return skip('MATCHING_OFF', withdrawn);
      if (policy.killSwitch) return skip('KILLED', withdrawn);

      // ── Seats ──────────────────────────────────────────────────────────
      const placements = await tx.placement.findMany({
        where: { requirementId },
        select: {
          candidateId: true,
          stage: true,
          updatedAt: true,
          verifications: {
            where: CURRENT_FACT,
            orderBy: { period: 'desc' },
            take: 1,
            select: { outcome: true },
          },
        },
      });
      const working = (p: { stage: string; verifications: { outcome: string }[] }) =>
        p.stage === 'JOINED' && p.verifications[0]?.outcome !== 'LEFT';
      const remaining = remainingHeadcount({
        headcount: requirement.headcount,
        joinedActive: placements.filter(working).length,
        latePipeline: placements.filter(
          (p) =>
            p.stage === 'PLACED' &&
            now.getTime() - p.updatedAt.getTime() <= LATE_PIPELINE_DAYS * DAY_MS,
        ).length,
      });
      if (remaining === 0) {
        withdrawn += await closeOpenAutoSuggestions(tx, { requirementId }, 'WITHDRAWN', 'REQUIREMENT_FILLED', now);
        return skip('REQUIREMENT_FILLED', withdrawn);
      }

      // Open suggestions here for people who have since joined a job
      // elsewhere: taken back, so they are neither accepted nor left to
      // lapse as if the centre had ignored them.
      const openHere = await tx.matchSuggestion.findMany({
        where: { requirementId, status: 'SUGGESTED', source: 'AUTO' },
        select: { candidateId: true },
      });
      if (openHere.length > 0) {
        const elsewhere = await tx.placement.findMany({
          where: {
            candidateId: { in: openHere.map((s) => s.candidateId) },
            requirementId: { not: requirementId },
            stage: 'JOINED',
          },
          select: {
            candidateId: true,
            stage: true,
            verifications: {
              where: CURRENT_FACT,
              orderBy: { period: 'desc' },
              take: 1,
              select: { outcome: true },
            },
          },
        });
        const gone = [...new Set(elsewhere.filter(working).map((p) => p.candidateId))];
        if (gone.length > 0)
          withdrawn += await closeOpenAutoSuggestions(
            tx,
            { requirementId, candidateId: { in: gone } },
            'WITHDRAWN',
            'CANDIDATE_PLACED',
            now,
          );
      }

      const pairSuggestions = await tx.matchSuggestion.findMany({
        where: { requirementId },
        select: { id: true, candidateId: true, status: true, updatedAt: true },
      });
      // People already being worked on for this requirement: suggestions
      // still open, and candidates the centre has taken into its pipeline
      // and not yet placed. Without the second, every accepted suggestion
      // would free a slot and the matcher would keep sending three more
      // per seat for as long as candidates lasted.
      const inPipeline = placements.filter(
        (p) =>
          (p.stage === 'MET' || p.stage === 'SUITABLE' || p.stage === 'CALLBACK') &&
          now.getTime() - p.updatedAt.getTime() <= LATE_PIPELINE_DAYS * DAY_MS,
      ).length;
      const open =
        pairSuggestions.filter((s) => s.status === 'SUGGESTED').length + inPipeline;
      const slots = newSlots(remaining, open);
      if (slots === 0) return skip('ENOUGH_OPEN', withdrawn);

      // ── Candidates ─────────────────────────────────────────────────────
      // Only the columns matching may use, plus the phone for one purpose:
      // not showing two profiles of the same phone in one slate.
      const candidates = await tx.candidate.findMany({
        where: { territoryId, status: 'APPROVED' },
        select: {
          id: true,
          territoryId: true,
          score: true,
          totalExpMonths: true,
          relevantExpMonths: true,
          qualification: true,
          educationLevel: true,
          languages: true,
          city: true,
          locationFlexible: true,
          approvedAt: true,
          phone: true,
          matchingDataErasedAt: true,
        },
      });
      const ids = candidates.map((c) => c.id);
      const [jobs, openBy, dismissedBy] = await Promise.all([
        tx.placement.findMany({
          where: { candidateId: { in: ids }, stage: 'JOINED' },
          select: {
            candidateId: true,
            stage: true,
            verifications: {
              where: CURRENT_FACT,
              orderBy: { period: 'desc' },
              take: 1,
              select: { outcome: true },
            },
          },
        }),
        // The cap is on what the MATCHER has open for a person. A suggestion
        // a person made is theirs: it never lapses, and counting it would
        // shut the candidate out for as long as it sits there.
        tx.matchSuggestion.groupBy({
          by: ['candidateId'],
          where: { candidateId: { in: ids }, status: 'SUGGESTED', source: 'AUTO' },
          _count: true,
        }),
        tx.matchSuggestion.groupBy({
          by: ['candidateId'],
          where: { candidateId: { in: ids }, status: 'DISMISSED' },
          _count: true,
        }),
      ]);
      const placedNow = new Set(jobs.filter(working).map((p) => p.candidateId));
      const openCount = new Map(openBy.map((r) => [r.candidateId, r._count]));
      const dismissedCount = new Map(dismissedBy.map((r) => [r.candidateId, r._count]));
      const pairPlaced = new Set(placements.map((p) => p.candidateId));
      const pairState = new Map(pairSuggestions.map((s) => [s.candidateId, s]));

      const requirementView: RequirementView = {
        id: requirement.id,
        territoryId,
        open: true,
        roleCategory: requirement.roleCategory,
        requiredLanguages: requirement.requiredLanguages,
        minExperienceMonths: requirement.minExperienceMonths,
        city: requirement.city,
      };
      const limits = {
        maxOpenPerCandidate: policy.maxOpenPerCandidate,
        cooldownDays: policy.cooldownDays,
      };

      const filterStats: Record<string, number> = {};
      const scored: Scored<Row>[] = [];
      for (const c of candidates) {
        const view: CandidateView = {
          id: c.id,
          territoryId: c.territoryId,
          approved: true,
          score: c.score,
          totalExpMonths: c.totalExpMonths,
          relevantExpMonths: c.relevantExpMonths,
          hasQualification: !!c.qualification?.trim(),
          hasEducation: !!c.educationLevel?.trim(),
          languages: c.languages,
          city: c.city,
          locationFlexible: c.locationFlexible,
          approvedAt: c.approvedAt,
          currentlyPlaced: placedNow.has(c.id),
          openSuggestions: openCount.get(c.id) ?? 0,
          priorDismissals: dismissedCount.get(c.id) ?? 0,
        };
        const existing = pairState.get(c.id);
        const pair: PairState = {
          hasPlacement: pairPlaced.has(c.id),
          suggestion: existing?.status ?? null,
          closedAt: existing?.updatedAt ?? null,
        };
        const verdict = hardFilter(view, requirementView, pair, limits, now);
        if (!verdict.ok) {
          filterStats[verdict.reason] = (filterStats[verdict.reason] ?? 0) + 1;
          continue;
        }
        const features = extractFeatures(view, requirementView, now);
        const ruleScore = RULES_V1.score(features);
        scored.push({
          item: { view, features, ruleScore, phone: c.phone, learnable: mayLearnFrom(c) },
          score: ruleScore,
        });
      }

      // Best first; then one profile per phone, the better-ranked one.
      const seenPhones = new Set<string>();
      const ranked = rank(scored, (r) => r.view.id).filter((s) => {
        if (!s.item.phone) return true;
        if (seenPhones.has(s.item.phone)) {
          filterStats.SAME_PHONE_AS_HIGHER_RANKED = (filterStats.SAME_PHONE_AS_HIGHER_RANKED ?? 0) + 1;
          return false;
        }
        seenPhones.add(s.item.phone);
        return true;
      });
      if (ranked.length === 0) return skip('NOBODY_ELIGIBLE', withdrawn);

      // ── The slate ──────────────────────────────────────────────────────
      // A requirement keeps the arm of its first slate.
      const earlier = await tx.matchSlate.findFirst({
        where: { requirementId },
        orderBy: { generatedAt: 'asc' },
        select: { arm: true },
      });
      // What is kept is whether it is in the holdout. A requirement outside
      // the holdout follows its territory: rules until a promotion, the
      // learned ranker after it.
      const holdout = earlier
        ? earlier.arm === 'RULES_HOLDOUT'
        : inHoldout(requirementId, policy.holdoutRate);

      let arm: MatchArm = holdout ? 'RULES_HOLDOUT' : 'RULES';
      let ranker = RULES_V1;
      let alpha = 0;
      let modelId: string | null = null;
      if (!holdout && policy.mode === 'LEARNED' && policy.activeModelId) {
        try {
          const artefact = await loadServingModel(tx, policy.activeModelId);
          // The territory serves more of the correction as it has more
          // settled outcomes of its own.
          const settled = await tx.matchReward.count({
            where: { territoryId, status: 'FINAL', censored: false },
          });
          alpha = alphaFor(settled);
          ranker = learnedRanker(artefact, alpha);
          modelId = policy.activeModelId;
          arm = 'LEARNED';
        } catch (e) {
          if (!(e instanceof ModelUnusableError)) throw e;
          // The model cannot be trusted to rank: this slate is drawn by the
          // rules, and the model is marked so the monitor takes the
          // territory back to rules. Suggestions do not stop.
          await tx.matchModel.updateMany({
            where: { id: policy.activeModelId, status: { not: 'CORRUPT' } },
            data: { status: 'CORRUPT' },
          });
          await tx.matchPolicyEvent.create({
            data: {
              territoryId,
              kind: 'MODEL_LOAD_FAILED',
              actorType: 'service',
              actorId: MATCHER_ACTOR,
              note: e.message.slice(0, 200),
            },
          });
        }
      }

      // The retrieval set is ALWAYS the rules' top picks; a learned ranker
      // only reorders inside it (ADR-0021). So it can never show someone
      // rules would not have considered, and any ranker can later be judged
      // on these slates.
      const retrieval = ranked.slice(0, slots * RETRIEVAL_FACTOR);
      const ordered =
        arm === 'LEARNED'
          ? rank(
              retrieval.map((s) => ({ item: s.item, score: ranker.score(s.item.features) })),
              (r) => r.view.id,
            )
          : retrieval;
      const items = drawSlate(ordered, slots, policy.explorationRate, rngFromSeed(seed));

      // Pseudonyms for everyone in the retrieval set. ON CONFLICT DO
      // NOTHING, so a concurrent first use cannot abort this transaction.
      await tx.subjectPseudonym.createMany({
        data: items.map((i) => ({ subjectType: 'candidate', subjectId: i.item.view.id })),
        skipDuplicates: true,
      });
      const keys = new Map(
        (
          await tx.subjectPseudonym.findMany({
            where: { subjectType: 'candidate', subjectId: { in: items.map((i) => i.item.view.id) } },
            select: { subjectId: true, key: true },
          })
        ).map((p) => [p.subjectId, p.key]),
      );

      // Claim the pair for each candidate to be shown. A person may have
      // proposed the same pair a moment ago: then it is theirs, and this
      // candidate is logged as not shown.
      const expiresAt = new Date(now.getTime() + policy.suggestionTtlDays * DAY_MS);
      const claimed = new Map<string, string>(); // candidate id → suggestion id
      for (const item of items) {
        if (!item.shown) continue;
        const candidateId = item.item.view.id;
        const data = {
          status: 'SUGGESTED' as const,
          source: 'AUTO' as const,
          suggestedById: SYSTEM_MATCHER_ID,
          territoryId,
          rank: item.position,
          expiresAt,
          explanation: item.item.learnable
            ? { reasons: explain(item.item.view, requirementView, now) }
            : Prisma.DbNull,
          withdrawReasonCode: null,
        };
        const { count: created } = await tx.matchSuggestion.createMany({
          data: [{ requirementId, candidateId, ...data }],
          skipDuplicates: true,
        });
        const { count: reopened } =
          created === 1
            ? { count: 0 }
            : await tx.matchSuggestion.updateMany({
                where: { requirementId, candidateId, status: { in: ['EXPIRED', 'WITHDRAWN'] } },
                data,
              });
        if (created === 1 || reopened === 1) {
          const row = await tx.matchSuggestion.findUniqueOrThrow({
            where: { requirementId_candidateId: { requirementId, candidateId } },
            select: { id: true },
          });
          claimed.set(candidateId, row.id);
        }
      }
      if (claimed.size === 0) return skip('NOBODY_ELIGIBLE', withdrawn);

      const slate = await tx.matchSlate.create({
        data: {
          requirementId,
          territoryId,
          generatedAt: now,
          trigger: opts.trigger,
          arm,
          policyVersion: ranker.version,
          modelId,
          alpha,
          featureSchemaVersion: FEATURE_SCHEMA_VERSION,
          explorationRate: policy.explorationRate,
          seed,
          k: slots,
          retrievalSize: items.length,
          eligibleCount: ranked.length,
          remainingHeadcount: remaining,
          filterStats,
        },
      });

      for (const item of items) {
        const candidateId = item.item.view.id;
        const suggestionId = claimed.get(candidateId);
        const shown = item.shown && suggestionId !== undefined;
        const logged = await tx.matchSlateItem.create({
          data: {
            slateId: slate.id,
            territoryId,
            subjectKey: keys.get(candidateId)!,
            baseRank: item.baseRank,
            shown,
            explored: shown && item.explored,
            position: shown ? item.position : null,
            propensity: item.propensity,
            ...(item.item.learnable
              ? {
                  ruleScore: item.item.ruleScore,
                  policyScore: item.score,
                  features: item.item.features as unknown as Prisma.InputJsonObject,
                }
              : { erasedAt: now }),
          },
        });
        if (!shown) continue;
        const exposure = await tx.matchExposure.create({
          data: { suggestionId, slateItemId: logged.id, territoryId, shownAt: now },
        });
        await tx.matchSuggestion.update({
          where: { id: suggestionId },
          data: { currentExposureId: exposure.id },
        });
      }

      return { status: 'generated', slateId: slate.id, shown: claimed.size, arm, withdrawn };
    },
    { timeout: TX_TIMEOUT_MS, maxWait: TX_TIMEOUT_MS },
  );
}
