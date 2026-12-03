-- Sign-in code send log: the basis for per-phone and total SMS limits.

-- CreateTable
CREATE TABLE "OtpSend" (
    "id" BIGSERIAL NOT NULL,
    "phone" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OtpSend_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OtpSend_phone_sentAt_idx" ON "OtpSend"("phone", "sentAt");

-- CreateIndex
CREATE INDEX "OtpSend_sentAt_idx" ON "OtpSend"("sentAt");
