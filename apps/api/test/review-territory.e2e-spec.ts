import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  createApp,
  db,
  login,
  otpLogin,
  RUN,
  seedIds,
  seedOtherCentre,
  seedPortalUser,
  teardown,
} from './helpers';

interface CandidateBody {
  id: string;
  status: string;
  territoryId: string | null;
  approvedAt: string | null;
  score: number | null;
  code?: string;
}

/**
 * An approved candidate always belongs to a territory.
 *
 * Matching is by territory. A candidate taken in at a centre has the centre's
 * territory; one who registered in the app has none, and would never be
 * suggested. So the Reviewer names the territory when approving such a
 * candidate, and approval does not move a candidate who already has one.
 */
describe('territory at approval (e2e)', () => {
  let app: INestApplication<App>;
  let http: App;
  let esm: string;
  let otherEsm: string;
  let reviewer: string;
  let territoryId: string;
  let other: { territoryId: string; centreId: string };
  let n = 0;

  const phone = () => `+9193${RUN}${String(++n).padStart(2, '0')}`;

  /** Registers in the app, fills the profile and submits it. Synthetic data only. */
  async function selfRegistered(): Promise<string> {
    const token = await otpLogin(app, phone());
    const auth = { authorization: `Bearer ${token}` };
    await request(http)
      .patch('/candidates/me')
      .set(auth)
      .send({
        name: `Territory E2E ${n}`,
        languages: ['hi', 'en'],
        qualification: 'Ex-serviceman driver',
        totalExpMonths: 48,
        relevantExpMonths: 24,
      })
      .expect(200);
    const res = await request(http)
      .post('/candidates/me/submit')
      .set(auth)
      .expect(201);
    const body = res.body as CandidateBody;
    expect(body.territoryId).toBeNull();
    return body.id;
  }

  async function walkIn(): Promise<string> {
    const res = await request(http)
      .post('/candidates')
      .set('authorization', `Bearer ${esm}`)
      .send({ phone: phone(), name: `Territory E2E ${n}`, territoryId })
      .expect(201);
    return (res.body as CandidateBody).id;
  }

  const approve = (id: string, body: object = {}) =>
    request(http)
      .post(`/review/${id}/approve`)
      .set('authorization', `Bearer ${reviewer}`)
      .send(body);

  const row = (id: string) =>
    db().candidate.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    app = await createApp();
    http = app.getHttpServer();
    ({ territoryId } = await seedIds());
    other = await seedOtherCentre();
    const otherUser = await seedPortalUser({
      roles: ['ESM_CENTRE'],
      centreId: other.centreId,
    });
    [esm, otherEsm, reviewer] = await Promise.all([
      login(app, 'esm@dev.local'),
      login(app, otherUser.email),
      login(app, 'reviewer@dev.local'),
    ]);
  });
  afterAll(async () => {
    await teardown(app);
  });

  describe('a candidate who registered in the app', () => {
    it('cannot be approved without a territory, and nothing changes', async () => {
      const id = await selfRegistered();
      const res = await approve(id).expect(400);
      expect((res.body as CandidateBody).code).toBe('TERRITORY_REQUIRED');
      const after = await row(id);
      expect(after.status).toBe('PENDING_REVIEW');
      expect(after.approvedAt).toBeNull();
      expect(after.score).toBeNull();
    });

    it('is refused a territory that does not exist or is switched off', async () => {
      const id = await selfRegistered();
      const unknown = await approve(id, {
        territoryId: '00000000-0000-4000-8000-000000000000',
      }).expect(400);
      expect((unknown.body as CandidateBody).code).toBe('TERRITORY_UNKNOWN');

      const closed = await db().territory.create({
        data: { code: `OFF-${RUN}`, name: 'Switched off', active: false },
      });
      const off = await approve(id, { territoryId: closed.id }).expect(400);
      expect((off.body as CandidateBody).code).toBe('TERRITORY_UNKNOWN');
      expect((await row(id)).status).toBe('PENDING_REVIEW');
    });

    it('is approved into the territory the Reviewer names, scored, and visible to that territory only', async () => {
      const id = await selfRegistered();
      const res = await approve(id, { territoryId }).expect(201);
      const body = res.body as CandidateBody;
      expect(body.status).toBe('APPROVED');
      expect(body.territoryId).toBe(territoryId);
      expect(body.approvedAt).not.toBeNull();
      expect(body.score).toBeGreaterThan(0);

      await request(http)
        .get(`/candidates/${id}`)
        .set('authorization', `Bearer ${esm}`)
        .expect(200);
      await request(http)
        .get(`/candidates/${id}`)
        .set('authorization', `Bearer ${otherEsm}`)
        .expect(404);

      const audit = await db().auditLog.findFirstOrThrow({
        where: { action: 'candidate.approve', entityId: id },
      });
      expect(audit.data).toEqual({ territoryAssigned: territoryId });
    });

    it('can be rejected without a territory', async () => {
      const id = await selfRegistered();
      await request(http)
        .post(`/review/${id}/reject`)
        .set('authorization', `Bearer ${reviewer}`)
        .send({ rationale: 'illegible document' })
        .expect(201);
      const after = await row(id);
      expect(after.status).toBe('REJECTED');
      expect(after.territoryId).toBeNull();
      expect(after.approvedAt).toBeNull();
    });
  });

  describe('a candidate taken in at a centre', () => {
    it('is approved as before, with no territory in the request', async () => {
      const id = await walkIn();
      const res = await approve(id).expect(201);
      const body = res.body as CandidateBody;
      expect(body.territoryId).toBe(territoryId);
      expect(body.approvedAt).not.toBeNull();
    });

    it('is not moved by approval: a different territory is refused, the same one accepted', async () => {
      const moved = await walkIn();
      const res = await approve(moved, {
        territoryId: other.territoryId,
      }).expect(409);
      expect((res.body as CandidateBody).code).toBe('TERRITORY_ALREADY_SET');
      const after = await row(moved);
      expect(after.status).toBe('PENDING_REVIEW');
      expect(after.territoryId).toBe(territoryId);

      await approve(moved, { territoryId }).expect(201);
    });
  });

  it('the audit chain stays intact', async () => {
    const [chain] = await db().$queryRaw<
      { broken: bigint | null }[]
    >`SELECT audit_chain_verify() AS broken`;
    expect(chain.broken).toBeNull();
  });
});
