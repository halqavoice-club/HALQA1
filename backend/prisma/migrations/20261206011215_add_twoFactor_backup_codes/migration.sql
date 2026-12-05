-- AlterTable: add twoFactorBackupCodes column to users (AUTH-001)
ALTER TABLE `users` ADD COLUMN `twoFactorBackupCodes` TEXT NULL;
