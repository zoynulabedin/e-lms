-- Learner feedback sent from a course's Storyline feedback slide.
-- Additive only: one new table, nothing existing changes.

-- CreateTable
CREATE TABLE "CourseFeedback" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "lessonId" TEXT,
    "rating" INTEGER,
    "comment" TEXT,
    "answers" JSONB,
    "dedupeKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CourseFeedback_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CourseFeedback_dedupeKey_key" ON "CourseFeedback"("dedupeKey");

-- CreateIndex
CREATE INDEX "CourseFeedback_courseId_createdAt_idx" ON "CourseFeedback"("courseId", "createdAt");

-- CreateIndex
CREATE INDEX "CourseFeedback_userId_idx" ON "CourseFeedback"("userId");

-- CreateIndex
CREATE INDEX "CourseFeedback_lessonId_idx" ON "CourseFeedback"("lessonId");

-- AddForeignKey
ALTER TABLE "CourseFeedback" ADD CONSTRAINT "CourseFeedback_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CourseFeedback" ADD CONSTRAINT "CourseFeedback_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "Course"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CourseFeedback" ADD CONSTRAINT "CourseFeedback_lessonId_fkey" FOREIGN KEY ("lessonId") REFERENCES "Lesson"("id") ON DELETE SET NULL ON UPDATE CASCADE;

