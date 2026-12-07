// Billing / payouts / scoring-config / admin-org / system-config schemas.
import { z } from 'zod';
import { PeriodSchema } from './period';

export const BillingRunSchema = z.object({
  period: PeriodSchema,
  /**
   * Client-supplied correlation id, recorded in the audit log. It does not
   * decide what gets billed: the ledger allows one line per placement, period
   * and kind, so any rerun of a month writes only lines that are missing
   * (ADR-0013).
   */
  idempotencyKey: z.string().min(8).max(100),
});
export type BillingRun = z.infer<typeof BillingRunSchema>;

/** Paise as a decimal string: amounts are BigInt server-side (ADR-0005). */
const PaiseSchema = z.string().regex(/^\d+$/, 'integer paise as a string');
const BillingTotalsSchema = z.object({
  invoicedPaise: PaiseSchema,
  payoutPaise: PaiseSchema,
});

export const BillingRunResultSchema = z.object({
  runId: z.string().uuid(),
  period: PeriodSchema,
  /** Ledger lines this run appended. */
  linesWritten: z.number().int().min(0),
  /** Lines already in the ledger for this period, left untouched. */
  linesSkipped: z.number().int().min(0),
  /** Sum of the lines this run appended. */
  writtenTotals: BillingTotalsSchema,
  /** Net of every ledger line for the period after this run (credits subtracted). */
  periodLedgerTotals: BillingTotalsSchema,
  totals: BillingTotalsSchema.meta({
    deprecated: true,
    description:
      'Every billable fact priced at the current rates. Not what was written and, after a rate change, not what the ledger holds. Use writtenTotals or periodLedgerTotals.',
  }),
});
export type BillingRunResult = z.infer<typeof BillingRunResultSchema>;

/**
 * One contractor's invoice for one month, projected from the ledger.
 * `totalPaise` is NET of credit notes (ADR-0016): what is owed.
 */
export const InvoiceProjectionSchema = z.object({
  orgId: z.string().uuid().nullable(),
  period: PeriodSchema,
  totalPaise: PaiseSchema,
  /** Amount reversed by credit notes in this month, as a positive figure. */
  creditedPaise: PaiseSchema,
  /** Number of heads charged. Credit lines are not counted. */
  lines: z.number().int().min(0),
});
export const InvoiceListResultSchema = z.array(InvoiceProjectionSchema);

/**
 * One centre's payout for one month, projected from the ledger.
 * `totalPaise` is NET of clawbacks (ADR-0016): what the centre is due.
 */
export const PayoutProjectionSchema = z.object({
  centreId: z.string().uuid().nullable(),
  period: PeriodSchema,
  totalPaise: PaiseSchema,
  /** Amount clawed back in this month, as a positive figure. */
  clawedBackPaise: PaiseSchema,
  /** Number of heads paid for. Clawback lines are not counted. */
  lines: z.number().int().min(0),
});
export const PayoutListResultSchema = z.array(PayoutProjectionSchema);

export const LedgerQuerySchema = z.object({
  period: PeriodSchema.optional(),
  orgId: z.string().uuid().optional(),
  centreId: z.string().uuid().optional(),
});
export type LedgerQuery = z.infer<typeof LedgerQuerySchema>;

// Weights are relative: the engine normalises them, so they need not sum to
// 100. They must not all be zero, or no score can be computed.
export const ScoringWeightsSchema = z
  .object({
    qualification: z.number().int().min(0).max(100),
    education: z.number().int().min(0).max(100),
    totalExp: z.number().int().min(0).max(100),
    relevantExp: z.number().int().min(0).max(100),
    language: z.number().int().min(0).max(100),
    locationFlexibility: z.number().int().min(0).max(100),
  })
  .refine((w) => Object.values(w).some((v) => v > 0), {
    message: 'at least one weight must be greater than zero',
  });

export const ScoringPresetPutSchema = z.object({
  name: z.string().min(1).max(60),
  weights: ScoringWeightsSchema,
});
export type ScoringPresetPut = z.infer<typeof ScoringPresetPutSchema>;

export const ScoreOverrideSchema = z.object({
  score: z.number().int().min(0).max(900),
  rationale: z.string().min(3).max(2000),
});
export type ScoreOverride = z.infer<typeof ScoreOverrideSchema>;

// ── Admin: centres / territories / orgs / config ────────────────────────────

export const CentreCreateSchema = z.object({
  code: z.string().min(2).max(30),
  name: z.string().min(2).max(120),
});
export const CentrePatchSchema = z.object({ active: z.boolean() });

export const TerritoryCreateSchema = z.object({
  code: z.string().min(2).max(30),
  name: z.string().min(2).max(120),
});
export const TerritoryPatchSchema = z.object({
  name: z.string().min(2).max(120).optional(),
  active: z.boolean().optional(),
});

export const OrgCreateSchema = z.object({ name: z.string().min(2).max(160) });
export const OrgPatchSchema = z.object({
  name: z.string().min(2).max(160).optional(),
  active: z.boolean().optional(),
});
export const EmployerIdentityPutSchema = z.object({
  companyName: z.string().min(2).max(160),
  contactName: z.string().max(120).optional(),
  contactPhone: z.string().max(20).optional(),
});

export const ConfigPutSchema = z.object({ value: z.unknown() });
