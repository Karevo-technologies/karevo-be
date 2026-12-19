-- Email ownership (docs/DECISIONS.md, D-32): 6-digit codes for sign-up and for
-- older accounts at sign-in, and accounts made with Google that have no password.

-- CreateEnum
CREATE TYPE "EmailCodePurpose" AS ENUM ('signup', 'signin');

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "emailVerifiedAt" TIMESTAMP(3),
ADD COLUMN     "hasPassword" BOOLEAN NOT NULL DEFAULT true;

-- Google verified these addresses (email_verified) when the account was made,
-- and their stored password is a random secret nobody knows.
UPDATE "User" SET "emailVerifiedAt" = "createdAt", "hasPassword" = false WHERE "googleSub" IS NOT NULL;

-- CreateTable
CREATE TABLE "EmailCode" (
    "id" UUID NOT NULL,
    "purpose" "EmailCodePurpose" NOT NULL,
    "email" TEXT NOT NULL,
    "userId" UUID,
    "codeHash" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "verifiedAt" TIMESTAMP(3),
    "tokenHash" TEXT,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailCode_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "EmailCode_tokenHash_key" ON "EmailCode"("tokenHash");

-- CreateIndex
CREATE INDEX "EmailCode_email_purpose_createdAt_idx" ON "EmailCode"("email", "purpose", "createdAt" DESC);

-- AddForeignKey
ALTER TABLE "EmailCode" ADD CONSTRAINT "EmailCode_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
