-- Password reset for organisation staff (docs/DECISIONS.md, D-37), and a short
-- grace period for a refresh token that was just replaced (D-13).
-- Only adds a table and nullable columns, so running code is unaffected.

-- AlterTable
ALTER TABLE "Session" ADD COLUMN "previousTokenHash" TEXT,
ADD COLUMN "rotatedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "OrgSession" ADD COLUMN "previousTokenHash" TEXT,
ADD COLUMN "rotatedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "AdminSession" ADD COLUMN "previousTokenHash" TEXT,
ADD COLUMN "rotatedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "OrgPasswordResetToken" (
    "id" UUID NOT NULL,
    "memberId" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrgPasswordResetToken_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OrgPasswordResetToken_tokenHash_key" ON "OrgPasswordResetToken"("tokenHash");

-- CreateIndex
CREATE INDEX "OrgPasswordResetToken_memberId_createdAt_idx" ON "OrgPasswordResetToken"("memberId", "createdAt" DESC);

-- AddForeignKey
ALTER TABLE "OrgPasswordResetToken" ADD CONSTRAINT "OrgPasswordResetToken_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "OrgMember"("id") ON DELETE CASCADE ON UPDATE CASCADE;
