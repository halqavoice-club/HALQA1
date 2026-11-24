-- Migration: make teacherId nullable on audio_courses and audio_lessons
-- Reason: SCHOOL_ADMIN users do not have a Teacher profile row but should
-- be able to create audio courses and upload lessons. Making teacherId nullable
-- allows admin-created content without a mandatory teacher association.
-- Teacher-created content continues to work unchanged.

ALTER TABLE `audio_courses`
  MODIFY COLUMN `teacherId` VARCHAR(191) NULL;

ALTER TABLE `audio_lessons`
  MODIFY COLUMN `teacherId` VARCHAR(191) NULL;
