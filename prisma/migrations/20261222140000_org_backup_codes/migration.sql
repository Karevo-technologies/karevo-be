-- Backup codes for organisation staff two-factor (docs/DECISIONS.md, D-43).

-- CreateTable
CREATE TABLE "OrgBackupCode" (
    "id" UUID NOT NULL,
    "memberId" UUID NOT NULL,
    "codeHash" TEXT NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrgBackupCode_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OrgBackupCode_memberId_codeHash_key" ON "OrgBackupCode"("memberId", "codeHash");

-- AddForeignKey
ALTER TABLE "OrgBackupCode" ADD CONSTRAINT "OrgBackupCode_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "OrgMember"("id") ON DELETE CASCADE ON UPDATE CASCADE;
