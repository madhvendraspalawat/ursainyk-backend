-- ADR-0016: how a blocked correction request ends. Values only: Postgres
-- does not allow a new enum value to be used in the transaction that adds it,
-- so the rules that mention them are in the next migration.

-- AlterEnum
ALTER TYPE "CorrectionStatus" ADD VALUE 'CREDITED';
ALTER TYPE "CorrectionStatus" ADD VALUE 'DISMISSED';
