-- ADR-0018: enrolment tokens for head-office two-factor, and login lockout counters.
-- AlterTable
ALTER TABLE "Credential" ADD COLUMN     "loginFailures" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "loginFailuresSince" TIMESTAMP(3),
ADD COLUMN     "loginLockedTil" TIMESTAMP(3),
ADD COLUMN     "totpFailures" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "totpLockedTil" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "TotpEnrollToken" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TotpEnrollToken_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "TotpEnrollToken_tokenHash_key" ON "TotpEnrollToken"("tokenHash");

-- CreateIndex
CREATE INDEX "TotpEnrollToken_userId_idx" ON "TotpEnrollToken"("userId");

