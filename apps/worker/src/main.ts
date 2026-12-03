// Worker entrypoint — separate ECS service from the API (ADR-0002).
// Running now: outbox relay + notifications fan-out (ADR-0010).
// Coming with their workstreams: parser jobs, verification cycles, billing runs.
import 'dotenv/config';
import { Queue } from 'bullmq';
import { EnvError, loadWorkerEnv } from '@ursainyk/env';
import { createPrismaClient } from '@ursainyk/db';
import { NOTIFICATIONS_QUEUE, OutboxRelay, PARSER_QUEUE } from './outbox-relay';
import { startParserWorker } from './parser-worker';
import { scheduleCycles, startCyclesWorker } from './cycles-worker';
import { startNotificationsWorker } from './notifications-worker';
import { createRedis as newRedis } from './redis';

async function main() {
  // Validate before anything connects (ADR-0017): in production a missing
  // setting stops the worker here rather than falling back to localhost.
  const env = loadWorkerEnv(process.env);
  const db = createPrismaClient(env.databaseUrl);
  const createRedis = () => newRedis(env.redisUrl);
  const queueConnection = createRedis();
  const workerConnection = createRedis();
  const notificationsQueue = new Queue(NOTIFICATIONS_QUEUE, { connection: queueConnection });
  const parserQueue = new Queue(PARSER_QUEUE, { connection: queueConnection });
  const relay = new OutboxRelay(db, { notifications: notificationsQueue, parser: parserQueue });
  const notifications = startNotificationsWorker(workerConnection, db);
  const parserWorker = startParserWorker(createRedis(), db, env);
  const cyclesQueue = await scheduleCycles(createRedis());
  const cyclesWorker = startCyclesWorker(createRedis(), db, env);

  relay.start();
  console.log('ursainyk-worker: outbox relay + notifications + parser workers running');

  const shutdown = async () => {
    await relay.stop();
    await notifications.close();
    await parserWorker.close();
    await cyclesWorker.close();
    await cyclesQueue.close();
    await notificationsQueue.close();
    await parserQueue.close();
    queueConnection.disconnect();
    workerConnection.disconnect();
    await db.$disconnect();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((e: unknown) => {
  // EnvError text names variables only, never values.
  console.error(e instanceof EnvError ? e.message : e);
  process.exit(1);
});
