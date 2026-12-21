-- Two-factor sign-in for organisation staff (docs/DECISIONS.md, D-39). Nullable columns only.

-- AlterTable
ALTER TABLE "OrgMember" ADD COLUMN "totpSecretEnc" TEXT,
ADD COLUMN "totpConfirmedAt" TIMESTAMP(3),
ADD COLUMN "twoFactorLastStep" INTEGER;
