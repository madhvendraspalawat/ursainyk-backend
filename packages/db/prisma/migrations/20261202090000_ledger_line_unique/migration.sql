-- ADR-0013: at most one ledger line per placement, period and kind.
--
-- The append-only trigger (ADR-0005) blocks DELETE on "LedgerEntry", so
-- duplicates cannot be cleaned up by a migration. If the preflight below
-- fires on a development database, reset that database. A failed run is
-- recorded by Prisma and must be cleared with
-- `prisma migrate resolve --rolled-back 20261202090000_ledger_line_unique`.
DO $$
DECLARE dup bigint;
BEGIN
  SELECT count(*) INTO dup FROM (
    SELECT 1 FROM "LedgerEntry"
    GROUP BY "placementId", "period", "kind" HAVING count(*) > 1
  ) d;
  IF dup > 0 THEN
    RAISE EXCEPTION 'LedgerEntry has % duplicated (placementId, period, kind) groups; resolve per ADR-0013 before applying', dup;
  END IF;
END $$;

-- CreateIndex
CREATE UNIQUE INDEX "LedgerEntry_placementId_period_kind_key" ON "LedgerEntry"("placementId", "period", "kind");
