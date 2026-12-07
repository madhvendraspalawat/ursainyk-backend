-- CreateEnum
CREATE TYPE "MatchModelStatus" AS ENUM ('CANDIDATE', 'ACTIVE', 'CORRUPT');

-- CreateEnum
CREATE TYPE "PromotionStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'SUPERSEDED');

-- AlterTable
ALTER TABLE "MatchPolicyState" ADD COLUMN     "lastRollbackAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "MatchModel" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "kind" TEXT NOT NULL,
    "trainerVersion" TEXT NOT NULL,
    "featureSchemaVersion" INTEGER NOT NULL,
    "dataCutoff" TIMESTAMP(3) NOT NULL,
    "trainRows" INTEGER NOT NULL,
    "datasetHash" TEXT NOT NULL,
    "artefact" JSONB NOT NULL,
    "artefactSha256" TEXT NOT NULL,
    "status" "MatchModelStatus" NOT NULL DEFAULT 'CANDIDATE',

    CONSTRAINT "MatchModel_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MatchEvaluation" (
    "id" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "modelId" TEXT NOT NULL,
    "look" INTEGER NOT NULL,
    "windowFrom" TIMESTAMP(3) NOT NULL,
    "windowTo" TIMESTAMP(3) NOT NULL,
    "alpha" DOUBLE PRECISION NOT NULL,
    "gateVersion" TEXT NOT NULL,
    "passed" BOOLEAN NOT NULL,
    "reasons" JSONB NOT NULL,
    "result" JSONB NOT NULL,

    CONSTRAINT "MatchEvaluation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MatchPromotion" (
    "id" TEXT NOT NULL,
    "territoryId" TEXT NOT NULL,
    "modelId" TEXT NOT NULL,
    "evaluationId" TEXT NOT NULL,
    "status" "PromotionStatus" NOT NULL DEFAULT 'PENDING',
    "openKey" TEXT,
    "requestedAt" TIMESTAMP(3) NOT NULL,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" TEXT,

    CONSTRAINT "MatchPromotion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MatchRun" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3),
    "result" JSONB,

    CONSTRAINT "MatchRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MatchEvaluation_at_idx" ON "MatchEvaluation"("at");

-- CreateIndex
CREATE UNIQUE INDEX "MatchPromotion_openKey_key" ON "MatchPromotion"("openKey");

-- CreateIndex
CREATE INDEX "MatchPromotion_status_requestedAt_idx" ON "MatchPromotion"("status", "requestedAt");

-- CreateIndex
CREATE INDEX "MatchPromotion_territoryId_idx" ON "MatchPromotion"("territoryId");

-- CreateIndex
CREATE UNIQUE INDEX "MatchRun_kind_period_key" ON "MatchRun"("kind", "period");

-- AddForeignKey
ALTER TABLE "MatchEvaluation" ADD CONSTRAINT "MatchEvaluation_modelId_fkey" FOREIGN KEY ("modelId") REFERENCES "MatchModel"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MatchPromotion" ADD CONSTRAINT "MatchPromotion_modelId_fkey" FOREIGN KEY ("modelId") REFERENCES "MatchModel"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MatchPromotion" ADD CONSTRAINT "MatchPromotion_evaluationId_fkey" FOREIGN KEY ("evaluationId") REFERENCES "MatchEvaluation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Hand-written from here (ADR-0021).

ALTER TABLE "MatchModel"
  ADD CONSTRAINT "MatchModel_shape"
    CHECK ("artefactSha256" ~ '^[0-9a-f]{64}$'
       AND "datasetHash" ~ '^[0-9a-f]{64}$'
       AND "trainRows" >= 0
       -- A model is a handful of numbers. Anything large is not one.
       AND pg_column_size("artefact") <= 262144);

ALTER TABLE "MatchEvaluation"
  ADD CONSTRAINT "MatchEvaluation_shape"
    CHECK ("look" >= 1 AND "alpha" > 0 AND "alpha" < 1 AND "windowFrom" < "windowTo");

ALTER TABLE "MatchPromotion"
  ADD CONSTRAINT "MatchPromotion_shape"
    CHECK (("status" = 'PENDING') = ("openKey" IS NOT NULL)
       AND ("status" = 'PENDING') = ("decidedAt" IS NULL)
       -- Approving and rejecting are a person's decisions.
       AND ("status" NOT IN ('APPROVED', 'REJECTED') OR "decidedById" IS NOT NULL));

CREATE OR REPLACE FUNCTION match_learning_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION '% rows are never deleted (ADR-0021)', TG_TABLE_NAME;
  END IF;

  IF TG_TABLE_NAME = 'MatchEvaluation' THEN
    RAISE EXCEPTION 'MatchEvaluation is append-only (ADR-0021)';
  END IF;

  IF TG_TABLE_NAME = 'MatchModel' THEN
    -- A model is what it was when it was judged. Only its status moves, and
    -- a corrupt model stays corrupt.
    IF NEW."artefact" IS DISTINCT FROM OLD."artefact"
       OR NEW."artefactSha256" <> OLD."artefactSha256"
       OR NEW."datasetHash" <> OLD."datasetHash"
       OR NEW."dataCutoff" <> OLD."dataCutoff"
       OR NEW."trainRows" <> OLD."trainRows"
       OR NEW."kind" <> OLD."kind"
       OR NEW."trainerVersion" <> OLD."trainerVersion"
       OR NEW."featureSchemaVersion" <> OLD."featureSchemaVersion"
       OR NEW."createdAt" <> OLD."createdAt" THEN
      RAISE EXCEPTION 'MatchModel: a model is not changed after it is written (ADR-0021)';
    END IF;
    IF OLD."status" = 'CORRUPT' AND NEW."status" <> 'CORRUPT' THEN
      RAISE EXCEPTION 'MatchModel: a corrupt model stays corrupt (ADR-0021)';
    END IF;
    RETURN NEW;
  END IF;

  -- MatchPromotion: decided once; what was asked for never changes.
  IF OLD."status" <> 'PENDING'
     OR NEW."territoryId" <> OLD."territoryId" OR NEW."modelId" <> OLD."modelId"
     OR NEW."evaluationId" <> OLD."evaluationId" OR NEW."requestedAt" <> OLD."requestedAt" THEN
    RAISE EXCEPTION 'MatchPromotion: a request is decided once and not otherwise changed (ADR-0021)';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER match_model_guard BEFORE UPDATE OR DELETE ON "MatchModel"
  FOR EACH ROW EXECUTE FUNCTION match_learning_guard();
CREATE TRIGGER match_evaluation_guard BEFORE UPDATE OR DELETE ON "MatchEvaluation"
  FOR EACH ROW EXECUTE FUNCTION match_learning_guard();
CREATE TRIGGER match_promotion_guard BEFORE UPDATE OR DELETE ON "MatchPromotion"
  FOR EACH ROW EXECUTE FUNCTION match_learning_guard();
