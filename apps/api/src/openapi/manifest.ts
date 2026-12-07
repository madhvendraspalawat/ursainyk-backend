/**
 * The endpoint manifest — the single source the OpenAPI export renders.
 * Request shapes come straight from @ursainyk/contracts (zod v4 → JSON Schema),
 * so the contract can never drift from what the controllers actually parse.
 * `permission` mirrors the @Require() on the route (informational for the
 * frontend: which role sees which surface).
 */
import { z, type ZodType } from 'zod';
import * as c from '@ursainyk/contracts';

export interface EndpointSpec {
  method: 'get' | 'post' | 'patch' | 'put' | 'delete';
  path: string;
  tag: string;
  summary: string;
  public?: boolean;
  permission?: string;
  body?: ZodType;
  query?: ZodType;
  response?: ZodType;
  responseDescription?: string;
  /** HTTP status of the success response. Defaults to 200. */
  successStatus?: 200 | 201 | 202 | 204;
  /** Further success statuses carrying the same response body. */
  alsoSuccess?: { status: 200 | 201 | 202; description: string }[];
}

const uuidParam = (name: string) => ({ name, schema: z.string().uuid() });
void uuidParam; // path params are rendered generically from {placeholders}

export const ENDPOINTS: EndpointSpec[] = [
  // ── Auth ──────────────────────────────────────────────────────────────────
  {
    method: 'post',
    path: '/auth/otp/request',
    tag: 'auth',
    summary: 'Request candidate OTP (auto-registers unknown phones)',
    public: true,
    body: c.OtpRequestSchema,
  },
  {
    method: 'post',
    path: '/auth/otp/verify',
    tag: 'auth',
    summary: 'Verify OTP → token pair',
    public: true,
    body: c.OtpVerifySchema,
    response: c.TokenPairSchema,
  },
  {
    method: 'post',
    path: '/auth/login',
    tag: 'auth',
    summary: 'Portal login (TOTP required for enrolled admins)',
    public: true,
    body: c.PasswordLoginSchema,
    response: c.TokenPairSchema,
  },
  {
    method: 'post',
    path: '/auth/refresh',
    tag: 'auth',
    summary: 'Rotate refresh token (reuse revokes the family)',
    public: true,
    body: c.RefreshSchema,
    response: c.TokenPairSchema,
  },
  {
    method: 'post',
    path: '/auth/logout',
    tag: 'auth',
    summary: 'Revoke all refresh tokens',
  },
  {
    method: 'get',
    path: '/auth/me',
    tag: 'auth',
    summary: 'Current principal (roles, territories, orgs)',
  },
  {
    method: 'post',
    path: '/auth/password/change',
    tag: 'auth',
    summary: 'Change own password (revokes all sessions)',
    body: c.PasswordChangeSchema,
  },
  {
    method: 'post',
    path: '/auth/totp/enroll',
    tag: 'auth',
    summary:
      'Start TOTP (re-)enrollment from a session → otpauth URI. Already enrolled: the current code is required (409 MFA_ALREADY_ENROLLED without it)',
    body: c.TotpEnrollSchema,
    response: c.TotpSecretSchema,
  },
  {
    method: 'post',
    path: '/auth/totp/activate',
    tag: 'auth',
    summary:
      'Prove TOTP possession — ends all sessions; enforced at next login',
    body: c.TotpActivateSchema,
  },
  {
    method: 'post',
    path: '/auth/totp/enrollment/start',
    tag: 'auth',
    summary:
      'Start TOTP enrollment without a session, with the token from password/set → otpauth URI',
    public: true,
    body: c.TotpEnrollmentStartSchema,
    response: c.TotpSecretSchema,
  },
  {
    method: 'post',
    path: '/auth/totp/enrollment/complete',
    tag: 'auth',
    summary:
      'Finish TOTP enrollment without a session: uses the token up; then log in with a code',
    public: true,
    body: c.TotpEnrollmentCompleteSchema,
  },
  {
    method: 'post',
    path: '/auth/password/set',
    tag: 'auth',
    summary:
      'Redeem single-use set-password link (invite/reset). Returns a TOTP enrollment token for a head-office user with no authenticator',
    public: true,
    body: c.PasswordSetSchema,
    response: c.PasswordSetResultSchema,
  },
  // ── User management ───────────────────────────────────────────────────────
  {
    method: 'post',
    path: '/identity/users',
    tag: 'identity',
    summary: 'Create portal user (temp password returned once)',
    permission: 'user_account:create',
    body: c.CreateUserSchema,
  },
  {
    method: 'post',
    path: '/identity/users/{id}/roles',
    tag: 'identity',
    summary:
      'Grant role (granting a head-office role ends all sessions of that user)',
    permission: 'user_account:configure',
    body: c.GrantRoleSchema,
  },
  {
    method: 'delete',
    path: '/identity/users/{id}/roles/{role}',
    tag: 'identity',
    summary: 'Revoke role (revokes sessions)',
    permission: 'user_account:configure',
  },
  {
    method: 'patch',
    path: '/identity/users/{id}/status',
    tag: 'identity',
    summary: 'Enable/disable user (disable = forced logout)',
    permission: 'user_account:update',
    body: c.UpdateUserStatusSchema,
  },
  {
    method: 'post',
    path: '/identity/users/{id}/reset-password',
    tag: 'identity',
    summary: 'Admin password reset (temp password returned once)',
    permission: 'user_account:update',
  },
  {
    method: 'post',
    path: '/identity/users/{id}/totp/reset',
    tag: 'identity',
    summary:
      'Lost device: clear the two-factor of a user, end their sessions, email a set-password link. Super Admin only; never your own',
    permission: 'user_account:configure',
    response: c.TotpResetResultSchema,
  },
  // ── Candidates ────────────────────────────────────────────────────────────
  {
    method: 'get',
    path: '/candidates/me',
    tag: 'candidates',
    summary: 'Own profile (lazily created as DRAFT)',
    permission: 'candidate_profile:read',
  },
  {
    method: 'patch',
    path: '/candidates/me',
    tag: 'candidates',
    summary: 'Update own draft profile',
    permission: 'candidate_profile:update',
    body: c.CandidateSelfUpdateSchema,
  },
  {
    method: 'post',
    path: '/candidates/me/submit',
    tag: 'candidates',
    summary: 'Submit for review',
    permission: 'candidate_profile:update',
  },
  {
    method: 'post',
    path: '/candidates',
    tag: 'candidates',
    summary:
      'ESM walk-in intake (territory-fenced). A phone that already has a profile is refused (409 CANDIDATE_PHONE_IN_USE, listing the profiles) unless confirmDifferentPerson is true',
    permission: 'candidate_profile:create',
    body: c.WalkInCandidateSchema,
  },
  {
    method: 'get',
    path: '/candidates',
    tag: 'candidates',
    summary: 'List (ESM: territory; admin: all)',
    permission: 'candidate_profile:read',
    query: c.CandidateListQuerySchema,
  },
  {
    method: 'get',
    path: '/candidates/{id}',
    tag: 'candidates',
    summary: 'Detail (scope-fenced)',
    permission: 'candidate_profile:read',
  },
  // ── Review gate ───────────────────────────────────────────────────────────
  {
    method: 'get',
    path: '/review/queue',
    tag: 'review',
    summary: 'Pending-review queue, oldest first',
    permission: 'candidate_profile:approve',
    query: c.ReviewQueueQuerySchema,
  },
  {
    method: 'post',
    path: '/review/{id}/approve',
    tag: 'review',
    summary:
      'Approve with optional corrections (auto-scores; training capture). territoryId is required when the candidate has none (400 TERRITORY_REQUIRED, TERRITORY_UNKNOWN) and may not change an existing one (409 TERRITORY_ALREADY_SET)',
    permission: 'candidate_profile:approve',
    body: c.ReviewApproveSchema,
  },
  {
    method: 'post',
    path: '/review/{id}/reject',
    tag: 'review',
    summary: 'Reject with rationale',
    permission: 'candidate_profile:approve',
    body: c.ReviewRejectSchema,
  },
  // ── Documents / parser ────────────────────────────────────────────────────
  {
    method: 'post',
    path: '/documents/uploads',
    tag: 'documents',
    summary: 'Presigned upload URL (résumé photo/PDF)',
    permission: 'candidate_profile:update',
    body: c.DocumentUploadRequestSchema,
  },
  {
    method: 'post',
    path: '/documents/{id}/confirm',
    tag: 'documents',
    summary: 'Confirm upload → ingestion pipeline (validate, scan, parse)',
    permission: 'candidate_profile:update',
  },
  {
    method: 'get',
    path: '/documents/{id}',
    tag: 'documents',
    summary: 'Document + presigned download (attachment-only)',
    permission: 'candidate_profile:read',
  },
  // ── Requirements ──────────────────────────────────────────────────────────
  {
    method: 'post',
    path: '/requirements',
    tag: 'requirements',
    summary:
      'Post requirement (contractor own org; Sales on behalf). Optional matching fields: roleCategory, requiredLanguages, minExperienceMonths',
    permission: 'requirement:create',
    body: c.RequirementCreateSchema,
  },
  {
    method: 'get',
    path: '/requirements',
    tag: 'requirements',
    summary: 'List: contractor=own, ESM=masked territory feed, admin=all',
    permission: 'requirement:read',
    query: c.RequirementListQuerySchema,
  },
  {
    method: 'get',
    path: '/requirements/{id}',
    tag: 'requirements',
    summary: 'Detail (masked for ESM)',
    permission: 'requirement:read',
  },
  {
    method: 'patch',
    path: '/requirements/{id}',
    tag: 'requirements',
    summary: 'Edit / close lifecycle',
    permission: 'requirement:update',
    body: c.RequirementUpdateSchema,
  },
  {
    method: 'get',
    path: '/requirements/{id}/employer',
    tag: 'requirements',
    summary: 'Unmask employer identity (audited, ADR-0006)',
    permission: 'employer_identity:read',
  },
  // ── Placements / pipeline ─────────────────────────────────────────────────
  {
    method: 'post',
    path: '/placements',
    tag: 'placements',
    summary:
      'Create placement (APPROVED candidate × OPEN requirement); returns the existing one if the pair already has it',
    permission: 'placement:create',
    body: c.PlacementCreateSchema,
    responseDescription: 'Placement created',
    successStatus: 201,
    alsoSuccess: [
      {
        status: 200,
        description:
          'The candidate and requirement already had a placement; it is returned unchanged',
      },
    ],
  },
  {
    method: 'patch',
    path: '/placements/{id}/stage',
    tag: 'placements',
    summary:
      'Advance pipeline (forward-only). JOINED stamps joinedAt: now, or the optional joinedOn date (not future, at most 31 days before the placement was created)',
    permission: 'placement:update',
    body: c.PlacementStageSchema,
  },
  {
    method: 'get',
    path: '/placements',
    tag: 'placements',
    summary: 'List (ESM territory / contractor supplied / candidate own)',
    permission: 'placement:read',
    query: c.PlacementListQuerySchema,
  },
  // ── Matching ──────────────────────────────────────────────────────────────
  {
    method: 'post',
    path: '/matching/suggestions',
    tag: 'matching',
    summary:
      'Ops suggests candidate×requirement (training capture). One per pair: repeating it returns the existing suggestion. The pair must share a territory (409 TERRITORY_MISMATCH)',
    permission: 'match_suggestion:create',
    body: c.SuggestionCreateSchema,
  },
  {
    method: 'get',
    path: '/matching/suggestions',
    tag: 'matching',
    summary:
      'List suggestions (cursor-paginated: items, nextCursor). Open and decided ones by default; EXPIRED and WITHDRAWN only when asked for by status',
    permission: 'match_suggestion:read',
    query: c.SuggestionListQuerySchema,
  },
  {
    method: 'post',
    path: '/matching/suggestions/{id}/accept',
    tag: 'matching',
    summary:
      'ESM accepts → placement (also needs placement:create; repeating an accept returns the same result)',
    permission: 'match_suggestion:update',
    response: c.SuggestionDecisionResultSchema,
    successStatus: 201,
  },
  {
    method: 'post',
    path: '/matching/suggestions/{id}/dismiss',
    tag: 'matching',
    summary:
      'Dismiss, optionally saying why (reasonCode, note). The same person dismissing again gets the same result; otherwise 400 if it is no longer open',
    permission: 'match_suggestion:update',
    body: c.SuggestionDismissSchema,
    response: c.SuggestionDecisionResultSchema,
    successStatus: 201,
  },
  {
    method: 'post',
    path: '/matching/requirements/{id}/refresh',
    tag: 'matching',
    summary:
      'Ask the matcher to look at a requirement again on its next round. It decides for itself whether to suggest anyone',
    permission: 'match_suggestion:create',
    successStatus: 202,
  },
  {
    method: 'get',
    path: '/matching/overview',
    tag: 'matching',
    summary: 'Demand vs supply by territory',
    permission: 'match_suggestion:create',
  },
  {
    method: 'get',
    path: '/matching/promotions',
    tag: 'matching',
    summary:
      'Requests to move a territory from rules to a learned ranker, newest first, each with the evaluation it rests on',
    permission: 'matching_policy:read',
    query: c.MatchPromotionListQuerySchema,
    response: c.MatchPromotionListSchema,
  },
  {
    method: 'post',
    path: '/matching/promotions/{id}/approve',
    tag: 'matching',
    summary:
      'Approve: the territory switches to the learned ranker. 409 PROMOTION_ALREADY_DECIDED, TERRITORY_NOT_ON_RULES, MODEL_UNUSABLE. The same person approving again gets the same result',
    permission: 'matching_policy:approve',
    body: c.MatchPromotionApproveSchema,
  },
  {
    method: 'post',
    path: '/matching/promotions/{id}/reject',
    tag: 'matching',
    summary: 'Reject, with a reason: the territory stays on rules',
    permission: 'matching_policy:approve',
    body: c.MatchPromotionRejectSchema,
  },
  {
    method: 'get',
    path: '/matching/evaluations',
    tag: 'matching',
    summary:
      'Every look at a learned ranker: the figures, the verdict, and why not when it failed. Newest first',
    permission: 'matching_policy:read',
    query: c.MatchEvaluationListQuerySchema,
    response: c.MatchEvaluationListSchema,
  },
  {
    method: 'get',
    path: '/matching/metrics',
    tag: 'matching',
    summary:
      'How the matcher is doing per territory and arm: showings, what centres did with them, joins and months worked. Counts only. A reader who may only look does not see counts below 5',
    permission: 'matching_policy:read',
    query: c.MatchMetricsQuerySchema,
    response: c.MatchMetricsSchema,
  },
  {
    method: 'get',
    path: '/matching/policy',
    tag: 'matching',
    summary:
      'Matcher state per territory: mode, kill switch, settings. A territory never changed is OFF at version 0',
    permission: 'matching_policy:read',
    response: c.MatchPolicyListSchema,
  },
  {
    method: 'get',
    path: '/matching/policy/{territoryId}',
    tag: 'matching',
    summary: 'Matcher state of one territory',
    permission: 'matching_policy:read',
    response: c.MatchPolicySchema,
  },
  {
    method: 'patch',
    path: '/matching/policy/{territoryId}',
    tag: 'matching',
    summary:
      'Switch the matcher on (RULES) or off, or change its settings. Needs the version last read (409 POLICY_VERSION_CONFLICT). LEARNED is set only by an approved promotion',
    permission: 'matching_policy:configure',
    body: c.MatchPolicyPatchSchema,
    response: c.MatchPolicySchema,
  },
  {
    method: 'post',
    path: '/matching/policy/{territoryId}/kill',
    tag: 'matching',
    summary:
      'Stop the matcher in a territory at once, whatever its mode. Repeating it changes nothing',
    permission: 'matching_policy:update',
    body: c.MatchPolicyKillSchema,
    response: c.MatchPolicySchema,
  },
  {
    method: 'post',
    path: '/matching/policy/{territoryId}/unkill',
    tag: 'matching',
    summary: 'Let the matcher run again. Repeating it changes nothing',
    permission: 'matching_policy:update',
    body: c.MatchPolicyKillSchema,
    response: c.MatchPolicySchema,
  },
  // ── Verification ──────────────────────────────────────────────────────────
  {
    method: 'post',
    path: '/verifications',
    tag: 'verification',
    summary:
      'Submit immutable monthly fact (drives all money). JOINED placements only; period from the joining month up to the current India-time month',
    permission: 'verification:create',
    body: c.VerificationCreateSchema,
  },
  {
    method: 'get',
    path: '/verifications/due',
    tag: 'verification',
    summary:
      'Placements joined by the end of the period and missing its fact; 400 for a future period',
    permission: 'verification:create',
    query: c.VerificationDueQuerySchema,
  },
  {
    method: 'get',
    path: '/verifications/winback',
    tag: 'verification',
    summary: 'Retention list: LEFT in period, not since won back',
    permission: 'verification:create',
    query: c.VerificationDueQuerySchema,
  },
  {
    method: 'get',
    path: '/verifications',
    tag: 'verification',
    summary:
      'List facts (current only unless includeSuperseded) with revision, billed flag and last correctable date',
    permission: 'verification:read',
    query: c.VerificationListQuerySchema,
    response: c.VerificationListResultSchema,
  },
  {
    method: 'post',
    path: '/verifications/{id}/corrections',
    tag: 'verification',
    summary:
      'Correct a fact by superseding it (ADR-0015). The server derives the direction: downward and money-neutral changes apply at once (201); upward changes wait for approval (202). 409 codes: FACT_NOT_CURRENT, PERSON_MONTH_BILLED, CORRECTION_WINDOW_CLOSED, CORRECTION_ALREADY_PENDING, IDEMPOTENCY_KEY_REUSED. 503 PERIOD_BUSY: billing is running, retry',
    permission: 'verification_correction:create',
    body: c.VerificationCorrectionCreateSchema,
    response: c.VerificationCorrectionSchema,
    responseDescription: 'Applied: the fact is superseded',
    successStatus: 201,
    alsoSuccess: [
      {
        status: 202,
        description: 'Upward correction recorded, waiting for approval',
      },
      {
        status: 200,
        description:
          'Replay of an earlier request with the same idempotencyKey',
      },
    ],
  },
  {
    method: 'get',
    path: '/verification-corrections',
    tag: 'verification',
    summary:
      'List corrections (centre: its territories; Ops, Finance, ESM Manager, Super Admin: all)',
    permission: 'verification_correction:read',
    query: c.CorrectionListQuerySchema,
    response: c.CorrectionListResultSchema,
  },
  {
    method: 'post',
    path: '/verification-corrections/{id}/approve',
    tag: 'verification',
    summary:
      'Approve a pending upward correction: the fact is superseded. 403 for the requester or a member of the centre that would be paid; 409 CORRECTION_ALREADY_DECIDED',
    permission: 'verification_correction:approve',
    body: c.CorrectionApproveSchema,
    response: c.VerificationCorrectionSchema,
  },
  {
    method: 'post',
    path: '/verification-corrections/{id}/reject',
    tag: 'verification',
    summary: 'Reject a pending upward correction (note required)',
    permission: 'verification_correction:approve',
    body: c.CorrectionRejectSchema,
    response: c.VerificationCorrectionSchema,
  },
  {
    method: 'post',
    path: '/verification-corrections/{id}/dismiss',
    tag: 'verification',
    summary:
      'Close a blocked (BLOCKED_BILLED) request without a credit note; note required. 409 CORRECTION_NOT_BLOCKED',
    permission: 'credit_note:approve',
    body: c.CorrectionRejectSchema,
    response: c.VerificationCorrectionSchema,
  },
  // ── Scoring ───────────────────────────────────────────────────────────────
  {
    method: 'get',
    path: '/scoring/presets',
    tag: 'scoring',
    summary: 'List presets (versioned, recomputable)',
    permission: 'candidate_score:configure',
  },
  {
    method: 'put',
    path: '/scoring/presets',
    tag: 'scoring',
    summary: 'New active preset',
    permission: 'candidate_score:configure',
    body: c.ScoringPresetPutSchema,
  },
  {
    method: 'post',
    path: '/scoring/candidates/{id}/override',
    tag: 'scoring',
    summary: 'Manual score override (training capture)',
    permission: 'candidate_score:configure',
    body: c.ScoreOverrideSchema,
  },
  // ── Billing / payouts ─────────────────────────────────────────────────────
  {
    method: 'post',
    path: '/billing/runs',
    tag: 'billing',
    summary:
      'Run billing for a period that has ended in India time (idempotent, append-only ledger); 400 for the month in progress or a future month',
    permission: 'invoice:create',
    body: c.BillingRunSchema,
    response: c.BillingRunResultSchema,
    responseDescription:
      'Lines appended by this run. Rerunning a period writes only missing lines.',
    successStatus: 201,
  },
  {
    method: 'get',
    path: '/billing/invoices',
    tag: 'billing',
    summary:
      'Invoice projections per contractor and month; totalPaise is net of credit notes (contractor: own org)',
    permission: 'invoice:read',
    query: c.LedgerQuerySchema,
    response: c.InvoiceListResultSchema,
  },
  {
    method: 'get',
    path: '/payouts',
    tag: 'billing',
    summary:
      'Payout projections per centre and month; totalPaise is net of clawbacks (ESM: own centres)',
    permission: 'payout:read',
    query: c.LedgerQuerySchema,
    response: c.PayoutListResultSchema,
  },
  {
    method: 'post',
    path: '/credit-notes',
    tag: 'billing',
    summary:
      'Issue a credit note for a billed person-month (ADR-0016). Nothing changes until a second person approves it. Not bound by the 60-day correction window. 409 codes: PERSON_MONTH_NOT_BILLED, CREDIT_NOTE_ALREADY_PENDING, IDEMPOTENCY_KEY_REUSED. 503 PERIOD_BUSY: billing is running, retry',
    permission: 'credit_note:create',
    body: c.CreditNoteCreateSchema,
    response: c.CreditNoteSchema,
    responseDescription: 'Issued, waiting for approval',
    successStatus: 201,
    alsoSuccess: [
      {
        status: 200,
        description:
          'Replay of an earlier request with the same idempotencyKey',
      },
    ],
  },
  {
    method: 'get',
    path: '/credit-notes',
    tag: 'billing',
    summary: 'List credit notes (head-office roles only)',
    permission: 'credit_note:read',
    query: c.CreditNoteListQuerySchema,
    response: c.CreditNoteListResultSchema,
  },
  {
    method: 'post',
    path: '/credit-notes/{id}/approve',
    tag: 'billing',
    summary:
      'Approve a credit note: in one step the invoice line is reversed, the centre payout clawed back and the fact superseded with LEFT. 403 for the issuer, a member of the contractor or of the centre concerned, or the filer of the request it answers. 409 codes: CREDIT_NOTE_ALREADY_DECIDED, CREDIT_NOTE_STALE',
    permission: 'credit_note:approve',
    body: c.CorrectionApproveSchema,
    response: c.CreditNoteSchema,
  },
  {
    method: 'post',
    path: '/credit-notes/{id}/reject',
    tag: 'billing',
    summary:
      'Reject a pending credit note (note required); nothing is reversed',
    permission: 'credit_note:approve',
    body: c.CorrectionRejectSchema,
    response: c.CreditNoteSchema,
  },
  // ── Admin: centres / orgs ─────────────────────────────────────────────────
  {
    method: 'post',
    path: '/centres',
    tag: 'admin',
    summary: 'Create ESM centre',
    permission: 'esm_centre:create',
    body: c.CentreCreateSchema,
  },
  {
    method: 'get',
    path: '/centres',
    tag: 'admin',
    summary: 'List centres + territories',
    permission: 'esm_centre:read',
  },
  {
    method: 'patch',
    path: '/centres/{id}',
    tag: 'admin',
    summary: 'Activate/deactivate centre',
    permission: 'esm_centre:update',
    body: c.CentrePatchSchema,
  },
  {
    method: 'post',
    path: '/centres/{id}/territories/{territoryId}',
    tag: 'admin',
    summary: 'Assign territory (redraws RLS perimeter; audited)',
    permission: 'territory:update',
  },
  {
    method: 'delete',
    path: '/centres/{id}/territories/{territoryId}',
    tag: 'admin',
    summary: 'Unassign territory',
    permission: 'territory:update',
  },
  {
    method: 'get',
    path: '/centres/{id}/summary',
    tag: 'admin',
    summary: 'Centre performance snapshot',
    permission: 'esm_centre:read',
  },
  {
    method: 'post',
    path: '/contractor-orgs',
    tag: 'admin',
    summary: 'Contractor org intake',
    permission: 'contractor_org:create',
    body: c.OrgCreateSchema,
  },
  {
    method: 'get',
    path: '/contractor-orgs',
    tag: 'admin',
    summary: 'List orgs (identity excluded — masked table)',
    permission: 'contractor_org:read',
  },
  {
    method: 'patch',
    path: '/contractor-orgs/{id}',
    tag: 'admin',
    summary: 'Edit org',
    permission: 'contractor_org:update',
    body: c.OrgPatchSchema,
  },
  {
    method: 'put',
    path: '/contractor-orgs/{id}/employer',
    tag: 'admin',
    summary: 'Upsert employer identity (the masked join)',
    permission: 'contractor_org:update',
    body: c.EmployerIdentityPutSchema,
  },
  // ── Config (Super Admin) ──────────────────────────────────────────────────
  {
    method: 'post',
    path: '/territories',
    tag: 'config',
    summary: 'Define territory',
    permission: 'territory:create',
    body: c.TerritoryCreateSchema,
  },
  {
    method: 'get',
    path: '/territories',
    tag: 'config',
    summary: 'List territories',
    permission: 'territory:read',
  },
  {
    method: 'patch',
    path: '/territories/{id}',
    tag: 'config',
    summary: 'Edit territory',
    permission: 'territory:update',
    body: c.TerritoryPatchSchema,
  },
  {
    method: 'get',
    path: '/config',
    tag: 'config',
    summary: 'List system config',
    permission: 'system_config:read',
  },
  {
    method: 'get',
    path: '/config/{key}',
    tag: 'config',
    summary: 'Read config key',
    permission: 'system_config:read',
  },
  {
    method: 'put',
    path: '/config/{key}',
    tag: 'config',
    summary: 'Write config key (flags = flags.*; audited SUPER)',
    permission: 'system_config:configure',
    body: c.ConfigPutSchema,
  },
  {
    method: 'get',
    path: '/analytics/overview',
    tag: 'admin',
    summary:
      'Territory rollups: candidates, pipeline, demand, verification, money',
    permission: 'analytics:read',
  },
  // ── Audit ─────────────────────────────────────────────────────────────────
  {
    method: 'get',
    path: '/audit/anomalies',
    tag: 'audit',
    summary:
      'Anomaly views: verification spikes (+ mask-read patterns for Super Admin)',
    permission: 'audit_log:read',
  },
  {
    method: 'get',
    path: '/audit/logs',
    tag: 'audit',
    summary: 'Audit log (two-tier visibility)',
    permission: 'audit_log:read',
    query: c.AuditLogQuerySchema,
  },
  {
    method: 'get',
    path: '/audit/chain/verify',
    tag: 'audit',
    summary: 'Walk the hash chain',
    permission: 'training_data:configure',
  },
  {
    method: 'get',
    path: '/audit/decisions/export',
    tag: 'audit',
    summary: 'Training-data export (NDJSON, pseudonymized)',
    permission: 'training_data:read',
    query: c.DecisionExportQuerySchema,
  },
  {
    method: 'post',
    path: '/audit/decisions/erase',
    tag: 'audit',
    summary: 'DPDP erasure of a subject',
    permission: 'training_data:configure',
    body: c.EraseSubjectSchema,
  },
];
