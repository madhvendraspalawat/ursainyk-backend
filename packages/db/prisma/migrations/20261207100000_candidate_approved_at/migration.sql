-- AlterTable
ALTER TABLE "Candidate" ADD COLUMN "approvedAt" TIMESTAMP(3);

-- Hand-written. Candidates approved before this column existed get the time
-- their row last changed, the closest record there is of the approval.
DO $$
BEGIN
  -- "Candidate" has FORCE row level security: without a scope a
  -- non-superuser role would update zero rows.
  PERFORM set_config('app.territory_ids', '*', true);
  UPDATE "Candidate" SET "approvedAt" = "updatedAt"
   WHERE "status" = 'APPROVED' AND "approvedAt" IS NULL;
END $$;
