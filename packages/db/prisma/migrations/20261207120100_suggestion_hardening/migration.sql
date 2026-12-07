-- CreateEnum
CREATE TYPE "SuggestionSource" AS ENUM ('MANUAL', 'AUTO');

-- AlterTable
ALTER TABLE "MatchSuggestion" ADD COLUMN     "decidedAt" TIMESTAMP(3),
ADD COLUMN     "decidedById" TEXT,
ADD COLUMN     "dismissNote" TEXT,
ADD COLUMN     "dismissReasonCode" TEXT,
ADD COLUMN     "expiresAt" TIMESTAMP(3),
ADD COLUMN     "explanation" JSONB,
ADD COLUMN     "rank" INTEGER,
ADD COLUMN     "source" "SuggestionSource" NOT NULL DEFAULT 'MANUAL',
ADD COLUMN     "territoryId" TEXT,
ADD COLUMN     "withdrawReasonCode" TEXT;

-- CreateIndex
CREATE INDEX "MatchSuggestion_territoryId_status_idx" ON "MatchSuggestion"("territoryId", "status");

-- Hand-written from here (ADR-0021).

-- ── Existing rows ───────────────────────────────────────────────────────────
DO $$
DECLARE stranded bigint;
BEGIN
  -- "Candidate" and "Requirement" have FORCE row level security: without a
  -- scope a non-superuser role would read zero rows and backfill nothing.
  PERFORM set_config('app.territory_ids', '*', true);

  -- A pair's territory is the one its candidate and requirement share.
  UPDATE "MatchSuggestion" s SET "territoryId" = c."territoryId"
    FROM "Candidate" c, "Requirement" r
   WHERE c."id" = s."candidateId" AND r."id" = s."requirementId"
     AND c."territoryId" IS NOT NULL AND c."territoryId" = r."territoryId";

  -- A decided row was decided when it last changed; who decided is in the
  -- audit log (match.accept, match.dismiss), not here.
  UPDATE "MatchSuggestion" SET "decidedAt" = "updatedAt"
   WHERE "status" IN ('ACCEPTED', 'DISMISSED');

  -- An open suggestion whose candidate and requirement do not share a
  -- territory could never be accepted (a centre accepts only inside its own
  -- territories). It is withdrawn, and may be proposed again once they do.
  UPDATE "MatchSuggestion"
     SET "status" = 'WITHDRAWN', "withdrawReasonCode" = 'NO_SHARED_TERRITORY'
   WHERE "status" = 'SUGGESTED' AND "territoryId" IS NULL;
  GET DIAGNOSTICS stranded = ROW_COUNT;
  IF stranded > 0 THEN
    RAISE WARNING 'withdrew % open suggestion(s) whose candidate and requirement share no territory', stranded;
  END IF;
END $$;

-- ── What a row may look like ────────────────────────────────────────────────
ALTER TABLE "MatchSuggestion"
  -- Open means workable: an open suggestion always has its territory.
  ADD CONSTRAINT "MatchSuggestion_open_has_territory"
    CHECK ("status" <> 'SUGGESTED' OR "territoryId" IS NOT NULL),
  -- Decided if and only if accepted or dismissed.
  ADD CONSTRAINT "MatchSuggestion_decided_shape"
    CHECK (("status" IN ('ACCEPTED', 'DISMISSED')) = ("decidedAt" IS NOT NULL)
       AND ("decidedById" IS NULL OR "decidedAt" IS NOT NULL)),
  -- A reason belongs to the status it explains.
  ADD CONSTRAINT "MatchSuggestion_reason_shape"
    CHECK (("dismissReasonCode" IS NULL OR "status" = 'DISMISSED')
       AND ("dismissNote" IS NULL OR "status" = 'DISMISSED')
       AND ("withdrawReasonCode" IS NULL OR "status" = 'WITHDRAWN')
       AND ("dismissReasonCode" IS NULL OR "dismissReasonCode" ~ '^[A-Z][A-Z_]{1,39}$')
       AND ("withdrawReasonCode" IS NULL OR "withdrawReasonCode" ~ '^[A-Z][A-Z_]{1,39}$')),
  ADD CONSTRAINT "MatchSuggestion_rank_positive"
    CHECK ("rank" IS NULL OR "rank" >= 1);

-- ── How a row may change ────────────────────────────────────────────────────
-- One row per pair, kept for good. It is decided once; a lapsed or withdrawn
-- suggestion may be opened again, a decided one may not.
CREATE OR REPLACE FUNCTION match_suggestion_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'MatchSuggestion rows are never deleted (ADR-0021)';
  END IF;

  IF NEW."requirementId" <> OLD."requirementId" OR NEW."candidateId" <> OLD."candidateId" THEN
    RAISE EXCEPTION 'MatchSuggestion: the pair cannot change (ADR-0021)';
  END IF;

  IF NEW."status" <> OLD."status" THEN
    IF NOT (OLD."status" = 'SUGGESTED'
            OR (OLD."status" IN ('EXPIRED', 'WITHDRAWN') AND NEW."status" = 'SUGGESTED')) THEN
      RAISE EXCEPTION 'MatchSuggestion: % to % is not allowed (ADR-0021)', OLD."status", NEW."status";
    END IF;
  ELSIF OLD."status" IN ('ACCEPTED', 'DISMISSED') THEN
    -- A decided row is settled. Only the free-text note may still change,
    -- and only by being erased.
    IF NEW."decidedById" IS DISTINCT FROM OLD."decidedById"
       OR NEW."decidedAt" IS DISTINCT FROM OLD."decidedAt"
       OR NEW."dismissReasonCode" IS DISTINCT FROM OLD."dismissReasonCode"
       OR NEW."source" IS DISTINCT FROM OLD."source"
       OR NEW."territoryId" IS DISTINCT FROM OLD."territoryId"
       OR NEW."rank" IS DISTINCT FROM OLD."rank"
       OR (NEW."dismissNote" IS DISTINCT FROM OLD."dismissNote" AND NEW."dismissNote" IS NOT NULL) THEN
      RAISE EXCEPTION 'MatchSuggestion: a decided suggestion is not changed (ADR-0021)';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER match_suggestion_guard
  BEFORE UPDATE OR DELETE ON "MatchSuggestion"
  FOR EACH ROW EXECUTE FUNCTION match_suggestion_guard();

-- ── Row security (ADR-0007) ─────────────────────────────────────────────────
-- A suggestion names a candidate and carries a rank and reasons, so it is
-- fenced like the candidate it is about: a centre sees its own territories.
-- A row with no territory is visible only to the unrestricted scope.
ALTER TABLE "MatchSuggestion" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "MatchSuggestion" FORCE ROW LEVEL SECURITY;
CREATE POLICY match_suggestion_territory_scope ON "MatchSuggestion" FOR ALL
  USING (current_setting('app.territory_ids', true) = '*' OR "territoryId" = ANY (app_territory_ids()))
  WITH CHECK (current_setting('app.territory_ids', true) = '*' OR "territoryId" = ANY (app_territory_ids()));
