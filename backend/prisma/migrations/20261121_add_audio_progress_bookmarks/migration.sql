-- AlterTable
ALTER TABLE `audio_lessons` ADD COLUMN `downloadCount` INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE `audio_lesson_progress` (
    `id` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `lessonId` VARCHAR(191) NOT NULL,
    `courseId` VARCHAR(191) NOT NULL,
    `schoolId` VARCHAR(191) NOT NULL,
    `lastPositionSec` INTEGER NOT NULL DEFAULT 0,
    `totalListenSec` INTEGER NOT NULL DEFAULT 0,
    `completedAt` DATETIME(3) NULL,
    `lastPlayedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `audio_lesson_progress_userId_courseId_idx`(`userId`, `courseId`),
    INDEX `audio_lesson_progress_schoolId_idx`(`schoolId`),
    UNIQUE INDEX `audio_lesson_progress_userId_lessonId_key`(`userId`, `lessonId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `audio_bookmarks` (
    `id` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `lessonId` VARCHAR(191) NOT NULL,
    `schoolId` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `audio_bookmarks_userId_schoolId_idx`(`userId`, `schoolId`),
    UNIQUE INDEX `audio_bookmarks_userId_lessonId_key`(`userId`, `lessonId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `audio_lesson_progress` ADD CONSTRAINT `audio_lesson_progress_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `audio_lesson_progress` ADD CONSTRAINT `audio_lesson_progress_lessonId_fkey` FOREIGN KEY (`lessonId`) REFERENCES `audio_lessons`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `audio_lesson_progress` ADD CONSTRAINT `audio_lesson_progress_courseId_fkey` FOREIGN KEY (`courseId`) REFERENCES `audio_courses`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `audio_bookmarks` ADD CONSTRAINT `audio_bookmarks_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `audio_bookmarks` ADD CONSTRAINT `audio_bookmarks_lessonId_fkey` FOREIGN KEY (`lessonId`) REFERENCES `audio_lessons`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

