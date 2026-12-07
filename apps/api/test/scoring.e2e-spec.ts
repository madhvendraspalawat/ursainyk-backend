import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DEFAULT_SCORING_PRESET } from '@ursainyk/db';
import { createApp, db, login, RUN, seedIds, teardown } from './helpers';

/**
 * A candidate is never approved without a score.
 *
 * The engine normalises preset weights by their sum, so a preset whose
 * weights are all zero cannot score anyone. Such a preset is refused at the
 * boundary and by the database, and an approval commits together with its
 * score or not at all.
 */
describe('scoring presets and the score at approval (e2e)', () => {
  let app: INestApplication<App>;
  let http: App;
  let ops: string;
  let esm: string;
  let reviewer: string;
  let territoryId: string;
  let n = 0;

  const ZERO = {
    qualification: 0,
    education: 0,
    totalExp: 0,
    relevantExp: 0,
    language: 0,
    locationFlexibility: 0,
  };

  const putPreset = (name: string, weights: object) =>
    request(http)
      .put('/scoring/presets')
      .set('authorization', `Bearer ${ops}`)
      .send({ name, weights });

  /** A walk-in waiting for review. Synthetic data only. */
  async function pending(): Promise<string> {
    const res = await request(http)
      .post('/candidates')
      .set('authorization', `Bearer ${esm}`)
      .send({
        phone: `+9194${RUN}${String(++n).padStart(2, '0')}`,
        name: `Scoring E2E ${n}`,
        territoryId,
        languages: ['kn', 'hi'],
        qualification: 'Ex-serviceman guard',
        totalExpMonths: 60,
        relevantExpMonths: 36,
        locationFlexible: true,
      })
      .expect(201);
    return (res.body as { id: string }).id;
  }

  const approve = (id: string) =>
    request(http)
      .post(`/review/${id}/approve`)
      .set('authorization', `Bearer ${reviewer}`)
      .send({});

  const activePresets = () =>
    db().scoringPreset.findMany({ where: { active: true } });

  beforeAll(async () => {
    app = await createApp();
    http = app.getHttpServer();
    [ops, esm, reviewer] = await Promise.all([
      login(app, 'ops@dev.local'),
      login(app, 'esm@dev.local'),
      login(app, 'reviewer@dev.local'),
    ]);
    ({ territoryId } = await seedIds());
  });
  afterAll(async () => {
    // Other suites score with the default weights.
    await putPreset('default-v1', DEFAULT_SCORING_PRESET.weights).expect(200);
    await teardown(app);
  });

  describe('presets', () => {
    it('a preset whose weights are all zero is refused, and the active preset is untouched', async () => {
      const before = await activePresets();
      await putPreset('zero', ZERO).expect(400);
      expect(await activePresets()).toEqual(before);
    });

    it('weights are relative: they need not sum to 100', async () => {
      const res = await putPreset(`relative-${RUN}`, {
        ...ZERO,
        qualification: 1,
        totalExp: 3,
      }).expect(200);
      const active = await activePresets();
      expect(active.map((p) => p.id)).toEqual([
        (res.body as { id: string }).id,
      ]);
    });
  });

  describe('approval', () => {
    it('approval returns the candidate already scored, and the event is queued with it', async () => {
      const id = await pending();
      const res = await approve(id).expect(201);
      const body = res.body as { status: string; score: number };
      expect(body.status).toBe('APPROVED');
      expect(body.score).toBeGreaterThan(0);
      expect(body.score).toBeLessThanOrEqual(900);
      const events = await db().outbox.findMany({
        where: {
          eventType: 'candidate.approved',
          payload: { path: ['candidateId'], equals: id },
        },
      });
      expect(events).toHaveLength(1);
    });

    it('with no usable preset the approval does not happen: no status change, no event', async () => {
      const id = await pending();
      const [live] = await activePresets();
      await db().scoringPreset.update({
        where: { id: live.id },
        data: { active: false },
      });
      try {
        const res = await approve(id);
        expect(res.status).toBeGreaterThanOrEqual(400);
        const row = await db().candidate.findUniqueOrThrow({ where: { id } });
        expect(row.status).toBe('PENDING_REVIEW');
        expect(row.score).toBeNull();
        expect(
          await db().outbox.count({
            where: {
              eventType: 'candidate.approved',
              payload: { path: ['candidateId'], equals: id },
            },
          }),
        ).toBe(0);
      } finally {
        await db().scoringPreset.update({
          where: { id: live.id },
          data: { active: true },
        });
      }
      // The same candidate can be approved once a preset is active again.
      const ok = await approve(id).expect(201);
      expect((ok.body as { score: number }).score).toBeGreaterThan(0);
    });

    it('saving a preset scores approved candidates that were left without a score', async () => {
      const id = await pending();
      await approve(id).expect(201);
      // The state the old failure left behind: approved, no score.
      await db().candidate.update({
        where: { id },
        data: { score: null, scoreBreakdown: undefined },
      });
      const res = await putPreset(
        `heal-${RUN}`,
        DEFAULT_SCORING_PRESET.weights,
      ).expect(200);
      const row = await db().candidate.findUniqueOrThrow({ where: { id } });
      expect(row.score).toBeGreaterThan(0);
      expect(row.scoreBreakdown).toMatchObject({
        presetId: (res.body as { id: string }).id,
      });
    });
  });

  describe('what the database itself refuses', () => {
    it('an active preset whose weights sum to zero', async () => {
      await expect(
        db().scoringPreset.create({
          data: { name: `db-zero-${RUN}`, weights: ZERO, active: true },
        }),
      ).rejects.toThrow(/ScoringPreset_active_weights_positive/);
    });

    it('switching an all-zero preset on', async () => {
      // History may hold one: only the active preset is constrained.
      const old = await db().scoringPreset.create({
        data: { name: `db-zero-old-${RUN}`, weights: ZERO, active: false },
      });
      await expect(
        db().scoringPreset.update({
          where: { id: old.id },
          data: { active: true },
        }),
      ).rejects.toThrow(/ScoringPreset_active_weights_positive/);
    });
  });

  it('the audit chain stays intact', async () => {
    const [row] = await db().$queryRaw<
      { broken: bigint | null }[]
    >`SELECT audit_chain_verify() AS broken`;
    expect(row.broken).toBeNull();
  });
});
