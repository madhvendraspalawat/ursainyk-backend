-- CreateEnum
CREATE TYPE "MatchArm" AS ENUM ('RULES', 'RULES_HOLDOUT', 'LEARNED');

-- CreateEnum
CREATE TYPE "ExposureOutcome" AS ENUM ('OPEN', 'ACCEPTED', 'DISMISSED', 'EXPIRED', 'WITHDRAWN');

-- AlterTable
ALTER TABLE "MatchSuggestion" ADD COLUMN     "currentExposureId" TEXT;

-- CreateTable
CREATE TABLE "MatchSlate" (
    "id" TEXT NOT NULL,
    "requirementId" TEXT NOT NULL,
    "territoryId" TEXT NOT NULL,
    "generatedAt" TIMESTAMP(3) NOT NULL,
    "trigger" TEXT NOT NULL,
    "arm" "MatchArm" NOT NULL,
    "policyVersion" TEXT NOT NULL,
    "modelId" TEXT,
    "alpha" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "featureSchemaVersion" INTEGER NOT NULL,
    "explorationRate" DOUBLE PRECISION NOT NULL,
    "seed" TEXT NOT NULL,
    "k" INTEGER NOT NULL,
    "retrievalSize" INTEGER NOT NULL,
    "eligibleCount" INTEGER NOT NULL,
    "remainingHeadcount" INTEGER NOT NULL,
    "filterStats" JSONB NOT NULL,

    CONSTRAINT "MatchSlate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MatchSlateItem" (
    "id" TEXT NOT NULL,
    "slateId" TEXT NOT NULL,
    "territoryId" TEXT NOT NULL,
    "subjectKey" TEXT NOT NULL,
    "baseRank" INTEGER NOT NULL,
    "shown" BOOLEAN NOT NULL,
    "explored" BOOLEAN NOT NULL,
    "position" INTEGER,
    "propensity" DOUBLE PRECISION NOT NULL,
    "ruleScore" DOUBLE PRECISION,
    "policyScore" DOUBLE PRECISION,
    "features" JSONB,
    "erasedAt" TIMESTAMP(3),

    CONSTRAINT "MatchSlateItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MatchExposure" (
    "id" TEXT NOT NULL,
    "suggestionId" TEXT NOT NULL,
    "slateItemId" TEXT NOT NULL,
    "territoryId" TEXT NOT NULL,
    "shownAt" TIMESTAMP(3) NOT NULL,
    "outcome" "ExposureOutcome" NOT NULL DEFAULT 'OPEN',
    "outcomeAt" TIMESTAMP(3),
    "reasonCode" TEXT,

    CONSTRAINT "MatchExposure_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MatchRefreshRequest" (
    "requirementId" TEXT NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reason" TEXT NOT NULL,

    CONSTRAINT "MatchRefreshRequest_pkey" PRIMARY KEY ("requirementId")
);

-- CreateIndex
CREATE INDEX "MatchSlate_requirementId_generatedAt_idx" ON "MatchSlate"("requirementId", "generatedAt");

-- CreateIndex
CREATE INDEX "MatchSlate_territoryId_generatedAt_idx" ON "MatchSlate"("territoryId", "generatedAt");

-- CreateIndex
CREATE INDEX "MatchSlateItem_slateId_idx" ON "MatchSlateItem"("slateId");

-- CreateIndex
CREATE INDEX "MatchSlateItem_subjectKey_idx" ON "MatchSlateItem"("subjectKey");

-- CreateIndex
CREATE UNIQUE INDEX "MatchExposure_slateItemId_key" ON "MatchExposure"("slateItemId");

-- CreateIndex
CREATE INDEX "MatchExposure_suggestionId_idx" ON "MatchExposure"("suggestionId");

-- CreateIndex
CREATE INDEX "MatchExposure_territoryId_outcome_idx" ON "MatchExposure"("territoryId", "outcome");

-- AddForeignKey
ALTER TABLE "MatchSlateItem" ADD CONSTRAINT "MatchSlateItem_slateId_fkey" FOREIGN KEY ("slateId") REFERENCES "MatchSlate"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MatchExposure" ADD CONSTRAINT "MatchExposure_suggestionId_fkey" FOREIGN KEY ("suggestionId") REFERENCES "MatchSuggestion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MatchExposure" ADD CONSTRAINT "MatchExposure_slateItemId_fkey" FOREIGN KEY ("slateItemId") REFERENCES "MatchSlateItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Hand-written from here (ADR-0021).

-- ── The matcher as an author ────────────────────────────────────────────────
-- A suggestion records who proposed it. For the matcher that is this fixed
-- account: disabled, with no credential and no role, so nobody can sign in
-- as it. The id is SYSTEM_MATCHER_ID in @ursainyk/db.
INSERT INTO "User" ("id", "kind", "status", "name", "updatedAt")
VALUES ('00000000-0000-7000-8000-000000000001', 'PORTAL', 'DISABLED', 'Matcher (system)', CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;

-- ── What a row may look like ────────────────────────────────────────────────
ALTER TABLE "MatchSlate"
  ADD CONSTRAINT "MatchSlate_shape"
    CHECK ("seed" ~ '^[0-9a-f]{32}$'
       AND "k" >= 1 AND "retrievalSize" >= 1 AND "eligibleCount" >= "retrievalSize"
       AND "remainingHeadcount" >= 1
       AND "explorationRate" BETWEEN 0 AND 1
       AND "alpha" BETWEEN 0 AND 1);

ALTER TABLE "MatchSlateItem"
  -- Every later judgement of a ranker divides by this number: it is never
  -- zero, and a shown candidate always has it.
  ADD CONSTRAINT "MatchSlateItem_propensity_range"
    CHECK ("propensity" > 0 AND "propensity" <= 1),
  ADD CONSTRAINT "MatchSlateItem_shape"
    CHECK ("baseRank" >= 1
       AND ("shown" = ("position" IS NOT NULL))
       AND ("position" IS NULL OR "position" >= 1)
       AND (NOT "explored" OR "shown"));

ALTER TABLE "MatchExposure"
  ADD CONSTRAINT "MatchExposure_outcome_shape"
    CHECK (("outcome" = 'OPEN') = ("outcomeAt" IS NULL)
       AND ("reasonCode" IS NULL OR ("outcome" = 'WITHDRAWN' AND "reasonCode" ~ '^[A-Z][A-Z_]{1,39}$')));

-- ── How a row may change ────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION match_log_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION '% rows are never deleted (ADR-0021)', TG_TABLE_NAME;
  END IF;

  IF TG_TABLE_NAME = 'MatchSlate' THEN
    RAISE EXCEPTION 'MatchSlate is append-only (ADR-0021)';
  END IF;

  IF TG_TABLE_NAME = 'MatchSlateItem' THEN
    -- The one change allowed is erasure: what was derived from the person
    -- goes, the rest stays exactly as logged.
    IF NEW."erasedAt" IS NULL OR NEW."features" IS NOT NULL
       OR NEW."ruleScore" IS NOT NULL OR NEW."policyScore" IS NOT NULL
       OR NEW."slateId" <> OLD."slateId" OR NEW."territoryId" <> OLD."territoryId"
       OR NEW."subjectKey" <> OLD."subjectKey" OR NEW."baseRank" <> OLD."baseRank"
       OR NEW."shown" <> OLD."shown" OR NEW."explored" <> OLD."explored"
       OR NEW."position" IS DISTINCT FROM OLD."position"
       OR NEW."propensity" <> OLD."propensity" THEN
      RAISE EXCEPTION 'MatchSlateItem is append-only; only erasure may change a row (ADR-0021)';
    END IF;
    RETURN NEW;
  END IF;

  -- MatchExposure: the outcome is written once.
  IF OLD."outcome" <> 'OPEN' OR NEW."outcome" = 'OPEN'
     OR NEW."suggestionId" <> OLD."suggestionId" OR NEW."slateItemId" <> OLD."slateItemId"
     OR NEW."territoryId" <> OLD."territoryId" OR NEW."shownAt" <> OLD."shownAt" THEN
    RAISE EXCEPTION 'MatchExposure: an outcome is written once and nothing else changes (ADR-0021)';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER match_slate_guard BEFORE UPDATE OR DELETE ON "MatchSlate"
  FOR EACH ROW EXECUTE FUNCTION match_log_guard();
CREATE TRIGGER match_slate_item_guard BEFORE UPDATE OR DELETE ON "MatchSlateItem"
  FOR EACH ROW EXECUTE FUNCTION match_log_guard();
CREATE TRIGGER match_exposure_guard BEFORE UPDATE OR DELETE ON "MatchExposure"
  FOR EACH ROW EXECUTE FUNCTION match_log_guard();

-- ── Row security (ADR-0007) ─────────────────────────────────────────────────
-- Slates, items and exposures say which candidates were considered for a
-- requirement and how they ranked: fenced to the territory like the
-- candidates themselves.
ALTER TABLE "MatchSlate" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "MatchSlate" FORCE ROW LEVEL SECURITY;
CREATE POLICY match_slate_territory_scope ON "MatchSlate" FOR ALL
  USING (current_setting('app.territory_ids', true) = '*' OR "territoryId" = ANY (app_territory_ids()))
  WITH CHECK (current_setting('app.territory_ids', true) = '*' OR "territoryId" = ANY (app_territory_ids()));

ALTER TABLE "MatchSlateItem" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "MatchSlateItem" FORCE ROW LEVEL SECURITY;
CREATE POLICY match_slate_item_territory_scope ON "MatchSlateItem" FOR ALL
  USING (current_setting('app.territory_ids', true) = '*' OR "territoryId" = ANY (app_territory_ids()))
  WITH CHECK (current_setting('app.territory_ids', true) = '*' OR "territoryId" = ANY (app_territory_ids()));

ALTER TABLE "MatchExposure" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "MatchExposure" FORCE ROW LEVEL SECURITY;
CREATE POLICY match_exposure_territory_scope ON "MatchExposure" FOR ALL
  USING (current_setting('app.territory_ids', true) = '*' OR "territoryId" = ANY (app_territory_ids()))
  WITH CHECK (current_setting('app.territory_ids', true) = '*' OR "territoryId" = ANY (app_territory_ids()));
