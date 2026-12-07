-- CreateEnum
CREATE TYPE "MatchMode" AS ENUM ('OFF', 'RULES', 'LEARNED');

-- CreateTable
CREATE TABLE "MatchPolicyState" (
    "territoryId" TEXT NOT NULL,
    "mode" "MatchMode" NOT NULL DEFAULT 'OFF',
    "killSwitch" BOOLEAN NOT NULL DEFAULT false,
    "activeModelId" TEXT,
    "explorationRate" DOUBLE PRECISION NOT NULL DEFAULT 0.1,
    "holdoutRate" DOUBLE PRECISION NOT NULL DEFAULT 0.2,
    "maxOpenPerCandidate" INTEGER NOT NULL DEFAULT 3,
    "suggestionTtlDays" INTEGER NOT NULL DEFAULT 7,
    "cooldownDays" INTEGER NOT NULL DEFAULT 14,
    "firstPromotionApprovedAt" TIMESTAMP(3),
    "firstPromotionApprovedById" TEXT,
    "rollbackCount" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MatchPolicyState_pkey" PRIMARY KEY ("territoryId")
);

-- CreateTable
CREATE TABLE "MatchPolicyEvent" (
    "id" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "territoryId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "actorType" TEXT NOT NULL,
    "actorId" TEXT,
    "before" JSONB,
    "after" JSONB,
    "note" TEXT,

    CONSTRAINT "MatchPolicyEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MatchPolicyEvent_territoryId_at_idx" ON "MatchPolicyEvent"("territoryId", "at");

-- AddForeignKey
ALTER TABLE "MatchPolicyState" ADD CONSTRAINT "MatchPolicyState_territoryId_fkey" FOREIGN KEY ("territoryId") REFERENCES "Territory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Hand-written from here (ADR-0021).

-- The ranges below are floors and ceilings no setting may cross, whoever
-- writes. The floors matter most: with no exploration nothing is learned
-- about candidates rules rank low, and with no holdout there is nothing to
-- compare a learned ranker with. Neither can be tuned away.
ALTER TABLE "MatchPolicyState"
  ADD CONSTRAINT "MatchPolicyState_exploration_range"
    CHECK ("explorationRate" BETWEEN 0.02 AND 0.20),
  ADD CONSTRAINT "MatchPolicyState_holdout_range"
    CHECK ("holdoutRate" BETWEEN 0.10 AND 0.50),
  ADD CONSTRAINT "MatchPolicyState_limits_range"
    CHECK ("maxOpenPerCandidate" BETWEEN 1 AND 10
       AND "suggestionTtlDays" BETWEEN 1 AND 30
       AND "cooldownDays" BETWEEN 0 AND 90),
  -- A territory serves a learned ranker only if it has one.
  ADD CONSTRAINT "MatchPolicyState_learned_has_model"
    CHECK ("mode" <> 'LEARNED' OR "activeModelId" IS NOT NULL),
  ADD CONSTRAINT "MatchPolicyState_version_positive"
    CHECK ("version" >= 1 AND "rollbackCount" >= 0);

ALTER TABLE "MatchPolicyEvent"
  ADD CONSTRAINT "MatchPolicyEvent_shape"
    CHECK ("kind" ~ '^[A-Z][A-Z_]{1,39}$' AND "actorType" IN ('user', 'service'));

CREATE OR REPLACE FUNCTION match_policy_guard() RETURNS trigger AS $$
BEGIN
  IF TG_TABLE_NAME = 'MatchPolicyEvent' THEN
    RAISE EXCEPTION 'MatchPolicyEvent is append-only (ADR-0021): % blocked', TG_OP;
  END IF;
  RAISE EXCEPTION 'MatchPolicyState rows are never deleted (ADR-0021)';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER match_policy_event_no_update_delete
  BEFORE UPDATE OR DELETE ON "MatchPolicyEvent"
  FOR EACH ROW EXECUTE FUNCTION match_policy_guard();
CREATE TRIGGER match_policy_state_no_delete
  BEFORE DELETE ON "MatchPolicyState"
  FOR EACH ROW EXECUTE FUNCTION match_policy_guard();
