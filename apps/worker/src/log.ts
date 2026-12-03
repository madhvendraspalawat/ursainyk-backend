import { isStrict } from '@ursainyk/env';
import { createLogger } from '@ursainyk/log';

/**
 * The worker's logger: JSON lines in production, readable lines in
 * development, redacted either way (packages/log). Use this, never
 * console.*: a console call bypasses redaction.
 */
export const log = createLogger({
  service: 'worker',
  json: isStrict(process.env),
});
