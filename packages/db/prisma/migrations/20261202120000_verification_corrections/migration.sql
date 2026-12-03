-- ADR-0015: correction attempts, and the rule that a superseding fact must be
-- backed by one.
--
-- Preflight: a fact that already supersedes another has no correction row to
-- point at and would violate the new CHECK. Only a development database that
-- seeded such facts by hand can be in this state; reset it. A failed run must
-- be cleared with
-- `prisma migrate resolve --rolled-back 20261202120000_verification_corrections`.
DO $$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM "Verification" WHERE "supersedesId" IS NOT NULL;
  IF n > 0 THEN
    RAISE EXCEPTION 'Verification has % superseding fact(s) with no correction; reset this database (ADR-0015)', n;
  END IF;
END $$;

-- CreateEnum
CREATE TYPE "CorrectionDirection" AS ENUM ('DOWN', 'UP', 'NEUTRAL');

-- CreateEnum
CREATE TYPE "CorrectionStatus" AS ENUM ('APPLIED', 'PENDING', 'APPROVED', 'REJECTED', 'BLOCKED_BILLED');

-- AlterTable
ALTER TABLE "Verification" ADD COLUMN     "correctionId" TEXT;

-- CreateTable
CREATE TABLE "VerificationCorrection" (
    "id" TEXT NOT NULL,
    "placementId" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "targetVerificationId" TEXT NOT NULL,
    "fromOutcome" "VerificationOutcome" NOT NULL,
    "toOutcome" "VerificationOutcome" NOT NULL,
    "direction" "CorrectionDirection" NOT NULL,
    "status" "CorrectionStatus" NOT NULL,
    "reasonCode" TEXT NOT NULL,
    "reason" TEXT,
    "centreId" TEXT,
    "requestedById" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "openKey" TEXT,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VerificationCorrection_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "VerificationCorrection_openKey_key" ON "VerificationCorrection"("openKey");

-- CreateIndex
CREATE INDEX "VerificationCorrection_status_createdAt_idx" ON "VerificationCorrection"("status", "createdAt");

-- CreateIndex
CREATE INDEX "VerificationCorrection_centreId_createdAt_idx" ON "VerificationCorrection"("centreId", "createdAt");

-- CreateIndex
CREATE INDEX "VerificationCorrection_placementId_period_idx" ON "VerificationCorrection"("placementId", "period");

-- CreateIndex
CREATE UNIQUE INDEX "VerificationCorrection_requestedById_idempotencyKey_key" ON "VerificationCorrection"("requestedById", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "Verification_correctionId_key" ON "Verification"("correctionId");

-- AddForeignKey
ALTER TABLE "Verification" ADD CONSTRAINT "Verification_correctionId_fkey" FOREIGN KEY ("correctionId") REFERENCES "VerificationCorrection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VerificationCorrection" ADD CONSTRAINT "VerificationCorrection_placementId_fkey" FOREIGN KEY ("placementId") REFERENCES "Placement"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VerificationCorrection" ADD CONSTRAINT "VerificationCorrection_targetVerificationId_fkey" FOREIGN KEY ("targetVerificationId") REFERENCES "Verification"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ── Hand-written from here (not modelled by Prisma) ─────────────────────────

-- A fact supersedes another exactly when a correction produced it.
ALTER TABLE "Verification" ADD CONSTRAINT "Verification_correction_shape" CHECK (
  ("supersedesId" IS NULL) = ("correctionId" IS NULL)
);

-- The shape of a correction row. LEFT is the only non-billable outcome, so
-- these three direction rules mirror isBillable() in @ursainyk/engine-billing
-- (a test pins the two against each other).
ALTER TABLE "VerificationCorrection" ADD CONSTRAINT "VerificationCorrection_shape" CHECK (
  "fromOutcome" <> "toOutcome"
  AND (("fromOutcome" = 'LEFT') = ("direction" = 'UP'))
  AND (("toOutcome" = 'LEFT') = ("direction" = 'DOWN'))
  -- only an upward change waits for, and gets, a decision
  AND (("direction" = 'UP') = ("status" IN ('PENDING', 'APPROVED', 'REJECTED')))
  AND ("status" <> 'BLOCKED_BILLED' OR "direction" = 'DOWN')
  -- decided rows have a decider and a time; undecided rows have neither
  AND (("status" IN ('APPROVED', 'REJECTED')) = ("decidedById" IS NOT NULL))
  AND (("decidedById" IS NULL) = ("decidedAt" IS NULL))
  -- maker-checker: nobody decides their own request
  AND ("decidedById" IS NULL OR "decidedById" <> "requestedById")
  AND (("openKey" IS NOT NULL) = ("status" IN ('PENDING', 'BLOCKED_BILLED')))
);

-- Correction rows are a record: never deleted, born only in a starting
-- status, and changed in exactly two ways:
--   1. the decision: PENDING -> APPROVED or REJECTED, with the decision fields;
--   2. erasure of free text: "reason" / "decisionNote" set to NULL.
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

  IF NEW.reason IS DISTINCT FROM OLD.reason AND NEW.reason IS NOT NULL THEN
    RAISE EXCEPTION 'VerificationCorrection %: reason can only be erased (ADR-0015)', OLD.id;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status <> 'PENDING' OR NEW.status NOT IN ('APPROVED', 'REJECTED') THEN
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

CREATE TRIGGER verification_correction_guard
  BEFORE INSERT OR UPDATE OR DELETE ON "VerificationCorrection"
  FOR EACH ROW EXECUTE FUNCTION verification_correction_guard();

-- Replaces the guard from 20261202110000_verification_supersede: a
-- superseding fact must also be backed by a correction that is applied or
-- approved, is for this fact, and records the outcome it replaces and the
-- outcome it sets. This is what makes the approval of an upward change a
-- database rule rather than a service convention.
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
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
