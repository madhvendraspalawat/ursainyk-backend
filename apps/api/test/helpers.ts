import { createHash } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  createPrismaClient,
  lockPeriod,
  withGlobalScope,
  type Db,
  type Verification,
} from '@ursainyk/db';
import { AppModule } from '../src/app.module';
import { Clock } from '../src/common/clock';
import { ZodExceptionFilter } from '../src/zod-exception.filter';

/**
 * Boots the real AppModule against the isolated e2e database (globalSetup).
 * The throttler is bypassed — e2e suites hammer auth endpoints far past the
 * production 5/min limit by design.
 */
export async function createApp(
  opts: { clock?: Clock } = {},
): Promise<INestApplication<App>> {
  process.env.DATABASE_URL = process.env.E2E_DATABASE_URL;
  process.env.PORTAL_BASE_URL = 'http://portal.e2e.local';
  process.env.THROTTLE_DISABLED = '1';
  const builder = Test.createTestingModule({ imports: [AppModule] });
  if (opts.clock) builder.overrideProvider(Clock).useValue(opts.clock);
  const moduleFixture = await builder.compile();
  const app: INestApplication<App> = moduleFixture.createNestApplication();
  app.useGlobalFilters(new ZodExceptionFilter());
  await app.init();
  return app;
}

/**
 * A settable clock for suites that test month boundaries (pass it to
 * createApp). It only replaces the API's Clock provider; the database keeps
 * stamping createdAt with the real time. So keep it AT OR AFTER the real
 * present: a clock in the past would put "now" before rows that already
 * exist.
 */
export class FakeClock extends Clock {
  private current: Date;
  constructor(iso: string) {
    super();
    this.current = new Date(iso);
  }
  override now(): Date {
    return new Date(this.current);
  }
  set(iso: string): void {
    this.current = new Date(iso);
  }
}

/** Close the app and the suite's Prisma handle so jest can exit cleanly. */
export async function teardown(app: INestApplication<App>): Promise<void> {
  await app.close();
  if (dbSingleton) {
    await dbSingleton.$disconnect();
    dbSingleton = undefined;
  }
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

let seedCounter = 0;

/**
 * An APPROVED candidate and an OPEN requirement in the seed territory, with
 * no placement between them yet. Written straight to the database under the
 * global scope, so it does not rely on the e2e role bypassing row security.
 * Synthetic data only.
 */
export async function seedPlaceablePair(): Promise<{
  candidateId: string;
  requirementId: string;
  territoryId: string;
  centreId: string;
  orgId: string;
}> {
  const { territoryId, centreId, orgId } = await seedIds();
  const n = String(++seedCounter).padStart(3, '0');
  return withGlobalScope(db(), async (tx) => {
    const candidate = await tx.candidate.create({
      data: {
        name: `Seed Candidate ${RUN}-${n}`,
        phone: `+9195${RUN}${n}`,
        languages: ['en'],
        territoryId,
        centreId,
        status: 'APPROVED',
      },
    });
    const requirement = await tx.requirement.create({
      data: {
        orgId,
        roleTitle: `Seed Req ${RUN}-${n}`,
        headcount: 1,
        territoryId,
      },
    });
    return {
      candidateId: candidate.id,
      requirementId: requirement.id,
      territoryId,
      centreId,
      orgId,
    };
  });
}

/**
 * A verified, billable placement for `period`, written straight to the
 * database: the billing suites need many of them and the HTTP golden path
 * (flow.e2e-spec) already covers how one comes to exist.
 */
export async function seedBillablePlacement(
  period: string,
  opts: { outcome?: 'ACTIVE' | 'LEFT' | 'WON_BACK'; withCentre?: boolean } = {},
): Promise<{ placementId: string; orgId: string; centreId: string | null }> {
  const pair = await seedPlaceablePair();
  const esm = await db().user.findUniqueOrThrow({
    where: { email: 'esm@dev.local' },
  });
  const placementCentreId = opts.withCentre === false ? null : pair.centreId;
  return withGlobalScope(db(), async (tx) => {
    const placement = await tx.placement.create({
      data: {
        candidateId: pair.candidateId,
        requirementId: pair.requirementId,
        territoryId: pair.territoryId,
        centreId: placementCentreId,
        stage: 'JOINED',
        joinedAt: new Date(),
        createdById: esm.id,
      },
    });
    await tx.verification.create({
      data: {
        placementId: placement.id,
        period,
        outcome: opts.outcome ?? 'ACTIVE',
        submittedById: esm.id,
      },
    });
    return {
      placementId: placement.id,
      orgId: pair.orgId,
      centreId: placementCentreId,
    };
  });
}

/** The current (unsuperseded) fact for a placement and period. */
export async function currentFact(
  placementId: string,
  period: string,
): Promise<Verification> {
  return db().verification.findFirstOrThrow({
    where: { placementId, period, supersededBy: { is: null } },
  });
}

/**
 * Supersede the current fact for a placement and period with `outcome`,
 * written straight to the database. For tests of what READS facts; the
 * correction API has its own suite.
 */
export async function seedSupersedingFact(
  placementId: string,
  period: string,
  outcome: 'ACTIVE' | 'LEFT' | 'WON_BACK',
): Promise<Verification> {
  const current = await currentFact(placementId, period);
  return db().verification.create({
    data: {
      placementId,
      period,
      outcome,
      submittedById: current.submittedById,
      revision: current.revision + 1,
      supersedesId: current.id,
    },
  });
}

/**
 * Hold the exclusive period lock (what a billing run holds) from the test
 * process until `release()` is called. Resolves once the lock is held.
 */
export async function holdPeriodLock(
  period: string,
): Promise<{ release: () => Promise<void> }> {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  let held!: () => void;
  const heldSignal = new Promise<void>((r) => (held = r));
  const done = db().$transaction(
    async (tx) => {
      await lockPeriod(tx, period, 'exclusive');
      held();
      await gate;
    },
    { timeout: 20_000 },
  );
  await heldSignal;
  return {
    release: async () => {
      open();
      await done;
    },
  };
}
