// @ursainyk/db — PrismaClient factory (Prisma 7 + @prisma/adapter-pg) and generated types.
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { Prisma, PrismaClient } from './generated/prisma/client';

export * from './generated/prisma/client';
export * from './generated/prisma/enums';
export * from './bootstrap';
export * from './invite';

export function createPrismaClient(connectionString = process.env.DATABASE_URL): PrismaClient {
  if (!connectionString) throw new Error('DATABASE_URL is not set');
  const adapter = new PrismaPg({ connectionString });
  return new PrismaClient({ adapter });
}

export type Db = PrismaClient;

/**
 * Territory scoping (ADR-0007): run `fn` in a transaction with
 * `app.territory_ids` set, so RLS policies keyed on app_territory_ids()
 * see the caller's territories. Empty list ⇒ setting stays '' ⇒ RLS fails closed.
 */
export async function withTerritoryScope<T>(
  db: PrismaClient,
  territoryIds: string[],
  fn: (tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<T>,
  options?: ScopeTransactionOptions,
): Promise<T> {
  return db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(
      `SET LOCAL app.territory_ids = '${territoryIds.map(sanitizeUuid).join(',')}'`,
    );
    return fn(tx);
  }, options);
}

function sanitizeUuid(id: string): string {
  if (!/^[0-9a-fA-F-]{32,36}$/.test(id)) throw new Error(`invalid territory id: ${id}`);
  return id;
}

/**
 * Unrestricted scope ('*') for self-service and admin paths that filter by
 * ownership instead of territory. RLS still fails closed for any query that
 * sets neither scope (ADR-0007).
 */
export async function withGlobalScope<T>(
  db: PrismaClient,
  fn: (tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<T>,
  options?: ScopeTransactionOptions,
): Promise<T> {
  return db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL app.territory_ids = '*'`);
    return fn(tx);
  }, options);
}

/**
 * Timing only. The isolation level is deliberately not configurable: scoped
 * transactions may write AuditLog rows, and the audit chain trigger reads the
 * previous row's hash after taking its lock, which is only correct under
 * READ COMMITTED (a snapshot isolation level would read a stale hash and fork
 * the chain). `ON CONFLICT DO NOTHING` inserts rely on READ COMMITTED too.
 */
export interface ScopeTransactionOptions {
  /** Max ms the transaction may run before Prisma aborts it (default 5000). */
  timeout?: number;
  /** Max ms to wait for a connection from the pool (default 2000). */
  maxWait?: number;
}

// ── Verification facts: which one counts (ADR-0015) ─────────────────────────

/**
 * The CURRENT fact for a placement and period: the one nothing supersedes.
 * Every reader that turns facts into money, lists or counts filters on this,
 * so a corrected person-month is seen once, with its latest outcome.
 */
export const CURRENT_FACT = {
  supersededBy: { is: null },
} as const satisfies Prisma.VerificationWhereInput;

/** The fact as first recorded, before any correction. */
export const ORIGINAL_FACT = {
  supersedesId: null,
} as const satisfies Prisma.VerificationWhereInput;

/**
 * The account suggestions from the matcher are attributed to (ADR-0021).
 * Created by migration: disabled, no credential, no role.
 */
export const SYSTEM_MATCHER_ID = '00000000-0000-7000-8000-000000000001';

// ── Advisory locks for billing and corrections (ADR-0013, ADR-0015) ─────────
//
// Transaction-scoped, released at commit or rollback. Both use the
// two-integer form; the audit chain uses the single-key form, so they can
// never collide with it. Lock order in every transaction: period lock,
// person-month lock, row claims, inserts, outbox, audit chain lock last.

const LOCK_NS_PERIOD = 4101;
const LOCK_NS_PERSON_MONTH = 4102;
const LOCK_NS_MATCH_TERRITORY = 4103;
const LOCK_NS_INTAKE_PHONE = 4104;

function periodKey(period: string): number {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new Error(`invalid period: ${period}`);
  return Number(period.replace('-', ''));
}

/**
 * Period lock, waiting as long as it takes. A billing run holds it
 * EXCLUSIVE from before it reads facts; corrections hold it SHARED. So a run
 * never bills a fact that is being superseded, and a correction never passes
 * its "not billed yet" check while the line is being written.
 */
export async function lockPeriod(
  tx: Prisma.TransactionClient,
  period: string,
  mode: 'exclusive' | 'shared',
): Promise<void> {
  const key = periodKey(period);
  // $executeRaw: the functions return void, which $queryRaw cannot decode.
  if (mode === 'exclusive')
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NS_PERIOD}::int, ${key}::int)`;
  else await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${LOCK_NS_PERIOD}::int, ${key}::int)`;
}

/**
 * Shared period lock with a bounded wait, for request paths that must not
 * hang behind a billing run. Polls the non-blocking form: a miss returns
 * false without raising, so the transaction stays usable.
 */
export async function tryLockPeriodShared(
  tx: Prisma.TransactionClient,
  period: string,
  waitMs: number,
): Promise<boolean> {
  const key = periodKey(period);
  const deadline = Date.now() + waitMs;
  for (;;) {
    const [row] = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT pg_try_advisory_xact_lock_shared(${LOCK_NS_PERIOD}::int, ${key}::int) AS ok`;
    if (row.ok) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * Exclusive lock on one placement's month. Serialises every correction,
 * approval and rejection for that person-month, so each reads settled state.
 * Take it right after the period lock.
 */
export async function lockPersonMonth(
  tx: Prisma.TransactionClient,
  placementId: string,
  period: string,
): Promise<void> {
  const key = `${placementId}:${period}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NS_PERSON_MONTH}::int, hashtext(${key}))`;
}

/**
 * Exclusive lock on one phone number for walk-in intake. Two intakes for the
 * same phone run one after the other, so the second sees the first's row
 * when it checks whether the phone is already in use.
 */
export async function lockIntakePhone(
  tx: Prisma.TransactionClient,
  phone: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NS_INTAKE_PHONE}::int, hashtext(${phone}))`;
}

/**
 * Exclusive lock on one territory's matching (ADR-0021). The matcher holds
 * it while it generates for a requirement, so two generations in a territory
 * never count the same candidate's open suggestions at once.
 */
export async function lockMatchTerritory(
  tx: Prisma.TransactionClient,
  territoryId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NS_MATCH_TERRITORY}::int, hashtext(${territoryId}))`;
}

// ── Readiness probe ─────────────────────────────────────────────────────────

export interface ReadinessProbe {
  /** True if the database answered within the time limit. Never throws. */
  check(): Promise<boolean>;
  close(): Promise<void>;
}

/**
 * "Is the database reachable?" for a readiness endpoint, built so that the
 * question can never make things worse:
 *  - its own pool of ONE connection, so a slow database cannot use up the
 *    application's pool;
 *  - connect and statement timeouts, so it cannot hang;
 *  - single-flight with a short cache, so a burst of probes is one query.
 */
export function createReadinessProbe(
  connectionString: string,
  opts: { timeoutMs?: number; cacheMs?: number } = {},
): ReadinessProbe {
  const timeoutMs = opts.timeoutMs ?? 2000;
  const cacheMs = opts.cacheMs ?? 1000;
  const pool = new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: timeoutMs,
    statement_timeout: timeoutMs,
    query_timeout: timeoutMs,
    idleTimeoutMillis: 30_000,
  });
  // An idle client erroring (database restart) must not crash the process.
  pool.on('error', () => undefined);
  let last: { at: number; ok: boolean } | undefined;
  let inFlight: Promise<boolean> | undefined;
  return {
    check(): Promise<boolean> {
      if (last && Date.now() - last.at < cacheMs) return Promise.resolve(last.ok);
      inFlight ??= pool
        .query('SELECT 1')
        .then(
          () => true,
          () => false,
        )
        .then((ok) => {
          last = { at: Date.now(), ok };
          inFlight = undefined;
          return ok;
        });
      return inFlight;
    },
    close: () => pool.end(),
  };
}

