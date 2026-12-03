import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { EnvError, loadApiEnv } from '@ursainyk/env';
import { AppModule } from './app.module';
import { configureApp } from './bootstrap';

async function bootstrap() {
  // Validate before anything is built: a missing or weak setting must stop
  // the process with one readable line, not surface later as a 500.
  const env = loadApiEnv(process.env);
  const app = await NestFactory.create(AppModule);
  configureApp(app);
  await app.listen(env.port);
}

bootstrap().catch((e: unknown) => {
  // EnvError text names variables only, never values.
  console.error(e instanceof EnvError ? e.message : e);
  process.exit(1);
});
