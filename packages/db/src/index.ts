// @ursainyk/db — PrismaClient factory (Prisma 7 + @prisma/adapter-pg) and generated types.
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { PrismaClient } from './generated/prisma/client';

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
): Promise<T> {
  return db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(
      `SET LOCAL app.territory_ids = '${territoryIds.map(sanitizeUuid).join(',')}'`,
    );
    return fn(tx);
  });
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
): Promise<T> {
  return db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL app.territory_ids = '*'`);
    return fn(tx);
  });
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

