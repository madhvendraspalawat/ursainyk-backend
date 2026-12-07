-- ADR-0021. New enum values get a migration of their own: PostgreSQL does
-- not allow a value to be used in the transaction that adds it, and the next
-- migration uses WITHDRAWN.

-- AlterEnum
ALTER TYPE "SuggestionStatus" ADD VALUE 'EXPIRED';
ALTER TYPE "SuggestionStatus" ADD VALUE 'WITHDRAWN';
