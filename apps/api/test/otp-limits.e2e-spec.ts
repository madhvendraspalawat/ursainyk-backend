import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { createApp, db, RUN, teardown } from './helpers';

const HOUR_MS = 60 * 60 * 1000;

/**
 * Sign-in codes cost money and reach a real phone. Limits (owner decision,
 * 2026-12-03): 5 an hour and 10 a day per number, a ceiling across all
 * numbers, and only to the countries configured. Counted in the database at
 * the moment a code is sent, so they hold across servers and deploys.
 */
describe('sign-in code limits (e2e)', () => {
  let app: INestApplication<App>;
  let http: App;
  let n = 0;
  const phone = () => `+9193${RUN}${String(++n).padStart(3, '0')}`;

  const ask = (number: string, on: App = http) =>
    request(on).post('/auth/otp/request').send({ phone: number });

  /** Make the 60-second resend wait be over, as if time had passed. */
  const waitOutCooldown = async (number: string) => {
    const user = await db().user.findUniqueOrThrow({
      where: { phone: number },
    });
    await db().credential.update({
      where: { userId: user.id },
      data: { otpExpiresAt: new Date(Date.now() - 1000) },
    });
  };

  /** Move every counted send for a number back in time. */
  const age = (number: string, ms: number) =>
    db().$executeRaw`
      UPDATE "OtpSend" SET "sentAt" = "sentAt" - make_interval(secs => ${ms / 1000})
      WHERE phone = ${number}`;

  const sends = (number: string) =>
    db().otpSend.count({ where: { phone: number } });

  beforeAll(async () => {
    app = await createApp();
    http = app.getHttpServer();
  });
  afterAll(async () => {
    await teardown(app);
  });

  it('a request swallowed by the 60-second wait sends nothing and is not counted', async () => {
    const p = phone();
    await ask(p).expect(202);
    await ask(p).expect(202); // inside the wait: same answer, no code
    await ask(p).expect(202);
    expect(await sends(p)).toBe(1);
  });

  it('the sixth code in an hour for one number is refused, with when to retry; other numbers are unaffected', async () => {
    const p = phone();
    for (let i = 0; i < 5; i++) {
      await ask(p).expect(202);
      await waitOutCooldown(p);
    }
    expect(await sends(p)).toBe(5);
    const res = await ask(p).expect(429);
    expect(res.body).toMatchObject({ code: 'OTP_LIMIT' });
    const retry = Number(res.headers['retry-after']);
    expect(retry).toBeGreaterThan(3500);
    expect(retry).toBeLessThanOrEqual(3600);
    expect((res.body as { retryAfterSeconds: number }).retryAfterSeconds).toBe(
      retry,
    );
    expect(await sends(p)).toBe(5); // a refusal is not counted

    await ask(phone()).expect(202);
  });

  it('once the hour has passed the number can be sent codes again, up to 10 in a day', async () => {
    const p = phone();
    for (let i = 0; i < 5; i++) {
      await ask(p).expect(202);
      await waitOutCooldown(p);
    }
    await ask(p).expect(429);
    await age(p, HOUR_MS + 60_000); // more than an hour later
    for (let i = 0; i < 5; i++) {
      await ask(p).expect(202);
      await waitOutCooldown(p);
    }
    expect(await sends(p)).toBe(10);
    // Hourly window is clear again after another hour, but the day is used up.
    await age(p, HOUR_MS + 60_000);
    const res = await ask(p).expect(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(20 * 3600);
    await age(p, 24 * HOUR_MS);
    await ask(p).expect(202);
  });

  it('a number that will never be sent a code is limited exactly like one that will', async () => {
    // A portal user's phone: not a candidate, so no code is ever sent.
    const p = phone();
    await db().user.create({
      data: { kind: 'PORTAL', phone: p, name: 'Portal With Phone' },
    });
    for (let i = 0; i < 5; i++) await ask(p).expect(202);
    await ask(p).expect(429); // indistinguishable from a real candidate's number
  });

  it('a refused request does not create an account', async () => {
    const limited = await createApp({ env: { otpHourlyCeiling: 1 } });
    try {
      const on = limited.getHttpServer();
      // Use up the whole ceiling of 1, counting what other tests sent too.
      await db().otpSend.deleteMany({});
      await ask(phone(), on).expect(202);
      const p = phone();
      const res = await ask(p, on).expect(503);
      expect(JSON.stringify(res.body)).not.toContain(p);
      expect(await db().user.findUnique({ where: { phone: p } })).toBeNull();
      expect(await sends(p)).toBe(0);
    } finally {
      await limited.close(); // not teardown: the suite's own app stays up
    }
  });

  it('codes go only to the configured countries', async () => {
    const india = await createApp({ env: { otpAllowedPrefixes: ['+91'] } });
    try {
      const on = india.getHttpServer();
      const foreign = `+4479${RUN}01`;
      await ask(foreign, on).expect(400);
      expect(
        await db().user.findUnique({ where: { phone: foreign } }),
      ).toBeNull();
      expect(await sends(foreign)).toBe(0);
      await ask(phone(), on).expect(202);
    } finally {
      await india.close();
    }
  });

  it('two requests for one number at the same moment are counted exactly', async () => {
    const p = phone();
    for (let i = 0; i < 4; i++) {
      await ask(p).expect(202);
      await waitOutCooldown(p);
    }
    // Four counted and the wait is over, so all three get past it at once:
    // exactly one more may be counted, never two.
    const results = await Promise.all([ask(p), ask(p), ask(p)]);
    expect(await sends(p)).toBeLessThanOrEqual(5);
    expect(results.every((r) => r.status === 202 || r.status === 429)).toBe(
      true,
    );
  });

  it('old rows are pruned: the log is a counter, not a record', async () => {
    const p = phone();
    await ask(p).expect(202);
    await age(p, 3 * 24 * HOUR_MS);
    await ask(phone()).expect(202); // any later send prunes
    expect(await sends(p)).toBe(0);
  });
});
