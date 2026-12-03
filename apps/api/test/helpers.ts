import { createHash } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  createPrismaClient,
  mintSetPasswordToken,
  type Db,
} from '@ursainyk/db';
import { loadApiEnv, type ApiEnv } from '@ursainyk/env';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { APP_ENV } from '../src/env/env.module';

/**
 * Boots the real AppModule against the isolated e2e database (globalSetup),
 * configured exactly as main.ts configures it. The throttler is bypassed by
 * default: e2e suites hammer auth endpoints far past the production limits
 * by design. Pass `env` to change any setting for one suite, for example
 * `{ throttleDisabled: false }` to test the limiter itself.
 */
export async function createApp(
  opts: { env?: Partial<ApiEnv> } = {},
): Promise<INestApplication<App>> {
  process.env.DATABASE_URL = process.env.E2E_DATABASE_URL;
  process.env.PORTAL_BASE_URL = 'http://portal.e2e.local';
  process.env.THROTTLE_DISABLED = '1';
  const builder = Test.createTestingModule({ imports: [AppModule] });
  if (opts.env)
    builder.overrideProvider(APP_ENV).useFactory({
      factory: () => ({ ...loadApiEnv(process.env), ...opts.env }),
    });
  const moduleFixture = await builder.compile();
  const app: INestApplication<App> = moduleFixture.createNestApplication();
  configureApp(app);
  // Listen once, on IPv4 loopback explicitly. Left to itself supertest
  // opens the server per request on a random port on ALL interfaces, and
  // then connects to 127.0.0.1: if another local program already listens on
  // 127.0.0.1 at that port, it answers instead of this app (seen as stray
  // 401/404s). Binding to 127.0.0.1 makes the kernel pick a port free there.
  await app.listen(0, '127.0.0.1');
  return app;
}

/** Close the app and the suite's Prisma handle so jest can exit cleanly. */
export async function teardown(app: INestApplication<App>): Promise<void> {
  await app.close();
  if (dbSingleton) {
    await dbSingleton.$disconnect();
    dbSingleton = undefined;
  }
}

/**
 * The token in the set-password email a user would receive.
 *
 * The API only asks for the email: the event carries the user id and
 * nothing else (checked here, on every use), and the worker creates the
 * token when it sends (ADR-0019). No worker runs in these tests, so this
 * does what the worker does, with the same function.
 */
export async function emailedSetPasswordToken(userId: string): Promise<string> {
  const row = await db().outbox.findFirstOrThrow({
    where: {
      eventType: 'user.invited',
      payload: { path: ['userId'], equals: userId },
    },
    orderBy: { at: 'desc' },
  });
  expect(row.payload).toEqual({ userId });
  return mintSetPasswordToken(db(), userId);
}

export const DEV_PASSWORD = 'dev-password-1';

/** Unique per-run suffix so suites never collide on unique columns. */
export const RUN = Date.now().toString().slice(-7);

let dbSingleton: Db | undefined;
export function db(): Db {
  dbSingleton ??= createPrismaClient(process.env.E2E_DATABASE_URL);
  return dbSingleton;
}

export async function login(
  app: INestApplication<App>,
  email: string,
  totp?: string,
) {
  const res = await request(app.getHttpServer())
    .post('/auth/login')
    .send({ email, password: DEV_PASSWORD, ...(totp && { totp }) })
    .expect(200);
  return res.body.accessToken as string;
}

const KNOWN_OTP = '424242';

/**
 * OTP login for a (possibly auto-registered) candidate phone. Codes are only
 * ever stored hashed, so the test plants a known code on the credential row —
 * the verify path itself (hashing, expiry, attempts) still runs for real.
 */
export async function otpLogin(
  app: INestApplication<App>,
  phone: string,
): Promise<string> {
  await request(app.getHttpServer())
    .post('/auth/otp/request')
    .send({ phone })
    .expect(202);
  const user = await db().user.findUniqueOrThrow({ where: { phone } });
  await db().credential.update({
    where: { userId: user.id },
    data: {
      otpHash: createHash('sha256').update(KNOWN_OTP).digest('hex'),
      otpExpiresAt: new Date(Date.now() + 5 * 60 * 1000),
      otpAttempts: 0,
      otpLockedTil: null,
    },
  });
  const res = await request(app.getHttpServer())
    .post('/auth/otp/verify')
    .send({ phone, code: KNOWN_OTP })
    .expect(200);
  return res.body.accessToken as string;
}

/** Same as otpLogin but returns the full token pair. */
export async function otpLoginPair(
  app: INestApplication<App>,
  phone: string,
): Promise<{ accessToken: string; refreshToken: string }> {
  await request(app.getHttpServer())
    .post('/auth/otp/request')
    .send({ phone })
    .expect(202);
  const user = await db().user.findUniqueOrThrow({ where: { phone } });
  await db().credential.update({
    where: { userId: user.id },
    data: {
      otpHash: createHash('sha256').update(KNOWN_OTP).digest('hex'),
      otpExpiresAt: new Date(Date.now() + 5 * 60 * 1000),
      otpAttempts: 0,
      otpLockedTil: null,
    },
  });
  const res = await request(app.getHttpServer())
    .post('/auth/otp/verify')
    .send({ phone, code: KNOWN_OTP })
    .expect(200);
  return res.body as { accessToken: string; refreshToken: string };
}

export async function seedIds() {
  const territory = await db().territory.findUniqueOrThrow({
    where: { code: 'BLR-01' },
  });
  const centre = await db().esmCentre.findUniqueOrThrow({
    where: { code: 'CENTRE-01' },
  });
  const org = await db().contractorOrg.findFirstOrThrow();
  return { territoryId: territory.id, centreId: centre.id, orgId: org.id };
}
