-- AlterTable
ALTER TABLE "Candidate" ADD COLUMN     "matchingDataErasedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "MatchRefreshRequest" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0;

