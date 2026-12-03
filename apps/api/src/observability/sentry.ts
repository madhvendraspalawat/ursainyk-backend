import * as Sentry from '@sentry/node';
import type { SentryEnv } from '@ursainyk/env';
import { NO_DATA_COLLECTION, scrubEvent } from '@ursainyk/log';

/**
 * Error reporting (ADR-0020).
 *
 * Off unless SENTRY_DSN is set: then nothing here runs and the SDK is never
 * initialised. When on, it is a narrow pipe: this process hands it the
 * errors it decides to report, and nothing else.
 *
 *  - No default integrations. The SDK's defaults patch http, fetch, console
 *    and Express, install global error handlers, and attach headers, bodies
 *    and local variables. None of that is wanted next to people's data.
 *  - No runtime module hooks, no tracing, no breadcrumbs.
 *  - Every data-collection category is switched off as well, and
 *    `scrubEvent` is the last gate before an event leaves.
 */
export function sentryOptions(
  config: SentryEnv,
  service: 'api' | 'worker',
): Sentry.NodeOptions {
  return {
    dsn: config.dsn,
    environment: config.environment,
    ...(config.release && { release: config.release }),
    integrations: [
      Sentry.linkedErrorsIntegration(),
      Sentry.dedupeIntegration(),
    ],
    enableRuntimeChannelInjection: false,
    enableOpenTelemetrySetup: false,
    dataCollection: NO_DATA_COLLECTION,
    maxBreadcrumbs: 0,
    attachStacktrace: false,
    sendClientReports: false,
    initialScope: { tags: { service } },
    beforeSend: (event) => scrubEvent(event),
    beforeBreadcrumb: () => null,
  };
}

/** Returns whether reporting is on. Call once, before the application is created. */
export function initSentry(config: SentryEnv | null): boolean {
  if (!config) return false;
  Sentry.initWithoutDefaultIntegrations(sentryOptions(config, 'api'));
  return true;
}

/**
 * Report an unexpected error. A no-op when reporting is off. Tags are ids
 * and names only (request id, user id, route pattern); `scrubEvent` drops
 * any other.
 */
export function reportError(
  error: unknown,
  tags: Record<string, string | number | undefined>,
): void {
  if (!Sentry.getClient()) return;
  const clean: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(tags)) if (v !== undefined) clean[k] = v;
  Sentry.captureException(error, { tags: clean });
}

/** Send what is queued and stop. For shutdown and tests. */
export async function closeSentry(timeoutMs = 2000): Promise<void> {
  if (Sentry.getClient()) await Sentry.close(timeoutMs);
}
