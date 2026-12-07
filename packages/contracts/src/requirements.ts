// Requirement lifecycle + masked feed schemas. zod at every boundary.
import { z } from 'zod';
import { LANGUAGE_CODES, ROLE_CATEGORIES } from './vocabulary';

export const REQUIREMENT_STATUSES = ['OPEN', 'CLOSED'] as const;

export const RequirementCreateSchema = z.object({
  roleTitle: z.string().min(2).max(120),
  headcount: z.number().int().min(1).max(10_000),
  city: z.string().max(100).optional(),
  territoryId: z.string().uuid().optional(),
  /** Paise as strings — BigInt does not survive JSON. */
  salaryMinPaise: z.coerce.bigint().nonnegative().optional(),
  salaryMaxPaise: z.coerce.bigint().nonnegative().optional(),
  terms: z.string().max(2000).optional(),
  /** What kind of job this is. */
  roleCategory: z.enum(ROLE_CATEGORIES).optional(),
  /** Languages the person must speak. A candidate must have all of them. */
  requiredLanguages: z.array(z.enum(LANGUAGE_CODES)).max(5).optional(),
  /** Least total experience, in months. */
  minExperienceMonths: z.number().int().min(0).max(600).optional(),
  /** Sales BD only: post on behalf of this org. Contractors use their own org. */
  orgId: z.string().uuid().optional(),
});
export type RequirementCreate = z.infer<typeof RequirementCreateSchema>;

export const RequirementUpdateSchema = RequirementCreateSchema.omit({ orgId: true })
  .partial()
  .extend({
    status: z.enum(REQUIREMENT_STATUSES).optional(),
    /** null clears it. */
    roleCategory: z.enum(ROLE_CATEGORIES).nullable().optional(),
    /** null clears it. */
    minExperienceMonths: z.number().int().min(0).max(600).nullable().optional(),
  });
export type RequirementUpdate = z.infer<typeof RequirementUpdateSchema>;

export const RequirementListQuerySchema = z.object({
  status: z.enum(REQUIREMENT_STATUSES).optional(),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type RequirementListQuery = z.infer<typeof RequirementListQuerySchema>;
