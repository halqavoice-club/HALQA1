-- Migration: add allowPublicFollowers to users
-- Safe default: TRUE ensures all existing users keep the same behavior as before this feature.
-- No data loss. No constraint changes on other tables.
-- Rollback: ALTER TABLE users DROP COLUMN `allowPublicFollowers`;
ALTER TABLE users ADD COLUMN `allowPublicFollowers` TINYINT(1) NOT NULL DEFAULT 1;
