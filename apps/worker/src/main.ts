// Worker entrypoint — separate ECS service from the API (ADR-0002).
// Running now: outbox relay + notifications fan-out (ADR-0010).
// Coming with their workstreams: parser jobs, verification cycles, billing runs.
import 'dotenv/config';
import { Queue } from 'bullmq';
import { EnvError, loadWorkerEnv } from '@ursainyk/env';
import { createPrismaClient } from '@ursainyk/db';
import {
  MATCHING_QUEUE,
  NOTIFICATIONS_QUEUE,
  OutboxRelay,
  PARSER_QUEUE,
} from './outbox-relay';
import {
  scheduleMatching,
  startMatchingEventsWorker,
  startMatchingRoundsWorker,
} from './matching-worker';
import { startParserWorker } from './parser-worker';
import { scheduleCycles, startCyclesWorker } from './cycles-worker';
import { startNotificationsWorker } from './notifications-worker';
import { log } from './log';
import { closeSentry, initSentry, reportError } from './sentry';
import { createRedis as newRedis } from './redis';

/** Below the orchestrator's kill timeout, so the worker exits on its own terms. */
const SHUTDOWN_DEADLINE_MS = 25_000;

async function main() {
  // Validate before anything connects (ADR-0017): in production a missing
  // setting stops the worker here rather than falling back to localhost.
  const env = loadWorkerEnv(process.env);
  // Error reporting: nothing is initialised unless SENTRY_DSN is set.
  initSentry(env.sentry);
  const db = createPrismaClient(env.databaseUrl);
  const createRedis = () => newRedis(env.redisUrl);
  const queueConnection = createRedis();
  const workerConnection = createRedis();
  const notificationsQueue = new Queue(NOTIFICATIONS_QUEUE, { connection: queueConnection });
  const parserQueue = new Queue(PARSER_QUEUE, { connection: queueConnection });
  const matchingQueue = new Queue(MATCHING_QUEUE, { connection: queueConnection });
  const relay = new OutboxRelay(db, {
    notifications: notificationsQueue,
    parser: parserQueue,
    matching: matchingQueue,
  });
  const notifications = startNotificationsWorker(workerConnection, db, env);
  const parserWorker = startParserWorker(createRedis(), db, env);
  const cyclesQueue = await scheduleCycles(createRedis());
  const cyclesWorker = startCyclesWorker(createRedis(), db, env);
  // The matcher (ADR-0021): notes from events, a round every minute, a
  // nightly sweep. It does nothing in a territory that is not switched on.
  const matchingEvents = startMatchingEventsWorker(createRedis(), db);
  const matchingRoundsQueue = await scheduleMatching(createRedis());
  const matchingRounds = startMatchingRoundsWorker(createRedis(), db);

  // A job that fails, and a worker that loses its connection, must leave a
  // line: without these listeners BullMQ records the failure in Redis and
  // nothing reaches the logs. Only the job's identity is logged, never its
  // payload.
  for (const [queue, worker] of Object.entries({
    notifications,
    parser: parserWorker,
    cycles: cyclesWorker,
    matching: matchingEvents,
    'matching-rounds': matchingRounds,
  })) {
    worker.on('failed', (job, error) => {
      log.error('job failed', {
        queue,
        jobId: job?.id,
        jobName: job?.name,
        attempt: job?.attemptsMade,
        attempts: job?.opts.attempts,
        error,
      });
      // Reported once, when the job has no attempts left: a retry that
      // later succeeds is not an incident.
      if (job && job.attemptsMade >= (job.opts.attempts ?? 1))
        reportError(error, { queue, jobName: job.name, jobId: job.id });
    });
    worker.on('error', (error) => {
      log.error('worker error', { queue, error });
    });
  }

  relay.start();
  log.info('worker started', {
    queues: ['notifications', 'parser', 'cycles', 'matching', 'matching-rounds'],
  });

  // SIGTERM from the orchestrator: finish what is in flight, then exit.
  // Once only (a second signal must not start a second teardown), with a
  // deadline shorter than the orchestrator's kill timeout, and a non-zero
  // exit if teardown itself fails or runs out of time.
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('shutting down', { signal });
    const deadline = setTimeout(() => {
      log.error('shutdown deadline exceeded, exiting');
      process.exit(1);
    }, SHUTDOWN_DEADLINE_MS);
    deadline.unref();
    (async () => {
      await relay.stop();
      await notifications.close();
      await parserWorker.close();
      await cyclesWorker.close();
      await matchingEvents.close();
      await matchingRounds.close();
      await matchingRoundsQueue.close();
      await matchingQueue.close();
      await cyclesQueue.close();
      await notificationsQueue.close();
      await parserQueue.close();
      queueConnection.disconnect();
      workerConnection.disconnect();
      await db.$disconnect();
      await closeSentry();
    })().then(
      () => process.exit(0),
      (e: unknown) => {
        log.error('shutdown failed', { error: e });
        process.exit(1);
      },
    );
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// A promise nobody awaited has failed, or something threw outside any
// handler: the process state is unknown. Say so in the log, then exit and
// let the orchestrator start a clean one. Jobs in flight are retried.
const fatal = (message: string, error: unknown) => {
  log.error(message, { error });
  reportError(error, {});
  // Give the report two seconds to leave, then exit regardless.
  void closeSentry().finally(() => process.exit(1));
};
process.on('unhandledRejection', (reason) => {
  fatal('unhandled rejection, exiting', reason);
});
process.on('uncaughtException', (error) => {
  fatal('uncaught exception, exiting', error);
});

main().catch((e: unknown) => {
  // EnvError text names variables only, never values.
  // Plain text on purpose: this is the one line an operator reads when a
  // deploy will not start.
  if (e instanceof EnvError) console.error(e.message);
  else log.error('worker failed to start', { error: e });
  process.exit(1);
});
