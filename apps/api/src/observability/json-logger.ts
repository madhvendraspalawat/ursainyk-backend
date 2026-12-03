import { ConsoleLogger, type LogLevel } from '@nestjs/common';
import { redact, redactValue } from '@ursainyk/log';
import { currentRequestFields } from './request-context';

/**
 * Production logger: one JSON object per line, in the same shape as the
 * worker's (packages/log). Every line carries the request id and, once the
 * request is authenticated, the user id; every string is redacted, so a
 * phone number, an email address or a token inside a message or a stack
 * does not reach the log store.
 */
export class JsonLogger extends ConsoleLogger {
  constructor() {
    super({ json: true, colors: false, compact: true });
  }

  protected getJsonLogObject(
    message: unknown,
    options: {
      context: string;
      logLevel: LogLevel;
      writeStreamType?: 'stdout' | 'stderr';
      errorStack?: unknown;
    },
  ) {
    return buildLogObject(message, options) as ReturnType<
      ConsoleLogger['getJsonLogObject']
    >;
  }
}

/** Separate from the class so it can be tested without capturing stdout. */
export function buildLogObject(
  message: unknown,
  options: { context?: string; logLevel: string; errorStack?: unknown },
): Record<string, unknown> {
  // A message that is an object contributes its keys as fields.
  const fields =
    message !== null && typeof message === 'object' && !Array.isArray(message)
      ? (redactValue(message) as Record<string, unknown>)
      : { message: redact(String(message)) };
  const { message: text, ...rest } = fields;
  return {
    timestamp: new Date().toISOString(),
    level: options.logLevel === 'log' ? 'info' : options.logLevel,
    service: 'api',
    message: typeof text === 'string' ? text : '',
    ...(options.context && { context: options.context }),
    ...currentRequestFields(),
    ...rest,
    ...(typeof options.errorStack === 'string' && {
      stack: redact(options.errorStack),
    }),
  };
}
