// Correcting a verification fact (ADR-0015). zod at every boundary.
import { z } from 'zod';
import { PeriodSchema } from './period';
import { VERIFICATION_OUTCOMES } from './placements';

/** Why a fact is being corrected. The code is fixed vocabulary; it is what the audit log records. */
export const CORRECTION_REASON_CODES = [
  'DATA_ENTRY_ERROR',
  'LEFT_CONFIRMED_LATE',
  'RETURNED_SAME_MONTH',
  'EMPLOYER_DISPUTE',
  'OTHER',
] as const;

export const CORRECTION_DIRECTIONS = ['DOWN', 'UP', 'NEUTRAL'] as const;
export const CORRECTION_STATUSES = [
  'APPLIED',
  'PENDING',
  'APPROVED',
  'REJECTED',
  'BLOCKED_BILLED',
  /** A blocked request resolved by an approved credit note (ADR-0016). */
  'CREDITED',
  /** A blocked request closed by head office without a credit. */
  'DISMISSED',
] as const;

export const VerificationCorrectionCreateSchema = z
  .object({
    /** The outcome the fact should have had. Must differ from the current one. */
    toOutcome: z.enum(VERIFICATION_OUTCOMES),
    reasonCode: z.enum(CORRECTION_REASON_CODES),
    /** Optional detail; required when reasonCode is OTHER. Erasable, never audited. */
    reason: z.string().trim().min(3).max(1000).optional(),
    /** Client-generated; a replay with the same key returns the first result. */
    idempotencyKey: z.string().min(8).max(100),
  })
  .refine((v) => v.reasonCode !== 'OTHER' || v.reason !== undefined, {
    message: 'reason is required when reasonCode is OTHER',
    path: ['reason'],
  });
export type VerificationCorrectionCreate = z.infer<
  typeof VerificationCorrectionCreateSchema
>;

export const CorrectionApproveSchema = z.object({
  note: z.string().trim().min(1).max(1000).optional(),
});
export const CorrectionRejectSchema = z.object({
  note: z.string().trim().min(3).max(1000),
});

export const CorrectionListQuerySchema = z.object({
  status: z.enum(CORRECTION_STATUSES).optional(),
  period: PeriodSchema.optional(),
  placementId: z.string().uuid().optional(),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type CorrectionListQuery = z.infer<typeof CorrectionListQuerySchema>;

export const VerificationListQuerySchema = z.object({
  placementId: z.string().uuid().optional(),
  period: PeriodSchema.optional(),
  /** 'true' to include facts that a correction has superseded. */
  includeSuperseded: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type VerificationListQuery = z.infer<typeof VerificationListQuerySchema>;

/** A correction attempt as returned by the API. */
export const VerificationCorrectionSchema = z.object({
  id: z.string().uuid(),
  placementId: z.string().uuid(),
  period: PeriodSchema,
  targetVerificationId: z.string().uuid(),
  fromOutcome: z.enum(VERIFICATION_OUTCOMES),
  toOutcome: z.enum(VERIFICATION_OUTCOMES),
  direction: z.enum(CORRECTION_DIRECTIONS),
  status: z.enum(CORRECTION_STATUSES),
  reasonCode: z.enum(CORRECTION_REASON_CODES),
  reason: z.string().nullable(),
  centreId: z.string().uuid().nullable(),
  /** Absent, for centre callers, on a correction that head office wrote through a credit note. */
  requestedById: z.string().uuid().optional(),
  /** Present only for callers with platform-wide scope. */
  decidedById: z.string().uuid().nullable().optional(),
  decidedAt: z.string().nullable(),
  decisionNote: z.string().nullable(),
  createdAt: z.string(),
});

export const CorrectionListResultSchema = z.object({
  items: z.array(VerificationCorrectionSchema),
  nextCursor: z.string().uuid().nullable(),
});

/** A verification fact as listed for choosing what to correct. */
export const VerificationFactSchema = z.object({
  id: z.string().uuid(),
  placementId: z.string().uuid(),
  period: PeriodSchema,
  outcome: z.enum(VERIFICATION_OUTCOMES),
  revision: z.number().int().min(1),
  /** False for a fact a correction has superseded. */
  isCurrent: z.boolean(),
  /** The fact this one corrected, if any. */
  supersedesId: z.string().uuid().nullable(),
  /** True while the person-month has an uncredited invoice line. False again after a credit note. */
  billed: z.boolean(),
  /** Last India calendar date (YYYY-MM-DD) on which this period can be corrected. */
  correctableUntil: z.string(),
  createdAt: z.string(),
});
export const VerificationListResultSchema = z.object({
  items: z.array(VerificationFactSchema),
  nextCursor: z.string().uuid().nullable(),
});
