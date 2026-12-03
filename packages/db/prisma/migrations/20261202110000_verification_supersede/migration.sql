-- ADR-0015: a wrong verification fact is corrected by a new fact that
-- supersedes it. Facts stay append-only: nothing here loosens the
-- UPDATE/DELETE block, and no existing row is rewritten (a column added with
-- a constant default does not fire row triggers). Existing facts become
-- revision 1.

-- AlterTable
ALTER TABLE "Verification" ADD COLUMN     "revision" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "supersedesId" TEXT;

-- DropIndex
DROP INDEX "Verification_placementId_period_key";

-- CreateIndex
CREATE UNIQUE INDEX "Verification_supersedesId_key" ON "Verification"("supersedesId");

-- CreateIndex
CREATE UNIQUE INDEX "Verification_placementId_period_revision_key" ON "Verification"("placementId", "period", "revision");

-- AddForeignKey
ALTER TABLE "Verification" ADD CONSTRAINT "Verification_supersedesId_fkey" FOREIGN KEY ("supersedesId") REFERENCES "Verification"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ── Hand-written from here (not modelled by Prisma) ─────────────────────────

-- An original fact is revision 1 and supersedes nothing; every later
-- revision supersedes exactly one fact.
ALTER TABLE "Verification" ADD CONSTRAINT "Verification_revision_shape" CHECK (
  "revision" >= 1
  AND (("revision" = 1) = ("supersedesId" IS NULL))
);

-- A superseding fact must continue the chain it claims to: same placement
-- and period, the next revision, and a different outcome. Together with the
-- unique index on "supersedesId" (a fact is superseded at most once) this
-- keeps one linear chain, and so one current fact, per placement and period.
CREATE OR REPLACE FUNCTION verification_supersede_guard() RETURNS trigger AS $$
DECLARE prev "Verification"%ROWTYPE;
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
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER verification_supersede_guard
  BEFORE INSERT ON "Verification"
  FOR EACH ROW EXECUTE FUNCTION verification_supersede_guard();
