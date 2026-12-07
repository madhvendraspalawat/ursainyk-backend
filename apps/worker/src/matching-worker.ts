import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import type { Db } from '@ursainyk/db';
import {
  computeRewards,
  noteAllOpenRequirements,
  noteRequirementsForEvent,
  runLearningCycle,
  runMatchingRound,
  runMonitor,
} from '@ursainyk/matching';
import { log } from './log';
import { MATCHING_QUEUE } from './outbox-relay';
import { reportError } from './sentry';

export const MATCHING_ROUNDS_QUEUE = 'matching-rounds';

/** Requirements looked at per round. Also the ramp when a territory is switched on. */
const ROUND_LIMIT = 25;

interface OutboxJob {
  outboxId: string;
  eventType: string;
  payload: unknown;
}

/**
 * The matcher's two schedules (ADR-0021):
 *  - a round every minute: lapse what is due, look at noted requirements;
 *  - a sweep each night at 02:30 India time, noting every open requirement
 *    where the matcher runs, clear of the 06:00 daily cycles;
 *  - reward labels brought up to date at 02:45;
 *  - the monitor at 03:10: a territory whose learned ranker has gone wrong
 *    is taken back to rules;
 *  - the learning cycle at 03:30 on the 2nd of each month: fit, judge, and
 *    ask for or make promotions. It runs at most once a month.
 */
export async function scheduleMatching(connection: ConnectionOptions): Promise<Queue> {
  const queue = new Queue(MATCHING_ROUNDS_QUEUE, { connection });
  await queue.upsertJobScheduler(
    'matching-round',
    { every: 60_000 },
    { name: 'round', opts: { removeOnComplete: 60, removeOnFail: 200 } },
  );
  await queue.upsertJobScheduler(
    'matching-sweep',
    { pattern: '30 2 * * *', tz: 'Asia/Kolkata' },
    { name: 'sweep', opts: { removeOnComplete: 30 } },
  );
  await queue.upsertJobScheduler(
    'matching-rewards',
    { pattern: '45 2 * * *', tz: 'Asia/Kolkata' },
    { name: 'rewards', opts: { removeOnComplete: 30 } },
  );
  await queue.upsertJobScheduler(
    'matching-monitor',
    { pattern: '10 3 * * *', tz: 'Asia/Kolkata' },
    { name: 'monitor', opts: { removeOnComplete: 30 } },
  );
  await queue.upsertJobScheduler(
    'matching-learning',
    { pattern: '30 3 2 * *', tz: 'Asia/Kolkata' },
    { name: 'learning', opts: { removeOnComplete: 24 } },
  );
  return queue;
}

/**
 * Reads events from the outbox relay. It does no matching: it only notes
 * which requirements to look at again. The round does the work, so a burst
 * of events for one requirement costs one look.
 */
export function startMatchingEventsWorker(connection: ConnectionOptions, db: Db): Worker {
  return new Worker<OutboxJob>(
    MATCHING_QUEUE,
    async (job) => {
      const noted = await noteRequirementsForEvent(
        db,
        job.data.eventType,
        job.data.payload,
        new Date(),
      );
      if (noted > 0) log.info('matching: requirements noted', { event: job.data.eventType, noted });
    },
    { connection, concurrency: 5 },
  );
}

/** One at a time: a round must finish before the next starts. */
export function startMatchingRoundsWorker(connection: ConnectionOptions, db: Db): Worker {
  return new Worker(
    MATCHING_ROUNDS_QUEUE,
    async (job) => {
      const now = new Date();
      if (job.name === 'sweep') {
        const noted = await noteAllOpenRequirements(db, now);
        log.info('matching: sweep', { noted });
        return;
      }
      if (job.name === 'monitor') {
        const outcome = await runMonitor(db, now);
        if (outcome.looked) log.info('matching: monitor', { ...outcome });
        return;
      }
      if (job.name === 'learning') {
        const outcome = await runLearningCycle(db, { now });
        log.info('matching: learning cycle', { ...outcome });
        return;
      }
      if (job.name === 'rewards') {
        const run = await computeRewards(db, now);
        log.info('matching: rewards', { ...run });
        return;
      }
      const result = await runMatchingRound(db, {
        now,
        limit: ROUND_LIMIT,
        onError: (requirementId, error) => {
          // The requirement's id only. Its note stays for the next round.
          log.error('matching: generation failed', { requirementId, error });
          reportError(error, { queue: MATCHING_ROUNDS_QUEUE, jobName: 'round' });
        },
      });
      if (result.expired || result.looked || result.failed)
        log.info('matching: round', { ...result });
    },
    { connection, concurrency: 1 },
  );
}
