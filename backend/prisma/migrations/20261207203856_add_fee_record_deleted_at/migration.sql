-- AlterTable
-- Fees Finding 1: soft-delete tombstone on fee_records (Option A, product-owner authorized).
-- Nullable, no default, no backfill: existing records keep NULL (visible).
ALTER TABLE `fee_records` ADD COLUMN `deletedAt` DATETIME(3) NULL;
