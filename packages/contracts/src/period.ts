// The one definition of a billing period for every request schema.
import { z } from 'zod';

/** 'YYYY-MM' in India time. Whether a period is allowed is a service rule. */
export const PeriodSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'period is YYYY-MM');
