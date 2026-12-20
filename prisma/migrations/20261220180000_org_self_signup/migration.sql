-- Organisations sign up by themselves and upload documents for Karevo to check
-- (docs/DECISIONS.md, D-36). Existing organisations keep their status.

-- AlterEnum
ALTER TYPE "EmailCodePurpose" ADD VALUE 'org_signup';

-- CreateEnum
CREATE TYPE "OrgDocumentType" AS ENUM ('registration', 'licence', 'representative_id');

-- AlterTable
ALTER TABLE "Organisation" ADD COLUMN "submittedAt" TIMESTAMP(3),
ADD COLUMN "reviewMessage" TEXT;

-- CreateTable
CREATE TABLE "OrgDocument" (
    "id" UUID NOT NULL,
    "orgId" UUID NOT NULL,
    "type" "OrgDocumentType" NOT NULL,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "dataEnc" BYTEA NOT NULL,
    "uploadedById" UUID,
    "uploadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrgDocument_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OrgDocument_orgId_type_key" ON "OrgDocument"("orgId", "type");

-- AddForeignKey
ALTER TABLE "OrgDocument" ADD CONSTRAINT "OrgDocument_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgDocument" ADD CONSTRAINT "OrgDocument_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "OrgMember"("id") ON DELETE SET NULL ON UPDATE CASCADE;
