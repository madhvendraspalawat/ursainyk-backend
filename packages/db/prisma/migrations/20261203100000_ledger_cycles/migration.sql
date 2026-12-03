-- ADR-0016: billing cycles and reversal lines.
--
-- A billed line is undone by a reversal line (negative) in the same cycle;
-- billing the month again writes the next cycle. The rules below keep at
-- most one uncredited invoice line per placement and period. They are
-- enforced on INSERT only: the ledger is append-only (ADR-0005), and adding
-- a column with a constant default rewrites no row.
--
-- Preflight: rows that cannot satisfy the shape CHECK. Only a hand-edited
-- development database can hold them; reset it. A failed run must be cleared
-- with `prisma migrate resolve --rolled-back 20261203100000_ledger_cycles`.
DO $$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM "LedgerEntry"
  WHERE "amountPaise" < 0
     OR (("kind" = 'INVOICE_LINE') <> ("orgId" IS NOT NULL))
     OR (("kind" = 'PAYOUT_LINE') <> ("centreId" IS NOT NULL));
  IF n > 0 THEN
    RAISE EXCEPTION 'LedgerEntry has % row(s) that break the ADR-0016 shape; reset this database', n;
  END IF;
END $$;

-- DropIndex
DROP INDEX "LedgerEntry_placementId_period_kind_key";

-- AlterTable
ALTER TABLE "LedgerEntry" ADD COLUMN     "cycle" INTEGER NOT NULL DEFAULT 1;

-- CreateIndex
CREATE UNIQUE INDEX "LedgerEntry_placementId_period_kind_cycle_key" ON "LedgerEntry"("placementId", "period", "kind", "cycle");

-- ── Hand-written from here (not modelled by Prisma) ─────────────────────────

-- Charges are never negative, reversals never positive; the invoice side
-- always names the contractor and the payout side the centre.
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_shape" CHECK (
  "cycle" >= 1
  AND ("kind" NOT IN ('INVOICE_LINE', 'PAYOUT_LINE') OR "amountPaise" >= 0)
  AND ("kind" NOT IN ('INVOICE_CREDIT', 'PAYOUT_CLAWBACK') OR "amountPaise" <= 0)
  AND (("kind" IN ('INVOICE_LINE', 'INVOICE_CREDIT')) = ("orgId" IS NOT NULL))
  AND (("kind" IN ('PAYOUT_LINE', 'PAYOUT_CLAWBACK')) = ("centreId" IS NOT NULL))
);

-- Row rules. Runs before the unique index is consulted, so a row that
-- ON CONFLICT DO NOTHING would skip is still checked first; every rule here
-- is true of a legitimate retry.
CREATE OR REPLACE FUNCTION ledger_cycle_guard() RETURNS trigger AS $$
DECLARE orig "LedgerEntry"%ROWTYPE;
BEGIN
  IF NEW.kind IN ('INVOICE_LINE', 'PAYOUT_LINE') THEN
    -- A charge opens or belongs to an OPEN cycle: never one already credited.
    IF EXISTS (
      SELECT 1 FROM "LedgerEntry" c
      WHERE c."placementId" = NEW."placementId" AND c.period = NEW.period
        AND c.kind = 'INVOICE_CREDIT' AND c.cycle = NEW.cycle) THEN
      RAISE EXCEPTION 'cycle % is already credited; bill the next cycle (ADR-0016)', NEW.cycle;
    END IF;
    -- The next cycle opens only after the previous one is credited.
    IF NEW.cycle > 1 AND NOT EXISTS (
      SELECT 1 FROM "LedgerEntry" c
      WHERE c."placementId" = NEW."placementId" AND c.period = NEW.period
        AND c.kind = 'INVOICE_CREDIT' AND c.cycle = NEW.cycle - 1) THEN
      RAISE EXCEPTION 'cycle % cannot be billed before cycle % is credited (ADR-0016)', NEW.cycle, NEW.cycle - 1;
    END IF;
    -- A centre is paid only for a head the contractor is invoiced for.
    IF NEW.kind = 'PAYOUT_LINE' AND NOT EXISTS (
      SELECT 1 FROM "LedgerEntry" i
      WHERE i."placementId" = NEW."placementId" AND i.period = NEW.period
        AND i.kind = 'INVOICE_LINE' AND i.cycle = NEW.cycle) THEN
      RAISE EXCEPTION 'payout line without an invoice line in cycle % (ADR-0016)', NEW.cycle;
    END IF;
    RETURN NEW;
  END IF;

  -- A reversal negates exactly one existing charge of its cycle.
  SELECT * INTO orig FROM "LedgerEntry" o
  WHERE o."placementId" = NEW."placementId" AND o.period = NEW.period AND o.cycle = NEW.cycle
    AND o.kind = (CASE WHEN NEW.kind = 'INVOICE_CREDIT' THEN 'INVOICE_LINE' ELSE 'PAYOUT_LINE' END)::"LedgerKind";
  IF NOT FOUND THEN
    RAISE EXCEPTION 'reversal has no line to reverse in cycle % (ADR-0016)', NEW.cycle;
  END IF;
  IF NEW."amountPaise" <> -orig."amountPaise"
     OR NEW."orgId" IS DISTINCT FROM orig."orgId"
     OR NEW."centreId" IS DISTINCT FROM orig."centreId" THEN
    RAISE EXCEPTION 'a reversal must negate exactly the line it reverses (ADR-0016)';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER ledger_cycle_guard
  BEFORE INSERT ON "LedgerEntry"
  FOR EACH ROW EXECUTE FUNCTION ledger_cycle_guard();

-- Statement rule: where a cycle has a payout line, the invoice credit and
-- the payout clawback are written together or not at all. Checked at the end
-- of the INSERT statement (not deferred to commit), so a writer must insert
-- both reversal rows in ONE statement, and a violation fails there, before
-- anything else in the transaction is written.
CREATE OR REPLACE FUNCTION ledger_pair_check() RETURNS trigger AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM (SELECT DISTINCT "placementId", period, cycle FROM ins
          WHERE kind IN ('INVOICE_CREDIT', 'PAYOUT_CLAWBACK')) t
    WHERE EXISTS (
            SELECT 1 FROM "LedgerEntry" p
            WHERE p."placementId" = t."placementId" AND p.period = t.period
              AND p.cycle = t.cycle AND p.kind = 'PAYOUT_LINE')
      AND (EXISTS (
            SELECT 1 FROM "LedgerEntry" c
            WHERE c."placementId" = t."placementId" AND c.period = t.period
              AND c.cycle = t.cycle AND c.kind = 'INVOICE_CREDIT')
           <>
           EXISTS (
            SELECT 1 FROM "LedgerEntry" w
            WHERE w."placementId" = t."placementId" AND w.period = t.period
              AND w.cycle = t.cycle AND w.kind = 'PAYOUT_CLAWBACK'))
  ) THEN
    RAISE EXCEPTION 'invoice credit and payout clawback must be written together (ADR-0016)';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER ledger_pair_check
  AFTER INSERT ON "LedgerEntry"
  REFERENCING NEW TABLE AS ins
  FOR EACH STATEMENT EXECUTE FUNCTION ledger_pair_check();
