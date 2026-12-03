import { createHash } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  createPrismaClient,
  lockPeriod,
  mintSetPasswordToken,
  withGlobalScope,
  type Db,
  type Verification,
} from '@ursainyk/db';
import {
  correctionDirection,
  ledgerKey,
  positionOf,
  reversalOf,
} from '@ursainyk/engine-billing';
import { loadApiEnv, type ApiEnv } from '@ursainyk/env';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { Clock } from '../src/common/clock';
import { APP_ENV } from '../src/env/env.module';

/**
 * Boots the real AppModule against the isolated e2e database (globalSetup),
 * configured exactly as main.ts configures it. The throttler is bypassed by
 * default: e2e suites hammer auth endpoints far past the production limits
 * by design. Pass `env` to change any setting for one suite, for example
 * `{ throttleDisabled: false }` to test the limiter itself.
 */
export async function createApp(
  opts: { clock?: Clock; env?: Partial<ApiEnv> } = {},
): Promise<INestApplication<App>> {
  process.env.DATABASE_URL = process.env.E2E_DATABASE_URL;
  process.env.PORTAL_BASE_URL = 'http://portal.e2e.local';
  process.env.THROTTLE_DISABLED = '1';
  const builder = Test.createTestingModule({ imports: [AppModule] });
  if (opts.clock) builder.overrideProvider(Clock).useValue(opts.clock);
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
 * written straight to the database, with the correction row the database
 * requires behind it (ADR-0015). For tests of what READS facts; the
 * correction API has its own suite.
 */
export async function seedSupersedingFact(
  placementId: string,
  period: string,
  outcome: 'ACTIVE' | 'LEFT' | 'WON_BACK',
): Promise<Verification> {
  const current = await currentFact(placementId, period);
  const direction = correctionDirection(current.outcome, outcome);
  const n = String(++seedCounter).padStart(3, '0');
  let correction = await db().verificationCorrection.create({
    data: {
      placementId,
      period,
      targetVerificationId: current.id,
      fromOutcome: current.outcome,
      toOutcome: outcome,
      direction,
      status: direction === 'UP' ? 'PENDING' : 'APPLIED',
      openKey: direction === 'UP' ? `pending:${placementId}:${period}` : null,
      reasonCode: 'DATA_ENTRY_ERROR',
      requestedById: current.submittedById,
      idempotencyKey: `seed-${RUN}-${n}`,
    },
  });
  if (direction === 'UP') {
    // An upward change only takes effect once someone else approves it.
    const approver = await db().user.findUniqueOrThrow({
      where: { email: 'finance@dev.local' },
    });
    correction = await db().verificationCorrection.update({
      where: { id: correction.id },
      data: {
        status: 'APPROVED',
        decidedById: approver.id,
        decidedAt: new Date(),
        openKey: null,
      },
    });
  }
  return db().verification.create({
    data: {
      placementId,
      period,
      outcome,
      submittedById: current.submittedById,
      revision: current.revision + 1,
      supersedesId: current.id,
      correctionId: correction.id,
    },
  });
}

/**
 * A portal user with the dev password, for roles and memberships the seed
 * does not provide (a second centre's staff, an approver who also sits in a
 * centre). Reuses the seed user's password hash, so `login` works.
 */
export async function seedPortalUser(opts: {
  roles: ('ESM_CENTRE' | 'FINANCE' | 'OPS' | 'ESM_MANAGER')[];
  centreId?: string;
  /** Also make the user a member of this contractor org. */
  orgId?: string;
}): Promise<{ id: string; email: string }> {
  const n = String(++seedCounter).padStart(3, '0');
  const email = `e2e-${RUN}-${n}@dev.local`;
  const template = await db().user.findUniqueOrThrow({
    where: { email: 'esm@dev.local' },
    include: { credential: true },
  });
  const user = await db().user.create({
    data: {
      kind: 'PORTAL',
      email,
      name: `E2E User ${n}`,
      credential: {
        create: { passwordHash: template.credential!.passwordHash },
      },
      roles: { create: opts.roles.map((role) => ({ role })) },
      ...(opts.centreId && {
        centreMemberships: { create: [{ centreId: opts.centreId }] },
      }),
      ...(opts.orgId && {
        contractorMemberships: { create: [{ orgId: opts.orgId }] },
      }),
    },
  });
  return { id: user.id, email };
}

/**
 * A second centre. By default in a territory of its own, for cross-territory
 * fences; pass `territoryId` for a second centre working the SAME territory.
 */
export async function seedOtherCentre(
  opts: { territoryId?: string } = {},
): Promise<{
  territoryId: string;
  centreId: string;
}> {
  const n = String(++seedCounter).padStart(3, '0');
  const territory = opts.territoryId
    ? { id: opts.territoryId }
    : await db().territory.create({
        data: { code: `E2E-T-${RUN}-${n}`, name: `E2E Territory ${n}` },
      });
  const centre = await db().esmCentre.create({
    data: {
      code: `E2E-C-${RUN}-${n}`,
      name: `E2E Centre ${n}`,
      territories: { create: [{ territoryId: territory.id }] },
    },
  });
  return { territoryId: territory.id, centreId: centre.id };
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

/**
 * An APPROVED credit note for the open billed head of a placement's month,
 * written straight to the database (issued by the seed Finance user,
 * approved by the seed Ops user). Writes no ledger line and no fact.
 */
export async function seedApprovedCreditNote(
  placementId: string,
  period: string,
): Promise<{ creditNoteId: string; cycle: number }> {
  const lines = await db().ledgerEntry.findMany({
    where: { placementId, period },
  });
  const { cycle, open } = positionOf(lines);
  if (!open) throw new Error('no open billed head to write a credit note for');
  const invoice = lines.find(
    (l) => l.cycle === cycle && l.kind === 'INVOICE_LINE',
  )!;
  const payout = lines.find(
    (l) => l.cycle === cycle && l.kind === 'PAYOUT_LINE',
  );
  const [issuer, approver] = await Promise.all([
    db().user.findUniqueOrThrow({ where: { email: 'finance@dev.local' } }),
    db().user.findUniqueOrThrow({ where: { email: 'ops@dev.local' } }),
  ]);
  const n = String(++seedCounter).padStart(3, '0');
  const note = await db().creditNote.create({
    data: {
      placementId,
      period,
      cycle,
      expectedInvoicePaise: invoice.amountPaise,
      expectedPayoutPaise: payout?.amountPaise ?? null,
      reasonCode: 'DATA_ENTRY_ERROR',
      issuedById: issuer.id,
      idempotencyKey: `seed-cn-${RUN}-${n}`,
      openKey: `cn:${placementId}:${period}`,
    },
  });
  await db().creditNote.update({
    where: { id: note.id },
    data: {
      status: 'APPROVED',
      decidedById: approver.id,
      decidedAt: new Date(),
      openKey: null,
    },
  });
  return { creditNoteId: note.id, cycle };
}

/**
 * Reverse the open billed head of a placement's month, written straight to
 * the database: an approved credit note, then the invoice credit and, where
 * a payout line exists, its clawback, in ONE insert statement as the ledger
 * requires (ADR-0016). Does not touch the verification fact. For tests of
 * what READS the ledger; the credit-note API has its own suite.
 */
export async function seedReversal(
  placementId: string,
  period: string,
): Promise<{ cycle: number; creditNoteId: string }> {
  const { creditNoteId, cycle } = await seedApprovedCreditNote(
    placementId,
    period,
  );
  const charges = (
    await db().ledgerEntry.findMany({
      where: {
        placementId,
        period,
        cycle,
        kind: { in: ['INVOICE_LINE', 'PAYOUT_LINE'] },
      },
    })
  ).sort((a) => (a.kind === 'INVOICE_LINE' ? -1 : 1));
  await db().ledgerEntry.createMany({
    data: charges.map((l) => {
      const kind = reversalOf(l.kind as 'INVOICE_LINE' | 'PAYOUT_LINE');
      return {
        runId: l.runId,
        period,
        kind,
        cycle,
        amountPaise: -l.amountPaise,
        orgId: l.orgId,
        centreId: l.centreId,
        placementId,
        idempotencyKey: ledgerKey(period, placementId, kind, cycle),
        creditNoteId,
      };
    }),
  });
  return { cycle, creditNoteId };
}
