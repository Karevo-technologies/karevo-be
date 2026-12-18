-- NIN is optional at sign-up until KYC ships.
-- AlterEnum
ALTER TYPE "NinStatus" ADD VALUE 'not_provided';

-- AlterTable
ALTER TABLE "User" ALTER COLUMN "ninEnc" DROP NOT NULL,
ALTER COLUMN "ninHash" DROP NOT NULL,
ALTER COLUMN "ninLast4" DROP NOT NULL;
