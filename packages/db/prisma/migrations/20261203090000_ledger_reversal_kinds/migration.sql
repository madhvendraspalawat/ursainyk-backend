-- ADR-0016: ledger kinds for reversing a billed line. Values only: Postgres
-- does not allow a new enum value to be used in the transaction that adds it,
-- so the rules that mention them are in the next migration.

-- AlterEnum
ALTER TYPE "LedgerKind" ADD VALUE 'INVOICE_CREDIT';
ALTER TYPE "LedgerKind" ADD VALUE 'PAYOUT_CLAWBACK';
