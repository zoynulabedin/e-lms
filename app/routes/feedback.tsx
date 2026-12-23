import { Form, Link, useLoaderData, useSubmit } from "react-router";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { Download, MessageSquare, Star } from "lucide-react";
import { prisma } from "../utils/db.server";
import { requireAdmin } from "../utils/auth.server";
import { readAnswers } from "../utils/feedback";

/** Admin: what learners sent from the courses' feedback slides. */

export const meta: MetaFunction = () => [{ title: "Learner Feedback · Instructional Graphics" }];

const PAGE_SIZE = 50;

export async function loader({ request }: LoaderFunctionArgs) {
  await requireAdmin(request);
  const params = new URL(request.url).searchParams;
  const courseId = params.get("course") || "";
  const where = { courseId: courseId || undefined };

  const [total, ratings, courses] = await Promise.all([
    prisma.courseFeedback.count({ where }),
    prisma.courseFeedback.groupBy({ by: ["rating"], where: { ...where, rating: { not: null } }, _count: { _all: true } }),
    prisma.course.findMany({ where: { feedback: { some: {} } }, select: { id: true, title: true }, orderBy: { title: "asc" } }),
  ]);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(pages, Math.max(1, Number.parseInt(params.get("page") ?? "", 10) || 1));
  const rows = await prisma.courseFeedback.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    skip: (page - 1) * PAGE_SIZE,
    take: PAGE_SIZE,
    include: {
      user: { select: { name: true, email: true } },
      course: { select: { title: true } },
      lesson: { select: { title: true, module: { select: { title: true } } } },
    },
  });

  // Five bars, 5 stars first, including the scores nobody gave.
  const byScore = [5, 4, 3, 2, 1].map((score) => ({
    score,
    count: ratings.find((r) => r.rating === score)?._count._all ?? 0,
  }));
  const rated = byScore.reduce((n, r) => n + r.count, 0);
  const average = rated ? byScore.reduce((n, r) => n + r.score * r.count, 0) / rated : null;

  return {
    courseId,
    courses,
    total,
    rated,
    average,
    byScore,
    page,
    pages,
    entries: rows.map((f) => ({
      id: f.id,
      date: f.createdAt.toISOString(),
      learner: f.user.name,
      email: f.user.email,
      course: f.course.title,
      where: f.lesson ? `${f.lesson.module.title} \u203a ${f.lesson.title}` : null,
      rating: f.rating,
      comment: f.comment,
      answers: readAnswers(f.answers),
    })),
  };
}

const TRIGGER_SCRIPT = `var p = GetPlayer();
window.parent.postMessage({
  type: "STORYLINE_FEEDBACK",
  rating: p.GetVar("FeedbackRating"),
  comment: p.GetVar("FeedbackComment")
}, "*");`;

function Stars({ rating }: { rating: number }) {
  return (
    <span role="img" aria-label={`${rating} out of 5`} className="inline-flex gap-0.5">
      {[1, 2, 3, 4, 5].map((n) => (
        <Star key={n} size={15} className={n <= rating ? "fill-brand-mustard text-brand-mustard" : "text-gray-300"} />
      ))}
    </span>
  );
}

export default function FeedbackPage() {
  const { courseId, courses, total, rated, average, byScore, page, pages, entries } = useLoaderData<typeof loader>();
  const submit = useSubmit();
  const pageUrl = (n: number) => `/feedback?${new URLSearchParams({ ...(courseId ? { course: courseId } : {}), page: String(n) })}`;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-brand-navy">Learner Feedback</h1>
          <p className="mt-1 text-sm text-gray-600">What learners sent from the feedback slides in your courses</p>
        </div>
        {total > 0 && (
          <a
            href={`/feedback/export${courseId ? `?course=${encodeURIComponent(courseId)}` : ""}`}
            className="flex items-center gap-2 rounded-lg border border-brand-navy/30 px-4 py-2 text-sm font-medium text-brand-navy transition-colors hover:bg-brand-navy/5"
          >
            <Download size={15} /> Export CSV
          </a>
        )}
      </div>

      {courses.length > 0 && (
        <Form method="get" onChange={(e) => submit(e.currentTarget)} className="flex items-center gap-3 text-sm">
          <label htmlFor="course" className="font-medium text-gray-700">Course</label>
          <select
            id="course"
            name="course"
            // Remounts when the filter changes by a link, so it shows the right course.
            key={courseId}
            defaultValue={courseId}
            className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-gray-900"
          >
            <option value="">All courses</option>
            {courses.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
          </select>
          <noscript><button type="submit">Show</button></noscript>
        </Form>
      )}

      {total > 0 && (
        <div className="grid gap-4 sm:grid-cols-3">
          <div className="rounded-xl border border-gray-200 bg-white p-5 shadow-sm">
            <p className="text-sm text-gray-500">Responses</p>
            <p className="mt-1 text-3xl font-bold text-gray-900">{total}</p>
          </div>
          <div className="rounded-xl border border-gray-200 bg-white p-5 shadow-sm">
            <p className="text-sm text-gray-500">Average rating</p>
            <p className="mt-1 text-3xl font-bold text-gray-900">
              {average === null ? "\u2013" : average.toFixed(1)}
              {average !== null && <span className="text-base font-medium text-gray-500"> / 5</span>}
            </p>
            <p className="mt-1 text-xs text-gray-500">{rated} of {total} gave a rating</p>
          </div>
          <div className="rounded-xl border border-gray-200 bg-white p-5 shadow-sm">
            <p className="mb-2 text-sm text-gray-500">Ratings</p>
            <ul className="space-y-1.5">
              {byScore.map((r) => (
                <li key={r.score} className="flex items-center gap-2 text-xs text-gray-600">
                  <span className="w-3 text-right">{r.score}</span>
                  <span className="h-2 flex-1 overflow-hidden rounded-full bg-gray-100">
                    <span className="block h-full rounded-full bg-brand-mustard" style={{ width: `${rated ? (r.count / rated) * 100 : 0}%` }} />
                  </span>
                  <span className="w-8 text-right tabular-nums">{r.count}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {entries.length === 0 ? (
        <div className="flex flex-col items-center rounded-2xl border border-gray-200 bg-white px-6 py-16 text-center">
          <MessageSquare size={40} className="mb-4 text-gray-300" />
          <p className="font-semibold text-gray-700">No feedback yet</p>
          <p className="mt-1 max-w-md text-sm text-gray-500">
            Answers appear here as soon as a learner submits a feedback slide that has the trigger below.
          </p>
        </div>
      ) : (
        <ul className="space-y-3">
          {entries.map((f) => (
            <li key={f.id} className="rounded-xl border border-gray-200 bg-white p-5 shadow-sm">
              <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-gray-900">{f.course}</p>
                  {f.where && <p className="text-xs text-gray-500">{f.where}</p>}
                </div>
                {f.rating !== null && <Stars rating={f.rating} />}
              </div>
              {f.comment && <p className="mt-3 text-sm break-words whitespace-pre-wrap text-gray-800">{f.comment}</p>}
              {f.answers.length > 0 && (
                <dl className="mt-3 space-y-2 text-sm">
                  {f.answers.map((a, i) => (
                    <div key={i}>
                      <dt className="text-xs font-medium text-gray-500">{a.question}</dt>
                      <dd className="break-words whitespace-pre-wrap text-gray-800">{a.answer}</dd>
                    </div>
                  ))}
                </dl>
              )}
              <p className="mt-3 text-xs text-gray-500">
                {f.learner} ({f.email}) ·{" "}
                {new Date(f.date).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" })}
              </p>
            </li>
          ))}
        </ul>
      )}

      {pages > 1 && (
        <nav aria-label="Feedback pages" className="flex items-center justify-center gap-4 text-sm text-gray-600">
          {page > 1 && <Link to={pageUrl(page - 1)} className="font-medium text-brand-navy hover:underline">Newer</Link>}
          <span>Page {page} of {pages}</span>
          {page < pages && <Link to={pageUrl(page + 1)} className="font-medium text-brand-navy hover:underline">Older</Link>}
        </nav>
      )}

      <details className="rounded-xl border border-gray-200 bg-white p-5 text-sm text-gray-700 shadow-sm" open={total === 0}>
        <summary className="cursor-pointer font-semibold text-gray-900">Connect a Storyline feedback slide</summary>
        <ol className="mt-3 list-decimal space-y-2 pl-5">
          <li>
            On the feedback slide, save the learner's answers in two variables: a rating from 1 to 5
            in <code>FeedbackRating</code> and the written comment in <code>FeedbackComment</code>. Either one alone is fine.
          </li>
          <li>
            On the slide's Submit button, add a trigger: <strong>Execute JavaScript</strong> when the <strong>user clicks</strong>.
            Put it above any trigger that leaves the slide, and paste this:
            <pre className="mt-2 overflow-x-auto rounded-lg bg-gray-50 p-3 font-mono text-xs text-gray-800">{TRIGGER_SCRIPT}</pre>
          </li>
          <li>Publish for Web and upload the course as usual. Storyline's own Preview doesn't run JavaScript, so test the published lesson.</li>
        </ol>
      </details>
    </div>
  );
}
