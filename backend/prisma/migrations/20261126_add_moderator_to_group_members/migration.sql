-- Migration: 20261126_add_moderator_to_group_members
-- D-01 FIX: Add MODERATOR to group_members.role ENUM.
-- The Prisma schema has always included MODERATOR in GroupChatRole, but the
-- original group_chat creation migration (20260905c_add_group_chat) only listed
-- ENUM('OWNER','ADMIN','MEMBER').  This additive ALTER TABLE aligns the DB with
-- the Prisma schema.  Existing rows are unaffected — the DEFAULT remains MEMBER.
-- Compatible with MariaDB 10.11.

ALTER TABLE `group_members`
  MODIFY COLUMN `role` ENUM('OWNER','ADMIN','MODERATOR','MEMBER') NOT NULL DEFAULT 'MEMBER';
