-- F-03: Add archivedAt column to voice_rooms for distinct ARCHIVED lifecycle state.
-- An archived room has archivedAt set, status != 'ENDED', endedAt null.
-- This distinguishes archive (platform moderation) from end (host action) and
-- delete (soft-delete via deletedAt). Never set by endRoom or deleteRoom.
ALTER TABLE `voice_rooms` ADD COLUMN `archivedAt` DATETIME(3) NULL;

-- Index for filtering archived rooms out of lobby/join/queue queries.
CREATE INDEX `voice_rooms_archivedAt_idx` ON `voice_rooms`(`archivedAt`);
