-- CreateEnum
CREATE TYPE "RewardStatus" AS ENUM ('OPEN', 'PROVISIONAL', 'FINAL');

-- CreateTable
CREATE TABLE "MatchReward" (
    "exposureId" TEXT NOT NULL,
    "territoryId" TEXT NOT NULL,
    "reward" INTEGER,
    "m1" INTEGER,
    "m2" INTEGER,
    "m3" INTEGER,
    "joined" BOOLEAN NOT NULL,
    "status" "RewardStatus" NOT NULL,
    "censored" BOOLEAN NOT NULL,
    "labelVersion" INTEGER NOT NULL DEFAULT 1,
    "computedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MatchReward_pkey" PRIMARY KEY ("exposureId")
);

-- CreateIndex
CREATE INDEX "MatchReward_territoryId_status_idx" ON "MatchReward"("territoryId", "status");

-- AddForeignKey
ALTER TABLE "MatchReward" ADD CONSTRAINT "MatchReward_exposureId_fkey" FOREIGN KEY ("exposureId") REFERENCES "MatchExposure"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Hand-written from here (ADR-0021).

ALTER TABLE "MatchReward"
  ADD CONSTRAINT "MatchReward_shape"
    CHECK (("reward" IS NULL OR "reward" BETWEEN 0 AND 3)
       AND ("m1" IS NULL OR "m1" IN (0, 1))
       AND ("m2" IS NULL OR "m2" IN (0, 1))
       AND ("m3" IS NULL OR "m3" IN (0, 1))
       -- Left out of learning means no reward; settled and counted means one.
       AND (NOT "censored" OR "reward" IS NULL)
       AND ("status" = 'OPEN' OR "censored" OR "reward" IS NOT NULL)
       AND "labelVersion" >= 1);

-- A label says how a named showing in a territory turned out: fenced like
-- the showing itself (ADR-0007).
ALTER TABLE "MatchReward" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "MatchReward" FORCE ROW LEVEL SECURITY;
CREATE POLICY match_reward_territory_scope ON "MatchReward" FOR ALL
  USING (current_setting('app.territory_ids', true) = '*' OR "territoryId" = ANY (app_territory_ids()))
  WITH CHECK (current_setting('app.territory_ids', true) = '*' OR "territoryId" = ANY (app_territory_ids()));
