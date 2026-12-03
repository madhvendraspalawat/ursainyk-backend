-- ADR-0014: one placement per candidate and requirement.
--
-- If the preflight below fires, the database already holds duplicate pairs.
-- Duplicates that carry verification facts cannot be merged or deleted
-- (Verification is append-only, ADR-0005), so a development database in that
-- state must be reset. A failed run is recorded by Prisma and must be cleared
-- with `prisma migrate resolve --rolled-back 20261202100000_placement_pair_unique`.
DO $$
DECLARE dup bigint;
BEGIN
  -- "Placement" has FORCE row level security: without a scope a non-superuser
  -- role would see zero rows and this check would pass vacuously.
  PERFORM set_config('app.territory_ids', '*', true);
  SELECT count(*) INTO dup FROM (
    SELECT 1 FROM "Placement"
    GROUP BY "candidateId", "requirementId" HAVING count(*) > 1
  ) d;
  IF dup > 0 THEN
    RAISE EXCEPTION 'Placement has % duplicated (candidateId, requirementId) pairs; resolve per ADR-0014 before applying', dup;
  END IF;
END $$;

-- CreateIndex
CREATE UNIQUE INDEX "Placement_candidateId_requirementId_key" ON "Placement"("candidateId", "requirementId");
