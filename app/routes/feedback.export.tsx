import type { LoaderFunctionArgs } from "react-router";
import { prisma } from "../utils/db.server";
import { requireAdmin } from "../utils/auth.server";
import { csvCell } from "../utils/csv";
import { readAnswers } from "../utils/feedback";

/** GET /feedback/export?course=<id> - learner feedback as a CSV download. */
export async function loader({ request }: LoaderFunctionArgs) {
  // After a sign-in, land on the page, not on the download (see reports.export).
  await requireAdmin(request, { returnTo: "/feedback" });
  const courseId = new URL(request.url).searchParams.get("course") || undefined;

  const entries = await prisma.courseFeedback.findMany({
    where: { courseId },
    orderBy: { createdAt: "desc" },
    include: {
      user: { select: { name: true, email: true } },
      course: { select: { title: true } },
      lesson: { select: { title: true, module: { select: { title: true } } } },
    },
  });

  const rows = [
    ["Date", "Course", "Module", "Lesson", "Learner", "Email", "Rating (1-5)", "Comment", "Other answers"],
    ...entries.map((f) => [
      f.createdAt.toISOString(),
      f.course.title,
      f.lesson?.module.title,
      f.lesson?.title,
      f.user.name,
      f.user.email,
      f.rating,
      f.comment,
      readAnswers(f.answers).map((a) => `${a.question}: ${a.answer}`).join("\n"),
    ]),
  ];

  // The byte-order mark makes Excel read accents and other alphabets correctly.
  return new Response("\uFEFF" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n"), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="feedback-${new Date().toISOString().split("T")[0]}.csv"`,
    },
  });
}
