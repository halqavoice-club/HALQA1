-- AlterTable: add gradeLevel column to students (declared in schema.prisma Student model
-- but absent from the initial migration). The column is nullable with no default so
-- it is safe to add to tables with existing rows. The @@index([gradeLevel]) declared
-- in the Prisma schema is also created here to match the generated client expectations.
ALTER TABLE `students` ADD COLUMN `gradeLevel` VARCHAR(191) NULL;

-- CreateIndex
CREATE INDEX `students_gradeLevel_idx` ON `students`(`gradeLevel`);
