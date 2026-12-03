import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  createApp,
  db,
  DEV_PASSWORD,
  otpLogin,
  RUN,
  seedIds,
  teardown,
} from './helpers';
import { codeFor, seedUser, wrongCodeFor } from './seed-users';

interface Pair {
  accessToken: string;
  refreshToken: string;
}

/**
 * ADR-0018: two-factor for head-office roles, as production runs it
 * (enforcement on). An authenticator is enrolled with a token that proves
 * control of the user's mailbox, can only be replaced by proving the current
 * one, and is cleared only by a Super Admin. Every user here is this
 * suite's own.
 */
describe('head-office two-factor, enforced (e2e)', () => {
  let app: INestApplication<App>;
  let http: App;
  let superAdmin: { id: string; email: string; secret: string };
  let superToken: string;

  const login = (email: string, totp?: string, password = DEV_PASSWORD) =>
    request(http)
      .post('/auth/login')
      .send({ email, password, ...(totp && { totp }) });

  const refresh = (refreshToken: string) =>
    request(http).post('/auth/refresh').send({ refreshToken });

  /** The token in the most recent set-password link emailed to a user. */
  const setPasswordToken = async (userId: string): Promise<string> => {
    const row = await db().outbox.findFirstOrThrow({
      where: {
        eventType: 'user.invited',
        payload: { path: ['userId'], equals: userId },
      },
      orderBy: { at: 'desc' },
    });
    return (row.payload as { link: string }).link.split('token=')[1];
  };

  const setPassword = (token: string, newPassword: string) =>
    request(http).post('/auth/password/set').send({ token, newPassword });

  const credential = (userId: string) =>
    db().credential.findUniqueOrThrow({ where: { userId } });

  /** Create a user through the API, as a Super Admin would. */
  const invite = async (roles: string[], centreId?: string) => {
    const email = `inv-${RUN}-${Math.random().toString(36).slice(2, 8)}@e2e.local`;
    const res = await request(http)
      .post('/identity/users')
      .set('authorization', `Bearer ${superToken}`)
      .send({
        email,
        name: 'Invited E2E',
        roles,
        ...(centreId && { centreId }),
      })
      .expect(201);
    return { id: (res.body as { id: string }).id, email };
  };

  /** Invite, set a password, and enrol an authenticator; returns the secret. */
  const inviteAndEnrol = async (roles: string[]) => {
    const user = await invite(roles);
    const password = `pw-${RUN}-first`;
    const set = await setPassword(
      await setPasswordToken(user.id),
      password,
    ).expect(200);
    const enrollmentToken = (set.body as { mfaEnrollmentToken: string })
      .mfaEnrollmentToken;
    const start = await request(http)
      .post('/auth/totp/enrollment/start')
      .send({ enrollmentToken })
      .expect(200);
    const secret = (start.body as { secret: string }).secret;
    await request(http)
      .post('/auth/totp/enrollment/complete')
      .send({ enrollmentToken, code: codeFor(secret) })
      .expect(204);
    return { ...user, password, secret, enrollmentToken };
  };

  beforeAll(async () => {
    app = await createApp({ env: { adminMfaEnforce: true } });
    http = app.getHttpServer();
    const seeded = await seedUser({ roles: ['SUPER_ADMIN'], enrolled: true });
    superAdmin = { ...seeded, secret: seeded.secret! };
    const res = await login(
      superAdmin.email,
      codeFor(superAdmin.secret),
    ).expect(200);
    superToken = (res.body as Pair).accessToken;
  });
  afterAll(async () => {
    await teardown(app);
  });

  describe('enrolment', () => {
    it('a head-office user with no authenticator cannot log in, and is told why', async () => {
      const user = await seedUser({ roles: ['FINANCE'] });
      const res = await login(user.email).expect(401);
      expect(res.body).toMatchObject({ code: 'MFA_ENROLLMENT_REQUIRED' });
      expect((res.body as Partial<Pair>).accessToken).toBeUndefined();
    });

    it('invite → set password → enrol with the emailed token → log in with a code', async () => {
      const user = await inviteAndEnrol(['OPS']);
      await login(user.email, undefined, user.password).expect(401); // code needed
      const ok = await login(
        user.email,
        codeFor(user.secret),
        user.password,
      ).expect(200);
      expect((ok.body as Pair).accessToken).toBeDefined();
      expect((await credential(user.id)).totpVerifiedAt).not.toBeNull();
    });

    it('the enrolment token is used up by enrolling, and expires', async () => {
      const used = await inviteAndEnrol(['REVIEWER']);
      await request(http)
        .post('/auth/totp/enrollment/start')
        .send({ enrollmentToken: used.enrollmentToken })
        .expect(401);

      const user = await invite(['REVIEWER']);
      const set = await setPassword(
        await setPasswordToken(user.id),
        `pw-${RUN}-exp`,
      ).expect(200);
      const enrollmentToken = (set.body as { mfaEnrollmentToken: string })
        .mfaEnrollmentToken;
      await db().totpEnrollToken.updateMany({
        where: { userId: user.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      await request(http)
        .post('/auth/totp/enrollment/start')
        .send({ enrollmentToken })
        .expect(401);
    });

    it('a wrong code does not complete enrolment; the token still works for the right one', async () => {
      const user = await invite(['SALES_BD']);
      const set = await setPassword(
        await setPasswordToken(user.id),
        `pw-${RUN}-wrong`,
      ).expect(200);
      const enrollmentToken = (set.body as { mfaEnrollmentToken: string })
        .mfaEnrollmentToken;
      const start = await request(http)
        .post('/auth/totp/enrollment/start')
        .send({ enrollmentToken })
        .expect(200);
      const secret = (start.body as { secret: string }).secret;
      await request(http)
        .post('/auth/totp/enrollment/complete')
        .send({ enrollmentToken, code: wrongCodeFor(secret) })
        .expect(401);
      expect((await credential(user.id)).totpVerifiedAt).toBeNull();
      await request(http)
        .post('/auth/totp/enrollment/complete')
        .send({ enrollmentToken, code: codeFor(secret) })
        .expect(204);
    });

    it('a centre user needs no authenticator: no token, password-only login', async () => {
      const { centreId } = await seedIds();
      const user = await invite(['ESM_CENTRE'], centreId);
      const password = `pw-${RUN}-centre`;
      const set = await setPassword(
        await setPasswordToken(user.id),
        password,
      ).expect(200);
      expect(set.body).toEqual({ mfaEnrollmentToken: null });
      await login(user.email, undefined, password).expect(200);
    });

    it('resetting a password does not hand out a way to replace an existing authenticator', async () => {
      const user = await inviteAndEnrol(['FINANCE']);
      await request(http)
        .post(`/identity/users/${user.id}/reset-password`)
        .set('authorization', `Bearer ${superToken}`)
        .expect(201);
      const set = await setPassword(
        await setPasswordToken(user.id),
        `pw-${RUN}-reset`,
      ).expect(200);
      expect(set.body).toEqual({ mfaEnrollmentToken: null });
      // The original authenticator is still the one that works.
      await login(user.email, codeFor(user.secret), `pw-${RUN}-reset`).expect(
        200,
      );
    });
  });

  describe('replacing an authenticator from a session', () => {
    it('needs the current code: a stolen session cannot switch two-factor off', async () => {
      const user = await seedUser({ roles: ['OPS'], enrolled: true });
      const session = (
        (await login(user.email, codeFor(user.secret!)).expect(200))
          .body as Pair
      ).accessToken;
      const enrol = (body: object) =>
        request(http)
          .post('/auth/totp/enroll')
          .set('authorization', `Bearer ${session}`)
          .send(body);

      const refused = await enrol({}).expect(409);
      expect(refused.body).toMatchObject({ code: 'MFA_ALREADY_ENROLLED' });
      await enrol({ code: wrongCodeFor(user.secret!) }).expect(401);
      const still = await credential(user.id);
      expect(still.totpSecret).toBe(user.secret);
      expect(still.totpVerifiedAt).not.toBeNull();

      // With the current code it is allowed, and activation ends old sessions.
      const started = await enrol({ code: codeFor(user.secret!) }).expect(200);
      const newSecret = (started.body as { secret: string }).secret;
      expect(newSecret).not.toBe(user.secret);
      await request(http)
        .post('/auth/totp/activate')
        .set('authorization', `Bearer ${session}`)
        .send({ code: codeFor(newSecret) })
        .expect(204);
      await login(user.email, codeFor(newSecret)).expect(200);
    });

    it('candidates have no two-factor to enrol', async () => {
      const candidate = await otpLogin(app, `+9194${RUN}77`);
      await request(http)
        .post('/auth/totp/enroll')
        .set('authorization', `Bearer ${candidate}`)
        .send({})
        .expect(403);
    });
  });

  describe('lost device', () => {
    it('a Super Admin resets it: sessions end, and the user enrols again through their mailbox', async () => {
      const user = await inviteAndEnrol(['FINANCE']);
      const pair = (
        await login(user.email, codeFor(user.secret), user.password).expect(200)
      ).body as Pair;

      const res = await request(http)
        .post(`/identity/users/${user.id}/totp/reset`)
        .set('authorization', `Bearer ${superToken}`)
        .expect(200);
      expect(res.body).toEqual({ invited: true });

      const cleared = await credential(user.id);
      expect(cleared.totpSecret).toBeNull();
      expect(cleared.totpVerifiedAt).toBeNull();
      await refresh(pair.refreshToken).expect(401); // sessions ended
      const blocked = await login(
        user.email,
        codeFor(user.secret),
        user.password,
      ).expect(401);
      expect(blocked.body).toMatchObject({ code: 'MFA_ENROLLMENT_REQUIRED' });
      expect(
        await db().auditLog.count({
          where: {
            action: 'user.totp_reset',
            entityId: user.id,
            actorId: superAdmin.id,
          },
        }),
      ).toBe(1);

      // Back in through the emailed link.
      const password = `pw-${RUN}-after-reset`;
      const set = await setPassword(
        await setPasswordToken(user.id),
        password,
      ).expect(200);
      const enrollmentToken = (set.body as { mfaEnrollmentToken: string })
        .mfaEnrollmentToken;
      const start = await request(http)
        .post('/auth/totp/enrollment/start')
        .send({ enrollmentToken })
        .expect(200);
      const secret = (start.body as { secret: string }).secret;
      await request(http)
        .post('/auth/totp/enrollment/complete')
        .send({ enrollmentToken, code: codeFor(secret) })
        .expect(204);
      await login(user.email, codeFor(secret), password).expect(200);
    });

    it('only a Super Admin can reset, and never their own', async () => {
      const ops = await seedUser({ roles: ['OPS'], enrolled: true });
      const opsToken = (
        (await login(ops.email, codeFor(ops.secret!)).expect(200)).body as Pair
      ).accessToken;
      const target = await seedUser({ roles: ['FINANCE'], enrolled: true });
      await request(http)
        .post(`/identity/users/${target.id}/totp/reset`)
        .set('authorization', `Bearer ${opsToken}`)
        .expect(403);
      await request(http)
        .post(`/identity/users/${superAdmin.id}/totp/reset`)
        .set('authorization', `Bearer ${superToken}`)
        .expect(403);
      expect((await credential(target.id)).totpVerifiedAt).not.toBeNull();
      expect((await credential(superAdmin.id)).totpVerifiedAt).not.toBeNull();
    });
  });

  describe('no head-office session without a second factor, by any route', () => {
    it('granting a head-office role ends the sessions the user already had', async () => {
      const { centreId } = await seedIds();
      const user = await seedUser({ roles: ['ESM_CENTRE'], centreId });
      const pair = (await login(user.email).expect(200)).body as Pair; // password only
      await request(http)
        .post(`/identity/users/${user.id}/roles`)
        .set('authorization', `Bearer ${superToken}`)
        .send({ role: 'SUPER_ADMIN' })
        .expect(204);
      await refresh(pair.refreshToken).expect(401);
      const again = await login(user.email).expect(401);
      expect(again.body).toMatchObject({ code: 'MFA_ENROLLMENT_REQUIRED' });
    });

    it('refresh itself refuses a head-office user with no authenticator', async () => {
      const { centreId } = await seedIds();
      const user = await seedUser({ roles: ['ESM_CENTRE'], centreId });
      const pair = (await login(user.email).expect(200)).body as Pair;
      // The role arrives without the revocation above (as if by another path).
      await db().roleAssignment.create({
        data: { userId: user.id, role: 'FINANCE' },
      });
      const res = await refresh(pair.refreshToken).expect(401);
      expect(res.body).toMatchObject({ code: 'MFA_ENROLLMENT_REQUIRED' });
    });
  });

  describe('lockout', () => {
    it('wrong authenticator codes, after a correct password, lock the account; a missing code does not count', async () => {
      const user = await seedUser({ roles: ['FINANCE'], enrolled: true });
      for (let i = 0; i < 8; i++) await login(user.email).expect(401); // no code: not counted
      await login(user.email, codeFor(user.secret!)).expect(200);

      for (let i = 0; i < 5; i++)
        await login(user.email, wrongCodeFor(user.secret!)).expect(401);
      // Locked: even the right code is refused, with the same answer.
      const locked = await login(user.email, codeFor(user.secret!)).expect(401);
      const wrong = await login(user.email, wrongCodeFor(user.secret!)).expect(
        401,
      );
      expect(locked.body).toEqual(wrong.body);
      expect(
        await db().auditLog.count({
          where: {
            action: 'auth.account_locked',
            entityId: user.id,
            data: { path: ['reason'], equals: 'totp_failures' },
          },
        }),
      ).toBe(1);

      // After the lock runs out the right code works again.
      await db().credential.update({
        where: { userId: user.id },
        data: { totpLockedTil: new Date(Date.now() - 1000) },
      });
      await login(user.email, codeFor(user.secret!)).expect(200);
    });

    it('wrong passwords do not lock at 5; they lock at the ceiling, silently, and raise an alert', async () => {
      const user = await seedUser({ roles: ['OPS'], enrolled: true });
      const wrong = () => login(user.email, undefined, 'not-the-password');
      for (let i = 0; i < 5; i++) await wrong().expect(401);
      // Anyone can type wrong passwords for a known email: 5 must not lock the owner out.
      await login(user.email, codeFor(user.secret!)).expect(200);

      for (let i = 0; i < 20; i++) await wrong().expect(401);
      const lockedRight = await login(user.email, codeFor(user.secret!)).expect(
        401,
      );
      const lockedWrong = await wrong().expect(401);
      // Indistinguishable from a wrong password: the lock is not announced.
      expect(lockedRight.body).toEqual(lockedWrong.body);
      expect(lockedRight.body).toMatchObject({
        message: 'invalid credentials',
      });
      expect(
        await db().auditLog.count({
          where: {
            action: 'auth.account_locked',
            entityId: user.id,
            data: { path: ['reason'], equals: 'password_failures' },
          },
        }),
      ).toBe(1);

      await db().credential.update({
        where: { userId: user.id },
        data: { loginLockedTil: new Date(Date.now() - 1000) },
      });
      await login(user.email, codeFor(user.secret!)).expect(200);
    });

    it('a successful login clears the count', async () => {
      const user = await seedUser({ roles: ['OPS'], enrolled: true });
      for (let i = 0; i < 4; i++)
        await login(user.email, wrongCodeFor(user.secret!)).expect(401);
      await login(user.email, codeFor(user.secret!)).expect(200);
      expect((await credential(user.id)).totpFailures).toBe(0);
      for (let i = 0; i < 4; i++)
        await login(user.email, wrongCodeFor(user.secret!)).expect(401);
      await login(user.email, codeFor(user.secret!)).expect(200); // 4 + 4 never reached 5
    });
  });

  describe('what is recorded', () => {
    it('a failed login for an unknown email stores a keyed hash, never the text typed', async () => {
      const typed = `Typed-${RUN}-not-an-account@e2e.local`;
      await login(typed).expect(401);
      const rows = await db().auditLog.findMany({
        where: { action: 'auth.login_failed', actorId: null },
        orderBy: { id: 'desc' },
        take: 5,
      });
      const row = rows.find(
        (r) => (r.data as { reason?: string }).reason === 'unknown_or_disabled',
      )!;
      expect((row.data as { emailHmac: string }).emailHmac).toMatch(
        /^[0-9a-f]{64}$/,
      );
      const everything = JSON.stringify(
        await db().auditLog.findMany({ orderBy: { id: 'desc' }, take: 200 }),
        (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v),
      );
      expect(everything.toLowerCase()).not.toContain(typed.toLowerCase());
      // The same address hashes the same way, so repeats can be correlated.
      await login(typed.toUpperCase()).expect(401);
      const again = await db().auditLog.findFirstOrThrow({
        where: { action: 'auth.login_failed', actorId: null },
        orderBy: { id: 'desc' },
      });
      expect((again.data as { emailHmac: string }).emailHmac).toBe(
        (row.data as { emailHmac: string }).emailHmac,
      );
    });
  });
});
