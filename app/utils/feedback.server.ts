import { createHash } from "crypto";
import { prisma } from "./db.server";
import { normalizeFeedback } from "./feedback";

/**
 * Stores what a learner sent from a feedback slide. The caller has checked
 * that the learner may open the course. The same answers for the same lesson
 * are stored once, however often the Storyline trigger (or Try again) fires;
 * different answers later on are a new entry.
 */
export async function saveFeedback(args: {
  userId: string;
  courseId: string;
  lessonId: string | null;
  /** JSON from the course player. */
  payload: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const { userId, courseId, lessonId } = args;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(args.payload);
  } catch {
    // falls through to "empty"
  }
  const feedback = normalizeFeedback(parsed);
  if (!feedback) return { ok: false, error: "The feedback was empty." };

  if (lessonId) {
    const lesson = await prisma.lesson.findFirst({ where: { id: lessonId, module: { courseId } }, select: { id: true } });
    if (!lesson) return { ok: false, error: "Lesson not found in this course." };
  }

  const { rating, comment, answers } = feedback;
  const dedupeKey = createHash("sha256")
    .update(JSON.stringify([userId, courseId, lessonId, rating, comment, answers]))
    .digest("hex");
  await prisma.courseFeedback.createMany({
    data: [{ userId, courseId, lessonId, rating, comment, answers: answers.length ? answers : undefined, dedupeKey }],
    skipDuplicates: true,
  });
  return { ok: true };
}
