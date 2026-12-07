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

interface IntakeBody {
  id: string;
  userId: string | null;
  code?: string;
  existing?: { id: string; name: string; status: string }[];
  registeredInApp?: boolean;
}

/**
 * Walk-in intake does not silently create a second profile for a phone.
 *
 * Two profiles for one person can be placed and billed twice. But relatives
 * do share a phone, so the centre may go ahead once it has seen the existing
 * profile and confirmed this is someone else.
 */
describe('walk-in intake: a phone already in use (e2e)', () => {
  let app: INestApplication<App>;
  let http: App;
  let esm: string;
  let otherEsm: string;
  let reviewer: string;
  let territoryId: string;
  let other: { territoryId: string; centreId: string };
  let n = 0;

  const freshPhone = () => `+9192${RUN}${String(++n).padStart(2, '0')}`;

  const intake = (
    phone: string,
    extra: object = {},
    token = esm,
    territory = territoryId,
  ) =>
    request(http)
      .post('/candidates')
      .set('authorization', `Bearer ${token}`)
      .send({
        phone,
        name: `Intake E2E ${n}`,
        territoryId: territory,
        ...extra,
      });

  const profiles = (phone: string) =>
    db().candidate.findMany({ where: { phone } });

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

  it('a second intake for the same phone is refused and shows the existing profile', async () => {
    const phone = freshPhone();
    const first = (await intake(phone).expect(201)).body as IntakeBody;
    const res = await intake(phone).expect(409);
    const body = res.body as IntakeBody;
    expect(body.code).toBe('CANDIDATE_PHONE_IN_USE');
    expect(body.existing).toEqual([
      { id: first.id, name: expect.any(String), status: 'PENDING_REVIEW' },
    ]);
    expect(body.registeredInApp).toBe(false);
    expect(await profiles(phone)).toHaveLength(1);
  });

  it('confirming a different person creates the second profile, and the audit row says so', async () => {
    const phone = freshPhone();
    await intake(phone).expect(201);
    const second = (
      await intake(phone, { confirmDifferentPerson: true }).expect(201)
    ).body as IntakeBody;
    expect(await profiles(phone)).toHaveLength(2);
    const audit = await db().auditLog.findFirstOrThrow({
      where: { action: 'candidate.walk_in_create', entityId: second.id },
    });
    expect(audit.data).toEqual({ confirmedDifferentPerson: true, shared: 1 });
    // The phone number itself is never written to the audit log.
    expect(JSON.stringify(audit.data)).not.toContain(phone);
  });

  it('the confirmation is harmless when the phone is not in use', async () => {
    const phone = freshPhone();
    const res = await intake(phone, { confirmDifferentPerson: true }).expect(
      201,
    );
    const audit = await db().auditLog.findFirstOrThrow({
      where: {
        action: 'candidate.walk_in_create',
        entityId: (res.body as IntakeBody).id,
      },
    });
    expect(audit.data).toBeNull();
  });

  it('a rejected profile does not hold the phone', async () => {
    const phone = freshPhone();
    const first = (await intake(phone).expect(201)).body as IntakeBody;
    await request(http)
      .post(`/review/${first.id}/reject`)
      .set('authorization', `Bearer ${reviewer}`)
      .send({ rationale: 'illegible document' })
      .expect(201);
    await intake(phone).expect(201);
  });

  it('two intakes racing for one phone leave one profile', async () => {
    const phone = freshPhone();
    const [a, b] = await Promise.all([intake(phone), intake(phone)]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(await profiles(phone)).toHaveLength(1);
  });

  describe('a phone whose owner uses the app', () => {
    it('with a profile from the app: refused, without revealing the profile', async () => {
      const phone = freshPhone();
      const token = await otpLogin(app, phone);
      await request(http)
        .get('/candidates/me')
        .set('authorization', `Bearer ${token}`)
        .expect(200);

      const res = await intake(phone).expect(409);
      const body = res.body as IntakeBody;
      expect(body.code).toBe('CANDIDATE_PHONE_IN_USE');
      // The app profile has no territory yet, so the centre may not see it.
      expect(body.existing).toEqual([]);
      expect(body.registeredInApp).toBe(true);

      const second = (
        await intake(phone, { confirmDifferentPerson: true }).expect(201)
      ).body as IntakeBody;
      // A different person: not linked to the phone owner's account.
      expect(second.userId).toBeNull();
    });

    it('with an account but no profile: the intake becomes their profile', async () => {
      const phone = freshPhone();
      await otpLogin(app, phone);
      const account = await db().user.findUniqueOrThrow({ where: { phone } });
      const res = await intake(phone).expect(201);
      expect((res.body as IntakeBody).userId).toBe(account.id);
    });
  });

  it('another territory is not told about the profile, and is not blocked by it', async () => {
    const phone = freshPhone();
    await intake(phone).expect(201);
    const res = await intake(phone, {}, otherEsm, other.territoryId).expect(
      201,
    );
    expect(res.body).not.toHaveProperty('existing');
  });

  it('the audit chain stays intact', async () => {
    const [chain] = await db().$queryRaw<
      { broken: bigint | null }[]
    >`SELECT audit_chain_verify() AS broken`;
    expect(chain.broken).toBeNull();
  });
});
