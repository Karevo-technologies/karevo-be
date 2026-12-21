-- Record templates and attached files (docs/DECISIONS.md, D-40).

-- AlterEnum: a category for consultation notes and forms
ALTER TYPE "ShareCategory" ADD VALUE 'clinical' BEFORE 'full';

-- AlterTable
ALTER TABLE "HealthRecord" ADD COLUMN "templateKey" TEXT,
ADD COLUMN "templateName" TEXT,
ADD COLUMN "fieldsEnc" TEXT;

-- CreateTable
CREATE TABLE "RecordAttachment" (
    "id" UUID NOT NULL,
    "recordId" UUID NOT NULL,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "dataEnc" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RecordAttachment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "RecordAttachment_recordId_key" ON "RecordAttachment"("recordId");

-- AddForeignKey
ALTER TABLE "RecordAttachment" ADD CONSTRAINT "RecordAttachment_recordId_fkey" FOREIGN KEY ("recordId") REFERENCES "HealthRecord"("id") ON DELETE CASCADE ON UPDATE CASCADE;
