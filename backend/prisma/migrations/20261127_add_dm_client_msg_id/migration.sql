-- DM-I-02: add client-generated idempotency key to direct_messages.
-- Additive only — no existing column is altered or dropped.
-- MariaDB 10.11 compatible: VARCHAR(36) for UUID, NULL allowed (backward compat).
-- UNIQUE constraint scoped to (senderId, clientMsgId): the same clientMsgId cannot
-- be stored twice by the same sender. In MariaDB, NULL values never collide in a
-- UNIQUE index, so existing rows (clientMsgId = NULL) and legacy clients that do
-- not send an idempotency key are unaffected.
ALTER TABLE `direct_messages`
  ADD COLUMN `clientMsgId` VARCHAR(36) NULL DEFAULT NULL;

CREATE UNIQUE INDEX `direct_messages_senderId_clientMsgId_key`
  ON `direct_messages` (`senderId`, `clientMsgId`);
