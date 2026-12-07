import { createHash } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { withGlobalScope, type Prisma } from '@ursainyk/db';
import { sigmoid } from '@ursainyk/engine-learning';
import {
  drawSlate,
  FEATURE_KEYS,
  rngFromSeed,
  RULES_V1,
  type FeatureVector,
  type Rng,
} from '@ursainyk/engine-matching';
import {
  artefactHash,
  claimRun,
  computeRewards,
  generateForRequirement,
  runLearningCycle,
  runMonitor,
} from '@ursainyk/matching';
import { periodOf } from '@ursainyk/engine-billing';
import {
  createApp,
  db,
  login,
  RUN,
  seedIds,
  seedOtherCentre,
  seedPortalUser,
  teardown,
} from './helpers';
import { seedUser } from './seed-users';

const DAY = 86_400_000;
/** "Today" for the learning job: a year and more after the matcher started. */
const NOW = new Date('2028-01-15T06:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const seedOf = (label: string) =>
  createHash('sha256').update(label).digest('hex').slice(0, 32);
const bern = (rng: Rng, p: number) => (rng.next() < p ? 1 : 0);

function features(rng: Rng): FeatureVector {
  const sameCity = bern(rng, 0.5);
  const flexible = bern(rng, 0.4);
  return {
    profileScore: 0.2 + 0.8 * rng.next(),
    profileScoreMissing: 0,
    totalExperience: rng.next(),
    relevantExperience: rng.next(),
    hasQualification: bern(rng, 0.7),
    hasEducation: bern(rng, 0.8),
    languageCount: (1 + Math.floor(rng.next() * 4)) / 4,
    locationFlexible: flexible,
    waitingTime: rng.next(),
    priorDismissals: bern(rng, 0.2) * 0.2,
    sameCity,
    flexibleElsewhere: sameCity ? 0 : flexible,
    experienceSurplus: rng.next(),
    relevantMeetsMinimum: bern(rng, 0.7),
  };
}

/**
 * The learning half of the matcher against the real tables (ADR-0021).
 *
 * A deployment is written into the database the way the matcher writes it:
 * slates with their whole retrieval set and propensities, the showings, the
 * centres' decisions, the placements and the monthly verification facts.
 * In it, candidates with relevant experience and several languages are
 * accepted more and stay longer than the rules' score says. Labels are NOT
 * written: the learning cycle computes them from the facts, as it will in
 * production.
 */
describe('matching: learning, promotion and rollback (e2e)', () => {
  let app: INestApplication<App>;
  let http: App;
  let orgId: string;
  let staffId: string;
  let ops: string;
  let ops2: string;
  let root: string;
  let manager: string;
  let territories: { territoryId: string; centreId: string }[];
  let serial = 0;
  /** The model the first cycle trained and Ops approved. */
  let goodModelId = '';

  const as = (token: string) => ({ authorization: `Bearer ${token}` });

  /**
   * `slates` generations for one territory, shown between `fromDaysAgo` and
   * `toDaysAgo`. `signal` 1: the rules miss real signal. 0: they do not.
   */
  async function deploy(
    territoryId: string,
    opts: {
      slates: number;
      fromDaysAgo: number;
      toDaysAgo: number;
      signal: number;
      label: string;
      arm?: 'RULES' | 'RULES_HOLDOUT' | 'LEARNED';
      acceptShift?: number;
    },
  ) {
    const rng = rngFromSeed(seedOf(`deploy:${opts.label}`));
    const K = 3;
    const POOL = 9;
    const EPS = 0.2;
    const candidates: { id: string }[] = await withGlobalScope(
      db(),
      async (tx) => {
        await tx.candidate.createMany({
          data: Array.from({ length: POOL }, (_, i) => ({
            name: `Learn E2E ${RUN}-${opts.label}-${i}`,
            phone: `+9189${RUN}${String(++serial).padStart(4, '0')}`.slice(
              0,
              15,
            ),
            territoryId,
            status: 'APPROVED' as const,
          })),
        });
        return tx.candidate.findMany({
          where: {
            territoryId,
            name: { startsWith: `Learn E2E ${RUN}-${opts.label}-` },
          },
          select: { id: true },
          orderBy: { id: 'asc' },
        });
      },
    );
    await db().subjectPseudonym.createMany({
      data: candidates.map((c) => ({
        subjectType: 'candidate',
        subjectId: c.id,
      })),
      skipDuplicates: true,
    });
    const keys = new Map(
      (
        await db().subjectPseudonym.findMany({
          where: {
            subjectType: 'candidate',
            subjectId: { in: candidates.map((c) => c.id) },
          },
        })
      ).map((p) => [p.subjectId, p.key]),
    );

    const requirements = await withGlobalScope(db(), async (tx) => {
      await tx.requirement.createMany({
        data: Array.from({ length: opts.slates }, (_, i) => ({
          orgId,
          roleTitle: `Learn Req ${RUN}-${opts.label}-${i}`,
          headcount: 1,
          territoryId,
        })),
      });
      return tx.requirement.findMany({
        where: {
          territoryId,
          roleTitle: { startsWith: `Learn Req ${RUN}-${opts.label}-` },
        },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
    });

    const slateRows: Prisma.MatchSlateCreateManyInput[] = [];
    const itemRows: Prisma.MatchSlateItemCreateManyInput[] = [];
    const suggestionRows: Prisma.MatchSuggestionCreateManyInput[] = [];
    const exposureRows: Prisma.MatchExposureCreateManyInput[] = [];
    const placementRows: Prisma.PlacementCreateManyInput[] = [];
    const factRows: Prisma.VerificationCreateManyInput[] = [];
    const uuid = () => {
      const h = createHash('sha256')
        .update(`${opts.label}:${++serial}:${RUN}`)
        .digest('hex');
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-7${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
    };

    for (let s = 0; s < opts.slates; s++) {
      const shownAt = ago(
        opts.fromDaysAgo -
          ((opts.fromDaysAgo - opts.toDaysAgo) * (s + 0.5)) / opts.slates,
      );
      const pool = candidates.map((c) => ({ c, f: features(rng) }));
      const ranked = pool
        .map((p) => ({ item: p, score: RULES_V1.score(p.f) }))
        .sort(
          (a, b) => b.score - a.score || (a.item.c.id < b.item.c.id ? -1 : 1),
        );
      const seed = seedOf(`${opts.label}:${s}`);
      const drawn = drawSlate(ranked, K, EPS, rngFromSeed(seed));
      const slateId = uuid();
      slateRows.push({
        id: slateId,
        requirementId: requirements[s].id,
        territoryId,
        generatedAt: shownAt,
        trigger: 'test',
        arm: opts.arm ?? ('RULES' as const),
        policyVersion: 'rules-v1',
        featureSchemaVersion: 1,
        explorationRate: EPS,
        seed,
        k: K,
        retrievalSize: drawn.length,
        eligibleCount: drawn.length,
        remainingHeadcount: 1,
        filterStats: {},
      });
      for (const d of drawn) {
        const itemId = uuid();
        itemRows.push({
          id: itemId,
          slateId,
          territoryId,
          subjectKey: keys.get(d.item.c.id)!,
          baseRank: d.baseRank,
          shown: d.shown,
          explored: d.explored,
          position: d.position,
          propensity: d.propensity,
          ruleScore: d.score,
          policyScore: d.score,
          features: d.item.f,
        });
        if (!d.shown) continue;
        const f = d.item.f;
        const extra =
          opts.signal *
          (1.6 * f.relevantExperience + 1.2 * f.languageCount - 1.55);
        const accepted =
          rng.next() <
          sigmoid(-1.2 + 2.5 * d.score + extra + (opts.acceptShift ?? 0));
        const lapsed = !accepted && rng.next() < 0.2;
        const joined = accepted && rng.next() < 0.75;
        const stay = sigmoid(0.2 + 1.5 * d.score + extra);
        const outcome = accepted
          ? 'ACCEPTED'
          : lapsed
            ? 'EXPIRED'
            : 'DISMISSED';
        const decidedAt = new Date(shownAt.getTime() + DAY);
        const suggestionId = uuid();
        const exposureId = uuid();
        suggestionRows.push({
          id: suggestionId,
          requirementId: requirements[s].id,
          candidateId: d.item.c.id,
          suggestedById: staffId,
          status: outcome,
          territoryId,
          source: 'AUTO' as const,
          rank: d.position,
          ...(outcome !== 'EXPIRED' && { decidedAt, decidedById: staffId }),
          currentExposureId: exposureId,
        });
        exposureRows.push({
          id: exposureId,
          suggestionId,
          slateItemId: itemId,
          territoryId,
          shownAt,
          outcome: outcome,
          outcomeAt: decidedAt,
        });
        if (!joined) continue;
        const placementId = uuid();
        const joinedAt = new Date(shownAt.getTime() + 5 * DAY);
        placementRows.push({
          id: placementId,
          candidateId: d.item.c.id,
          requirementId: requirements[s].id,
          territoryId,
          stage: 'JOINED' as const,
          joinedAt,
        });
        // A fact per month until the person leaves.
        let period = periodOf(joinedAt);
        for (let m = 0; m < 3; m++) {
          const stays = rng.next() < stay;
          factRows.push({
            placementId,
            period,
            outcome: stays ? ('ACTIVE' as const) : ('LEFT' as const),
            submittedById: staffId,
          });
          if (!stays) break;
          const [y, mo] = period.split('-').map(Number);
          period =
            mo === 12
              ? `${y + 1}-01`
              : `${y}-${String(mo + 1).padStart(2, '0')}`;
        }
      }
    }
    const chunk = <T>(rows: T[], size = 1000) =>
      Array.from({ length: Math.ceil(rows.length / size) }, (_, i) =>
        rows.slice(i * size, (i + 1) * size),
      );
    await withGlobalScope(
      db(),
      async (tx) => {
        for (const rows of chunk(slateRows))
          await tx.matchSlate.createMany({ data: rows });
        for (const rows of chunk(itemRows))
          await tx.matchSlateItem.createMany({ data: rows });
        for (const rows of chunk(suggestionRows))
          await tx.matchSuggestion.createMany({ data: rows });
        for (const rows of chunk(exposureRows))
          await tx.matchExposure.createMany({ data: rows });
        for (const rows of chunk(placementRows))
          await tx.placement.createMany({ data: rows });
        for (const rows of chunk(factRows))
          await tx.verification.createMany({ data: rows });
      },
      { timeout: 120_000, maxWait: 120_000 },
    );
    return { shown: exposureRows.length, joined: placementRows.length };
  }

  const policy = (territoryId: string) =>
    db().matchPolicyState.findUniqueOrThrow({ where: { territoryId } });
  const events = async (territoryId: string) =>
    (
      await db().matchPolicyEvent.findMany({
        where: { territoryId },
        orderBy: { id: 'asc' },
      })
    ).map((e) => e.kind);
  const pending = (territoryId: string) =>
    db().matchPromotion.findFirst({
      where: { territoryId, status: 'PENDING' },
    });

  beforeAll(async () => {
    app = await createApp();
    http = app.getHttpServer();
    ({ orgId } = await seedIds());
    staffId = (
      await db().user.findUniqueOrThrow({ where: { email: 'esm@dev.local' } })
    ).id;
    const second = await seedPortalUser({ roles: ['OPS'] });
    const mgr = await seedUser({ roles: ['ESM_MANAGER'] });
    [ops, ops2, root, manager] = await Promise.all([
      login(app, 'ops@dev.local'),
      login(app, second.email),
      login(app, 'root@dev.local'),
      login(app, mgr.email),
    ]);
    // Three territories on rules. Each gets six months to learn from and
    // then three months, matured, to be judged on.
    territories = [];
    for (let t = 0; t < 3; t++) {
      const made = await seedOtherCentre();
      territories.push(made);
      await db().matchPolicyState.create({
        data: { territoryId: made.territoryId, mode: 'RULES' },
      });
      await deploy(made.territoryId, {
        slates: 150,
        fromDaysAgo: 520,
        toDaysAgo: 336,
        signal: 1,
        label: `past-${t}`,
      });
      await deploy(made.territoryId, {
        slates: 220,
        fromDaysAgo: 334,
        toDaysAgo: 246,
        signal: 1,
        label: `window-${t}`,
      });
    }
    // In production labels are made nightly, while a showing is recent.
    // Here the whole history is written at once, so the label job is run
    // as of an earlier date first, as it would have been.
    await computeRewards(db(), ago(150));
  }, 300_000);
  afterAll(async () => {
    await teardown(app);
  });

  describe('the monthly learning cycle', () => {
    let outcome: Awaited<ReturnType<typeof runLearningCycle>>;

    it('fits on the past, judges on a later window it has not seen, and records the verdict', async () => {
      outcome = await runLearningCycle(db(), {
        now: NOW,
        seed: seedOf('cycle-1'),
      });
      expect(outcome).toMatchObject({
        status: 'evaluated',
        look: 1,
        period: '2028-01',
      });
      if (outcome.status !== 'evaluated') throw new Error('not evaluated');
      goodModelId = outcome.modelId;

      const model = await db().matchModel.findUniqueOrThrow({
        where: { id: outcome.modelId },
      });
      expect(model).toMatchObject({
        kind: 'linear-residual',
        trainerVersion: 'linear-residual-v1',
        featureSchemaVersion: 1,
      });
      // 1350 showings were written before the window, nearly all with a
      // settled label by now. (Other suites share the database, so a few of
      // theirs are fitted on too.)
      expect(model.trainRows).toBeGreaterThan(1200);
      // Fitted on nothing newer than the start of the evaluation window.
      expect(model.dataCutoff).toEqual(ago(335));
      expect(artefactHash(model.artefact)).toBe(model.artefactSha256);
      const weights = (model.artefact as { weights: number[] }).weights;
      // It found what the rules miss.
      expect(
        weights[FEATURE_KEYS.indexOf('relevantExperience')],
      ).toBeGreaterThan(0.3);
      expect(weights[FEATURE_KEYS.indexOf('languageCount')]).toBeGreaterThan(
        0.3,
      );

      const evaluation = await db().matchEvaluation.findUniqueOrThrow({
        where: { id: outcome.evaluationId },
      });
      expect(evaluation).toMatchObject({
        look: 1,
        gateVersion: 'gate-v1',
        windowFrom: ago(335),
        windowTo: ago(245),
      });
      const result = evaluation.result as {
        observed: number;
        joined: number;
        uplift: number;
        upliftLowerBound: number;
        disagreement: { observed: number };
      };
      expect(result.observed).toBeGreaterThanOrEqual(400);
      expect(result.uplift).toBeGreaterThan(0);
      // Aggregates only: nothing about a person in it.
      expect(JSON.stringify(evaluation.result)).not.toContain('Learn E2E');
    });

    it('passes the gate here, and asks a person before any territory changes', async () => {
      if (outcome.status !== 'evaluated') throw new Error('not evaluated');
      expect(outcome).toMatchObject({
        passed: true,
        reasons: [],
        promoted: 0,
        updated: 0,
      });
      for (const { territoryId } of territories) {
        expect((await policy(territoryId)).mode).toBe('RULES'); // nothing switched yet
        const ask = await pending(territoryId);
        expect(ask).toMatchObject({
          modelId: outcome.modelId,
          evaluationId: outcome.evaluationId,
          openKey: `promo:${territoryId}`,
        });
        expect(await events(territoryId)).toEqual(['PROMOTION_REQUESTED']);
        const audit = await db().auditLog.findFirstOrThrow({
          where: { action: 'matching.promotion_requested', entityId: ask!.id },
        });
        expect(audit).toMatchObject({
          actorType: 'service',
          actorId: 'worker:matcher',
          visibility: 'ADMIN',
        });
      }
    });

    it('runs at most once a month', async () => {
      expect(
        await runLearningCycle(db(), {
          now: new Date(NOW.getTime() + 3 * DAY),
        }),
      ).toEqual({
        status: 'already-run',
        period: '2028-01',
      });
      expect(await db().matchEvaluation.count()).toBe(1);
    });
  });

  describe('the one click', () => {
    it('Ops sees the request with its evidence; so do the Super Admin and the ESM Manager', async () => {
      const [{ territoryId }] = territories;
      for (const who of [ops, root, manager]) {
        const res = await request(http)
          .get(`/matching/promotions?territoryId=${territoryId}&status=PENDING`)
          .set(as(who))
          .expect(200);
        const [item] = (
          res.body as {
            items: {
              status: string;
              evaluation: { passed: boolean; look: number; result: object };
            }[];
          }
        ).items;
        expect(item).toMatchObject({
          status: 'PENDING',
          evaluation: { passed: true, look: 1 },
        });
        expect(item).not.toHaveProperty('openKey');
      }
      const evals = await request(http)
        .get('/matching/evaluations')
        .set(as(ops))
        .expect(200);
      expect((evals.body as { items: unknown[] }).items).toHaveLength(1);
    });

    it('only Ops may decide: not the Super Admin who switched matching on, not the ESM Manager', async () => {
      const ask = await pending(territories[0].territoryId);
      for (const who of [root, manager]) {
        await request(http)
          .post(`/matching/promotions/${ask!.id}/approve`)
          .set(as(who))
          .send({})
          .expect(403);
        await request(http)
          .post(`/matching/promotions/${ask!.id}/reject`)
          .set(as(who))
          .send({ note: 'no thanks' })
          .expect(403);
      }
      expect((await policy(territories[0].territoryId)).mode).toBe('RULES');
    });

    it('approving switches the territory to the learned ranker, in one step, on the record', async () => {
      const { territoryId } = territories[0];
      const ask = await pending(territoryId);
      const res = await request(http)
        .post(`/matching/promotions/${ask!.id}/approve`)
        .set(as(ops))
        .send({ note: 'figures look right' })
        .expect(200);
      expect(res.body).toMatchObject({
        status: 'APPROVED',
        decisionNote: 'figures look right',
      });
      const state = await policy(territoryId);
      expect(state).toMatchObject({
        mode: 'LEARNED',
        activeModelId: ask!.modelId,
        rollbackCount: 0,
      });
      expect(state.firstPromotionApprovedAt).not.toBeNull();
      expect(
        (
          await db().matchModel.findUniqueOrThrow({
            where: { id: ask!.modelId },
          })
        ).status,
      ).toBe('ACTIVE');
      expect(await events(territoryId)).toEqual([
        'PROMOTION_REQUESTED',
        'PROMOTION_APPROVED',
      ]);
      const audit = await db().auditLog.findFirstOrThrow({
        where: { action: 'matching.promotion_approved', entityId: ask!.id },
      });
      expect(audit.data).toEqual({ territoryId, modelId: ask!.modelId });
      // The policy endpoint shows it.
      const view = await request(http)
        .get(`/matching/policy/${territoryId}`)
        .set(as(ops))
        .expect(200);
      expect(view.body).toMatchObject({ mode: 'LEARNED', generating: true });
    });

    it('the same person approving again gets the same result; someone else is told it is decided', async () => {
      const done = await db().matchPromotion.findFirstOrThrow({
        where: { territoryId: territories[0].territoryId, status: 'APPROVED' },
      });
      await request(http)
        .post(`/matching/promotions/${done.id}/approve`)
        .set(as(ops))
        .send({})
        .expect(200);
      const other = await request(http)
        .post(`/matching/promotions/${done.id}/approve`)
        .set(as(ops2))
        .send({})
        .expect(409);
      expect(other.body).toMatchObject({ code: 'PROMOTION_ALREADY_DECIDED' });
      expect(await events(territories[0].territoryId)).toHaveLength(2);
    });

    it('rejecting needs a reason and leaves the territory on rules', async () => {
      const { territoryId } = territories[1];
      const ask = await pending(territoryId);
      await request(http)
        .post(`/matching/promotions/${ask!.id}/reject`)
        .set(as(ops))
        .send({})
        .expect(400);
      await request(http)
        .post(`/matching/promotions/${ask!.id}/reject`)
        .set(as(ops))
        .send({ note: 'want another month of data' })
        .expect(200);
      expect((await policy(territoryId)).mode).toBe('RULES');
      expect(await pending(territoryId)).toBeNull();
      expect(await events(territoryId)).toEqual([
        'PROMOTION_REQUESTED',
        'PROMOTION_REJECTED',
      ]);
    });

    it('a request for a territory that is no longer on rules is refused whole', async () => {
      const { territoryId } = territories[2];
      const ask = await pending(territoryId);
      const state = await policy(territoryId);
      await request(http)
        .patch(`/matching/policy/${territoryId}`)
        .set(as(root))
        .send({ expectedVersion: state.version, mode: 'OFF' })
        .expect(200);
      const res = await request(http)
        .post(`/matching/promotions/${ask!.id}/approve`)
        .set(as(ops))
        .send({})
        .expect(409);
      expect(res.body).toMatchObject({ code: 'TERRITORY_NOT_ON_RULES' });
      // Nothing was claimed: the request is still open.
      expect((await pending(territoryId))!.id).toBe(ask!.id);
      expect((await policy(territoryId)).mode).toBe('OFF');
    });
  });

  describe('a promoted territory', () => {
    /** Fresh candidates and requirements in a territory, for the generator. */
    async function fresh(territoryId: string, n: number) {
      return withGlobalScope(db(), async (tx) => {
        for (let i = 0; i < 12; i++)
          await tx.candidate.create({
            data: {
              name: `Serve E2E ${RUN}-${++serial}`,
              phone: `+9188${RUN}${String(serial).padStart(4, '0')}`.slice(
                0,
                15,
              ),
              territoryId,
              status: 'APPROVED',
              approvedAt: ago(30 + i),
              languages: i % 2 ? ['kn', 'hi', 'en'] : ['kn'],
              totalExpMonths: 24 + 6 * i,
              relevantExpMonths: i % 3 ? 60 : 0,
              score: 300 + 40 * i,
              city: 'Hubballi',
            },
          });
        const ids = [];
        for (let i = 0; i < n; i++)
          ids.push(
            (
              await tx.requirement.create({
                data: {
                  orgId,
                  roleTitle: `Serve Req ${RUN}-${++serial}`,
                  headcount: 1,
                  territoryId,
                  city: 'Hubballi',
                },
              })
            ).id,
          );
        return ids;
      });
    }

    it('serves the learned ranker to most requirements and the rules to its holdout', async () => {
      const { territoryId } = territories[0];
      // Enough candidates that each requirement is not starved by the cap.
      await db().matchPolicyState.update({
        where: { territoryId },
        data: { maxOpenPerCandidate: 10 },
      });
      const requirementIds = await fresh(territoryId, 12);
      const arms = new Map<string, number>();
      for (const id of requirementIds) {
        const out = await generateForRequirement(db(), id, {
          now: NOW,
          trigger: 'test',
          seed: seedOf(id),
        });
        if (out.status !== 'generated') continue;
        arms.set(out.arm, (arms.get(out.arm) ?? 0) + 1);
      }
      expect(arms.get('LEARNED') ?? 0).toBeGreaterThan(0);
      expect(arms.get('RULES') ?? 0).toBe(0); // outside the holdout, nothing is plain rules
      expect(
        (arms.get('LEARNED') ?? 0) + (arms.get('RULES_HOLDOUT') ?? 0),
      ).toBe(12);

      const state = await policy(territoryId);
      const learned = await db().matchSlate.findFirstOrThrow({
        where: { territoryId, arm: 'LEARNED' },
        include: { items: { orderBy: { baseRank: 'asc' } } },
      });
      expect(learned).toMatchObject({
        modelId: state.activeModelId,
        policyVersion: 'rules-v1+linear-v1',
      });
      // A share of the correction, by the territory's own settled outcomes.
      expect(learned.alpha).toBeGreaterThan(0);
      expect(learned.alpha).toBeLessThan(1);
      // Ordered by the learned score, which is not the rules' score ...
      const policyScores = learned.items.map((i) => i.policyScore!);
      expect([...policyScores].sort((a, b) => b - a)).toEqual(policyScores);
      expect(learned.items.some((i) => i.policyScore !== i.ruleScore)).toBe(
        true,
      );
      // ... but only among the candidates the rules retrieved.
      expect(learned.retrievalSize).toBeLessThanOrEqual(learned.k * 3);

      const holdout = await db().matchSlate.findFirst({
        where: { territoryId, arm: 'RULES_HOLDOUT', generatedAt: NOW },
        include: { items: true },
      });
      if (holdout) {
        expect(holdout).toMatchObject({
          modelId: null,
          alpha: 0,
          policyVersion: 'rules-v1',
        });
        expect(holdout.items.every((i) => i.policyScore === i.ruleScore)).toBe(
          true,
        );
      }
    });

    it('a model that fails its checksum ranks nobody: rules draw the slate, and the territory is taken back', async () => {
      const { territoryId } = territories[0];
      const good = await db().matchModel.findUniqueOrThrow({
        where: { id: goodModelId },
      });
      // A model whose stored checksum does not match its artefact.
      const tampered = await db().matchModel.create({
        data: {
          createdAt: NOW,
          kind: good.kind,
          trainerVersion: good.trainerVersion,
          featureSchemaVersion: good.featureSchemaVersion,
          dataCutoff: good.dataCutoff,
          trainRows: good.trainRows,
          datasetHash: good.datasetHash,
          artefact: good.artefact as object,
          artefactSha256: 'f'.repeat(64),
        },
      });
      await db().matchPolicyState.update({
        where: { territoryId },
        data: { activeModelId: tampered.id },
      });

      const [requirementId] = await fresh(territoryId, 1);
      // Whichever arm this requirement falls in, it is not the learned one.
      const out = await generateForRequirement(db(), requirementId, {
        now: NOW,
        trigger: 'test',
        seed: seedOf('tampered'),
      });
      expect(out).toMatchObject({ status: 'generated' });
      if (out.status === 'generated') expect(out.arm).not.toBe('LEARNED');

      const outcome = await runMonitor(db(), NOW);
      expect(outcome.rolledBack).toContainEqual({
        territoryId,
        reasons: ['MODEL_UNUSABLE'],
      });
      const state = await policy(territoryId);
      expect(state).toMatchObject({
        mode: 'RULES',
        rollbackCount: 1,
        lastRollbackAt: NOW,
      });
      expect(await events(territoryId)).toContain('ROLLED_BACK');
      const audit = await db().auditLog.findFirstOrThrow({
        where: { action: 'matching.rolled_back', entityId: territoryId },
      });
      expect(audit).toMatchObject({
        visibility: 'ADMIN',
        actorId: 'worker:matcher',
      });
      expect(audit.data).toMatchObject({ reasons: ['MODEL_UNUSABLE'] });
      // Running it again does nothing: the territory is on rules.
      expect(
        (await runMonitor(db(), NOW)).rolledBack.filter(
          (r) => r.territoryId === territoryId,
        ),
      ).toEqual([]);
    });
  });

  describe('a learned ranker that does worse than the holdout', () => {
    it('is rolled back by the monthly comparison, once', async () => {
      const made = await seedOtherCentre();
      const { territoryId } = made;
      const model = await db().matchModel.findUniqueOrThrow({
        where: { id: goodModelId },
      });
      await db().matchPolicyState.create({
        data: {
          territoryId,
          mode: 'LEARNED',
          activeModelId: model.id,
          firstPromotionApprovedAt: ago(100),
          firstPromotionApprovedById: staffId,
        },
      });
      // December 2027, the month just ended: the learned arm is accepted
      // far less often than the territory's own holdout.
      await deploy(territoryId, {
        slates: 70,
        fromDaysAgo: 44,
        toDaysAgo: 16,
        signal: 0,
        label: 'bad-learned',
        arm: 'LEARNED',
        acceptShift: -2.5,
      });
      await deploy(territoryId, {
        slates: 70,
        fromDaysAgo: 44,
        toDaysAgo: 16,
        signal: 0,
        label: 'bad-holdout',
        arm: 'RULES_HOLDOUT',
        acceptShift: 1,
      });

      const outcome = await runMonitor(db(), NOW);
      const mine = outcome.rolledBack.find(
        (r) => r.territoryId === territoryId,
      );
      expect(mine?.reasons).toContain('ACCEPT_RATE_WORSE');
      expect(await policy(territoryId)).toMatchObject({
        mode: 'RULES',
        rollbackCount: 1,
      });
      const run = await db().matchRun.findUniqueOrThrow({
        where: {
          kind_period: { kind: `monitor:${territoryId}`, period: '2027-12' },
        },
      });
      const stats = run.result as {
        LEARNED: { decided: number };
        RULES_HOLDOUT: { decided: number };
      };
      expect(stats.LEARNED.decided).toBeGreaterThanOrEqual(100);
      expect(stats.RULES_HOLDOUT.decided).toBeGreaterThanOrEqual(100);
    });

    it('arms that do alike are left alone, and compared only once a month', async () => {
      const made = await seedOtherCentre();
      const { territoryId } = made;
      const model = await db().matchModel.findUniqueOrThrow({
        where: { id: goodModelId },
      });
      await db().matchPolicyState.create({
        data: { territoryId, mode: 'LEARNED', activeModelId: model.id },
      });
      await deploy(territoryId, {
        slates: 70,
        fromDaysAgo: 44,
        toDaysAgo: 16,
        signal: 0,
        label: 'ok-learned',
        arm: 'LEARNED',
      });
      await deploy(territoryId, {
        slates: 70,
        fromDaysAgo: 44,
        toDaysAgo: 16,
        signal: 0,
        label: 'ok-holdout',
        arm: 'RULES_HOLDOUT',
      });
      const first = await runMonitor(db(), NOW);
      expect(first.rolledBack.some((r) => r.territoryId === territoryId)).toBe(
        false,
      );
      expect((await policy(territoryId)).mode).toBe('LEARNED');
      // A later run in the same month does not compare again.
      const before = await db().matchRun.findUniqueOrThrow({
        where: {
          kind_period: { kind: `monitor:${territoryId}`, period: '2027-12' },
        },
      });
      await runMonitor(db(), new Date(NOW.getTime() + DAY));
      const after = await db().matchRun.findUniqueOrThrow({
        where: {
          kind_period: { kind: `monitor:${territoryId}`, period: '2027-12' },
        },
      });
      expect(after.finishedAt).toEqual(before.finishedAt);
    });
  });

  describe('a territory where the matcher keeps failing', () => {
    it('is taken back to rules, and the model it served is no longer marked as serving', async () => {
      const made = await seedOtherCentre();
      const { territoryId } = made;
      const other = await seedOtherCentre();
      // A model of its own, served by this territory and one other.
      const base = await db().matchModel.findUniqueOrThrow({
        where: { id: goodModelId },
      });
      const model = await db().matchModel.create({
        data: {
          createdAt: NOW,
          kind: base.kind,
          trainerVersion: base.trainerVersion,
          featureSchemaVersion: base.featureSchemaVersion,
          dataCutoff: base.dataCutoff,
          trainRows: base.trainRows,
          datasetHash: base.datasetHash,
          artefact: base.artefact as object,
          artefactSha256: base.artefactSha256,
          status: 'ACTIVE',
        },
      });
      for (const id of [territoryId, other.territoryId])
        await db().matchPolicyState.create({
          data: { territoryId: id, mode: 'LEARNED', activeModelId: model.id },
        });
      // Ten failed generations in the last week, and not one slate.
      await db().matchPolicyEvent.createMany({
        data: Array.from({ length: 10 }, (_, i) => ({
          territoryId,
          at: ago(i / 2),
          kind: 'GENERATION_FAILED',
          actorType: 'service',
          actorId: 'worker:matcher',
        })),
      });
      const outcome = await runMonitor(db(), NOW);
      expect(outcome.rolledBack).toContainEqual({
        territoryId,
        reasons: ['GENERATION_ERRORS'],
      });
      expect((await policy(territoryId)).mode).toBe('RULES');
      // The other territory still serves it.
      expect(
        (await db().matchModel.findUniqueOrThrow({ where: { id: model.id } }))
          .status,
      ).toBe('ACTIVE');
      // A person takes that one off the learned ranker: now nobody serves it.
      await request(http)
        .patch(`/matching/policy/${other.territoryId}`)
        .set(as(root))
        .send({ expectedVersion: 1, mode: 'RULES' })
        .expect(200);
      expect(
        (await db().matchModel.findUniqueOrThrow({ where: { id: model.id } }))
          .status,
      ).toBe('CANDIDATE');
    });

    it('nine failures, or failures that are a small share of what it generated, are not enough', async () => {
      const made = await seedOtherCentre();
      const { territoryId } = made;
      await db().matchPolicyState.create({
        data: { territoryId, mode: 'LEARNED', activeModelId: goodModelId },
      });
      await db().matchPolicyEvent.createMany({
        data: Array.from({ length: 9 }, (_, i) => ({
          territoryId,
          at: ago(i / 2),
          kind: 'GENERATION_FAILED',
          actorType: 'service',
          actorId: 'worker:matcher',
        })),
      });
      expect(
        (await runMonitor(db(), NOW)).rolledBack.some(
          (r) => r.territoryId === territoryId,
        ),
      ).toBe(false);
      expect((await policy(territoryId)).mode).toBe('LEARNED');
    });
  });

  describe('what a person decided, the matcher does not undo', () => {
    it('a territory taken off the learned ranker by hand needs approval again', async () => {
      const made = await seedOtherCentre();
      const { territoryId } = made;
      const model = await db().matchModel.findUniqueOrThrow({
        where: { id: goodModelId },
      });
      await db().matchPolicyState.create({
        data: {
          territoryId,
          mode: 'LEARNED',
          activeModelId: model.id,
          firstPromotionApprovedAt: ago(100),
          firstPromotionApprovedById: staffId,
        },
      });
      const res = await request(http)
        .patch(`/matching/policy/${territoryId}`)
        .set(as(root))
        .send({ expectedVersion: 1, mode: 'RULES' })
        .expect(200);
      expect(res.body).toMatchObject({ mode: 'RULES' });
      const state = await policy(territoryId);
      // Without this the next passing model would be promoted here with
      // nobody asked: the approval on record was for a ranker a person has
      // since switched off.
      expect(state.firstPromotionApprovedAt).toBeNull();
      expect(state.firstPromotionApprovedById).toBeNull();
      expect(await events(territoryId)).toEqual(['DEMOTED']);
    });

    it('a request that a later look does not support is withdrawn, and can no longer be approved', async () => {
      const { territoryId } = territories[2];
      const stale = await pending(territoryId);
      expect(stale).not.toBeNull();
      // A look much later: the window it judges on holds no showings, so it
      // cannot pass.
      const later = new Date(NOW.getTime() + 400 * DAY);
      const outcome = await runLearningCycle(db(), {
        now: later,
        seed: seedOf('cycle-late'),
      });
      expect(outcome).toMatchObject({
        status: 'evaluated',
        look: 2,
        passed: false,
      });
      if (outcome.status === 'evaluated')
        expect(outcome.reasons).toContain('TOO_FEW_OBSERVED');
      expect(await pending(territoryId)).toBeNull();
      expect(
        (
          await db().matchPromotion.findUniqueOrThrow({
            where: { id: stale!.id },
          })
        ).status,
      ).toBe('SUPERSEDED');
      const res = await request(http)
        .post(`/matching/promotions/${stale!.id}/approve`)
        .set(as(ops))
        .send({})
        .expect(409);
      expect(res.body).toMatchObject({ code: 'PROMOTION_ALREADY_DECIDED' });
    });

    it('a monthly job that died is taken up again; one that finished or is running is not', async () => {
      const period = '2031-01';
      const at = new Date('2031-01-02T00:00:00Z');
      expect(await claimRun(db(), 'test-run', period, at)).toBe(true);
      // Still running, as far as anyone can tell.
      expect(
        await claimRun(
          db(),
          'test-run',
          period,
          new Date(at.getTime() + 60_000),
        ),
      ).toBe(false);
      // Seven hours on, with no result: it died.
      const retry = new Date(at.getTime() + 7 * 3_600_000);
      expect(await claimRun(db(), 'test-run', period, retry)).toBe(true);
      await db().matchRun.update({
        where: { kind_period: { kind: 'test-run', period } },
        data: { finishedAt: retry },
      });
      expect(
        await claimRun(
          db(),
          'test-run',
          period,
          new Date(retry.getTime() + 9 * 3_600_000),
        ),
      ).toBe(false);
    });

    it('a reader who may only look sees the pooled figures of an evaluation, not each territory’s', async () => {
      const forOps = await request(http)
        .get('/matching/evaluations')
        .set(as(ops))
        .expect(200);
      const forManager = await request(http)
        .get('/matching/evaluations')
        .set(as(manager))
        .expect(200);
      const oldest = (b: unknown) =>
        (b as { items: { result: Record<string, unknown> }[] }).items.at(-1)!
          .result;
      expect(oldest(forOps.body)).toHaveProperty('perTerritory');
      expect(oldest(forManager.body)).not.toHaveProperty('perTerritory');
      expect(oldest(forManager.body)).toHaveProperty('uplift');
    });
  });

  describe('what the database itself refuses', () => {
    it('changing a model after it is written, or reviving a corrupt one', async () => {
      const model = await db().matchModel.findUniqueOrThrow({
        where: { id: goodModelId },
      });
      await expect(
        db().matchModel.update({
          where: { id: model.id },
          data: { artefact: { weights: [] } },
        }),
      ).rejects.toThrow(/a model is not changed after it is written/);
      await expect(
        db().matchModel.update({
          where: { id: model.id },
          data: { artefactSha256: '0'.repeat(64) },
        }),
      ).rejects.toThrow(/a model is not changed after it is written/);
      const corrupt = await db().matchModel.findFirstOrThrow({
        where: { status: 'CORRUPT' },
      });
      await expect(
        db().matchModel.update({
          where: { id: corrupt.id },
          data: { status: 'ACTIVE' },
        }),
      ).rejects.toThrow(/a corrupt model stays corrupt/);
      await expect(
        db().matchModel.delete({ where: { id: model.id } }),
      ).rejects.toThrow(/never deleted/);
    });

    it('rewriting a verdict', async () => {
      const evaluation = await db().matchEvaluation.findFirstOrThrow();
      await expect(
        db().matchEvaluation.update({
          where: { id: evaluation.id },
          data: { passed: !evaluation.passed },
        }),
      ).rejects.toThrow(/append-only/);
    });

    it('deciding a request twice, or two open requests for one territory', async () => {
      const decided = await db().matchPromotion.findFirstOrThrow({
        where: { status: 'REJECTED' },
      });
      await expect(
        db().matchPromotion.update({
          where: { id: decided.id },
          data: { status: 'APPROVED' },
        }),
      ).rejects.toThrow(/decided once/);
      const open = await db().matchPromotion.create({
        data: {
          territoryId: decided.territoryId,
          modelId: decided.modelId,
          evaluationId: decided.evaluationId,
          openKey: `promo:${decided.territoryId}`,
          requestedAt: NOW,
        },
      });
      await expect(
        db().matchPromotion.create({
          data: {
            territoryId: open.territoryId,
            modelId: open.modelId,
            evaluationId: open.evaluationId,
            openKey: open.openKey,
            requestedAt: NOW,
          },
        }),
      ).rejects.toMatchObject({ code: 'P2002' });
    });

    it('an approval with nobody behind it', async () => {
      const open = await db().matchPromotion.findFirstOrThrow({
        where: { status: 'PENDING' },
      });
      await expect(
        db().matchPromotion.update({
          where: { id: open.id },
          data: { status: 'APPROVED', decidedAt: NOW, openKey: null },
        }),
      ).rejects.toThrow(/MatchPromotion_shape/);
    });
  });

  it('the audit chain stays intact', async () => {
    const [chain] = await db().$queryRaw<
      { broken: bigint | null }[]
    >`SELECT audit_chain_verify() AS broken`;
    expect(chain.broken).toBeNull();
  });
});
