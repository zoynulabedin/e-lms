import { redirect } from "react-router";
import { Link, useLoaderData } from "react-router";
import { Toast } from "../components/Toast";
import {
  learnerName,
  StudentSidebar,
  StudentMobileTopbar,
  StudentTopbar,
} from "../components/StudentSidebar";
import type { LoaderFunctionArgs } from "react-router";
import { prisma } from "../utils/db.server";
import { requireUser } from "../utils/auth.server";
import { getAccessibleCourseIds } from "../utils/access.server";
import { SUPPORT_EMAIL_ADDRESS } from "../utils/email.server";
import { Award, ChevronRight, ExternalLink, FolderOpen } from "lucide-react";

/** Where "Learn More" on a not-enrolled course sends the learner (the store). */
const COURSE_INFO_URL = "https://instructionalgraphics.org/collections/all-products";

export async function loader({ request }: LoaderFunctionArgs) {
  const user = await requireUser(request);

  // Redirect admin to admin dashboard
  if (user.role === "ADMIN") return redirect("/");

  // Entitlement first, then progress/enrollment rows scoped to those courses —
  // a revoked licence drops the course from the dashboard immediately.
  const accessibleIds = await getAccessibleCourseIds(user.id);
  const [progresses, enrollments] = await Promise.all([
    prisma.progress.findMany({
      where: { userId: user.id, courseId: { in: accessibleIds } },
      include: { course: { select: { id: true, title: true, summary: true, courseType: true, category: true } } },
      orderBy: { lastAccessedAt: "desc" },
    }),
    prisma.enrollment.findMany({
      where: { userId: user.id, courseId: { in: accessibleIds } },
      include: { course: { select: { id: true, title: true, summary: true, courseType: true, category: true } } },
      orderBy: { enrolledAt: "desc" },
    }),
  ]);

  // Merge: progress + enrollments that may not have progress yet
  const progressMap = new Map(progresses.map((p) => [p.courseId, p]));
  const enrollmentMap = new Map(enrollments.map((e) => [e.courseId, e]));

  // Combined unique course IDs
  const allCourseIds = new Set([
    ...progresses.map((p) => p.courseId),
    ...enrollments.map((e) => e.courseId),
  ]);

  interface MyCourse {
    courseId: string;
    course: any;
    completionPercent: number;
    isCompleted: boolean;
    hasCertificate: boolean;
    lastAccessedAt: Date | null;
  }

  const myCourses: MyCourse[] = Array.from(allCourseIds).map((courseId) => {
    const progress = progressMap.get(courseId);
    const enrollment = enrollmentMap.get(courseId);
    const course = progress?.course || enrollment?.course;
    return {
      courseId,
      course,
      completionPercent: progress?.completionPercent ?? 0,
      isCompleted: progress?.isCompleted ?? false,
      // A certificate, once earned, stays available (completedAt is never cleared).
      hasCertificate: !!progress?.completedAt,
      lastAccessedAt:
        progress?.lastAccessedAt || enrollment?.enrolledAt || null,
    };
  });

  // Sort by lastAccessedAt desc
  myCourses.sort((a, b) => {
    const aTime = a.lastAccessedAt ? new Date(a.lastAccessedAt).getTime() : 0;
    const bTime = b.lastAccessedAt ? new Date(b.lastAccessedAt).getTime() : 0;
    return bTime - aTime;
  });

  // This is the individual learner's dashboard. An organization account sees it
  // only for courses of its own, with a way to its licenses; otherwise it
  // belongs in the organization portal, linked to an organization or not.
  const managed = await prisma.user.findUnique({
    where: { id: user.id },
    select: { organization: { select: { name: true } } },
  });
  if ((managed?.organization || user.role === "CORPORATE") && myCourses.length === 0) return redirect("/org");

  const hasCertificates = myCourses.some((c) => c.hasCertificate);

  // "Pick up where you left off": the first unfinished course, and inside it
  // the first lesson not yet completed (so the card can say "Module 1 • …").
  const resumeCourse =
    myCourses.find((c) => !c.isCompleted && c.completionPercent > 0) ||
    myCourses.find((c) => !c.isCompleted && c.completionPercent === 0) ||
    null;

  let resumeNext: { moduleIndex: number; moduleTitle: string; lessonId: string | null } | null = null;
  if (resumeCourse) {
    const [modules, done] = await Promise.all([
      prisma.module.findMany({
        where: { courseId: resumeCourse.courseId },
        orderBy: [{ order: "asc" }, { createdAt: "asc" }],
        select: {
          title: true,
          lessons: { orderBy: [{ order: "asc" }, { createdAt: "asc" }], select: { id: true } },
        },
      }),
      prisma.lessonProgress.findMany({
        where: { userId: user.id, isCompleted: true, lesson: { module: { courseId: resumeCourse.courseId } } },
        select: { lessonId: true },
      }),
    ]);
    const doneSet = new Set(done.map((d) => d.lessonId));
    outer: for (let i = 0; i < modules.length; i++) {
      for (const l of modules[i].lessons) {
        if (!doneSet.has(l.id)) {
          resumeNext = { moduleIndex: i + 1, moduleTitle: modules[i].title, lessonId: l.id };
          break outer;
        }
      }
    }
    if (!resumeNext && modules.length) {
      resumeNext = { moduleIndex: 1, moduleTitle: modules[0].title, lessonId: null };
    }
  }

  // Display conditions (#4): enrolled courses first, then every other
  // published course as a "Not Enrolled" tile so the learner can discover it.
  const owned = new Set(myCourses.map((c) => c.courseId));
  const others = await prisma.course.findMany({
    where: { status: "PUBLISHED", id: { notIn: Array.from(owned) } },
    orderBy: { createdAt: "asc" },
    select: { id: true, title: true, summary: true, courseType: true, category: true },
  });
  const tiles = [
    ...myCourses.map((c) => ({ ...c, isEnrolled: true as const })),
    ...others.map((course) => ({
      courseId: course.id,
      course,
      completionPercent: 0,
      isCompleted: false,
      hasCertificate: false,
      lastAccessedAt: null as Date | null,
      isEnrolled: false as const,
    })),
  ];

  return {
    user,
    managedOrg: managed?.organization?.name ?? null,
    // Made for a manager, but not linked to an organization yet.
    unlinkedSupport: user.role === "CORPORATE" && !managed?.organization ? SUPPORT_EMAIL_ADDRESS : null,
    myCourses,
    tiles,
    hasCertificates,
    resumeCourseId: resumeCourse?.courseId ?? null,
    resumeNext,
  };
}

// ── Component ─────────────────────────────────────────────────────────────────

// Drawn like the organization dashboard (OrgDashboard.tsx), with the learner's
// own courses in the place of an organization's licenses and orders.
const card = "rounded-xl border border-gray-200 bg-white shadow-sm";
const link = "inline-flex items-center gap-1 font-semibold text-brand-navy hover:underline";
const gold = "rounded-lg bg-[#e8c558] px-5 py-2.5 hover:bg-[#f0d272]";
const white = "rounded-lg bg-white px-5 py-2.5 hover:bg-gray-100";

type Data = ReturnType<typeof useLoaderData<typeof loader>>;

export default function StudentDashboard() {
  const { user, managedOrg, unlinkedSupport, myCourses, tiles, hasCertificates, resumeCourseId, resumeNext } =
    useLoaderData<typeof loader>();

  const resume = myCourses.find((c) => c.courseId === resumeCourseId) ?? null;
  const name = managedOrg ?? learnerName(user).split(" ")[0];

  return (
    <div className="min-h-screen bg-brand-beige [color-scheme:light]">
      <Toast />

      <div className="flex">
        <StudentSidebar user={user} active="dashboard" />

        <main className="flex-1 min-w-0">
          <StudentMobileTopbar active="dashboard" certificatesEnabled={hasCertificates} />
          <StudentTopbar user={user} organization={managedOrg} certificatesEnabled={hasCertificates} />

          <div className="p-4 sm:p-6 space-y-4 text-brand-navy-deeper tabular-nums">
            <div>
              <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight break-words">
                {name ? `Welcome, ${name}` : "Welcome"}
              </h1>
              <p className="text-sm text-gray-600 mt-1">Continue your courses, or unlock a new one.</p>
            </div>

            <AtAGlance count={myCourses.length} resume={resume} next={resumeNext} />

            {managedOrg && (
              <Link to="/org" className={`${card} flex flex-wrap items-center justify-between gap-3 px-5 py-4 hover:border-brand-navy/30`}>
                <span>You manage the course licenses for <strong>{managedOrg}</strong>.</span>
                <span className="shrink-0 text-sm font-semibold text-brand-navy">Manage licenses &rarr;</span>
              </Link>
            )}

            {unlinkedSupport && (
              <div role="note" className="rounded-xl border border-amber-300 bg-amber-50 px-5 py-4">
                <p className="font-bold">Your account isn't linked to an organization yet</p>
                <p className="mt-1 text-sm">
                  That is why you don't see its licenses and learners here. Write to{" "}
                  <a href={`mailto:${unlinkedSupport}`} className="font-semibold underline break-words">{unlinkedSupport}</a>{" "}
                  and we'll link it.
                </p>
              </div>
            )}

            <section>
              <div className="flex flex-wrap items-center justify-between gap-2">
                {/* Help & Support calls it by this name. */}
                <h2 className="text-xl font-bold">My Courses</h2>
                {/* The left menu has no Resources, so this is the way to a course's files. */}
                {myCourses.length > 0 && (
                  <Link to="/student/resources" className={`${link} text-sm border border-gray-300 bg-white rounded-md px-3 py-1.5`}>
                    <FolderOpen size={14} /> Course resources
                  </Link>
                )}
              </div>
              {tiles.length === 0 ? (
                <p className="mt-3 text-sm">No courses yet.</p>
              ) : (
                <div className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                  {tiles.map((c) => <CourseCard key={c.courseId} c={c} />)}
                </div>
              )}
            </section>
          </div>
        </main>
      </div>
    </div>
  );
}

/** Where the learner stands, with the way on: the next lesson, or a course to begin with. */
function AtAGlance({ count, resume, next }: { count: number; resume: Data["myCourses"][number] | null; next: Data["resumeNext"] }) {
  let text = "Enter the license key from your purchase to unlock your first course.";
  if (resume) {
    const title = resume.course?.title;
    text = resume.completionPercent > 0 ? `You're ${resume.completionPercent}% through ${title}.` : `${title} is ready to start.`;
    if (next) text += ` Next: Module ${next.moduleIndex}, ${next.moduleTitle}.`;
  } else if (count) {
    text = count === 1 ? "You've finished your course." : `You've finished all ${count} of your courses.`;
  }
  return (
    <section className="flex flex-wrap items-center justify-between gap-4 rounded-xl bg-[#0b2c50] px-5 py-4 text-white">
      <div className="min-w-0">
        <h2 className="text-lg font-bold">Your learning at a glance</h2>
        <p className="text-sm text-white/90">{text}</p>
      </div>
      <div className="flex flex-wrap gap-3 text-sm font-bold text-brand-navy-deeper">
        {resume && (
          <Link to={`/student/course/${resume.courseId}${next?.lessonId ? `?lesson=${next.lessonId}` : ""}`} className={gold}>
            {resume.completionPercent > 0 ? "Continue learning" : "Start course"}
          </Link>
        )}
        <Link to="/redeem" className={resume ? white : gold}>Redeem key</Link>
        {!resume && <Link to="/catalog" className={white}>Browse courses</Link>}
      </div>
    </section>
  );
}

function CourseCard({ c }: { c: Data["tiles"][number] }) {
  // The course page's own access check is the gate; a course the learner has
  // no license for has no link to it here, only one to the store.
  const href = `/student/course/${c.courseId}`;
  return (
    <div className={`${card} flex flex-col p-4 text-sm`}>
      <h3 className="font-bold text-base mb-1">
        {c.isEnrolled ? <Link to={href} className="hover:underline">{c.course?.title}</Link> : c.course?.title}
      </h3>
      {c.isEnrolled ? (
        <>
          <p className="mt-auto">{c.isCompleted ? "Completed" : `${c.completionPercent}% complete`}</p>
          <div className="my-2 h-2 overflow-hidden rounded-full bg-gray-100" aria-hidden>
            <div className="h-full bg-ig-green" style={{ width: `${c.completionPercent}%` }} />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <Link to={href} className={link}>
              {c.isCompleted ? "Open course" : c.completionPercent > 0 ? "Continue" : "Start course"} <ChevronRight size={14} />
            </Link>
            {c.hasCertificate && (
              <a href={`/certificate/${c.courseId}`} target="_blank" rel="noopener noreferrer" className={link}>
                <Award size={14} /> Certificate
              </a>
            )}
          </div>
        </>
      ) : (
        <>
          {c.course?.summary && <p className="mb-2 text-gray-600 line-clamp-2">{c.course.summary}</p>}
          <p className="mt-auto mb-2">{c.course?.courseType === "FREE" ? "Free course, not enrolled" : "Not enrolled"}</p>
          <a href={COURSE_INFO_URL} target="_blank" rel="noopener noreferrer" className={link}>
            Learn more <ExternalLink size={14} />
          </a>
        </>
      )}
    </div>
  );
}
