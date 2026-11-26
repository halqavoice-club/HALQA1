-- AlterTable: make schoolId nullable on audio_lesson_progress
ALTER TABLE `audio_lesson_progress` MODIFY COLUMN `schoolId` VARCHAR(191) NULL;

-- AlterTable: make schoolId nullable on audio_bookmarks
ALTER TABLE `audio_bookmarks` MODIFY COLUMN `schoolId` VARCHAR(191) NULL;
