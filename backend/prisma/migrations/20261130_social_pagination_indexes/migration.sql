-- Phase 2B: Additive composite indexes for social pagination keyset queries
-- No existing indexes, tables, or data are modified.
-- Safe to apply on a live database — CREATE INDEX is non-destructive.

CREATE INDEX `friend_requests_receiverId_status_createdAt_idx`
  ON `friend_requests`(`receiverId`, `status`, `createdAt`);

CREATE INDEX `friend_requests_senderId_status_createdAt_idx`
  ON `friend_requests`(`senderId`, `status`, `createdAt`);

CREATE INDEX `friend_requests_senderId_status_updatedAt_idx`
  ON `friend_requests`(`senderId`, `status`, `updatedAt`);

CREATE INDEX `friend_requests_receiverId_status_updatedAt_idx`
  ON `friend_requests`(`receiverId`, `status`, `updatedAt`);

CREATE INDEX `user_blocks_blockerId_createdAt_idx`
  ON `user_blocks`(`blockerId`, `createdAt`);
