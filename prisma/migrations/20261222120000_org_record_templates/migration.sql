-- Record templates an organisation builds itself (docs/DECISIONS.md, D-41).

-- CreateTable
CREATE TABLE "OrgRecordTemplate" (
    "id" UUID NOT NULL,
    "orgId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "category" "ShareCategory" NOT NULL,
    "fields" JSONB NOT NULL,
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrgRecordTemplate_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OrgRecordTemplate_orgId_idx" ON "OrgRecordTemplate"("orgId");

-- AddForeignKey
ALTER TABLE "OrgRecordTemplate" ADD CONSTRAINT "OrgRecordTemplate_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgRecordTemplate" ADD CONSTRAINT "OrgRecordTemplate_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "OrgMember"("id") ON DELETE SET NULL ON UPDATE CASCADE;
