// Matcher policy per territory (ADR-0021). zod at every boundary.
import { z } from 'zod';

export const MATCH_MODES = ['OFF', 'RULES', 'LEARNED'] as const;

/** Settings a territory has before anyone has changed them. */
export const MATCH_POLICY_DEFAULTS = {
  mode: 'OFF',
  killSwitch: false,
  explorationRate: 0.1,
  holdoutRate: 0.2,
  maxOpenPerCandidate: 3,
  suggestionTtlDays: 7,
  cooldownDays: 14,
} as const;

/**
 * Switch a territory's matcher on or off and change its settings. LEARNED is
 * never set here: a territory gets a learned ranker only through an approved
 * promotion. Setting RULES or OFF on a LEARNED territory takes it back.
 */
export const MatchPolicyPatchSchema = z
  .object({
    /** The `version` last read; 0 for a territory never changed. */
    expectedVersion: z.number().int().min(0),
    mode: z.enum(['OFF', 'RULES']).optional(),
    /** Share of slots shown from outside the rules' top picks. */
    explorationRate: z.number().min(0.02).max(0.2).optional(),
    /** Share of requirements always ranked by rules. */
    holdoutRate: z.number().min(0.1).max(0.5).optional(),
    maxOpenPerCandidate: z.number().int().min(1).max(10).optional(),
    suggestionTtlDays: z.number().int().min(1).max(30).optional(),
    cooldownDays: z.number().int().min(0).max(90).optional(),
  })
  .strict();
export type MatchPolicyPatch = z.infer<typeof MatchPolicyPatchSchema>;

export const MatchPolicyKillSchema = z
  .object({ note: z.string().min(3).max(500).optional() })
  .strict();
export type MatchPolicyKill = z.infer<typeof MatchPolicyKillSchema>;

export const MatchPolicySchema = z.object({
  territoryId: z.string().uuid(),
  territoryCode: z.string(),
  mode: z.enum(MATCH_MODES),
  killSwitch: z.boolean(),
  /** Whether the matcher makes suggestions here now: on, and not stopped. */
  generating: z.boolean(),
  explorationRate: z.number(),
  holdoutRate: z.number(),
  maxOpenPerCandidate: z.number().int(),
  suggestionTtlDays: z.number().int(),
  cooldownDays: z.number().int(),
  rollbackCount: z.number().int(),
  /** 0 until the territory's settings are first changed. */
  version: z.number().int(),
  updatedAt: z.string().nullable(),
});
export const MatchPolicyListSchema = z.object({ items: z.array(MatchPolicySchema) });

/** Figures for a window of showings. Dates are calendar dates, India time. */
export const MatchMetricsQuerySchema = z.object({
  territoryId: z.string().uuid().optional(),
  /** First day, 'YYYY-MM-DD'. Default: 90 days before `to`. */
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** Last day, 'YYYY-MM-DD'. Default: today. */
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
export type MatchMetricsQuery = z.infer<typeof MatchMetricsQuerySchema>;

const Count = z.number().int().nullable();

/**
 * One territory and arm. Counts are of showings made in the window. A count
 * given as null was withheld because it was small (see `suppressed`).
 */
export const MatchMetricsRowSchema = z.object({
  territoryId: z.string().uuid(),
  arm: z.enum(['RULES', 'RULES_HOLDOUT', 'LEARNED']),
  slates: Count,
  shown: Count,
  /** Shown from outside the rules' top picks. */
  explored: Count,
  open: Count,
  accepted: Count,
  dismissed: Count,
  expired: Count,
  withdrawn: Count,
  joined: Count,
  /** Showings whose three months are over and that count toward learning. */
  matured: Count,
  /** Months worked across matured showings. */
  rewardMonths: Count,
  /** rewardMonths / matured; null when there are none, or withheld. */
  meanReward: z.number().nullable(),
  /** True when small counts in this row were withheld. */
  suppressed: z.boolean(),
});
export const MatchMetricsSchema = z.object({
  from: z.string(),
  to: z.string(),
  items: z.array(MatchMetricsRowSchema),
});

export const PROMOTION_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'SUPERSEDED'] as const;

export const MatchPromotionListQuerySchema = z.object({
  status: z.enum(PROMOTION_STATUSES).optional(),
  territoryId: z.string().uuid().optional(),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type MatchPromotionListQuery = z.infer<typeof MatchPromotionListQuerySchema>;

export const MatchPromotionApproveSchema = z
  .object({ note: z.string().min(1).max(500).optional() })
  .strict();
export const MatchPromotionRejectSchema = z
  .object({ note: z.string().min(3).max(500) })
  .strict();

/** The figures a verdict rests on. Aggregates only. */
export const MatchEvaluationSchema = z.object({
  id: z.string().uuid(),
  at: z.string(),
  modelId: z.string().uuid(),
  /** 1 for the first look ever; the level tested at falls with each. */
  look: z.number().int(),
  windowFrom: z.string(),
  windowTo: z.string(),
  alpha: z.number(),
  gateVersion: z.string(),
  passed: z.boolean(),
  /** Why not, as codes. Empty when passed. */
  reasons: z.array(z.string()),
  result: z.unknown(),
});

/** A request to move a territory to a learned ranker, with its evidence. */
export const MatchPromotionSchema = z.object({
  id: z.string().uuid(),
  territoryId: z.string().uuid(),
  modelId: z.string().uuid(),
  status: z.enum(PROMOTION_STATUSES),
  requestedAt: z.string(),
  decidedById: z.string().uuid().nullable(),
  decidedAt: z.string().nullable(),
  decisionNote: z.string().nullable(),
  evaluation: MatchEvaluationSchema,
});
export const MatchPromotionListSchema = z.object({
  items: z.array(MatchPromotionSchema),
  nextCursor: z.string().uuid().nullable(),
});

export const MatchEvaluationListQuerySchema = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type MatchEvaluationListQuery = z.infer<typeof MatchEvaluationListQuerySchema>;
export const MatchEvaluationListSchema = z.object({
  items: z.array(MatchEvaluationSchema),
  nextCursor: z.string().uuid().nullable(),
});
