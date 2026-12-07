import { Queue } from 'bullmq';
import type { Db } from '@ursainyk/db';
import { isMatchingEvent } from '@ursainyk/matching';
import { log } from './log';

export const NOTIFICATIONS_QUEUE = 'notifications';
export const PARSER_QUEUE = 'parser';
export const MATCHING_QUEUE = 'matching';

export type RelayQueue = 'parser' | 'notifications' | 'matching';

/**
 * Event-type routing. An event may have more than one reader: a candidate's
 * approval is both a message to the candidate and news for the matcher.
 *
 *  - document.*     parser only: heavy and rate-limited, its own queue.
 *  - requirement.*  matcher only: nobody is notified of these.
 *  - the rest       notifications, and the matcher too if it reads them.
 */
export function queuesFor(eventType: string): RelayQueue[] {
  if (eventType.startsWith('document.')) return [PARSER_QUEUE];
  if (eventType.startsWith('requirement.')) return [MATCHING_QUEUE];
  return isMatchingEvent(eventType)
    ? [NOTIFICATIONS_QUEUE, MATCHING_QUEUE]
    : [NOTIFICATIONS_QUEUE];
}

const BATCH = 50;
const POLL_MS = 2000;

/**
 * Outbox relay (ADR-0010): claims unrelayed rows with FOR UPDATE SKIP LOCKED
 * (safe with multiple worker replicas), enqueues each to BullMQ with
 * jobId = outbox row id — BullMQ deduplicates on jobId, so a crash between
 * enqueue and markRelayed re-enqueues harmlessly. At-least-once end to end;
 * consumers stay idempotent.
 *
 * A row with several readers is marked relayed only once every queue has
 * it. If one add fails, the row is tried again whole; the queues that
 * already have it deduplicate on the same jobId.
 */
export class OutboxRelay {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly db: Db,
    private readonly queues: Record<RelayQueue, Queue>,
  ) {}

  start(): void {
    this.timer = setInterval(() => {
      // A failed poll (database or Redis briefly away) must not become an
      // unhandled rejection, which would kill the worker. Log and try again
      // on the next tick; unrelayed rows are still in the outbox.
      this.tick().catch((e: unknown) => {
        log.error('outbox relay tick failed', { error: e });
      });
    }, POLL_MS);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    while (this.running) await new Promise((r) => setTimeout(r, 50));
  }

  async tick(): Promise<number> {
    if (this.running) return 0; // previous tick still in flight
    this.running = true;
    try {
      return await this.db.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<{ id: string; eventType: string; payload: unknown }[]>`
          SELECT id, "eventType", payload FROM "Outbox"
          WHERE "relayedAt" IS NULL
          ORDER BY at
          LIMIT ${BATCH}
          FOR UPDATE SKIP LOCKED`;
        for (const row of rows) {
          try {
            for (const queue of queuesFor(row.eventType))
              await this.queues[queue].add(
                row.eventType,
                { outboxId: row.id, eventType: row.eventType, payload: row.payload },
                {
                  jobId: row.id,
                  removeOnComplete: 1000,
                  removeOnFail: false,
                  attempts: 5,
                  backoff: { type: 'exponential', delay: 5000 },
                },
              );
            await tx.outbox.update({ where: { id: row.id }, data: { relayedAt: new Date() } });
          } catch (e) {
            await tx.outbox.update({
              where: { id: row.id },
              data: { attempts: { increment: 1 }, lastError: String(e).slice(0, 500) },
            });
          }
        }
        return rows.length;
      });
    } finally {
      this.running = false;
    }
  }
}
