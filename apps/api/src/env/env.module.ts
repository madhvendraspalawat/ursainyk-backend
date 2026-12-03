import { Global, Module } from '@nestjs/common';
import { loadApiEnv, type ApiEnv } from '@ursainyk/env';

/**
 * Injection token for the validated configuration (ADR-0017). Inject this
 * instead of reading process.env: the values have been checked once, at
 * boot, and in production a missing or weak one stops the process.
 */
export const APP_ENV = Symbol('APP_ENV');
export type { ApiEnv };

/**
 * Global. A factory rather than a module-level constant on purpose: the
 * environment is read when the application is created, not when this file is
 * imported, so a test can set variables (or override the provider) first.
 */
@Global()
@Module({
  providers: [{ provide: APP_ENV, useFactory: () => loadApiEnv(process.env) }],
  exports: [APP_ENV],
})
export class EnvModule {}
