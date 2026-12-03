-- ADR-0016: credit notes, and the rules that make "a billed month is
-- corrected only by a credit note a second person approved" a database rule.
--
-- Preflight. Two states the new rules forbid, which only a development
-- database with hand-seeded rows can be in; reset it. A failed run must be
-- cleared with
-- `prisma migrate resolve --rolled-back 20261203120000_credit_notes`.
DO $$
DECLARE n bigint;
BEGIN
  -- reversal lines that belong to no credit note
  SELECT count(*) INTO n FROM "LedgerEntry"
  WHERE "kind" IN ('INVOICE_CREDIT', 'PAYOUT_CLAWBACK');
  IF n > 0 THEN
    RAISE EXCEPTION 'LedgerEntry has % reversal line(s) with no credit note; reset this database (ADR-0016)', n;
  END IF;
  -- a current LEFT fact on a person-month that still has an open billed head
  SELECT count(*) INTO n FROM "Verification" v
  WHERE v.outcome = 'LEFT'
    AND NOT EXISTS (SELECT 1 FROM "Verification" s WHERE s."supersedesId" = v.id)
    AND EXISTS (
      SELECT 1 FROM "LedgerEntry" l
      WHERE l."placementId" = v."placementId" AND l.period = v.period
        AND l.kind = 'INVOICE_LINE'
        AND NOT EXISTS (
          SELECT 1 FROM "LedgerEntry" c
          WHERE c."placementId" = l."placementId" AND c.period = l.period
            AND c.kind = 'INVOICE_CREDIT' AND c.cycle = l.cycle));
  IF n > 0 THEN
    RAISE EXCEPTION '% billed person-month(s) have a current LEFT fact; reset this database (ADR-0016)', n;
  END IF;
END $$;

-- CreateEnum
CREATE TYPE "CreditNoteStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- AlterTable
ALTER TABLE "LedgerEntry" ADD COLUMN     "creditNoteId" TEXT;

-- AlterTable
ALTER TABLE "VerificationCorrection" ADD COLUMN     "creditNoteId" TEXT;

-- CreateTable
CREATE TABLE "CreditNote" (
    "id" TEXT NOT NULL,
    "placementId" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "cycle" INTEGER NOT NULL,
    "expectedInvoicePaise" BIGINT NOT NULL,
    "expectedPayoutPaise" BIGINT,
    "status" "CreditNoteStatus" NOT NULL DEFAULT 'PENDING',
    "reasonCode" TEXT NOT NULL,
    "reason" TEXT,
    "issuedById" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "openKey" TEXT,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CreditNote_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CreditNote_openKey_key" ON "CreditNote"("openKey");

-- CreateIndex
CREATE INDEX "CreditNote_status_createdAt_idx" ON "CreditNote"("status", "createdAt");

-- CreateIndex
CREATE INDEX "CreditNote_placementId_period_idx" ON "CreditNote"("placementId", "period");

-- CreateIndex
CREATE UNIQUE INDEX "CreditNote_issuedById_idempotencyKey_key" ON "CreditNote"("issuedById", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "LedgerEntry_creditNoteId_kind_key" ON "LedgerEntry"("creditNoteId", "kind");

-- AddForeignKey
ALTER TABLE "VerificationCorrection" ADD CONSTRAINT "VerificationCorrection_creditNoteId_fkey" FOREIGN KEY ("creditNoteId") REFERENCES "CreditNote"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_creditNoteId_fkey" FOREIGN KEY ("creditNoteId") REFERENCES "CreditNote"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_placementId_fkey" FOREIGN KEY ("placementId") REFERENCES "Placement"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ── Hand-written from here (not modelled by Prisma) ─────────────────────────

-- ── Credit notes ────────────────────────────────────────────────────────────

ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_shape" CHECK (
  "cycle" >= 1
  AND "expectedInvoicePaise" >= 0
  AND ("expectedPayoutPaise" IS NULL OR "expectedPayoutPaise" >= 0)
  -- decided notes have a decider and a time; undecided notes have neither
  AND (("status" IN ('APPROVED', 'REJECTED')) = ("decidedById" IS NOT NULL))
  AND (("decidedById" IS NULL) = ("decidedAt" IS NULL))
  -- maker-checker: nobody decides a note they issued
  AND ("decidedById" IS NULL OR "decidedById" <> "issuedById")
  AND (("openKey" IS NOT NULL) = ("status" = 'PENDING'))
);

-- Credit notes are a record: never deleted, born PENDING, and changed in
-- exactly two ways: the decision, and erasure of free text.
CREATE OR REPLACE FUNCTION credit_note_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'CreditNote rows are never deleted (ADR-0016)';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PENDING' THEN
      RAISE EXCEPTION 'a credit note cannot be created as % (ADR-0016)', NEW.status;
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.id, NEW."placementId", NEW.period, NEW.cycle, NEW."expectedInvoicePaise",
      NEW."expectedPayoutPaise", NEW."reasonCode", NEW."issuedById",
      NEW."idempotencyKey", NEW."createdAt")
     IS DISTINCT FROM
     (OLD.id, OLD."placementId", OLD.period, OLD.cycle, OLD."expectedInvoicePaise",
      OLD."expectedPayoutPaise", OLD."reasonCode", OLD."issuedById",
      OLD."idempotencyKey", OLD."createdAt") THEN
    RAISE EXCEPTION 'CreditNote %: what was issued cannot change (ADR-0016)', OLD.id;
  END IF;

  IF NEW.reason IS DISTINCT FROM OLD.reason AND NEW.reason IS NOT NULL THEN
    RAISE EXCEPTION 'CreditNote %: reason can only be erased (ADR-0016)', OLD.id;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status <> 'PENDING' THEN
      RAISE EXCEPTION 'CreditNote %: % -> % is not allowed (ADR-0016)', OLD.id, OLD.status, NEW.status;
    END IF;
  ELSE
    IF (NEW."decidedById", NEW."decidedAt", NEW."openKey")
       IS DISTINCT FROM (OLD."decidedById", OLD."decidedAt", OLD."openKey") THEN
      RAISE EXCEPTION 'CreditNote %: only free text can change after the decision (ADR-0016)', OLD.id;
    END IF;
    IF NEW."decisionNote" IS DISTINCT FROM OLD."decisionNote" AND NEW."decisionNote" IS NOT NULL THEN
      RAISE EXCEPTION 'CreditNote %: decision note can only be erased (ADR-0016)', OLD.id;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER credit_note_guard
  BEFORE INSERT OR UPDATE OR DELETE ON "CreditNote"
  FOR EACH ROW EXECUTE FUNCTION credit_note_guard();

-- ── Ledger: a reversal belongs to an approved credit note ───────────────────

ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_credit_note" CHECK (
  ("kind" IN ('INVOICE_CREDIT', 'PAYOUT_CLAWBACK')) = ("creditNoteId" IS NOT NULL)
);

-- Replaces the guard from 20261203100000_ledger_cycles: same rules, plus the
-- approved-credit-note requirement for reversals.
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
  -- ...and belongs to a credit note that a second person has approved, for
  -- this placement, period and cycle.
  IF NOT EXISTS (
    SELECT 1 FROM "CreditNote" n
    WHERE n.id = NEW."creditNoteId" AND n.status = 'APPROVED'
      AND n."placementId" = NEW."placementId" AND n.period = NEW.period
      AND n.cycle = NEW.cycle) THEN
    RAISE EXCEPTION 'reversal has no matching approved credit note (ADR-0016)';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ── Corrections: how a blocked request ends, and the credit-note link ───────

ALTER TABLE "VerificationCorrection" DROP CONSTRAINT "VerificationCorrection_shape";
ALTER TABLE "VerificationCorrection" ADD CONSTRAINT "VerificationCorrection_shape" CHECK (
  "fromOutcome" <> "toOutcome"
  AND (("fromOutcome" = 'LEFT') = ("direction" = 'UP'))
  AND (("toOutcome" = 'LEFT') = ("direction" = 'DOWN'))
  -- only an upward change waits for, and gets, a decision
  AND (("direction" = 'UP') = ("status" IN ('PENDING', 'APPROVED', 'REJECTED')))
  AND ("status" NOT IN ('BLOCKED_BILLED', 'CREDITED', 'DISMISSED') OR "direction" = 'DOWN')
  -- decided rows have a decider and a time; undecided rows have neither
  AND (("status" IN ('APPROVED', 'REJECTED', 'CREDITED', 'DISMISSED')) = ("decidedById" IS NOT NULL))
  AND (("decidedById" IS NULL) = ("decidedAt" IS NULL))
  -- maker-checker: nobody decides their own request
  AND ("decidedById" IS NULL OR "decidedById" <> "requestedById")
  AND (("openKey" IS NOT NULL) = ("status" IN ('PENDING', 'BLOCKED_BILLED')))
  -- a credit note is linked from the correction it wrote (APPLIED) and from
  -- the blocked request it resolved (CREDITED), and from nothing else
  AND ("status" <> 'CREDITED' OR "creditNoteId" IS NOT NULL)
  AND ("creditNoteId" IS NULL OR "status" IN ('APPLIED', 'CREDITED'))
);

-- Replaces the guard from 20261202120000_verification_corrections: a blocked
-- request may now end as CREDITED or DISMISSED, and the credit-note link may
-- be set only when it ends as CREDITED.
CREATE OR REPLACE FUNCTION verification_correction_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'VerificationCorrection rows are never deleted (ADR-0015)';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('APPLIED', 'PENDING', 'BLOCKED_BILLED') THEN
      RAISE EXCEPTION 'a correction cannot be created as % (ADR-0015)', NEW.status;
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.id, NEW."placementId", NEW.period, NEW."targetVerificationId", NEW."fromOutcome",
      NEW."toOutcome", NEW.direction, NEW."reasonCode", NEW."centreId",
      NEW."requestedById", NEW."idempotencyKey", NEW."createdAt")
     IS DISTINCT FROM
     (OLD.id, OLD."placementId", OLD.period, OLD."targetVerificationId", OLD."fromOutcome",
      OLD."toOutcome", OLD.direction, OLD."reasonCode", OLD."centreId",
      OLD."requestedById", OLD."idempotencyKey", OLD."createdAt") THEN
    RAISE EXCEPTION 'VerificationCorrection %: what was requested cannot change (ADR-0015)', OLD.id;
  END IF;

  IF NEW."creditNoteId" IS DISTINCT FROM OLD."creditNoteId"
     AND NOT (OLD.status = 'BLOCKED_BILLED' AND NEW.status = 'CREDITED') THEN
    RAISE EXCEPTION 'VerificationCorrection %: the credit note link is set only when a blocked request is credited (ADR-0016)', OLD.id;
  END IF;

  IF NEW.reason IS DISTINCT FROM OLD.reason AND NEW.reason IS NOT NULL THEN
    RAISE EXCEPTION 'VerificationCorrection %: reason can only be erased (ADR-0015)', OLD.id;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT ((OLD.status = 'PENDING' AND NEW.status IN ('APPROVED', 'REJECTED'))
         OR (OLD.status = 'BLOCKED_BILLED' AND NEW.status IN ('CREDITED', 'DISMISSED'))) THEN
      RAISE EXCEPTION 'VerificationCorrection %: % -> % is not allowed (ADR-0015)', OLD.id, OLD.status, NEW.status;
    END IF;
  ELSE
    -- Not a decision, so only erasure is left.
    IF (NEW."decidedById", NEW."decidedAt", NEW."openKey")
       IS DISTINCT FROM (OLD."decidedById", OLD."decidedAt", OLD."openKey") THEN
      RAISE EXCEPTION 'VerificationCorrection %: only free text can change after the decision (ADR-0015)', OLD.id;
    END IF;
    IF NEW."decisionNote" IS DISTINCT FROM OLD."decisionNote" AND NEW."decisionNote" IS NOT NULL THEN
      RAISE EXCEPTION 'VerificationCorrection %: decision note can only be erased (ADR-0015)', OLD.id;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ── Facts: no LEFT on a billed person-month without a credit ────────────────

-- Replaces the guard from 20261202120000_verification_corrections: same
-- rules, plus one. A fact may not become LEFT while its person-month has an
-- open billed head. Reaching LEFT therefore needs a reversal line first,
-- which needs an approved credit note.
CREATE OR REPLACE FUNCTION verification_supersede_guard() RETURNS trigger AS $$
DECLARE prev "Verification"%ROWTYPE; corr "VerificationCorrection"%ROWTYPE;
BEGIN
  IF NEW."supersedesId" IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO prev FROM "Verification" WHERE id = NEW."supersedesId";
  IF NOT FOUND THEN
    RAISE EXCEPTION 'superseded fact % not found (ADR-0015)', NEW."supersedesId";
  END IF;
  IF prev."placementId" <> NEW."placementId" OR prev.period <> NEW.period THEN
    RAISE EXCEPTION 'a fact can only supersede a fact for the same placement and period (ADR-0015)';
  END IF;
  IF NEW.revision <> prev.revision + 1 THEN
    RAISE EXCEPTION 'revision must be % (ADR-0015)', prev.revision + 1;
  END IF;
  IF NEW.outcome = prev.outcome THEN
    RAISE EXCEPTION 'a correction must change the outcome (ADR-0015)';
  END IF;
  SELECT * INTO corr FROM "VerificationCorrection" WHERE id = NEW."correctionId";
  IF NOT FOUND
     OR corr.status NOT IN ('APPLIED', 'APPROVED')
     OR corr."targetVerificationId" <> NEW."supersedesId"
     OR corr."fromOutcome" <> prev.outcome
     OR corr."toOutcome" <> NEW.outcome THEN
    RAISE EXCEPTION 'superseding fact has no matching applied or approved correction (ADR-0015)';
  END IF;
  IF NEW.outcome = 'LEFT' AND EXISTS (
    SELECT 1 FROM "LedgerEntry" l
    WHERE l."placementId" = NEW."placementId" AND l.period = NEW.period
      AND l.kind = 'INVOICE_LINE'
      AND NOT EXISTS (
        SELECT 1 FROM "LedgerEntry" c
        WHERE c."placementId" = l."placementId" AND c.period = l.period
          AND c.kind = 'INVOICE_CREDIT' AND c.cycle = l.cycle)) THEN
    RAISE EXCEPTION 'a billed person-month cannot become LEFT without a credit note (ADR-0016)';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
