import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { EnvError, loadApiEnv } from '@ursainyk/env';
import { AppModule } from './app.module';
import { configureApp } from './bootstrap';
import { JsonLogger } from './observability/json-logger';
import { initSentry } from './observability/sentry';

async function bootstrap() {
  // Validate before anything is built: a missing or weak setting must stop
  // the process with one readable line, not surface later as a 500.
  const env = loadApiEnv(process.env);
  // Error reporting: nothing is initialised unless SENTRY_DSN is set.
  initSentry(env.sentry);
  // Production logs are JSON lines, redacted (ADR-0019). Buffered until the
  // logger is in place so start-up lines have the same shape. Development
  // keeps Nest's readable console output.
  const app = await NestFactory.create(AppModule, { bufferLogs: env.strict });
  if (env.strict) app.useLogger(new JsonLogger());
  configureApp(app);
  await app.listen(env.port);
}

bootstrap().catch((e: unknown) => {
  // EnvError text names variables only, never values.
  console.error(e instanceof EnvError ? e.message : e);
  process.exit(1);
});
