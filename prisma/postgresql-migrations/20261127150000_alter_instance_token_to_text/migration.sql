-- AlterTable
-- Meta Cloud API (WHATSAPP-BUSINESS) access tokens can be longer than 255 characters
-- https://github.com/evolution-foundation/evolution-api/issues/2423
ALTER TABLE "Instance" ALTER COLUMN "token" SET DATA TYPE TEXT;
