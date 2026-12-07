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
