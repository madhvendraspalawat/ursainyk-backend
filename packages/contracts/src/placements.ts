// Placement pipeline + verification + matching schemas. zod at every boundary.
import { z } from 'zod';
import { PeriodSchema } from './period';

export const PLACEMENT_STAGES = ['MET', 'SUITABLE', 'CALLBACK', 'PLACED', 'JOINED'] as const;
export const VERIFICATION_OUTCOMES = ['ACTIVE', 'LEFT', 'WON_BACK'] as const;

export const PlacementCreateSchema = z.object({
  candidateId: z.string().uuid(),
  requirementId: z.string().uuid(),
});
export type PlacementCreate = z.infer<typeof PlacementCreateSchema>;

export const PlacementStageSchema = z
  .object({
    stage: z.enum(PLACEMENT_STAGES),
    /**
     * The India calendar date the person actually joined, for a JOINED
     * transition recorded late. Not in the future and at most 31 days before
     * the placement was created. Omitted: the joining date is now.
     */
    joinedOn: z.iso.date().optional(),
  })
  .refine((v) => v.joinedOn === undefined || v.stage === 'JOINED', {
    message: 'joinedOn is only valid with stage JOINED',
    path: ['joinedOn'],
  });
export type PlacementStage = z.infer<typeof PlacementStageSchema>;

export const PlacementListQuerySchema = z.object({
  stage: z.enum(PLACEMENT_STAGES).optional(),
  requirementId: z.string().uuid().optional(),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type PlacementListQuery = z.infer<typeof PlacementListQuerySchema>;

export const VerificationCreateSchema = z.object({
  placementId: z.string().uuid(),
  period: PeriodSchema,
  outcome: z.enum(VERIFICATION_OUTCOMES),
  notes: z.string().max(1000).optional(),
});
export type VerificationCreate = z.infer<typeof VerificationCreateSchema>;

export const VerificationDueQuerySchema = z.object({ period: PeriodSchema });

export const SuggestionCreateSchema = z.object({
  requirementId: z.string().uuid(),
  candidateId: z.string().uuid(),
});
export type SuggestionCreate = z.infer<typeof SuggestionCreateSchema>;

/** Result of accepting or dismissing a suggestion. */
export const SuggestionDecisionResultSchema = z.object({
  id: z.string().uuid(),
  requirementId: z.string().uuid(),
  candidateId: z.string().uuid(),
  suggestedById: z.string().uuid(),
  status: z.enum(['SUGGESTED', 'ACCEPTED', 'DISMISSED']),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** The placement an accept created or found for the pair; null on dismiss. */
  placementId: z.string().uuid().nullable(),
});
export type SuggestionDecisionResult = z.infer<
  typeof SuggestionDecisionResultSchema
>;

export const SuggestionListQuerySchema = z.object({
  requirementId: z.string().uuid().optional(),
  status: z.enum(['SUGGESTED', 'ACCEPTED', 'DISMISSED']).optional(),
  /** `nextCursor` of the previous page. */
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type SuggestionListQuery = z.infer<typeof SuggestionListQuerySchema>;
