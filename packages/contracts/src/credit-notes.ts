// Credit notes: reversing a billed person-month (ADR-0016). zod at every boundary.
import { z } from 'zod';
import { PeriodSchema } from './period';
import { CORRECTION_REASON_CODES } from './verification-corrections';

export const CREDIT_NOTE_STATUSES = ['PENDING', 'APPROVED', 'REJECTED'] as const;

export const CreditNoteCreateSchema = z
  .object({
    placementId: z.string().uuid(),
    /** The billed month to reverse. Not bound by the 60-day correction window. */
    period: PeriodSchema,
    /** Same vocabulary as corrections; the code is what the audit log records. */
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
export type CreditNoteCreate = z.infer<typeof CreditNoteCreateSchema>;

export const CreditNoteListQuerySchema = z.object({
  status: z.enum(CREDIT_NOTE_STATUSES).optional(),
  period: PeriodSchema.optional(),
  placementId: z.string().uuid().optional(),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type CreditNoteListQuery = z.infer<typeof CreditNoteListQuerySchema>;

const PaiseSchema = z.string().regex(/^\d+$/, 'integer paise as a string');

/** A credit note as returned to head-office roles. Never returned to centres or contractors. */
export const CreditNoteSchema = z.object({
  id: z.string().uuid(),
  placementId: z.string().uuid(),
  period: PeriodSchema,
  /** The billing cycle whose lines the note reverses. */
  cycle: z.number().int().min(1),
  status: z.enum(CREDIT_NOTE_STATUSES),
  reasonCode: z.enum(CORRECTION_REASON_CODES),
  reason: z.string().nullable(),
  /** Invoice amount the note reverses, as a positive figure. */
  invoicePaise: PaiseSchema,
  /** Payout amount clawed back; null when the cycle has no payout line. */
  payoutPaise: PaiseSchema.nullable(),
  issuedById: z.string().uuid(),
  decidedById: z.string().uuid().nullable(),
  decidedAt: z.string().nullable(),
  decisionNote: z.string().nullable(),
  createdAt: z.string(),
});

export const CreditNoteListResultSchema = z.object({
  items: z.array(CreditNoteSchema),
  nextCursor: z.string().uuid().nullable(),
});
