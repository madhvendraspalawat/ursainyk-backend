import nodemailer from 'nodemailer';
import { Queue, Worker } from 'bullmq';
import type IORedis from 'ioredis';
import { CURRENT_FACT, withGlobalScope, type Db } from '@ursainyk/db';
import {
  currentPeriod,
  nextPeriodStart,
  previousPeriod,
} from '@ursainyk/engine-billing';
import type { WorkerEnv } from '@ursainyk/env';

export const CYCLES_QUEUE = 'cycles';

/**
 * Daily operational cycle (PLAN wk 9–11), one repeatable job:
 *  1. per-centre verification reminders — JOINED placements missing this
 *     period's fact → outbox `verification.reminder`
 *  2. retention/win-back — prior period's LEFT heads → outbox `retention.winback`
 *  3. audit chain verification — emits `audit.chain_checked`; a broken chain
 *     additionally alerts SECURITY_ALERT_EMAIL by direct SMTP (deliberately
 *     independent of DB-stored templates: a tamperer must not be able to
 *     silence the alarm by editing a template row).
 */
export async function scheduleCycles(connection: IORedis): Promise<Queue> {
  const queue = new Queue(CYCLES_QUEUE, { connection });
  await queue.upsertJobScheduler(
    'cycles-daily',
    { pattern: '0 6 * * *', tz: 'Asia/Kolkata' },
    { name: 'daily', opts: { removeOnComplete: 30 } },
  );
  return queue;
}

export function startCyclesWorker(connection: IORedis, db: Db, env: WorkerEnv): Worker {
  return new Worker(
    CYCLES_QUEUE,
    async () => {
      const period = currentPeriod(new Date());
      await verificationReminders(db, period);
      await winbackDigest(db, previousPeriod(period));
      await chainCheck(db, env);
    },
    { connection, concurrency: 1 },
  );
}

async function verificationReminders(db: Db, period: string): Promise<void> {
  // Placement is row-secured (ADR-0007): without a scope the restricted
  // database role sees no rows and no reminder would ever be sent.
  // Same predicate as the API's due list (VerificationService.due).
  const due = await withGlobalScope(db, (tx) =>
    tx.placement.groupBy({
      by: ['centreId'],
      where: {
        stage: 'JOINED',
        joinedAt: { lt: nextPeriodStart(period) },
        centreId: { not: null },
        verifications: { none: { period } },
      },
      _count: true,
    }),
  );
  for (const row of due) {
    if (!row.centreId) continue;
    await db.outbox.create({
      data: {
        eventType: 'verification.reminder',
        payload: { centreId: row.centreId, period, dueCount: row._count },
      },
    });
  }
}

async function winbackDigest(db: Db, period: string): Promise<void> {
  // Reads Placement through the relation: needs the scope for the same reason.
  const left = await withGlobalScope(db, (tx) =>
    tx.verification.findMany({
      where: { period, outcome: 'LEFT', ...CURRENT_FACT }, // corrected-away LEFTs are not leavers
      include: { placement: { select: { centreId: true } } },
    }),
  );
  const byCentre = new Map<string, number>();
  for (const v of left) {
    if (!v.placement.centreId) continue;
    byCentre.set(v.placement.centreId, (byCentre.get(v.placement.centreId) ?? 0) + 1);
  }
  for (const [centreId, count] of byCentre) {
    await db.outbox.create({
      data: { eventType: 'retention.winback', payload: { centreId, period, count } },
    });
  }
}

async function chainCheck(db: Db, env: WorkerEnv): Promise<void> {
  const [row] = await db.$queryRaw<{ broken: bigint | null }[]>`SELECT audit_chain_verify() AS broken`;
  const intact = row.broken === null;
  await db.outbox.create({
    data: {
      eventType: 'audit.chain_checked',
      payload: { intact, firstBrokenId: row.broken?.toString() ?? null },
    },
  });
  // Production requires the alert address and SMTP credentials (ADR-0017):
  // this alarm must be able to send. STARTTLS is negotiated when offered.
  if (!intact && env.securityAlertEmail) {
    const transport = nodemailer.createTransport({
      host: env.smtp.host,
      port: env.smtp.port,
      secure: env.smtp.port === 465,
      ...(env.smtp.user &&
        env.smtp.pass && { auth: { user: env.smtp.user, pass: env.smtp.pass } }),
    });
    await transport.sendMail({
      from: env.smtp.from,
      to: env.securityAlertEmail,
      subject: '[SECURITY] audit chain verification FAILED',
      text: `audit_chain_verify() reports the chain broken at row id ${row.broken}. Investigate immediately — history may have been tampered with.`,
    });
  }
}
