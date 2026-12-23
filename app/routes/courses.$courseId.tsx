import { redirect } from "react-router";
import { useLoaderData, useFetcher, Link } from "react-router";
import type { LoaderFunctionArgs, ActionFunctionArgs } from "react-router";
import { data } from "react-router";
import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../utils/db.server";
import { requireAdmin } from "../utils/auth.server";
import { isIconSet, iconSetImages } from "../utils/module-icons";
import { recomputeCourseProgressForAllUsers } from "../utils/progress.server";
import { normalizeModuleOrder } from "../utils/curriculum.server";
import { normalizeShopifyProductId, shopifyProductIdVariants } from "../utils/shopify-product";
import { MAX_DOCUMENT_BYTES, MAX_IMAGE_BYTES, formatLimit } from "../utils/upload-limits";
import { showToast } from "../components/Toast";
import { useState, useRef, useEffect } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Paperclip,
  BookMarked,
  Link2,
  Loader2,
  Eye,
  EyeOff,
  ChevronDown,
  ChevronRight,
  MonitorPlay,
  Video,
  FileText,
  Download,
  GripVertical,
  BookOpen,
  X,
  Cloud,
  ChevronUp,
  Trash2,
  Edit3,
  Plus,
  HelpCircle,
  Image,
  Play,
  Globe,
} from "lucide-react";

// ── Uploads ───────────────────────────────────────────────────────────────────

type UploadResponse = {
  url: string;
  fileName?: string;
  fileType?: string | null;
  fileSize?: number;
};

/**
 * POSTs a file to /upload. Returns the stored file, or throws with a reason
 * the admin can act on.
 */
async function uploadFile(file: File, kind?: "document"): Promise<UploadResponse> {
  const fd = new FormData();
  fd.append("file", file);
  if (kind) fd.append("kind", kind);

  let res: Response;
  try {
    res = await fetch("/upload", { method: "POST", body: fd });
  } catch {
    throw new Error("Network error. Check your connection and try again.");
  }
  const json = await res.json().catch(() => null);
  if (json?.error) throw new Error(json.error);
  if (!res.ok) throw new Error(`The server answered HTTP ${res.status}.`);
  // An expired session redirects to the sign-in page, which arrives here as a
  // 200 HTML page. Without this check it counted as a successful upload with
  // no URL.
  if (!json?.url) {
    throw new Error("Your session may have expired. Reload the page and sign in again.");
  }
  return json as UploadResponse;
}

function uploadFailedMessage(reason: string) {
  return /^upload failed/i.test(reason) ? reason : `Upload failed: ${reason}`;
}

// ── ImageUpload ───────────────────────────────────────────────────────────────

function ImageUpload({
  name,
  defaultValue = "",
  label = "Upload Image",
}: {
  name: string;
  defaultValue?: string;
  label?: string;
}) {
  const [url, setUrl] = useState(defaultValue);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  async function handleFile(e: React.ChangeEvent<HTMLInputElement>) {
    const input = e.target;
    const file = input.files?.[0];
    if (!file) return;
    // Clear the picker so choosing the same file again after an error still
    // fires onChange.
    input.value = "";
    if (file.size > MAX_IMAGE_BYTES) {
      const reason = `File too large (${formatBytes(file.size)}). Maximum is ${formatLimit(MAX_IMAGE_BYTES)}.`;
      setError(reason);
      showToast(uploadFailedMessage(reason), "error");
      return;
    }
    setUploading(true);
    setError(null);
    try {
      const json = await uploadFile(file);
      setUrl(json.url);
      showToast(`"${file.name}" uploaded successfully.`);
    } catch (err: any) {
      const reason = err?.message || "Upload failed.";
      setError(reason);
      showToast(uploadFailedMessage(reason), "error");
    } finally {
      setUploading(false);
    }
  }

  return (
    <div className="space-y-2">
      <input type="hidden" name={name} value={url} />
      {url ? (
        <div className="relative group">
          <img src={url} alt="uploaded" className="w-full h-32 object-cover rounded-lg border border-gray-200" />
          <button
            type="button"
            onClick={() => setUrl("")}
            aria-label="Remove image"
            className="absolute top-1.5 right-1.5 bg-white rounded-full p-1 shadow opacity-0 group-hover:opacity-100 focus:opacity-100 pointer-coarse:opacity-100 transition-opacity"
          >
            <X size={12} className="text-gray-600" />
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={uploading}
          className="w-full h-32 bg-gray-50 border-2 border-dashed border-gray-200 rounded-lg flex flex-col items-center justify-center hover:bg-gray-100 transition-colors disabled:opacity-60"
        >
          {uploading ? (
            <div className="w-5 h-5 border-2 border-blue-500 border-t-transparent rounded-full animate-spin mb-1" />
          ) : (
            <Image size={22} className="text-gray-300 mb-1" />
          )}
          <p className="text-xs text-gray-500">{uploading ? "Uploading…" : label}</p>
        </button>
      )}
      {!url && (
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={uploading}
          className="w-full flex items-center justify-center gap-1.5 border border-gray-300 rounded-lg px-3 py-2 text-sm text-gray-600 hover:bg-gray-50 disabled:opacity-60"
        >
          <Image size={13} /> Choose file{" "}
          <span className="text-gray-500">(max {formatLimit(MAX_IMAGE_BYTES)})</span>
        </button>
      )}
      <input ref={fileInputRef} type="file" accept="image/jpeg,image/png,image/gif,image/webp,image/avif" className="hidden" onChange={handleFile} />
      {error && <p className="text-xs text-red-600">{error}</p>}
      <p className="text-[11px] text-gray-500">JPEG, PNG, GIF, WebP — max {formatLimit(MAX_IMAGE_BYTES)}</p>
    </div>
  );
}

// ── Loader ────────────────────────────────────────────────────────────────────

export async function loader({ request, params }: LoaderFunctionArgs) {
  await requireAdmin(request);
  const { courseId } = params;

  // Explicit select: an `include` pulls every scalar column, so a column added
  // by a migration that has not been applied yet would 500 the whole builder.
  // Fields added later are read separately below and tolerate being absent.
  const course = await prisma.course.findUnique({
    where: { id: courseId },
    select: {
      id: true,
      title: true,
      summary: true,
      description: true,
      category: true,
      instructor: true,
      courseType: true,
      price: true,
      shopifyProductId: true,
      shopifyBundleProductIds: true,
      status: true,
      contentType: true,
      embedUrl: true,
      videoUrl: true,
      introVideoUrl: true,
      thumbnailUrl: true,
      isPublic: true,
      updatedAt: true,
      modules: {
        orderBy: { order: "asc" },
        include: { lessons: { orderBy: { order: "asc" } } },
      },
    },
  });
  if (!course) throw data({ message: "Course not found." }, { status: 404 });

  // New Course fields — bypass stale client validation
  const [extras] = await prisma.$queryRaw<Array<{
    difficulty: string | null; isQA: boolean;
    whatYouLearn: string | null; targetAudience: string | null;
    materialsIncluded: string | null; requirements: string | null;
  }>>`
    SELECT difficulty, "isQA", "whatYouLearn", "targetAudience",
           "materialsIncluded", requirements
    FROM "Course" WHERE id = ${courseId}
  `;

  // Resources and glossary are read on their own and tolerate being absent so
  // the builder still opens on a server that has not migrated/generated yet.
  const resources = await prisma.courseResource
    .findMany({
      where: { courseId },
      orderBy: [{ order: "asc" }, { createdAt: "asc" }],
      select: {
        id: true, title: true, description: true, kind: true, url: true,
        fileName: true, fileType: true, fileSize: true, lessonId: true,
        isActive: true, order: true,
      },
    })
    .catch(() => [] as any[]);
  const glossary = await prisma.glossaryTerm
    .findMany({ where: { courseId }, orderBy: [{ term: "asc" }] })
    .catch(() => [] as any[]);

  // Added by a later migration: read it on its own so the builder still opens
  // on a server whose migrations have not been applied yet.
  const iconSet = await prisma
    .$queryRaw<Array<{ iconSet: string | null }>>`SELECT "iconSet" FROM "Course" WHERE id = ${courseId}`
    .then((rows) => rows[0]?.iconSet ?? null)
    .catch(() => null);

  // Quizzes with questions + answers via $queryRaw
  const quizRows = await prisma.$queryRaw<Array<any>>`
    SELECT q.* FROM "Quiz" q
    INNER JOIN "Module" m ON q."moduleId" = m.id
    WHERE m."courseId" = ${courseId}
    ORDER BY q."order" ASC
  `;

  const quizzesByModule = new Map<string, any[]>();
  if (quizRows.length > 0) {
    const quizIds = quizRows.map((q: any) => q.id);
    const questionRows = await prisma.$queryRaw<Array<any>>`
      SELECT * FROM "Question"
      WHERE "quizId" IN (${Prisma.join(quizIds)})
      ORDER BY "order" ASC
    `;
    const answerRows = questionRows.length > 0
      ? await prisma.$queryRaw<Array<any>>`
          SELECT * FROM "Answer"
          WHERE "questionId" IN (${Prisma.join(questionRows.map((q: any) => q.id))})
          ORDER BY "order", id
        `
      : [];

    const answersByQuestion = new Map<string, any[]>();
    for (const ans of answerRows as any[]) {
      const arr = answersByQuestion.get(ans.questionId) ?? [];
      arr.push(ans);
      answersByQuestion.set(ans.questionId, arr);
    }
    const questionsByQuiz = new Map<string, any[]>();
    for (const q of questionRows as any[]) {
      const arr = questionsByQuiz.get(q.quizId) ?? [];
      arr.push({ ...q, answers: answersByQuestion.get(q.id) ?? [] });
      questionsByQuiz.set(q.quizId, arr);
    }
    for (const quiz of quizRows as any[]) {
      const arr = quizzesByModule.get(quiz.moduleId) ?? [];
      arr.push({ ...quiz, questions: questionsByQuiz.get(quiz.id) ?? [] });
      quizzesByModule.set(quiz.moduleId, arr);
    }
  }

  return {
    resources,
    glossary,
    course: {
      ...course,
      ...(extras ?? {}),
      iconSet,
      modules: course.modules.map((m) => ({
        ...m,
        quizzes: quizzesByModule.get(m.id) ?? [],
      })),
    },
  };
}

// ── Action ────────────────────────────────────────────────────────────────────

const QUESTION_TYPE_VALUES = [
  "MULTIPLE_CHOICE", "TRUE_FALSE", "FILL_BLANK", "SHORT_ANSWER", "ESSAY",
  "MATCHING", "ORDERING", "IMAGE_ANSWERING", "VIDEO_ANSWERING",
] as const;
const isQuestionType = (v: unknown): v is (typeof QUESTION_TYPE_VALUES)[number] =>
  QUESTION_TYPE_VALUES.includes(v as any);

export async function action({ request, params }: ActionFunctionArgs) {
  await requireAdmin(request);
  const courseId = params.courseId;
  if (!courseId) return data({ error: "Course id missing." }, { status: 400 });
  const formData = await request.formData();

  // Ownership helpers: every question/answer id posted must belong to THIS
  // course, otherwise an admin form could be replayed against another course.
  const questionInCourse = async (id: string) =>
    !!id && (await prisma.question.count({ where: { id, quiz: { module: { courseId } } } })) > 0;
  const answerInCourse = async (id: string) =>
    !!id && (await prisma.answer.count({ where: { id, question: { quiz: { module: { courseId } } } } })) > 0;
  const intent = formData.get("intent") as string;

  // ── Basics ────────────────────────────────────────────────────────────────
  if (intent === "update_basics") {
    const title = (formData.get("title") as string)?.trim();
    const summary = (formData.get("summary") as string)?.trim() || null;
    const description = (formData.get("description") as string)?.trim() || null;
    const category = (formData.get("category") as string)?.trim() || null;
    const instructor = (formData.get("instructor") as string)?.trim() || null;
    const difficulty = (formData.get("difficulty") as string) || null;
    const isQA = formData.get("isQA") === "true";
    const iconSetRaw = String(formData.get("iconSet") || "");
    const iconSet = iconSetRaw === "market" || iconSetRaw === "money" ? iconSetRaw : null;
    const isPublicCourse = formData.get("isPublicCourse") === "true";
    const contentTypeRaw = (formData.get("contentType") as string) || "STORYLINE";
    const courseTypeRaw = (formData.get("courseType") as string) || "FREE";
    if (contentTypeRaw !== "STORYLINE" && contentTypeRaw !== "VIDEO")
      return data({ error: "Invalid content type." }, { status: 400 });
    if (courseTypeRaw !== "FREE" && courseTypeRaw !== "PAID")
      return data({ error: "Invalid course type." }, { status: 400 });
    const contentType = contentTypeRaw;
    const courseType = courseTypeRaw;
    const priceRaw = formData.get("price") as string;
    const price = priceRaw ? parseFloat(priceRaw) : null;
    // Stored as the bare number the orders/paid webhook carries, whichever
    // form was pasted (number, GID or admin URL).
    const shopifyProductId = normalizeShopifyProductId(formData.get("shopifyProductId"));
    // Bundle products that also unlock this course (comma / space separated),
    // each stored as the bare number, without duplicates or this course's own id.
    const bundleIds = Array.from(
      new Set(
        String(formData.get("shopifyBundleProductIds") ?? "")
          .split(/[\s,;]+/)
          .map((v) => normalizeShopifyProductId(v))
          .filter((v): v is string => !!v && v !== shopifyProductId),
      ),
    );
    const embedUrl = (formData.get("embedUrl") as string)?.trim() || null;
    const videoUrl = (formData.get("videoUrl") as string)?.trim() || null;
    const introVideoUrl = (formData.get("introVideoUrl") as string)?.trim() || null;
    const thumbnailUrl = (formData.get("thumbnailUrl") as string)?.trim() || null;
    // Status is optional here: only "DRAFT"/"PUBLISHED" are accepted, anything
    // else leaves the current value untouched (COALESCE below).
    const statusVal = formData.get("status");
    const status =
      statusVal === "DRAFT" || statusVal === "PUBLISHED" ? statusVal : null;

    if (!title) return data({ error: "Title is required." }, { status: 400 });
    const finalPrice = courseType === "PAID" ? price : null;
    // The product id is kept for FREE courses too: every course opens only with
    // a licence key, so a free course can be given out through Shopify as well.
    // One product maps to one course - the webhook refuses an id set on two.
    // Every stored form counts, as the webhook matches them all: a course
    // still holding the GID saved before ids were normalised clashes too.
    if (shopifyProductId) {
      const clash = await prisma.course.findFirst({
        where: { shopifyProductId: { in: shopifyProductIdVariants(shopifyProductId) }, id: { not: courseId } },
        select: { title: true },
      });
      if (clash) {
        return data(
          { error: `Shopify product ID ${shopifyProductId} is already used by "${clash.title}". Each Shopify product can map to one course only.` },
          { status: 400 },
        );
      }
      // A single-course product must not also be listed as a bundle.
      const asBundle = await prisma.course.findFirst({
        where: { shopifyBundleProductIds: { hasSome: shopifyProductIdVariants(shopifyProductId) } },
        select: { title: true },
      });
      if (asBundle) {
        return data(
          { error: `Shopify product ID ${shopifyProductId} is listed as a bundle on "${asBundle.title}". Use it either as one course's product or as a bundle, not both.` },
          { status: 400 },
        );
      }
    }
    // A bundle id must not be any course's single-course product.
    for (const bundleId of bundleIds) {
      const single = await prisma.course.findFirst({
        where: { shopifyProductId: { in: shopifyProductIdVariants(bundleId) } },
        select: { title: true },
      });
      if (single) {
        return data(
          { error: `Bundle product ID ${bundleId} is the single-course product of "${single.title}". A bundle needs its own Shopify product.` },
          { status: 400 },
        );
      }
    }
    await prisma.course.update({ where: { id: courseId }, data: { shopifyBundleProductIds: bundleIds } });
    const isPublic = isPublicCourse;
    await prisma.$executeRaw`
      UPDATE "Course" SET
        title = ${title},
        summary = ${summary},
        description = ${description},
        category = ${category},
        instructor = ${instructor},
        difficulty = ${difficulty},
        "isQA" = ${isQA},
        "iconSet" = ${iconSet},
        "contentType" = ${contentType}::"ContentType",
        "courseType" = ${courseType}::"CourseType",
        price = ${finalPrice},
        "shopifyProductId" = ${shopifyProductId},
        "embedUrl" = ${embedUrl},
        "videoUrl" = ${videoUrl},
        "introVideoUrl" = ${introVideoUrl},
        "thumbnailUrl" = ${thumbnailUrl},
        status = COALESCE(${status}::"CourseStatus", status),
        "isPublic" = ${isPublic},
        "updatedAt" = NOW()
      WHERE id = ${courseId}
    `;
    return data({ success: true });
  }

  // ── Additional ────────────────────────────────────────────────────────────
  if (intent === "update_additional") {
    const whatYouLearn = (formData.get("whatYouLearn") as string)?.trim() || null;
    const targetAudience = (formData.get("targetAudience") as string)?.trim() || null;
    const materialsIncluded = (formData.get("materialsIncluded") as string)?.trim() || null;
    const requirements = (formData.get("requirements") as string)?.trim() || null;
    await prisma.$executeRaw`
      UPDATE "Course" SET
        "whatYouLearn" = ${whatYouLearn},
        "targetAudience" = ${targetAudience},
        "materialsIncluded" = ${materialsIncluded},
        requirements = ${requirements},
        "updatedAt" = NOW()
      WHERE id = ${courseId}
    `;
    return data({ success: true });
  }

  // ── Status ───────────────────────────────────────────────────────────────
  // Explicit target status — never "flip whatever the client says is current",
  // which let a stale form publish a draft (or un-publish a live course).
  if (intent === "set_status") {
    const status = formData.get("status");
    if (status !== "DRAFT" && status !== "PUBLISHED")
      return data({ error: "Invalid status." }, { status: 400 });
    await prisma.course.update({
      where: { id: courseId },
      data: { status },
    });
    return data({ success: true });
  }

  // ── Modules ───────────────────────────────────────────────────────────────
  if (intent === "create_module") {
    const title = (formData.get("title") as string)?.trim();
    if (!title) return data({ error: "Module title is required." }, { status: 400 });
    const count = await prisma.module.count({ where: { courseId } });
    await prisma.module.create({ data: { courseId: courseId!, title, order: count } });
    return data({ success: true });
  }

  if (intent === "update_module") {
    const id = formData.get("id") as string;
    const title = (formData.get("title") as string)?.trim();
    if (!id || !title) return data({ error: "ID and title required." }, { status: 400 });
    await prisma.module.update({ where: { id }, data: { title } });
    return data({ success: true });
  }

  if (intent === "delete_module") {
    const id = formData.get("id") as string;
    const r = await prisma.module.deleteMany({ where: { id, courseId } });
    if (r.count === 0) return data({ error: "Module not found." }, { status: 404 });
    await recomputeCourseProgressForAllUsers(courseId);
    return data({ success: true });
  }

  // ── Lessons ───────────────────────────────────────────────────────────────
  if (intent === "create_lesson" || intent === "update_lesson") {
    const moduleId = formData.get("moduleId") as string;
    const lessonId = formData.get("lessonId") as string;
    const title = (formData.get("title") as string)?.trim();
    const lessonType = (formData.get("lessonType") as string) || "VIDEO";
    const videoUrl = (formData.get("videoUrl") as string)?.trim() || null;
    const iframeEmbed = (formData.get("iframeEmbed") as string)?.trim() || null;
    const embedUrl = (formData.get("embedUrl") as string)?.trim() || null;
    const resourceUrl = (formData.get("resourceUrl") as string)?.trim() || null;
    const content = (formData.get("content") as string)?.trim() || null;
    const thumbnailUrl = (formData.get("thumbnailUrl") as string)?.trim() || null;
    const h = parseInt(formData.get("durationH") as string || "0", 10) || 0;
    const m = parseInt(formData.get("durationM") as string || "0", 10) || 0;
    const s = parseInt(formData.get("durationS") as string || "0", 10) || 0;
    const duration = h * 3600 + m * 60 + s || null;

    if (!title) return data({ error: "Lesson title is required." }, { status: 400 });

    if (intent === "create_lesson") {
      const mod = await prisma.module.findFirst({ where: { id: moduleId, courseId }, select: { id: true } });
      if (!mod) return data({ error: "Module not found." }, { status: 400 });
      const count = await prisma.lesson.count({ where: { moduleId } });
      await prisma.lesson.create({
        data: { moduleId, title, lessonType: lessonType as any, videoUrl, iframeEmbed, embedUrl, resourceUrl, content, thumbnailUrl, duration, order: count },
      });
      await normalizeModuleOrder(moduleId);
      // A new lesson changes every learner's denominator.
      await recomputeCourseProgressForAllUsers(courseId);
    } else {
      const r = await prisma.lesson.updateMany({
        where: { id: lessonId, module: { courseId } },
        data: { title, lessonType: lessonType as any, videoUrl, iframeEmbed, embedUrl, resourceUrl, content, thumbnailUrl, duration },
      });
      if (r.count === 0) return data({ error: "Lesson not found." }, { status: 404 });
    }
    return data({ success: true });
  }

  if (intent === "delete_lesson") {
    const id = formData.get("id") as string;
    const lesson = await prisma.lesson.findFirst({ where: { id, module: { courseId } }, select: { moduleId: true } });
    if (!lesson) return data({ error: "Lesson not found." }, { status: 404 });
    await prisma.lesson.delete({ where: { id } });
    await normalizeModuleOrder(lesson.moduleId);
    await recomputeCourseProgressForAllUsers(courseId);
    return data({ success: true });
  }

  if (intent === "reorder_lessons" || intent === "reorder_modules") {
    let items: Array<{ id: string; order: number }>;
    try {
      items = JSON.parse(String(formData.get("items") ?? ""));
    } catch {
      return data({ error: "Bad reorder payload." }, { status: 400 });
    }
    if (
      !Array.isArray(items) ||
      !items.every((i) => i && typeof i.id === "string" && Number.isInteger(i.order) && i.order >= 0)
    )
      return data({ error: "Bad reorder payload." }, { status: 400 });

    if (intent === "reorder_modules") {
      await prisma.$transaction(
        items.map(({ id, order }) => prisma.module.updateMany({ where: { id, courseId }, data: { order } })),
      );
      return data({ success: true });
    }

    // Only lessons of this course; then re-pack the touched modules so quizzes
    // keep following their lessons.
    await prisma.$transaction(
      items.map(({ id, order }) =>
        prisma.lesson.updateMany({ where: { id, module: { courseId } }, data: { order } }),
      ),
    );
    const touched = await prisma.lesson.findMany({
      where: { id: { in: items.map((i) => i.id) }, module: { courseId } },
      select: { moduleId: true },
      distinct: ["moduleId"],
    });
    for (const { moduleId } of touched) await normalizeModuleOrder(moduleId);
    return data({ success: true });
  }

  // ── Quizzes ───────────────────────────────────────────────────────────────
  if (intent === "create_quiz" || intent === "update_quiz") {
    const isCreate = intent === "create_quiz";
    const moduleId = formData.get("moduleId") as string;
    const quizId = formData.get("quizId") as string;

    // Field readers. On CREATE a missing field gets its default; on UPDATE a
    // missing field yields null so COALESCE keeps the stored value — the
    // Details tab (title/summary) and Settings tab post different subsets and
    // must not wipe each other. Out-of-range values are rejected, and a valid
    // 0 is no longer swallowed by `|| default`.
    const invalid: string[] = [];
    const intField = (name: string, label: string, def: number, min: number, max: number): number | null => {
      if (!formData.has(name)) return isCreate ? def : null;
      const raw = String(formData.get(name) ?? "").trim();
      if (raw === "") return isCreate ? def : null;
      const n = Number(raw);
      if (!Number.isInteger(n) || n < min || n > max) { invalid.push(`${label} must be a whole number from ${min} to ${max}.`); return null; }
      return n;
    };
    const boolField = (name: string): boolean | null =>
      formData.has(name) ? formData.get(name) === "true" : isCreate ? false : null;
    const enumField = (name: string, label: string, allowed: readonly string[], def: string): string | null => {
      if (!formData.has(name)) return isCreate ? def : null;
      const v = String(formData.get(name));
      if (!allowed.includes(v)) { invalid.push(`${label} is invalid.`); return null; }
      return v;
    };

    const title = formData.has("title")
      ? (String(formData.get("title")).trim() || "Quiz")
      : isCreate ? "Quiz" : null;
    const summary = formData.has("summary")
      ? (String(formData.get("summary")).trim() || null)
      : null; // absent on update → keep (COALESCE); absent on create → NULL
    const timeLimit = intField("timeLimit", "Time Limit", 0, 0, 24 * 60);
    const hideQuizTime = boolField("hideQuizTime");
    const feedbackMode = enumField("feedbackMode", "Feedback Mode", ["RETRY", "REVEAL", "DEFAULT"], "RETRY");
    const attemptsAllowed = intField("attemptsAllowed", "Attempts Allowed", 10, 0, 1000); // 0 = unlimited
    const passingGrade = intField("passingGrade", "Passing Grade", 80, 0, 100);
    const maxQuestionsAllowed = intField("maxQuestionsAllowed", "Max Questions to Answer", 10, 0, 1000);
    const autoStart = boolField("autoStart");
    const questionLayout = enumField("questionLayout", "Question Layout", ["SINGLE", "ALL"], "SINGLE");
    const questionOrder = enumField("questionOrder", "Question Order", ["RANDOM", "SEQUENTIAL"], "RANDOM");
    const hideQuestionNumber = boolField("hideQuestionNumber");
    const shortAnswerCharLimit = intField("shortAnswerCharLimit", "Short Answer Char Limit", 200, 1, 10000);
    const essayCharLimit = intField("essayCharLimit", "Essay Char Limit", 500, 1, 50000);

    if (invalid.length)
      return data({ error: invalid.join(" ") }, { status: 400 });

    if (isCreate) {
      if (!moduleId) return data({ error: "Module is required." }, { status: 400 });
      const mod = await prisma.module.findFirst({ where: { id: moduleId, courseId }, select: { id: true } });
      if (!mod) return data({ error: "Module not found." }, { status: 400 });
      // Provisional order: after every lesson AND quiz in the module. normalizeModuleOrder re-packs it.
      const [{ count }] = await prisma.$queryRaw<Array<{ count: bigint }>>`
        SELECT (SELECT COUNT(*) FROM "Lesson" WHERE "moduleId" = ${moduleId})
             + (SELECT COUNT(*) FROM "Quiz"   WHERE "moduleId" = ${moduleId}) AS count
      `;
      const newId = randomUUID();
      await prisma.$executeRaw`
        INSERT INTO "Quiz" (id, "moduleId", title, summary, "order", "timeLimit", "hideQuizTime",
          "feedbackMode", "attemptsAllowed", "passingGrade", "maxQuestionsAllowed", "autoStart",
          "questionLayout", "questionOrder", "hideQuestionNumber", "shortAnswerCharLimit",
          "essayCharLimit", "createdAt", "updatedAt")
        VALUES (${newId}, ${moduleId}, ${title}, ${summary}, ${Number(count)}, ${timeLimit},
          ${hideQuizTime}, ${feedbackMode}::"FeedbackMode", ${attemptsAllowed}, ${passingGrade},
          ${maxQuestionsAllowed}, ${autoStart}, ${questionLayout}, ${questionOrder},
          ${hideQuestionNumber}, ${shortAnswerCharLimit}, ${essayCharLimit}, NOW(), NOW())
      `;
      await normalizeModuleOrder(moduleId);
      await recomputeCourseProgressForAllUsers(courseId);
    } else {
      if (!quizId) return data({ error: "Quiz id is required." }, { status: 400 });
      const summaryProvided = formData.has("summary");
      const n = await prisma.$executeRaw`
        UPDATE "Quiz" SET
          title = COALESCE(${title}::text, title),
          summary = CASE WHEN ${summaryProvided}::boolean THEN ${summary}::text ELSE summary END,
          "timeLimit" = COALESCE(${timeLimit}::int, "timeLimit"),
          "hideQuizTime" = COALESCE(${hideQuizTime}::boolean, "hideQuizTime"),
          "feedbackMode" = COALESCE(${feedbackMode}::"FeedbackMode", "feedbackMode"),
          "attemptsAllowed" = COALESCE(${attemptsAllowed}::int, "attemptsAllowed"),
          "passingGrade" = COALESCE(${passingGrade}::int, "passingGrade"),
          "maxQuestionsAllowed" = COALESCE(${maxQuestionsAllowed}::int, "maxQuestionsAllowed"),
          "autoStart" = COALESCE(${autoStart}::boolean, "autoStart"),
          "questionLayout" = COALESCE(${questionLayout}::text, "questionLayout"),
          "questionOrder" = COALESCE(${questionOrder}::text, "questionOrder"),
          "hideQuestionNumber" = COALESCE(${hideQuestionNumber}::boolean, "hideQuestionNumber"),
          "shortAnswerCharLimit" = COALESCE(${shortAnswerCharLimit}::int, "shortAnswerCharLimit"),
          "essayCharLimit" = COALESCE(${essayCharLimit}::int, "essayCharLimit"),
          "updatedAt" = NOW()
        WHERE id = ${quizId} AND "moduleId" IN (SELECT id FROM "Module" WHERE "courseId" = ${courseId})
      `;
      if (n === 0) return data({ error: "Quiz not found." }, { status: 404 });
    }
    return data({ success: true });
  }

  if (intent === "delete_quiz") {
    const id = formData.get("id") as string;
    const quiz = await prisma.quiz.findFirst({ where: { id, module: { courseId } }, select: { moduleId: true } });
    if (!quiz) return data({ error: "Quiz not found." }, { status: 404 });
    await prisma.$executeRaw`DELETE FROM "Quiz" WHERE id = ${id}`;
    await normalizeModuleOrder(quiz.moduleId);
    await recomputeCourseProgressForAllUsers(courseId);
    return data({ success: true });
  }

  // ── Questions ─────────────────────────────────────────────────────────────
  if (intent === "create_question") {
    const quizId = formData.get("quizId") as string;
    const questionType = (formData.get("questionType") as string) || "MULTIPLE_CHOICE";
    if (!isQuestionType(questionType)) return data({ error: "Invalid question type." }, { status: 400 });
    const title = (formData.get("title") as string)?.trim() || "New Question";
    const quizOk = quizId && (await prisma.quiz.count({ where: { id: quizId, module: { courseId } } })) > 0;
    if (!quizOk) return data({ error: "Quiz not found." }, { status: 404 });
    const [{ count }] = await prisma.$queryRaw<Array<{ count: bigint }>>`
      SELECT COUNT(*) as count FROM "Question" WHERE "quizId" = ${quizId}
    `;
    const newId = randomUUID();
    // Question + its seeded True/False answers are one unit of work.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO "Question" (id, "quizId", "questionType", title, "order", points, "answerRequired", "allowMultiple", "randomizeAnswers", "createdAt")
        VALUES (${newId}, ${quizId}, ${questionType}, ${title}, ${Number(count)}, 1, false, false, false, NOW())
      `;
      if (questionType === "TRUE_FALSE") {
        await tx.$executeRaw`
          INSERT INTO "Answer" (id, "questionId", text, "isCorrect", "isOptional", "order")
          VALUES (${randomUUID()}, ${newId}, 'True', true, false, 0),
                 (${randomUUID()}, ${newId}, 'False', false, false, 1)
        `;
      }
    });
    return data({ success: true });
  }

  if (intent === "update_question") {
    const id = formData.get("id") as string;
    if (!(await questionInCourse(id))) return data({ error: "Question not found." }, { status: 404 });
    // The question's text and its conditions are two forms: what one of them
    // does not send stays as it is stored.
    const text = (name: string) => formData.has(name) ? String(formData.get(name)).trim() : undefined;
    const flag = (name: string) => formData.has(name) ? formData.get(name) === "true" : undefined;
    const points = parseInt(String(formData.get("points") ?? ""), 10);
    const allowMultiple = flag("allowMultiple");
    const { questionType } = await prisma.question.update({
      where: { id },
      data: {
        title: text("title"),
        description: formData.has("description") ? text("description") || null : undefined,
        points: Number.isInteger(points) ? Math.min(1000, Math.max(0, points)) : undefined,
        answerRequired: flag("answerRequired"),
        allowMultiple,
        randomizeAnswers: flag("randomizeAnswers"),
      },
      select: { questionType: true },
    });
    // Switching "Multiple Correct Answer" off must leave a single correct
    // option, otherwise the student side would accept any of the leftovers.
    if (questionType === "MULTIPLE_CHOICE" && allowMultiple === false) {
      await prisma.$executeRaw`
        UPDATE "Answer" SET "isCorrect" = false
        WHERE "questionId" = ${id} AND "isCorrect" = true
          AND id <> (SELECT id FROM "Answer" WHERE "questionId" = ${id} AND "isCorrect" = true ORDER BY "order", id LIMIT 1)
      `;
    }
    return data({ success: true });
  }

  if (intent === "delete_question") {
    const id = formData.get("id") as string;
    if (!(await questionInCourse(id))) return data({ error: "Question not found." }, { status: 404 });
    // QuizAttemptAnswer.questionId is SET NULL by the FK, so past attempts keep their score.
    await prisma.$executeRaw`DELETE FROM "Question" WHERE id = ${id}`;
    return data({ success: true });
  }

  // ── Answers ───────────────────────────────────────────────────────────────
  if (intent === "create_answer") {
    const questionId = formData.get("questionId") as string;
    if (!(await questionInCourse(questionId))) return data({ error: "Question not found." }, { status: 404 });
    const text = (formData.get("text") as string)?.trim() || "Option";
    const matchText = (formData.get("matchText") as string)?.trim() || null;
    const videoUrl = (formData.get("videoUrl") as string)?.trim() || null;
    const imageUrl = (formData.get("imageUrl") as string)?.trim() || null;
    const isOptional = formData.get("isOptional") === "true";
    const newId = randomUUID();
    // Answers are entered in their intended order; ORDERING questions grade against it.
    await prisma.$executeRaw`
      INSERT INTO "Answer" (id, "questionId", text, "isCorrect", "videoUrl", "imageUrl", "isOptional", "matchText", "order")
      VALUES (${newId}, ${questionId}, ${text}, false, ${videoUrl}, ${imageUrl}, ${isOptional}, ${matchText},
        (SELECT COALESCE(MAX("order"), -1) + 1 FROM "Answer" WHERE "questionId" = ${questionId}))
    `;
    return data({ success: true });
  }

  if (intent === "update_answer") {
    const id = formData.get("id") as string;
    if (!(await answerInCourse(id))) return data({ error: "Answer not found." }, { status: 404 });
    const text = (formData.get("text") as string)?.trim() || "";
    const matchText = (formData.get("matchText") as string)?.trim() || null;
    const videoUrl = (formData.get("videoUrl") as string)?.trim() || null;
    const imageUrl = (formData.get("imageUrl") as string)?.trim() || null;
    const isOptional = formData.get("isOptional") === "true";
    await prisma.$executeRaw`
      UPDATE "Answer" SET text = ${text}, "matchText" = ${matchText}, "videoUrl" = ${videoUrl},
        "imageUrl" = ${imageUrl}, "isOptional" = ${isOptional}
      WHERE id = ${id}
    `;
    return data({ success: true });
  }

  // ── True/False: select correct answer ──────────────────────────────────────
  if (intent === "set_tf_correct") {
    const questionId = formData.get("questionId") as string;
    const label = formData.get("label") as string; // "True" or "False"
    const otherLabel = label === "True" ? "False" : "True";

    // Step 1: clear correct flag on all answers for this question
    await prisma.$executeRaw`UPDATE "Answer" SET "isCorrect" = false WHERE "questionId" = ${questionId}`;

    // Step 2: find chosen label by text (server-side, not relying on client ID)
    const chosen = await prisma.$queryRaw<any[]>`
      SELECT id FROM "Answer" WHERE "questionId" = ${questionId} AND text = ${label}
    `;
    if (chosen.length > 0) {
      await prisma.$executeRaw`UPDATE "Answer" SET "isCorrect" = true WHERE id = ${chosen[0].id}`;
    } else {
      const newId = randomUUID();
      await prisma.$executeRaw`
        INSERT INTO "Answer" (id, "questionId", text, "isCorrect", "isOptional")
        VALUES (${newId}, ${questionId}, ${label}, true, false)
      `;
    }

    // Step 3: ensure the other option also exists (so both are always visible)
    const other = await prisma.$queryRaw<any[]>`
      SELECT id FROM "Answer" WHERE "questionId" = ${questionId} AND text = ${otherLabel}
    `;
    if (other.length === 0) {
      const otherId = randomUUID();
      await prisma.$executeRaw`
        INSERT INTO "Answer" (id, "questionId", text, "isCorrect", "isOptional")
        VALUES (${otherId}, ${questionId}, ${otherLabel}, false, false)
      `;
    }

    return data({ success: true });
  }

  if (intent === "toggle_answer_correct") {
    const id = formData.get("id") as string;
    if (!(await answerInCourse(id))) return data({ error: "Answer not found." }, { status: 404 });
    const current = formData.get("current") === "true";

    // Single-choice questions (everything except FILL_BLANK and a
    // MULTIPLE_CHOICE with "Multiple Correct Answer" on) keep exactly one
    // correct answer - marking a second one clears the first.
    if (!current) {
      const qInfo = await prisma.$queryRaw<any[]>`
        SELECT q."questionType", q."allowMultiple", a."questionId"
        FROM "Answer" a
        JOIN "Question" q ON q.id = a."questionId"
        WHERE a.id = ${id}
      `;
      const qType = qInfo[0]?.questionType;
      const questionId = qInfo[0]?.questionId;
      const multi = qType === "FILL_BLANK" || (qType === "MULTIPLE_CHOICE" && !!qInfo[0]?.allowMultiple);
      if (!multi && questionId) {
        await prisma.$executeRaw`
          UPDATE "Answer" SET "isCorrect" = false WHERE "questionId" = ${questionId}
        `;
      }
    }

    await prisma.$executeRaw`
      UPDATE "Answer" SET "isCorrect" = ${!current} WHERE id = ${id}
    `;
    return data({ success: true });
  }

  // Move an answer one step up/down; renumbers the whole question so legacy
  // rows (all order = 0) become a proper 0..n-1 sequence and gradable.
  if (intent === "move_answer") {
    const id = formData.get("id") as string;
    const dir = formData.get("direction") === "up" ? -1 : 1;
    if (!(await answerInCourse(id))) return data({ error: "Answer not found." }, { status: 404 });
    const me = await prisma.answer.findUnique({ where: { id }, select: { questionId: true } });
    if (!me) return data({ error: "Answer not found." }, { status: 404 });
    const list = await prisma.answer.findMany({
      where: { questionId: me.questionId },
      select: { id: true },
      orderBy: [{ order: "asc" }, { id: "asc" }],
    });
    const idx = list.findIndex((a) => a.id === id);
    const to = idx + dir;
    if (idx === -1) return data({ error: "Answer not found." }, { status: 404 });
    if (to >= 0 && to < list.length) [list[idx], list[to]] = [list[to], list[idx]];
    await prisma.$transaction(
      list.map((a, i) => prisma.answer.update({ where: { id: a.id }, data: { order: i } })),
    );
    return data({ success: true });
  }

  // ── Resources ─────────────────────────────────────────────────────────────
  if (intent === "create_resource" || intent === "update_resource") {
    const id = formData.get("id") as string;
    const title = String(formData.get("title") || "").trim();
    const description = String(formData.get("description") || "").trim() || null;
    const kind = String(formData.get("kind") || "FILE") === "LINK" ? "LINK" : "FILE";
    const url = String(formData.get("url") || "").trim();
    const lessonIdRaw = String(formData.get("lessonId") || "").trim();
    const fileName = String(formData.get("fileName") || "").trim() || null;
    const fileType = String(formData.get("fileType") || "").trim() || null;
    const sizeRaw = parseInt(String(formData.get("fileSize") || ""), 10);
    const fileSize = Number.isInteger(sizeRaw) && sizeRaw > 0 ? sizeRaw : null;

    if (!title) return data({ error: "Give the resource a title." }, { status: 400 });
    if (!url) {
      return data(
        { error: kind === "LINK" ? "Paste a link." : "Choose a file to upload." },
        { status: 400 },
      );
    }
    if (kind === "LINK" && !/^https?:\/\//i.test(url)) {
      return data({ error: "Links must start with http:// or https://" }, { status: 400 });
    }

    // A lesson may only be picked from THIS course.
    let lessonId: string | null = null;
    if (lessonIdRaw) {
      const owns = await prisma.lesson.count({ where: { id: lessonIdRaw, module: { courseId } } });
      if (owns === 0) return data({ error: "That lesson is not part of this course." }, { status: 400 });
      lessonId = lessonIdRaw;
    }

    if (intent === "create_resource") {
      const last = await prisma.courseResource.findFirst({
        where: { courseId },
        orderBy: { order: "desc" },
        select: { order: true },
      });
      await prisma.courseResource.create({
        data: {
          courseId, lessonId, title, description, kind, url,
          fileName, fileType, fileSize, order: (last?.order ?? -1) + 1,
        },
      });
    } else {
      // updateMany scopes the write to this course - an id from elsewhere is a no-op.
      const r = await prisma.courseResource.updateMany({
        where: { id, courseId },
        data: { lessonId, title, description, kind, url, fileName, fileType, fileSize },
      });
      if (r.count === 0) return data({ error: "Resource not found." }, { status: 404 });
    }
    return data({ success: true });
  }

  if (intent === "delete_resource") {
    const id = formData.get("id") as string;
    const r = await prisma.courseResource.deleteMany({ where: { id, courseId } });
    if (r.count === 0) return data({ error: "Resource not found." }, { status: 404 });
    return data({ success: true });
  }

  if (intent === "toggle_resource") {
    const id = formData.get("id") as string;
    const row = await prisma.courseResource.findFirst({
      where: { id, courseId },
      select: { isActive: true },
    });
    if (!row) return data({ error: "Resource not found." }, { status: 404 });
    await prisma.courseResource.updateMany({
      where: { id, courseId },
      data: { isActive: !row.isActive },
    });
    return data({ success: true });
  }

  if (intent === "move_resource") {
    const id = formData.get("id") as string;
    const dir = formData.get("direction") === "up" ? -1 : 1;
    const list = await prisma.courseResource.findMany({
      where: { courseId },
      orderBy: [{ order: "asc" }, { createdAt: "asc" }],
      select: { id: true },
    });
    const idx = list.findIndex((r) => r.id === id);
    if (idx === -1) return data({ error: "Resource not found." }, { status: 404 });
    const to = idx + dir;
    if (to >= 0 && to < list.length) [list[idx], list[to]] = [list[to], list[idx]];
    await prisma.$transaction(
      list.map((r, i) => prisma.courseResource.update({ where: { id: r.id }, data: { order: i } })),
    );
    return data({ success: true });
  }

  // ── Glossary ──────────────────────────────────────────────────────────────
  if (intent === "create_term" || intent === "update_term") {
    const id = formData.get("id") as string;
    const term = String(formData.get("term") || "").trim();
    const definition = String(formData.get("definition") || "").trim();
    if (!term || !definition) {
      return data({ error: "A glossary entry needs both a term and a definition." }, { status: 400 });
    }
    const dupe = await prisma.glossaryTerm.findFirst({
      where: { courseId, term: { equals: term, mode: "insensitive" }, ...(intent === "update_term" && { NOT: { id } }) },
      select: { id: true },
    });
    if (dupe) return data({ error: `"${term}" is already in this glossary.` }, { status: 409 });
    if (intent === "create_term") {
      await prisma.glossaryTerm.create({ data: { courseId, term, definition } });
    } else {
      const r = await prisma.glossaryTerm.updateMany({
        where: { id, courseId },
        data: { term, definition },
      });
      if (r.count === 0) return data({ error: "Term not found." }, { status: 404 });
    }
    return data({ success: true });
  }

  if (intent === "delete_term") {
    const id = formData.get("id") as string;
    const r = await prisma.glossaryTerm.deleteMany({ where: { id, courseId } });
    if (r.count === 0) return data({ error: "Term not found." }, { status: 404 });
    return data({ success: true });
  }

  if (intent === "delete_answer") {
    const id = formData.get("id") as string;
    if (!(await answerInCourse(id))) return data({ error: "Answer not found." }, { status: 404 });
    await prisma.$executeRaw`DELETE FROM "Answer" WHERE id = ${id}`;
    return data({ success: true });
  }

  return data({ error: "Unknown action." }, { status: 400 });
}

// ── Lesson type config ────────────────────────────────────────────────────────

const lessonTypeConfig: Record<string, { icon: React.ElementType; label: string; color: string }> = {
  VIDEO:     { icon: Video,       label: "Video",     color: "text-blue-600 bg-blue-50" },
  STORYLINE: { icon: MonitorPlay, label: "Storyline", color: "text-purple-600 bg-purple-50" },
  TEXT:      { icon: FileText,    label: "Text",      color: "text-gray-600 bg-gray-100" },
  DOWNLOAD:  { icon: Download,    label: "Download",  color: "text-amber-600 bg-amber-50" },
};

// ── Helpers ───────────────────────────────────────────────────────────────────

function secondsToHMS(seconds: number | null) {
  if (!seconds) return { h: 0, m: 0, s: 0 };
  return { h: Math.floor(seconds / 3600), m: Math.floor((seconds % 3600) / 60), s: seconds % 60 };
}

// ── Lesson Modal (Tutor LMS 2-column style) ───────────────────────────────────

function LessonModal({
  moduleId,
  moduleName,
  lesson,
  onClose,
  fetcher,
}: {
  moduleId: string;
  moduleName: string;
  lesson?: any;
  onClose: () => void;
  fetcher: any;
}) {
  const [lessonType, setLessonType] = useState(lesson?.lessonType || "VIDEO");
  const dur = secondsToHMS(lesson?.duration);
  // Own fetcher: the shared page fetcher's stale `data` would close this
  // modal (or hide its error) based on some earlier, unrelated submission.
  const lessonFetcher = useFetcher<{ success?: boolean; error?: string }>();
  useEffect(() => {
    if (lessonFetcher.state === "idle" && lessonFetcher.data?.success) onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lessonFetcher.state, lessonFetcher.data]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-4xl max-h-[92vh] flex flex-col border border-gray-100">
        {/* Header */}
        <div className="flex items-center gap-3 px-4 sm:px-6 py-4 border-b border-gray-200 shrink-0">
          <FileText size={16} className="text-gray-500 shrink-0" />
          <span className="font-semibold text-gray-900 text-sm">Lesson</span>
          <span className="text-gray-500 text-sm">|</span>
          <span className="min-w-0 truncate text-gray-500 text-sm">Topic: {moduleName}</span>
          <button onClick={onClose} aria-label="Close" className="ml-auto text-gray-500 hover:text-gray-700 p-1 rounded hover:bg-gray-100">
            <X size={18} />
          </button>
        </div>

        <lessonFetcher.Form
          method="post"
          className="flex flex-1 flex-col overflow-hidden"
        >
          {lessonFetcher.data?.error && (
            <div className="mx-6 mt-4 flex items-center gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-4 py-2.5">
              <AlertCircle size={14} className="shrink-0" /> {lessonFetcher.data.error}
            </div>
          )}
          <input type="hidden" name="intent" value={lesson ? "update_lesson" : "create_lesson"} />
          <input type="hidden" name="moduleId" value={moduleId} />
          {lesson && <input type="hidden" name="lessonId" value={lesson.id} />}
          <input type="hidden" name="lessonType" value={lessonType} />

          {/* Main content row; on a small screen one column that scrolls as a whole */}
          <div className="flex-1 min-h-0 overflow-y-auto lg:flex lg:overflow-hidden">

          {/* Left: content */}
          <div className="p-4 sm:p-6 space-y-5 lg:flex-1 lg:overflow-y-auto lg:border-r border-gray-100">
            <div>
              <label htmlFor="lesson-title" className="block text-sm font-medium text-gray-700 mb-1.5">
                Name <span className="text-red-600">*</span>
              </label>
              <input id="lesson-title"
                type="text"
                name="title"
                defaultValue={lesson?.title || ""}
                required
                autoFocus
                placeholder="Enter Lesson Name"
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
              />
            </div>

            {/* Lesson type selector */}
            <div>
              <p className="block text-xs font-medium text-gray-600 mb-2 uppercase tracking-wide">
                Lesson Type
              </p>
              <div className="flex gap-2 flex-wrap">
                {Object.entries(lessonTypeConfig).map(([type, { icon: Icon, label }]) => (
                  <button
                    key={type}
                    type="button"
                    onClick={() => setLessonType(type)}
                    aria-pressed={lessonType === type}
                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium transition-all ${
                      lessonType === type
                        ? "border-blue-500 bg-blue-50 text-blue-700"
                        : "border-gray-200 text-gray-600 hover:border-gray-300"
                    }`}
                  >
                    <Icon size={13} /> {label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label htmlFor="lesson-content" className="block text-sm font-medium text-gray-700 mb-1.5">Content</label>
              <textarea id="lesson-content"
                name="content"
                defaultValue={lesson?.content || ""}
                rows={8}
                placeholder="Enter lesson content…"
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:border-blue-500 resize-y"
              />
            </div>
          </div>

          {/* Right: media */}
          <div className="p-4 sm:p-6 space-y-5 lg:w-72 lg:shrink-0 lg:overflow-y-auto">

            {/* Featured Image */}
            <div>
              <p className="block text-sm font-medium text-gray-700 mb-1.5 flex items-center gap-1.5">
                <Image size={13} /> Featured Image
              </p>
              <ImageUpload name="thumbnailUrl" defaultValue={lesson?.thumbnailUrl || ""} label="Upload Thumbnail" />
            </div>

            {/* Video */}
            {(lessonType === "VIDEO") && (
              <div className="space-y-3">
                <div>
                  <label htmlFor="lesson-videoUrl" className="block text-sm font-medium text-gray-700 mb-1.5 flex items-center gap-1.5">
                    <Play size={13} /> Video URL
                  </label>
                  <input id="lesson-videoUrl"
                    type="text"
                    name="videoUrl"
                    defaultValue={lesson?.videoUrl || ""}
                    placeholder="YouTube, Vimeo, or .mp4 URL"
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500"
                  />
                  <p className="text-[11px] text-gray-500 mt-1">YouTube, Vimeo, MP4, WebM</p>
                </div>
                <div>
                  <label htmlFor="lesson-iframeEmbed" className="block text-sm font-medium text-gray-700 mb-1.5 flex items-center gap-1.5">
                    <Globe size={13} /> iFrame Embed <span className="text-[10px] font-normal text-blue-600 bg-blue-50 px-1.5 py-0.5 rounded ml-1">overrides Video URL</span>
                  </label>
                  <textarea id="lesson-iframeEmbed"
                    name="iframeEmbed"
                    defaultValue={lesson?.iframeEmbed || ""}
                    rows={3}
                    placeholder={'<iframe src="/wp-content/..." width="100%" height="100%"></iframe>'}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500 font-mono resize-none"
                  />
                  <p className="text-[11px] text-gray-500 mt-1">Paste a full &lt;iframe&gt; tag — takes priority over Video URL above</p>
                </div>
              </div>
            )}

            {/* Storyline */}
            {lessonType === "STORYLINE" && (
              <div>
                <label htmlFor="lesson-embedUrl" className="block text-sm font-medium text-gray-700 mb-1.5 flex items-center gap-1.5">
                  <MonitorPlay size={13} /> Storyline Embed URL
                </label>
                <input id="lesson-embedUrl"
                  type="url"
                  name="embedUrl"
                  defaultValue={lesson?.embedUrl || ""}
                  placeholder="https://…/story_html5.html"
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500"
                />
              </div>
            )}

            {/* Download */}
            {lessonType === "DOWNLOAD" && (
              <div>
                <label htmlFor="lesson-resourceUrl" className="block text-sm font-medium text-gray-700 mb-1.5 flex items-center gap-1.5">
                  <Download size={13} /> Resource URL
                </label>
                <input id="lesson-resourceUrl"
                  type="url"
                  name="resourceUrl"
                  defaultValue={lesson?.resourceUrl || ""}
                  placeholder="https://…/file.pdf"
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500"
                />
              </div>
            )}

            {/* Video Playback Time */}
            <div>
              <p className="block text-sm font-medium text-gray-700 mb-2">
                Video Playback Time
              </p>
              <div className="grid grid-cols-3 gap-2">
                {[
                  { name: "durationH", label: "hour", defaultValue: dur.h },
                  { name: "durationM", label: "min", defaultValue: dur.m },
                  { name: "durationS", label: "sec", defaultValue: dur.s },
                ].map(({ name, label, defaultValue }) => (
                  <div key={name}>
                    <input
                      type="number"
                      name={name}
                      aria-label={`Video playback time, ${label}`}
                      defaultValue={defaultValue}
                      min={0}
                      className="w-full border border-gray-300 rounded-lg px-2 py-2 text-sm text-center focus:outline-none focus:border-blue-500"
                    />
                    <p className="text-[10px] text-gray-500 text-center mt-1">{label}</p>
                  </div>
                ))}
              </div>
            </div>

            {/* Exercise Files */}
            {lessonType !== "DOWNLOAD" && (
              <div>
                <label htmlFor="lesson-resourceUrl" className="block text-sm font-medium text-gray-700 mb-1.5">
                  Exercise Files
                </label>
                <input id="lesson-resourceUrl"
                  type="url"
                  name="resourceUrl"
                  defaultValue={lesson?.resourceUrl || ""}
                  placeholder="https://…/exercise.zip"
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500"
                />
              </div>
            )}
          </div>
          </div>{/* end main content row */}

          {/* Footer — normal flow, always visible at bottom */}
          <div className="flex justify-end gap-3 px-4 sm:px-6 py-3 bg-white border-t border-gray-200 rounded-b-2xl shrink-0">
            <button type="button" onClick={onClose} className="px-4 py-2 text-sm text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50">
              Cancel
            </button>
            <button
              type="submit"
              disabled={lessonFetcher.state !== "idle"}
              className="px-5 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-60"
            >
              {lessonFetcher.state !== "idle" ? "Saving…" : lesson ? "Update Lesson" : "Add Lesson"}
            </button>
          </div>
        </lessonFetcher.Form>
      </div>
    </div>
  );
}

// ── Quiz Modal (Tutor LMS style with 2 tabs) ──────────────────────────────────

const QUESTION_TYPE_DEFS = [
  { value: "TRUE_FALSE",      label: "True/False",         color: "bg-blue-100 text-blue-700",    icon: "⊙" },
  { value: "MULTIPLE_CHOICE", label: "Multiple Choice",    color: "bg-purple-100 text-purple-700", icon: "☑" },
  { value: "ESSAY",           label: "Open Ended/Essay",   color: "bg-red-100 text-red-600",       icon: "✎" },
  { value: "FILL_BLANK",      label: "Fill in the Blanks", color: "bg-orange-100 text-orange-600", icon: "⧗" },
  { value: "SHORT_ANSWER",    label: "Short Answer",       color: "bg-amber-100 text-amber-700",   icon: "#" },
  { value: "MATCHING",        label: "Matching",           color: "bg-stone-100 text-stone-600",   icon: "⊞" },
  { value: "IMAGE_ANSWERING", label: "Image Answering",    color: "bg-green-100 text-green-700",   icon: "⊡" },
  { value: "VIDEO_ANSWERING", label: "Video Answering",    color: "bg-cyan-100 text-cyan-700",     icon: "▶" },
  { value: "ORDERING",        label: "Ordering",           color: "bg-indigo-100 text-indigo-700", icon: "↕" },
];

const TYPES_WITH_ANSWERS = new Set(["MULTIPLE_CHOICE", "TRUE_FALSE", "FILL_BLANK", "MATCHING", "IMAGE_ANSWERING", "VIDEO_ANSWERING", "ORDERING"]);

function TrueFalseAnswerEditor({ answers, questionId }: { answers: any[]; questionId: string }) {
  const [videoEdit, setVideoEdit] = useState<"True" | "False" | null>(null);
  const tfFetcher    = useFetcher();
  const videoFetcher = useFetcher();

  const trueAns  = answers.find((a: any) => a.text === "True")  ?? null;
  const falseAns = answers.find((a: any) => a.text === "False") ?? null;

  // Optimistically reflect a pending selection so the UI feels instant
  const pendingLabel = tfFetcher.state !== "idle"
    ? (tfFetcher.formData?.get("label") as "True" | "False" | null)
    : null;

  const serverCorrect = trueAns?.isCorrect ? "True" : falseAns?.isCorrect ? "False" : null;
  const correctLabel  = pendingLabel ?? serverCorrect;

  function selectCorrect(label: "True" | "False") {
    const fd = new FormData();
    fd.append("intent", "set_tf_correct");
    fd.append("questionId", questionId);
    fd.append("label", label);
    tfFetcher.submit(fd, { method: "post" });
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-sm font-semibold text-gray-700">Correct Answer</p>
        <span className="text-[11px] text-gray-500">Select the correct option</span>
      </div>

      {/* Two big selector buttons */}
      <div className="grid grid-cols-2 gap-3">
        {(["True", "False"] as const).map((label) => {
          const isSelected = correctLabel === label;
          const ans = label === "True" ? trueAns : falseAns;
          return (
            <div key={label} className={`rounded-xl border-2 overflow-hidden transition-all ${isSelected ? "border-green-500 shadow-sm" : "border-gray-200"}`}>
              <button
                type="button"
                onClick={() => selectCorrect(label)}
                className={`w-full flex items-center gap-3 px-4 py-4 transition-colors text-left ${
                  isSelected ? "bg-green-50 hover:bg-green-100" : "bg-white hover:bg-gray-50"
                }`}
              >
                <div className={`w-5 h-5 rounded-full border-2 flex items-center justify-center shrink-0 transition-colors ${
                  isSelected ? "bg-green-500 border-green-500" : "border-gray-300"
                }`}>
                  {isSelected && <div className="w-2 h-2 rounded-full bg-white" />}
                </div>
                <span className={`font-bold text-base ${isSelected ? "text-green-700" : "text-gray-700"}`}>
                  {label}
                </span>
                {isSelected && (
                  <span className="ml-auto text-[10px] font-semibold text-green-600 bg-green-100 px-2 py-0.5 rounded-full">
                    Correct
                  </span>
                )}
              </button>
              {/* Video URL toggle */}
              <div className="border-t border-gray-100">
                <button
                  type="button"
                  onClick={() => setVideoEdit(videoEdit === label ? null : label)}
                  aria-expanded={videoEdit === label}
                  className="w-full flex items-center gap-2 px-4 py-2 text-[11px] text-gray-500 hover:text-gray-700 hover:bg-gray-50 transition-colors"
                >
                  {ans?.videoUrl
                    ? <><span className="text-blue-500">▶</span> Video attached</>
                    : <><span>+</span> Add video</>
                  }
                  {videoEdit === label ? <ChevronUp size={11} className="ml-auto" /> : <ChevronDown size={11} className="ml-auto" />}
                </button>
                {videoEdit === label && ans && (
                  <videoFetcher.Form method="post" onSubmit={() => setVideoEdit(null)} className="px-4 pb-3 space-y-2 bg-gray-50">
                    <input type="hidden" name="intent" value="update_answer" />
                    <input type="hidden" name="id" value={ans.id} />
                    <input type="hidden" name="text" value={ans.text} />
                    <input type="hidden" name="matchText" value="" />
                    <input type="hidden" name="imageUrl" value={ans.imageUrl || ""} />
                    <input
                      name="videoUrl"
                      type="url"
                      aria-label={`Video URL for ${label}`}
                      defaultValue={ans.videoUrl || ""}
                      className="w-full border border-gray-300 rounded-lg px-3 py-1.5 text-xs focus:outline-none focus:border-blue-500"
                      placeholder="YouTube, Vimeo, or .mp4"
                    />
                    <div className="flex justify-end">
                      <button type="submit" className="px-3 py-1 text-xs text-white bg-blue-600 rounded-lg hover:bg-blue-700">
                        {videoFetcher.state !== "idle" ? "Saving…" : "Save"}
                      </button>
                    </div>
                  </videoFetcher.Form>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function AnswerRow({ ans, questionType, questionId }: { ans: any; questionType: string; questionId: string }) {
  const [expanded, setExpanded] = useState(false);
  const toggleFetcher = useFetcher();
  const deleteFetcher = useFetcher();
  const editFetcher   = useFetcher();
  const moveFetcher   = useFetcher();

  // Optimistic correct state
  const pendingCorrect = toggleFetcher.state !== "idle"
    ? toggleFetcher.formData?.get("current") !== "true"
    : null;
  const isCorrect = pendingCorrect !== null ? pendingCorrect : ans.isCorrect;

  if (deleteFetcher.state !== "idle") return null; // optimistically remove on delete

  return (
    <div className="border border-gray-200 rounded-lg overflow-hidden">
      <div className="flex items-center gap-2 px-3 py-2 bg-white">
        {/* Correct toggle */}
        {questionType !== "ORDERING" && (
          <toggleFetcher.Form method="post" className="shrink-0">
            <input type="hidden" name="intent" value="toggle_answer_correct" />
            <input type="hidden" name="id" value={ans.id} />
            <input type="hidden" name="current" value={String(ans.isCorrect)} />
            <button
              type="submit"
              title={isCorrect
                ? (questionType === "FILL_BLANK" ? "Remove accepted answer" : "Mark incorrect")
                : (questionType === "FILL_BLANK" ? "Mark as accepted answer" : "Mark correct")}
              className={`w-4 h-4 rounded border-2 shrink-0 transition-colors ${isCorrect ? "bg-green-500 border-green-500" : "border-gray-300 hover:border-green-400"}`}
            />
          </toggleFetcher.Form>
        )}

        <span className="flex-1 text-sm text-gray-800 truncate">
          {questionType === "MATCHING" ? (ans.text || "—") + " → " + (ans.matchText || "?") : (ans.text || "—")}
        </span>

        {ans.isOptional && <span className="text-[10px] text-gray-500 italic shrink-0">optional</span>}
        {ans.videoUrl  && <span className="text-[10px] text-blue-500 shrink-0">▶ video</span>}
        {ans.imageUrl  && <span className="text-[10px] text-green-500 shrink-0">🖼</span>}

        {questionType === "ORDERING" && (
          <moveFetcher.Form method="post" className="flex items-center shrink-0">
            <input type="hidden" name="intent" value="move_answer" />
            <input type="hidden" name="id" value={ans.id} />
            <button type="submit" name="direction" value="up" title="Move up" className="text-gray-500 hover:text-gray-700 p-0.5"><ChevronUp size={13} /></button>
            <button type="submit" name="direction" value="down" title="Move down" className="text-gray-500 hover:text-gray-700 p-0.5"><ChevronDown size={13} /></button>
          </moveFetcher.Form>
        )}

        <button type="button" onClick={() => setExpanded(v => !v)} aria-label="Edit answer" aria-expanded={expanded} className="text-gray-500 hover:text-gray-700 p-0.5 shrink-0">
          {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
        </button>

        <deleteFetcher.Form method="post" className="shrink-0">
          <input type="hidden" name="intent" value="delete_answer" />
          <input type="hidden" name="id" value={ans.id} />
          <button type="submit" aria-label="Delete answer" className="text-red-600 hover:text-red-700 p-0.5">
            <X size={12} />
          </button>
        </deleteFetcher.Form>
      </div>

      {expanded && (
        <editFetcher.Form method="post" onSubmit={() => setExpanded(false)} className="px-3 pb-3 pt-2 bg-gray-50 border-t border-gray-100 space-y-2">
          <input type="hidden" name="intent" value="update_answer" />
          <input type="hidden" name="id" value={ans.id} />

          {questionType === "MATCHING" ? (
            <div className="grid grid-cols-2 gap-2">
              <label className="block text-[11px] text-gray-500">Left
                <input name="text" defaultValue={ans.text || ""} className="mt-0.5 w-full text-gray-900 border border-gray-300 rounded px-2 py-1 text-xs focus:outline-none focus:border-blue-500" placeholder="Left item" />
              </label>
              <label className="block text-[11px] text-gray-500">Right (match)
                <input name="matchText" defaultValue={ans.matchText || ""} className="mt-0.5 w-full text-gray-900 border border-gray-300 rounded px-2 py-1 text-xs focus:outline-none focus:border-blue-500" placeholder="Right item" />
              </label>
            </div>
          ) : (
            <>
              <label className="block text-[11px] text-gray-500">Content
                <input name="text" defaultValue={ans.text || ""} className="mt-0.5 w-full text-gray-900 border border-gray-300 rounded px-2 py-1 text-xs focus:outline-none focus:border-blue-500" placeholder="Answer text" />
              </label>
              <input type="hidden" name="matchText" value="" />
            </>
          )}

          {questionType === "IMAGE_ANSWERING" && (
            <label className="block text-[11px] text-gray-500">Image URL
              <input name="imageUrl" type="url" defaultValue={ans.imageUrl || ""} className="mt-0.5 w-full text-gray-900 border border-gray-300 rounded px-2 py-1 text-xs focus:outline-none focus:border-blue-500" placeholder="https://…/image.jpg" />
            </label>
          )}
          {questionType !== "IMAGE_ANSWERING" && <input type="hidden" name="imageUrl" value={ans.imageUrl || ""} />}

          <label className="block text-[11px] text-gray-500">
            {questionType === "VIDEO_ANSWERING" ? <>Video URL <span className="text-red-600">*</span></> : "Video URL (optional)"}
            <input name="videoUrl" type="url" defaultValue={ans.videoUrl || ""} className="mt-0.5 w-full border border-gray-300 rounded px-2 py-1 text-xs text-gray-900 focus:outline-none focus:border-blue-500" placeholder="YouTube, Vimeo, or .mp4" />
          </label>

          <div className="flex items-center gap-2">
            <input type="checkbox" name="isOptional" value="true" id={`opt-${ans.id}`} defaultChecked={ans.isOptional} className="rounded border-gray-300" />
            <label htmlFor={`opt-${ans.id}`} className="text-xs text-gray-600 cursor-pointer">Optional answer</label>
          </div>

          <div className="flex justify-end pt-1">
            <button type="submit" className="px-3 py-1 text-xs text-white bg-blue-600 rounded hover:bg-blue-700">
              {editFetcher.state !== "idle" ? "Saving…" : "Save"}
            </button>
          </div>
        </editFetcher.Form>
      )}
    </div>
  );
}

function AddAnswerRow({ questionId, questionType }: { questionId: string; questionType: string }) {
  const addFetcher = useFetcher<{ success?: boolean }>();
  const formRef = useRef<HTMLFormElement>(null);
  // Clear the inputs once the option is saved - otherwise a second click on
  // "Add" re-submits the same text and creates a duplicate.
  useEffect(() => {
    if (addFetcher.state === "idle" && addFetcher.data?.success) formRef.current?.reset();
  }, [addFetcher.state, addFetcher.data]);
  return (
    <addFetcher.Form ref={formRef} method="post" className="space-y-1.5 mt-1">
      <input type="hidden" name="intent" value="create_answer" />
      <input type="hidden" name="questionId" value={questionId} />
      <div className="flex gap-2">
        {questionType === "MATCHING" ? (
          <>
            <input name="text" aria-label="Left item" required placeholder="Left item" className="flex-1 border border-gray-300 rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:border-blue-500" />
            <input name="matchText" aria-label="Right item" placeholder="Right item" className="flex-1 border border-gray-300 rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:border-blue-500" />
          </>
        ) : (
          <input name="text" aria-label={questionType === "VIDEO_ANSWERING" ? "Caption (optional)" : "New answer option"} placeholder={questionType === "VIDEO_ANSWERING" ? "Caption (optional)…" : "Add answer option…"} className="flex-1 border border-gray-300 rounded-lg px-3 py-1.5 text-xs focus:outline-none focus:border-blue-500" />
        )}
        <button type="submit" disabled={addFetcher.state !== "idle"} className="px-3 py-1.5 text-xs text-white bg-gray-700 rounded-lg hover:bg-gray-800 disabled:opacity-60 shrink-0">
          {addFetcher.state !== "idle" ? "Adding…" : "Add"}
        </button>
      </div>
      {questionType === "VIDEO_ANSWERING" && (
        <input name="videoUrl" type="url" aria-label="Video URL" required placeholder="Video URL (YouTube, Vimeo, or .mp4)…" className="w-full border border-gray-300 rounded-lg px-3 py-1.5 text-xs focus:outline-none focus:border-blue-500" />
      )}
    </addFetcher.Form>
  );
}

function QuestionConditionsPanel({ question }: { question: any }) {
  // Its own fetcher: leaving the points field for the Save button beside it sends both at once.
  const fetcher = useFetcher();
  const [answerRequired, setAnswerRequired] = useState<boolean>(question.answerRequired ?? false);
  const [allowMultiple, setAllowMultiple] = useState<boolean>(question.allowMultiple ?? false);
  const [randomizeAnswers, setRandomizeAnswers] = useState<boolean>(question.randomizeAnswers ?? false);
  const [points, setPoints] = useState<string>(String(question.points ?? 1));

  function save(overrides?: Partial<{ answerRequired: boolean; allowMultiple: boolean; randomizeAnswers: boolean; points: string }>) {
    const vals = { answerRequired, allowMultiple, randomizeAnswers, points, ...overrides };
    const fd = new FormData();
    fd.append("intent", "update_question");
    fd.append("id", question.id);
    fd.append("points", String(Math.max(0, parseInt(String(vals.points), 10) || 0)));
    fd.append("answerRequired", String(vals.answerRequired));
    fd.append("allowMultiple", String(vals.allowMultiple));
    fd.append("randomizeAnswers", String(vals.randomizeAnswers));
    fetcher.submit(fd, { method: "post" });
  }

  const toggle = (label: string, checked: boolean, onChange: (v: boolean) => void) => (
    <div className="flex items-center justify-between py-1.5">
      <span className="text-xs text-gray-700">{label}</span>
      <button
        type="button"
        role="switch"
        aria-label={label}
        aria-checked={checked}
        onClick={() => { onChange(!checked); save({ [label === "Answer Required" ? "answerRequired" : label === "Multiple Correct Answer" ? "allowMultiple" : "randomizeAnswers"]: !checked }); }}
        className={`relative w-9 h-5 rounded-full transition-colors shrink-0 ${checked ? "bg-blue-600" : "bg-gray-200"}`}
      >
        <span className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow transition-transform ${checked ? "translate-x-4" : ""}`} />
      </button>
    </div>
  );

  return (
    <div className="space-y-3">
      <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Conditions</p>

      {toggle("Answer Required", answerRequired, setAnswerRequired)}

      {question.questionType === "MULTIPLE_CHOICE" && (
        <>
          {toggle("Multiple Correct Answer", allowMultiple, setAllowMultiple)}
          {toggle("Randomize Choice", randomizeAnswers, setRandomizeAnswers)}
        </>
      )}

      <div className="pt-1">
        <label htmlFor="question-points" className="block text-xs text-gray-700 mb-1.5">Point For This Question</label>
        <input
          id="question-points"
          type="number"
          value={points}
          min={0}
          onChange={(e) => setPoints(e.target.value)}
          onBlur={() => save()}
          className="w-full border border-gray-300 rounded-lg px-3 py-1.5 text-sm text-center focus:outline-none focus:border-blue-500"
        />
      </div>
    </div>
  );
}

function QuizModal({
  moduleId,
  moduleName,
  quiz,
  onClose,
  fetcher,
}: {
  moduleId: string;
  moduleName: string;
  quiz?: any;
  onClose: () => void;
  fetcher: any;
}) {
  const [activeTab, setActiveTab] = useState<"details" | "settings">("details");
  const [selectedQuestion, setSelectedQuestion] = useState<any | null>(null);
  const [showTypePicker, setShowTypePicker] = useState(false);
  const [hideQuizTime, setHideQuizTime] = useState<boolean>(!!quiz?.hideQuizTime);
  // Dedicated fetcher for the quiz Details/Settings forms so a stale success
  // from some other submission can't satisfy the "close after save" guard.
  const quizFetcher = useFetcher<{ success?: boolean; error?: string }>();

  // Close only once the save has succeeded
  useEffect(() => {
    if (quizFetcher.state === "idle" && quizFetcher.data?.success) onClose();
  }, [quizFetcher.state, quizFetcher.data]);

  const quizError = quizFetcher.state === "idle" ? quizFetcher.data?.error : undefined;

  // When selectedQuestion updates from fetcher reload, keep it in sync
  const questions: any[] = quiz?.questions ?? [];
  const syncedQuestion = selectedQuestion
    ? (questions.find((q: any) => q.id === selectedQuestion.id) ?? selectedQuestion)
    : null;

  // On a small screen the chosen question opens below the list.
  const editor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selectedQuestion) editor.current?.scrollIntoView({ block: "nearest" });
  }, [selectedQuestion?.id]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-5xl h-[calc(100dvh-2rem)] flex flex-col border border-gray-100">
        {/* Header; on a phone the two tabs have a row of their own */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 sm:px-6 py-3.5 border-b border-gray-200 shrink-0">
          <div className="flex min-w-0 flex-1 items-center gap-2 sm:flex-initial">
            <HelpCircle size={16} className="text-gray-500 shrink-0" />
            <span className="font-semibold text-gray-900 text-sm">Quiz</span>
            <span className="text-gray-500 text-sm">|</span>
            <span className="min-w-0 truncate text-gray-500 text-sm">Topic: {moduleName}</span>
          </div>
          <div className="order-last flex w-full gap-1 sm:order-none sm:ml-6 sm:w-auto">
            {(["details", "settings"] as const).map((tab) => (
              <button
                key={tab}
                onClick={() => setActiveTab(tab)}
                className={`px-4 py-1.5 rounded-lg text-sm font-medium transition-colors ${
                  activeTab === tab
                    ? "bg-blue-600 text-white"
                    : "text-gray-600 hover:bg-gray-100"
                }`}
              >
                {tab === "details" ? "Question Details" : "Settings"}
              </button>
            ))}
          </div>
          <button onClick={onClose} aria-label="Close" className="ml-auto text-gray-500 hover:text-gray-700 p-1 rounded hover:bg-gray-100">
            <X size={18} />
          </button>
        </div>

        {activeTab === "details" && (
          <div className="flex-1 min-h-0 overflow-y-auto lg:flex lg:overflow-hidden">
            {/* Left: quiz title + question list */}
            <div className="border-b lg:border-b-0 lg:border-r border-gray-100 flex flex-col lg:w-72 lg:shrink-0 lg:min-h-0">
              <quizFetcher.Form method="post" className="p-4 space-y-3 border-b border-gray-100 shrink-0">
                <input type="hidden" name="intent" value={quiz ? "update_quiz" : "create_quiz"} />
                <input type="hidden" name="moduleId" value={moduleId} />
                {quiz && <input type="hidden" name="quizId" value={quiz.id} />}
                {quizError && (
                  <div className="flex items-center gap-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
                    <AlertCircle size={12} className="shrink-0" /> {quizError}
                  </div>
                )}
                <textarea name="title" aria-label="Quiz title" defaultValue={quiz?.title || ""} placeholder="Add quiz title" rows={2}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500 resize-none" />
                <textarea name="summary" aria-label="Quiz summary" defaultValue={quiz?.summary || ""} placeholder="Add a summary" rows={2}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500 resize-none" />
                <div className="flex gap-2">
                  <button type="button" onClick={onClose} className="flex-1 px-3 py-1.5 text-xs text-gray-700 border border-gray-300 rounded-lg hover:bg-gray-50">Cancel</button>
                  <button type="submit" disabled={quizFetcher.state !== "idle"}
                    className="flex-1 px-3 py-1.5 text-xs text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-60">{quizFetcher.state !== "idle" ? "Saving…" : "Ok"}</button>
                </div>
              </quizFetcher.Form>

              {/* Questions header + type picker — outside scroll area so dropdown isn't clipped */}
              <div className="px-3 pt-3 pb-1 shrink-0 relative">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Questions</span>
                  {quiz && (
                    <button
                      type="button"
                      onClick={() => setShowTypePicker(v => !v)}
                      aria-label="Add a question"
                      aria-expanded={showTypePicker}
                      className="w-7 h-7 flex items-center justify-center bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
                    >
                      <Plus size={14} />
                    </button>
                  )}
                </div>
                {showTypePicker && quiz && (
                  <div className="absolute right-3 top-10 z-50 bg-white rounded-xl shadow-2xl border border-gray-100 w-64 overflow-y-auto" style={{ maxHeight: "min(440px, calc(92vh - 240px))" }}>
                    <p className="px-4 py-2 text-xs font-semibold text-gray-500 border-b border-gray-100 sticky top-0 bg-white">Select Question Type</p>
                    {QUESTION_TYPE_DEFS.map(({ value, label, color, icon }) => (
                      <fetcher.Form key={value} method="post" onSubmit={() => setShowTypePicker(false)}>
                        <input type="hidden" name="intent" value="create_question" />
                        <input type="hidden" name="quizId" value={quiz.id} />
                        <input type="hidden" name="questionType" value={value} />
                        <input type="hidden" name="title" value="New Question" />
                        <button
                          type="submit"
                          className="w-full flex items-center gap-3 px-4 py-2.5 hover:bg-gray-50 transition-colors text-left"
                        >
                          <span className={`w-8 h-8 flex items-center justify-center rounded-lg text-sm font-bold ${color}`}>{icon}</span>
                          <span className="text-sm text-gray-800">{label}</span>
                        </button>
                      </fetcher.Form>
                    ))}
                  </div>
                )}
              </div>

              {/* Question list — scrollable */}
              <div className="max-h-52 overflow-y-auto px-3 pb-3 space-y-1.5 lg:max-h-none lg:flex-1">
                {questions.length === 0 && (
                  <p className="text-xs text-gray-500 italic py-3 text-center">No questions added yet.</p>
                )}

                {questions.map((q: any, idx: number) => {
                  const typeDef = QUESTION_TYPE_DEFS.find(t => t.value === q.questionType);
                  return (
                    <button
                      key={q.id}
                      type="button"
                      onClick={() => { setSelectedQuestion(q); setShowTypePicker(false); }}
                      className={`w-full text-left px-3 py-2.5 rounded-lg text-xs transition-colors flex items-start gap-2 ${
                        syncedQuestion?.id === q.id
                          ? "bg-blue-50 border border-blue-200 text-blue-700"
                          : "hover:bg-gray-50 border border-transparent text-gray-700"
                      }`}
                    >
                      {typeDef && (
                        <span className={`w-5 h-5 flex items-center justify-center rounded text-[10px] font-bold shrink-0 mt-0.5 ${typeDef.color}`}>{typeDef.icon}</span>
                      )}
                      <div>
                        <span className="font-medium">{idx + 1}. {q.title || "Untitled"}</span>
                        <span className="block text-[10px] text-gray-500 mt-0.5">{typeDef?.label ?? q.questionType.replace(/_/g, " ")}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Center + Right: question editor */}
            <div ref={editor} className="lg:flex lg:flex-1 lg:overflow-hidden lg:min-h-0" onClick={() => setShowTypePicker(false)}>
              {syncedQuestion ? (
                <>
                  {/* Center: question editor */}
                  <div className="p-4 sm:p-6 space-y-5 lg:flex-1 lg:overflow-y-auto lg:min-h-0">
                    {/* Question number + title + description form */}
                    <fetcher.Form key={syncedQuestion.id} method="post" className="space-y-3">
                      <input type="hidden" name="intent" value="update_question" />
                      <input type="hidden" name="id" value={syncedQuestion.id} />

                      <div>
                        <p className="text-xs text-gray-500 mb-1 font-medium uppercase tracking-wide">
                          {(questions.indexOf(syncedQuestion) + 1) || ""}. Question
                        </p>
                        <input
                          type="text"
                          name="title"
                          aria-label="Question"
                          defaultValue={syncedQuestion.title}
                          className="w-full text-lg font-semibold text-gray-900 border-0 border-b-2 border-gray-200 px-0 py-1 focus:outline-none focus:border-blue-500 bg-transparent"
                          placeholder="Enter your question…"
                        />
                      </div>
                      <textarea
                        name="description"
                        aria-label="Question description (optional)"
                        defaultValue={syncedQuestion.description || ""}
                        rows={2}
                        placeholder="Description (optional)"
                        className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm text-gray-600 focus:outline-none focus:border-blue-400 resize-none bg-gray-50"
                      />
                      <div className="flex justify-end">
                        <button type="submit" disabled={fetcher.state === "submitting"}
                          className="px-3 py-1.5 text-xs text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-60">
                          {fetcher.state === "submitting" ? "Saving…" : "Save"}
                        </button>
                      </div>
                    </fetcher.Form>

                    {/* Answers section */}
                    {syncedQuestion.questionType === "TRUE_FALSE" ? (
                      <TrueFalseAnswerEditor answers={syncedQuestion.answers || []} questionId={syncedQuestion.id} />
                    ) : TYPES_WITH_ANSWERS.has(syncedQuestion.questionType) && (
                      <div className="space-y-3">
                        <div className="flex items-center justify-between">
                          <p className="text-sm font-semibold text-gray-700">
                            {syncedQuestion.questionType === "MATCHING" ? "Match Pairs" :
                             syncedQuestion.questionType === "ORDERING" ? "Items (correct order)" :
                             syncedQuestion.questionType === "IMAGE_ANSWERING" ? "Answer Images" :
                             syncedQuestion.questionType === "VIDEO_ANSWERING" ? "Answer Videos" : "Answers"}
                          </p>
                          <span className="text-[11px] text-gray-500">
                            {syncedQuestion.questionType === "FILL_BLANK" ? "✓ = accepted" :
                             syncedQuestion.questionType !== "ORDERING" ? "✓ = correct" : ""}
                          </span>
                        </div>
                        <div className="space-y-2">
                          {syncedQuestion.questionType === "ORDERING" && (
                            (() => {
                              const orders = (syncedQuestion.answers || []).map((a: any) => Number(a.order));
                              const gradable = orders.length > 1 && new Set(orders).size === orders.length;
                              return gradable ? (
                                <p className="text-[11px] text-gray-500">Answers are shown in the correct order. Use the arrows to change it.</p>
                              ) : (
                                <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1">
                                  Correct order not set yet - use the arrows to arrange the answers. Until then this question goes to manual review.
                                </p>
                              );
                            })()
                          )}
                          {(syncedQuestion.answers || []).map((ans: any) => (
                            <AnswerRow key={ans.id} ans={ans} questionType={syncedQuestion.questionType} questionId={syncedQuestion.id} />
                          ))}
                          <AddAnswerRow questionId={syncedQuestion.id} questionType={syncedQuestion.questionType} />
                        </div>
                      </div>
                    )}

                    {/* Info for text-based types */}
                    {(syncedQuestion.questionType === "SHORT_ANSWER" || syncedQuestion.questionType === "ESSAY") && (
                      <p className="text-xs text-gray-500 bg-gray-50 rounded-lg px-4 py-3 border border-gray-100">
                        {syncedQuestion.questionType === "SHORT_ANSWER"
                          ? "Students type a short text response. No answer options needed."
                          : "Students write an essay response. No answer options needed."}
                      </p>
                    )}

                    {/* Delete */}
                    <fetcher.Form method="post" className="pt-2" onSubmit={() => setSelectedQuestion(null)}>
                      <input type="hidden" name="intent" value="delete_question" />
                      <input type="hidden" name="id" value={syncedQuestion.id} />
                      <button type="submit"
                        className="flex items-center gap-1.5 text-xs text-red-600 hover:text-red-700">
                        <Trash2 size={12} /> Delete Question
                      </button>
                    </fetcher.Form>
                  </div>

                  {/* Right: conditions panel */}
                  <div className="border-t lg:border-t-0 lg:border-l border-gray-100 p-4 space-y-5 lg:w-52 lg:shrink-0 lg:overflow-y-auto">
                    {/* Question Type badge */}
                    <div>
                      <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">Question Type</p>
                      {(() => {
                        const typeDef = QUESTION_TYPE_DEFS.find(t => t.value === syncedQuestion.questionType);
                        return typeDef ? (
                          <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold ${typeDef.color}`}>
                            <span>{typeDef.icon}</span> {typeDef.label}
                          </span>
                        ) : null;
                      })()}
                    </div>

                    {/* Conditions */}
                    <QuestionConditionsPanel key={syncedQuestion.id} question={syncedQuestion} />
                  </div>
                </>
              ) : (
                <div className="flex-1 flex flex-col items-center justify-center text-center text-gray-500 p-6">
                  <div className="w-24 h-24 rounded-full bg-gray-100 flex items-center justify-center mb-4">
                    <HelpCircle size={36} className="text-gray-300" />
                  </div>
                  <p className="font-medium text-gray-500">Create/Select a question to view details</p>
                  <p className="text-xs mt-1">Click + to choose a question type</p>
                </div>
              )}
            </div>
          </div>
        )}

        {activeTab === "settings" && (
          <div className="flex-1 overflow-y-auto min-h-0">
            <quizFetcher.Form method="post" className="p-4 sm:p-6 space-y-6">
              {quizError && (
                <div className="flex items-center gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-4 py-2.5">
                  <AlertCircle size={14} className="shrink-0" /> {quizError}
                </div>
              )}
              <input type="hidden" name="intent" value={quiz ? "update_quiz" : "create_quiz"} />
              <input type="hidden" name="moduleId" value={moduleId} />
              {quiz && <input type="hidden" name="quizId" value={quiz.id} />}

              {/* Basic Settings */}
              <div className="bg-gray-50 rounded-xl border border-gray-200 overflow-hidden">
                <button
                  type="button"
                  className="w-full flex items-center justify-between px-5 py-4 font-semibold text-sm text-gray-900"
                >
                  Basic Settings <ChevronDown size={16} className="text-gray-500" />
                </button>
                <div className="px-5 pb-5 space-y-4 border-t border-gray-200">
                  <div className="grid gap-4 mt-4 sm:grid-cols-2">
                    <div>
                      <label htmlFor="quiz-timeLimit" className="block text-sm font-medium text-gray-700 mb-1.5">Time Limit</label>
                      <div className="flex gap-2">
                        <input id="quiz-timeLimit" type="number" name="timeLimit" defaultValue={quiz?.timeLimit ?? 0} min={0} className="min-w-0 flex-1 border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500" />
                        <span className="flex items-center text-sm text-gray-500 px-2">Minutes</span>
                      </div>
                    </div>
                    <div className="flex items-center justify-between sm:pt-6">
                      <p className="text-sm font-medium text-gray-700">Hide Quiz Time</p>
                      <input type="hidden" name="hideQuizTime" value={hideQuizTime ? "true" : "false"} />
                      <button
                        type="button"
                        role="switch"
                        aria-label="Hide quiz time"
                        aria-checked={hideQuizTime}
                        onClick={() => setHideQuizTime((v) => !v)}
                        className={`relative w-10 h-5 rounded-full transition-colors ${hideQuizTime ? "bg-blue-600" : "bg-gray-200"}`}
                      >
                        <span className={`absolute top-0.5 left-0 w-4 h-4 bg-white rounded-full shadow transition-transform ${hideQuizTime ? "translate-x-5" : "translate-x-0.5"}`} />
                      </button>
                    </div>
                  </div>

                  <div>
                    <label htmlFor="quiz-feedbackMode" className="block text-sm font-medium text-gray-700 mb-1.5">Feedback Mode</label>
                    <select id="quiz-feedbackMode" name="feedbackMode" defaultValue={quiz?.feedbackMode || "RETRY"} className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500">
                      <option value="RETRY">Retry — Allows students to retake the quiz after their first attempt.</option>
                      <option value="REVEAL">Reveal — Shows correct answers after submission.</option>
                      <option value="DEFAULT">Default — Standard feedback mode.</option>
                    </select>
                  </div>

                  <div className="grid gap-4 sm:grid-cols-3">
                    <div>
                      <label htmlFor="quiz-attemptsAllowed" className="block text-sm font-medium text-gray-700 mb-1.5">Attempts Allowed</label>
                      <input id="quiz-attemptsAllowed" type="number" name="attemptsAllowed" defaultValue={quiz?.attemptsAllowed ?? 10} min={1} className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500" />
                    </div>
                    <div>
                      <label htmlFor="quiz-passingGrade" className="block text-sm font-medium text-gray-700 mb-1.5">Passing Grade (%)</label>
                      <input id="quiz-passingGrade" type="number" name="passingGrade" defaultValue={quiz?.passingGrade ?? 80} min={0} max={100} className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500" />
                    </div>
                    <div>
                      <label htmlFor="quiz-maxQuestionsAllowed" className="block text-sm font-medium text-gray-700 mb-1.5">Max Questions to Answer</label>
                      <input id="quiz-maxQuestionsAllowed" type="number" name="maxQuestionsAllowed" defaultValue={quiz?.maxQuestionsAllowed ?? 10} min={1} className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500" />
                    </div>
                  </div>
                </div>
              </div>

              {/* Advanced Settings */}
              <div className="bg-gray-50 rounded-xl border border-gray-200 overflow-hidden">
                <button type="button" className="w-full flex items-center justify-between px-5 py-4 font-semibold text-sm text-gray-900">
                  Advanced Settings <ChevronDown size={16} className="text-gray-500" />
                </button>
                <div className="px-5 pb-5 space-y-4 border-t border-gray-200 mt-0">
                  <div className="grid gap-4 mt-4 sm:grid-cols-2">
                    <div>
                      <label htmlFor="quiz-questionLayout" className="block text-sm font-medium text-gray-700 mb-1.5">Question Layout</label>
                      <select id="quiz-questionLayout" name="questionLayout" defaultValue={quiz?.questionLayout || "SINGLE"} className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500">
                        <option value="SINGLE">Single question</option>
                        <option value="ALL">All at once</option>
                      </select>
                    </div>
                    <div>
                      <label htmlFor="quiz-questionOrder" className="block text-sm font-medium text-gray-700 mb-1.5">Question Order</label>
                      <select id="quiz-questionOrder" name="questionOrder" defaultValue={quiz?.questionOrder || "RANDOM"} className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500">
                        <option value="RANDOM">Random</option>
                        <option value="SEQUENTIAL">Sequential</option>
                      </select>
                    </div>
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div>
                      <label htmlFor="quiz-shortAnswerCharLimit" className="block text-sm font-medium text-gray-700 mb-1.5">Short Answer Char Limit</label>
                      <input id="quiz-shortAnswerCharLimit" type="number" name="shortAnswerCharLimit" defaultValue={quiz?.shortAnswerCharLimit ?? 200} min={1} className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500" />
                    </div>
                    <div>
                      <label htmlFor="quiz-essayCharLimit" className="block text-sm font-medium text-gray-700 mb-1.5">Essay Char Limit</label>
                      <input id="quiz-essayCharLimit" type="number" name="essayCharLimit" defaultValue={quiz?.essayCharLimit ?? 500} min={1} className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500" />
                    </div>
                  </div>
                </div>
              </div>

              <div className="flex justify-end">
                <button type="submit" disabled={quizFetcher.state !== "idle"} className="px-6 py-2.5 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-60">
                  {quizFetcher.state !== "idle" ? "Saving…" : "Save Settings"}
                </button>
              </div>
            </quizFetcher.Form>
          </div>
        )}
      </div>
    </div>
  );
}

/** Says that a step was saved: its button can be far below what was changed. */
function useSavedToast({ state, data }: { state: string; data?: { success?: boolean } }) {
  useEffect(() => {
    if (state === "idle" && data?.success) showToast("Saved.");
  }, [state, data]);
}

// ── Step 1: Basics ────────────────────────────────────────────────────────────

function BasicsStep({ course }: { course: any }) {
  // Own fetcher: the page fetcher is shared with the top bar and the other
  // steps, so its data could show (or hide) an error that is not this form's.
  const fetcher = useFetcher<{ success?: boolean; error?: string }>();
  const basicsError = fetcher.state === "idle" ? fetcher.data?.error : undefined;
  const [courseType, setCourseType] = useState<string>(course.courseType || "FREE");
  const [contentType, setContentType] = useState<string>(course.contentType || "STORYLINE");
  const [isQA, setIsQA] = useState<boolean>(course.isQA ?? false);
  const [iconSet, setIconSet] = useState<string>(course.iconSet ?? "");
  const [isPublicCourse, setIsPublicCourse] = useState<boolean>(course.isPublic ?? false);

  useSavedToast(fetcher);

  return (
    <fetcher.Form method="post" className="flex flex-col gap-6 lg:flex-row lg:items-start">
      <input type="hidden" name="intent" value="update_basics" />
      <input type="hidden" name="courseType" value={courseType} />
      <input type="hidden" name="contentType" value={contentType} />
      <input type="hidden" name="isQA" value={String(isQA)} />
      <input type="hidden" name="isPublicCourse" value={String(isPublicCourse)} />

      {/* Left main column */}
      <div className="flex-1 space-y-5 min-w-0">
        {/* Title */}
        <div className="bg-white rounded-xl border border-gray-200 p-5">
          <label htmlFor="course-title" className="block text-sm font-medium text-gray-700 mb-1.5">
            Title <span className="text-red-600">*</span>
          </label>
          <input id="course-title"
            type="text"
            name="title"
            defaultValue={course.title}
            required
            className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
            placeholder="Enter course title"
          />
        </div>

        {/* Summary */}
        <div className="bg-white rounded-xl border border-gray-200 p-5">
          <label htmlFor="course-summary" className="block text-sm font-medium text-gray-700 mb-1.5">Summary</label>
          <input id="course-summary"
            type="text"
            name="summary"
            defaultValue={course.summary || ""}
            placeholder="Short one-line overview shown on course cards"
            className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:border-blue-500"
          />
        </div>

        {/* Description */}
        <div className="bg-white rounded-xl border border-gray-200 p-5">
          <label htmlFor="course-description" className="block text-sm font-medium text-gray-700 mb-1.5">Description</label>
          <textarea id="course-description"
            name="description"
            defaultValue={course.description || ""}
            rows={6}
            placeholder="Detailed description of this course…"
            className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:border-blue-500 resize-y"
          />
        </div>

        {/* Options */}
        <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
          <div className="px-5 py-3 border-b border-gray-200 font-semibold text-sm text-gray-900">Options</div>
          <div className="p-5 space-y-4">
            {/* General tab content */}
            <div>
              <label htmlFor="course-difficulty" className="block text-sm font-medium text-gray-700 mb-1.5">Difficulty Level</label>
              <select id="course-difficulty"
                name="difficulty"
                defaultValue={course.difficulty || "Intermediate"}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500"
              >
                <option value="Beginner">Beginner</option>
                <option value="Intermediate">Intermediate</option>
                <option value="Advanced">Advanced</option>
              </select>
            </div>

            <div className="flex items-center justify-between py-2 border-t border-gray-100">
              <div>
                <p className="text-sm font-medium text-gray-700">Public Course</p>
                <p className="text-xs text-gray-500">Visible in the public catalog</p>
              </div>
              <button
                type="button"
                role="switch"
                aria-label="Public course"
                aria-checked={isPublicCourse}
                onClick={() => setIsPublicCourse((v) => !v)}
                style={{ backgroundColor: isPublicCourse ? "#2563eb" : "#e5e7eb" }}
                className="w-11 h-6 rounded-full relative transition-colors duration-200"
              >
                <span
                  style={{ transform: isPublicCourse ? "translateX(20px)" : "translateX(2px)" }}
                  className="absolute top-0.5 left-0 w-5 h-5 bg-white rounded-full shadow transition-transform duration-200"
                />
              </button>
            </div>

            <div className="flex items-center justify-between py-2 border-t border-gray-100">
              <div>
                <p className="text-sm font-medium text-gray-700">Q&A</p>
                <p className="text-xs text-gray-500">Enable Q&A for this course</p>
              </div>
              <button
                type="button"
                role="switch"
                aria-label="Q&A"
                aria-checked={isQA}
                onClick={() => setIsQA((v) => !v)}
                style={{ backgroundColor: isQA ? "#2563eb" : "#e5e7eb" }}
                className="w-11 h-6 rounded-full relative transition-colors duration-200"
              >
                <span
                  style={{ transform: isQA ? "translateX(20px)" : "translateX(2px)" }}
                  className="absolute top-0.5 left-0 w-5 h-5 bg-white rounded-full shadow transition-transform duration-200"
                />
              </button>
            </div>

            {/* Content type */}
            <div className="border-t border-gray-100 pt-4">
              <p className="block text-sm font-medium text-gray-700 mb-2">Default Content Type</p>
              <div className="grid grid-cols-2 gap-3">
                {[
                  { type: "STORYLINE", icon: MonitorPlay, label: "Articulate Storyline", sub: "Embedded iframe" },
                  { type: "VIDEO", icon: Video, label: "External Video", sub: "YouTube / Vimeo / MP4" },
                ].map(({ type, icon: Icon, label, sub }) => (
                  <button
                    key={type}
                    type="button"
                    onClick={() => setContentType(type)}
                    aria-pressed={contentType === type}
                    className={`flex items-center gap-3 border-2 rounded-xl px-4 py-3 transition-all text-left ${
                      contentType === type
                        ? type === "STORYLINE" ? "border-purple-500 bg-purple-50 text-purple-700" : "border-blue-500 bg-blue-50 text-blue-700"
                        : "border-gray-200 bg-white text-gray-600 hover:border-gray-300"
                    }`}
                  >
                    <Icon size={18} />
                    <div>
                      <p className="text-sm font-semibold">{label}</p>
                      <p className="text-xs">{sub}</p>
                    </div>
                  </button>
                ))}
              </div>
            </div>

            {/* Flat course URL */}
            <div className="border-t border-gray-100 pt-4">
              <label htmlFor="course-url" className="block text-sm font-medium text-gray-700 mb-1.5">
                {contentType === "STORYLINE" ? "Storyline Embed URL" : "Video URL"}
                <span className="text-gray-500 font-normal text-xs ml-1">(flat — no curriculum)</span>
              </label>
              {contentType === "STORYLINE" ? (
                <input id="course-url" type="url" name="embedUrl" defaultValue={course.embedUrl || ""} placeholder="https://…/story_html5.html" className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500" />
              ) : (
                <input id="course-url" type="url" name="videoUrl" defaultValue={course.videoUrl || ""} placeholder="YouTube, Vimeo, or .mp4 URL" className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500" />
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Right sidebar */}
      <div className="space-y-4 lg:w-72 lg:shrink-0">
        {/* Visibility */}
        <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
          <label htmlFor="course-status" className="block text-sm font-semibold text-gray-900">Visibility</label>
          <select id="course-status" key={course.status} name="status" defaultValue={course.status} className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500">
            <option value="PUBLISHED">Public</option>
            <option value="DRAFT">Draft</option>
          </select>
          <p className="text-[11px] text-gray-500">Last updated on {new Date(course.updatedAt).toLocaleDateString("en-US", { day: "numeric", month: "long", year: "numeric" })}</p>
        </div>

        {/* Module icons */}
        <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
          <p className="block text-sm font-semibold text-gray-900">Module Icons</p>
          <p className="text-[11px] text-gray-500 -mt-1">
            Shown beside each module in the course player. Icons are applied in module order.
          </p>
          <input type="hidden" name="iconSet" value={iconSet} />
          <div className="space-y-1.5">
            {([
              { value: "", label: "Default (generic icons)" },
              { value: "market", label: "Markets set" },
              { value: "money", label: "Money set" },
            ] as const).map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => setIconSet(opt.value)}
                aria-pressed={iconSet === opt.value}
                className={`w-full flex items-center gap-2 px-3 py-2 rounded-lg border text-left text-sm transition-colors ${
                  iconSet === opt.value
                    ? "border-blue-500 bg-blue-50 text-blue-900 font-medium"
                    : "border-gray-200 hover:border-gray-300 text-gray-700"
                }`}
              >
                <span
                  className={`w-3.5 h-3.5 rounded-full border-2 shrink-0 ${
                    iconSet === opt.value ? "border-blue-600 bg-blue-600" : "border-gray-300"
                  }`}
                />
                {opt.label}
              </button>
            ))}
          </div>
          {isIconSet(iconSet) && (
            <div className="flex flex-wrap gap-1.5 pt-1 p-2 rounded-lg" style={{ background: "#001A38" }}>
              {iconSetImages(iconSet).map((src, i) => (
                <img key={src} src={src} alt={`Module ${i + 1}`} title={`Module ${i + 1}`} className="w-6 h-6 object-contain" />
              ))}
            </div>
          )}
        </div>

        {/* Featured Image */}
        <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
          <p className="block text-sm font-semibold text-gray-900">Featured Image</p>
          <ImageUpload name="thumbnailUrl" defaultValue={course.thumbnailUrl || ""} label="Upload Thumbnail" />
        </div>

        {/* Intro Video */}
        <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
          <label htmlFor="course-introVideoUrl" className="block text-sm font-semibold text-gray-900">Intro Video</label>
          <input id="course-introVideoUrl" type="url" name="introVideoUrl" defaultValue={course.introVideoUrl || ""} placeholder="YouTube or Vimeo URL" className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500" />
          <p className="text-[11px] text-gray-500">MP4, and WebM formats, up to 300 MB</p>
        </div>

        {/* Pricing Model */}
        <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
          <p className="block text-sm font-semibold text-gray-900">Pricing Model</p>
          <div className="flex gap-3">
            {["FREE", "PAID"].map((type) => (
              <label key={type} className="flex items-center gap-2 cursor-pointer">
                <input
                  type="radio"
                  name="_courseType"
                  checked={courseType === type}
                  onChange={() => setCourseType(type)}
                  className="accent-blue-600"
                />
                <span className="text-sm text-gray-700">{type === "FREE" ? "Free" : "Paid"}</span>
              </label>
            ))}
          </div>
          <div className="space-y-2 pt-1">
            {courseType === "PAID" && (
              <div className="relative">
                <span className="absolute inset-y-0 left-3 flex items-center text-gray-500 text-sm">$</span>
                <input type="number" name="price" aria-label="Price in US dollars" defaultValue={course.price || ""} min="0" step="0.01" placeholder="0.00" className="w-full border border-gray-300 rounded-lg pl-7 pr-3 py-2 text-sm focus:outline-none focus:border-blue-500" />
              </div>
            )}
            {/* Shown for Free too: a free course also needs a key, so it can be given out through Shopify.
                Keyed on the stored id so that after a save it shows the number that was kept. */}
            <input key={course.shopifyProductId || ""} type="text" name="shopifyProductId" aria-label="Shopify product ID" defaultValue={course.shopifyProductId || ""} placeholder="Shopify Product ID" className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500" />
            <p className="text-[11px] text-gray-500">
              Accepts the numeric product ID, a <span className="font-mono text-gray-500">gid://shopify/Product/…</span> ID
              or the product's admin URL (saved as the number).
            </p>
            <p className="text-[11px] text-gray-500">
              Shopify orders for this product create license keys for this course. Alternatively set the variant SKU to this course ID:{" "}
              <span className="font-mono text-gray-500 break-all select-all">{course.id}</span>
            </p>
            {/* Bundles: the same bundle product id goes on every course it contains. */}
            <input
              key={(course.shopifyBundleProductIds ?? []).join(",")}
              type="text"
              name="shopifyBundleProductIds"
              aria-label="Bundle product IDs (optional)"
              defaultValue={(course.shopifyBundleProductIds ?? []).join(", ")}
              placeholder="Bundle product IDs (optional)"
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500"
            />
            <p className="text-[11px] text-gray-500">
              Shopify bundle products that also unlock this course, comma separated. Enter the bundle's product ID on
              every course in the bundle: one bundle purchase then issues a key for each of them.
            </p>
          </div>
        </div>

        {/* Categories & Instructor */}
        <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
          <label htmlFor="course-category" className="block text-sm font-semibold text-gray-900">Categories</label>
          <input id="course-category" type="text" name="category" defaultValue={course.category || ""} placeholder="e.g. Compliance, Safety" className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500" />
          <label htmlFor="course-instructor" className="block text-sm font-semibold text-gray-900 pt-1">Instructor</label>
          <input id="course-instructor" type="text" name="instructor" defaultValue={course.instructor || ""} placeholder="e.g. Jane Smith" className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500" />
        </div>

        {/* Next to the button, so a refused save (e.g. a Shopify product id
            already used by another course) is seen where Save was clicked. */}
        {basicsError && (
          <div role="alert" className="flex items-start gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
            <AlertCircle size={14} className="shrink-0 mt-0.5" />
            <span>{basicsError}</span>
          </div>
        )}

        {/* Save */}
        <button
          type="submit"
          disabled={fetcher.state === "submitting"}
          className="w-full py-2.5 text-sm font-medium text-white bg-blue-600 rounded-xl hover:bg-blue-700 disabled:opacity-60 shadow-sm"
        >
          {fetcher.state === "submitting" ? "Saving…" : "Save Basics"}
        </button>
      </div>
    </fetcher.Form>
  );
}

// ── Step 2: Curriculum ────────────────────────────────────────────────────────

function CurriculumStep({ course, fetcher }: { course: any; fetcher: any }) {
  const [expandedModules, setExpandedModules] = useState<Set<string>>(
    new Set(course.modules.map((m: any) => m.id)),
  );
  const [editingModuleId, setEditingModuleId] = useState<string | null>(null);
  const [showAddModule, setShowAddModule] = useState(false);
  const [lessonModal, setLessonModal] = useState<{ moduleId: string; moduleName: string; lesson?: any } | null>(null);
  const [quizModal, setQuizModal] = useState<{ moduleId: string; moduleName: string; quiz?: any } | null>(null);
  const [expandAll, setExpandAll] = useState(true);

  // Local modules state for optimistic drag-and-drop reordering
  const [localModules, setLocalModules] = useState<any[]>(course.modules);
  useEffect(() => { setLocalModules(course.modules); }, [course.modules]);

  // Lesson drag state
  const dragLesson = useRef<{ id: string; moduleId: string } | null>(null);
  const [dragOverLessonId, setDragOverLessonId] = useState<string | null>(null);

  // Module drag state
  const dragModule = useRef<string | null>(null);
  const [dragOverModuleId, setDragOverModuleId] = useState<string | null>(null);

  const handleLessonDragStart = (lessonId: string, moduleId: string) => {
    dragLesson.current = { id: lessonId, moduleId };
  };

  const handleLessonDragOver = (e: React.DragEvent, lessonId: string) => {
    e.preventDefault();
    if (dragLesson.current && dragLesson.current.id !== lessonId) {
      setDragOverLessonId(lessonId);
    }
  };

  const handleLessonDrop = (e: React.DragEvent, targetLessonId: string, moduleId: string) => {
    e.preventDefault();
    setDragOverLessonId(null);
    if (!dragLesson.current || dragLesson.current.id === targetLessonId || dragLesson.current.moduleId !== moduleId) return;

    const draggedId = dragLesson.current.id;
    dragLesson.current = null;

    // Compute outside setState - updaters must be pure (StrictMode runs them
    // twice, which used to fire two reorder requests).
    const m = localModules.find((x) => x.id === moduleId);
    if (!m) return;
    const lessons = [...m.lessons];
    const fromIdx = lessons.findIndex((l: any) => l.id === draggedId);
    const toIdx = lessons.findIndex((l: any) => l.id === targetLessonId);
    if (fromIdx === -1 || toIdx === -1) return;
    const [moved] = lessons.splice(fromIdx, 1);
    lessons.splice(toIdx, 0, moved);
    const reordered = lessons.map((l: any, i: number) => ({ ...l, order: i }));

    setLocalModules((prev) => prev.map((x) => (x.id === moduleId ? { ...x, lessons: reordered } : x)));

    const fd = new FormData();
    fd.append("intent", "reorder_lessons");
    fd.append("items", JSON.stringify(reordered.map((l: any) => ({ id: l.id, order: l.order }))));
    fetcher.submit(fd, { method: "post" });
  };

  const handleLessonDragEnd = () => {
    dragLesson.current = null;
    setDragOverLessonId(null);
  };

  const handleModuleDragStart = (moduleId: string) => {
    dragModule.current = moduleId;
  };

  const handleModuleDragOver = (e: React.DragEvent, moduleId: string) => {
    e.preventDefault();
    if (dragModule.current && dragModule.current !== moduleId) {
      setDragOverModuleId(moduleId);
    }
  };

  const handleModuleDrop = (e: React.DragEvent, targetModuleId: string) => {
    e.preventDefault();
    setDragOverModuleId(null);
    if (!dragModule.current || dragModule.current === targetModuleId) return;

    const draggedId = dragModule.current;
    dragModule.current = null;

    const modules = [...localModules];
    const fromIdx = modules.findIndex((m) => m.id === draggedId);
    const toIdx = modules.findIndex((m) => m.id === targetModuleId);
    if (fromIdx === -1 || toIdx === -1) return;
    const [moved] = modules.splice(fromIdx, 1);
    modules.splice(toIdx, 0, moved);
    const reordered = modules.map((m, i) => ({ ...m, order: i }));

    const fd = new FormData();
    fd.append("intent", "reorder_modules");
    fd.append("items", JSON.stringify(reordered.map((m) => ({ id: m.id, order: m.order }))));
    fetcher.submit(fd, { method: "post" });

    setLocalModules(reordered);
  };

  const handleModuleDragEnd = () => {
    dragModule.current = null;
    setDragOverModuleId(null);
  };

  const totalLessons = course.modules.reduce((sum: number, m: any) => sum + m.lessons.length + m.quizzes.length, 0);

  const toggleModule = (id: string) => {
    setExpandedModules((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const handleExpandAll = () => {
    if (expandAll) {
      setExpandedModules(new Set());
    } else {
      setExpandedModules(new Set(localModules.map((m: any) => m.id)));
    }
    setExpandAll((v) => !v);
  };

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold text-gray-900">Curriculum</h2>
        {localModules.length > 0 && (
          <button onClick={handleExpandAll} className="text-sm text-blue-600 hover:text-blue-800 font-medium">
            {expandAll ? "Collapse All" : "Expand All"}
          </button>
        )}
      </div>

      {/* Module list */}
      <div className="space-y-3">
        {localModules.map((module: any) => {
          const isExpanded = expandedModules.has(module.id);
          const isEditing = editingModuleId === module.id;
          const itemCount = module.lessons.length + module.quizzes.length;

          const isModuleDragOver = dragOverModuleId === module.id;
          const isModuleDragging = dragModule.current === module.id;

          return (
            <div
              key={module.id}
              draggable={!isEditing}
              onDragStart={(e) => { if (isEditing) { e.preventDefault(); return; } handleModuleDragStart(module.id); }}
              onDragOver={(e) => handleModuleDragOver(e, module.id)}
              onDrop={(e) => handleModuleDrop(e, module.id)}
              onDragEnd={handleModuleDragEnd}
              className={`rounded-xl border shadow-sm overflow-hidden transition-all select-none
                ${isModuleDragging ? "opacity-40 bg-gray-50 border-gray-200" : "bg-white border-gray-200"}
                ${isModuleDragOver ? "border-t-2 border-t-blue-500" : ""}
              `}
            >
              {/* Module header */}
              <div className="flex items-center gap-2 px-4 py-3 bg-gray-50/80">
                <GripVertical size={16} className="text-gray-500 shrink-0 cursor-grab active:cursor-grabbing" />
                <button onClick={() => toggleModule(module.id)} aria-label={`Contents of ${module.title}`} aria-expanded={isExpanded} className="text-gray-500 hover:text-gray-700 shrink-0">
                  {isExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                </button>

                {isEditing ? (
                  <fetcher.Form method="post" className="flex-1 flex items-center gap-2" onSubmit={() => setEditingModuleId(null)}>
                    <input type="hidden" name="intent" value="update_module" />
                    <input type="hidden" name="id" value={module.id} />
                    <input type="text" name="title" aria-label="Topic title" defaultValue={module.title} autoFocus required className="flex-1 text-sm border border-gray-300 rounded-lg px-3 py-1.5 focus:outline-none focus:border-blue-500" />
                    <button type="submit" className="text-blue-600 hover:text-blue-800 px-3 py-1.5 text-xs font-medium">Save</button>
                    <button type="button" onClick={() => setEditingModuleId(null)} aria-label="Cancel" className="text-gray-500 hover:text-gray-700 p-1.5 rounded-lg hover:bg-gray-100"><X size={14} /></button>
                  </fetcher.Form>
                ) : (
                  <>
                    <span className="flex-1 text-sm font-semibold text-gray-900">{module.title}</span>
                    <span className="text-xs text-gray-500">{itemCount} item{itemCount !== 1 ? "s" : ""}</span>
                    <button onClick={() => setEditingModuleId(module.id)} aria-label={`Rename ${module.title}`} className="text-gray-500 hover:text-gray-700 p-1.5 rounded-lg hover:bg-gray-100">
                      <Edit3 size={13} />
                    </button>
                    <fetcher.Form method="post" className="inline">
                      <input type="hidden" name="intent" value="delete_module" />
                      <input type="hidden" name="id" value={module.id} />
                      <button type="submit" onClick={(e) => { if (!confirm("Delete this topic and all its content?")) e.preventDefault(); }} aria-label={`Delete ${module.title}`} className="text-red-600 hover:text-red-700 p-1.5 rounded-lg hover:bg-red-50">
                        <Trash2 size={13} />
                      </button>
                    </fetcher.Form>
                  </>
                )}
              </div>

              {/* Lessons + Quizzes */}
              {isExpanded && (
                <div>
                  <div className="divide-y divide-gray-100">
                    {module.lessons.map((lesson: any, idx: number) => {
                      const cfg = lessonTypeConfig[lesson.lessonType] || lessonTypeConfig.VIDEO;
                      const Icon = cfg.icon;
                      const isDragOver = dragOverLessonId === lesson.id;
                      const isDragging = dragLesson.current?.id === lesson.id;
                      return (
                        <div
                          key={lesson.id}
                          draggable
                          onDragStart={(e) => { e.stopPropagation(); handleLessonDragStart(lesson.id, module.id); }}
                          onDragOver={(e) => { e.stopPropagation(); handleLessonDragOver(e, lesson.id); }}
                          onDrop={(e) => { e.stopPropagation(); handleLessonDrop(e, lesson.id, module.id); }}
                          onDragEnd={(e) => { e.stopPropagation(); handleLessonDragEnd(); }}
                          className={`flex items-center gap-3 px-5 py-3 group transition-colors select-none
                            ${isDragging ? "opacity-40 bg-gray-50" : "hover:bg-gray-50"}
                            ${isDragOver ? "border-t-2 border-blue-500" : ""}
                          `}
                        >
                          <GripVertical size={14} className="text-gray-500 shrink-0 cursor-grab active:cursor-grabbing" />
                          <span className="text-xs text-gray-500 w-5 text-right shrink-0">{idx + 1}</span>
                          <div className={`shrink-0 w-6 h-6 rounded flex items-center justify-center text-[10px] ${cfg.color}`}>
                            <Icon size={12} />
                          </div>
                          <span className="flex-1 text-sm text-gray-800">{lesson.title}</span>
                          {lesson.duration && <span className="text-xs text-gray-500 shrink-0">{Math.floor(lesson.duration / 60)}m</span>}
                          <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100 transition-opacity">
                            <button onClick={() => setLessonModal({ moduleId: module.id, moduleName: module.title, lesson })} aria-label={`Edit ${lesson.title}`} className="text-gray-500 hover:text-gray-700 p-1.5 rounded-lg hover:bg-gray-100">
                              <Edit3 size={13} />
                            </button>
                            <fetcher.Form method="post" className="inline">
                              <input type="hidden" name="intent" value="delete_lesson" />
                              <input type="hidden" name="id" value={lesson.id} />
                              <button type="submit" onClick={(e) => { if (!confirm("Delete this lesson?")) e.preventDefault(); }} aria-label={`Delete ${lesson.title}`} className="text-red-600 hover:text-red-700 p-1.5 rounded-lg hover:bg-red-50">
                                <Trash2 size={13} />
                              </button>
                            </fetcher.Form>
                          </div>
                        </div>
                      );
                    })}

                    {module.quizzes.map((quiz: any) => (
                      <div key={quiz.id} className="flex items-center gap-3 px-5 py-3 hover:bg-gray-50 group">
                        <GripVertical size={14} className="text-gray-200 shrink-0 cursor-grab" />
                        <div className="shrink-0 w-6 h-6 rounded flex items-center justify-center bg-amber-50">
                          <HelpCircle size={12} className="text-amber-600" />
                        </div>
                        <span className="flex-1 text-sm text-gray-800">{quiz.title}</span>
                        <span className="text-[10px] text-amber-700 bg-amber-50 px-2 py-0.5 rounded font-medium">{quiz.questions.length} {quiz.questions.length === 1 ? "question" : "questions"}</span>
                        <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100 transition-opacity">
                          <button onClick={() => setQuizModal({ moduleId: module.id, moduleName: module.title, quiz })} aria-label={`Edit ${quiz.title}`} className="text-gray-500 hover:text-gray-700 p-1.5 rounded-lg hover:bg-gray-100">
                            <Edit3 size={13} />
                          </button>
                          <fetcher.Form method="post" className="inline">
                            <input type="hidden" name="intent" value="delete_quiz" />
                            <input type="hidden" name="id" value={quiz.id} />
                            <button type="submit" onClick={(e) => { if (!confirm("Delete this quiz?")) e.preventDefault(); }} aria-label={`Delete ${quiz.title}`} className="text-red-600 hover:text-red-700 p-1.5 rounded-lg hover:bg-red-50">
                              <Trash2 size={13} />
                            </button>
                          </fetcher.Form>
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* + Lesson + Quiz buttons */}
                  <div className="px-5 py-3 flex gap-3 border-t border-gray-100">
                    <button
                      onClick={() => setLessonModal({ moduleId: module.id, moduleName: module.title })}
                      className="flex items-center gap-1.5 text-xs text-gray-700 border border-gray-300 hover:border-gray-400 px-3 py-1.5 rounded-lg transition-colors font-medium"
                    >
                      <Plus size={12} /> Lesson
                    </button>
                    <button
                      onClick={() => setQuizModal({ moduleId: module.id, moduleName: module.title })}
                      className="flex items-center gap-1.5 text-xs text-gray-700 border border-gray-300 hover:border-gray-400 px-3 py-1.5 rounded-lg transition-colors font-medium"
                    >
                      <Plus size={12} /> Quiz
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}

        {/* Add Topic */}
        <div className="bg-white rounded-xl border border-dashed border-gray-300 overflow-hidden">
          {showAddModule ? (
            <fetcher.Form method="post" className="flex items-center gap-3 px-4 py-3" onSubmit={() => { setShowAddModule(false); }}>
              <input type="hidden" name="intent" value="create_module" />
              <BookOpen size={16} className="text-gray-500 shrink-0" />
              <input type="text" name="title" aria-label="Topic title" autoFocus required placeholder="Topic title…" className="flex-1 text-sm border border-gray-300 rounded-lg px-3 py-1.5 focus:outline-none focus:border-blue-500" />
              <button type="submit" className="bg-blue-600 text-white px-3 py-1.5 rounded-lg text-xs font-medium hover:bg-blue-700">Add</button>
              <button type="button" onClick={() => setShowAddModule(false)} aria-label="Cancel" className="text-gray-500 hover:text-gray-700"><X size={16} /></button>
            </fetcher.Form>
          ) : (
            <button onClick={() => setShowAddModule(true)} className="w-full flex items-center gap-2 px-4 py-4 text-sm text-blue-600 hover:text-blue-800 hover:bg-blue-50 transition-colors font-medium">
              <Plus size={16} />
              <span>Add Topic</span>
            </button>
          )}
        </div>

        {/* Empty state */}
        {localModules.length === 0 && !showAddModule && (
          <div className="text-center py-16 text-gray-500">
            <div className="w-32 h-32 mx-auto mb-4 opacity-60">
              <svg viewBox="0 0 200 200" fill="none" xmlns="http://www.w3.org/2000/svg">
                <circle cx="100" cy="90" r="50" fill="#e8f0fe" />
                <rect x="70" y="70" width="60" height="8" rx="4" fill="#93c5fd" />
                <rect x="70" y="85" width="45" height="8" rx="4" fill="#93c5fd" />
                <rect x="70" y="100" width="55" height="8" rx="4" fill="#93c5fd" />
              </svg>
            </div>
            <p className="font-medium text-gray-500 text-sm">Start building your course!</p>
            <p className="text-xs text-gray-500 mt-1">Add Topics, Lessons, and Quizzes to get started.</p>
          </div>
        )}
      </div>

      {/* Modals */}
      {lessonModal && (
        <LessonModal
          moduleId={lessonModal.moduleId}
          moduleName={lessonModal.moduleName}
          lesson={
            lessonModal.lesson
              ? (localModules.flatMap((m: any) => m.lessons).find((l: any) => l.id === lessonModal.lesson.id) ?? lessonModal.lesson)
              : undefined
          }
          fetcher={fetcher}
          onClose={() => setLessonModal(null)}
        />
      )}
      {quizModal && (
        <QuizModal
          moduleId={quizModal.moduleId}
          moduleName={quizModal.moduleName}
          // Always the freshest copy: after create_question/create_answer the
          // loader revalidates and the new rows must show up inside the open modal.
          quiz={
            quizModal.quiz
              ? (localModules.flatMap((m: any) => m.quizzes).find((q: any) => q.id === quizModal.quiz.id) ?? quizModal.quiz)
              : undefined
          }
          fetcher={fetcher}
          onClose={() => setQuizModal(null)}
        />
      )}
    </div>
  );
}

// ── Step 4: Resources & Glossary ──────────────────────────────────────────────

function formatBytes(n: number | null | undefined) {
  if (!n) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function ResourcesStep({
  course,
  resources,
  glossary,
}: {
  course: any;
  resources: any[];
  glossary: any[];
}) {
  const lessons: Array<{ id: string; title: string; module: string }> =
    (course.modules ?? []).flatMap((m: any) =>
      (m.lessons ?? []).map((l: any) => ({ id: l.id, title: l.title, module: m.title })),
    );

  return (
    <div className="max-w-4xl space-y-8">
      <ResourcesPanel resources={resources} lessons={lessons} />
      <GlossaryPanel glossary={glossary} />
    </div>
  );
}

// ── Resources ────────────────────────────────────────────────────────────────

function ResourcesPanel({
  resources,
  lessons,
}: {
  resources: any[];
  lessons: Array<{ id: string; title: string; module: string }>;
}) {
  const fetcher = useFetcher<{ success?: boolean; error?: string }>();
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.success) setAdding(false);
  }, [fetcher.state, fetcher.data]);

  return (
    <section className="bg-white rounded-xl border border-gray-200">
      <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200">
        <div className="flex items-center gap-2">
          <Paperclip size={17} className="text-gray-500" />
          <h2 className="font-semibold text-gray-900">Resources</h2>
          <span className="text-xs text-gray-500">({resources.length})</span>
        </div>
        {!adding && (
          <button
            onClick={() => setAdding(true)}
            className="flex items-center gap-1.5 text-sm text-white bg-blue-600 hover:bg-blue-700 px-3 py-1.5 rounded-lg font-medium transition-colors"
          >
            <Plus size={14} /> Add resource
          </button>
        )}
      </div>

      <p className="px-5 pt-3 text-xs text-gray-500">
        Handouts for this course. Learners see them in the course player&rsquo;s{" "}
        <strong>Resources</strong> drawer and on their Resources page. Files are downloaded
        through a licence-checked link, so students of other courses cannot open them.
      </p>

      {fetcher.data?.error && (
        <div className="mx-5 mt-3 flex items-center gap-2 bg-red-50 border border-red-200 text-red-700 rounded-lg px-3 py-2 text-sm">
          <AlertCircle size={14} className="shrink-0" /> {fetcher.data.error}
        </div>
      )}

      {adding && (
        <ResourceForm lessons={lessons} fetcher={fetcher} onCancel={() => setAdding(false)} />
      )}

      {resources.length === 0 && !adding ? (
        <div className="px-5 py-10 text-center">
          <Paperclip size={26} className="mx-auto text-gray-300 mb-2" />
          <p className="text-sm text-gray-500">No resources yet.</p>
          <p className="text-xs text-gray-500 mt-1">
            The Resources link stays hidden for learners until you add one.
          </p>
        </div>
      ) : (
        <ul className="divide-y divide-gray-100">
          {resources.map((r, i) => (
            <ResourceRow key={r.id} r={r} i={i} total={resources.length} lessons={lessons} />
          ))}
        </ul>
      )}
    </section>
  );
}

function ResourceForm({
  lessons,
  fetcher,
  onCancel,
  existing,
}: {
  lessons: Array<{ id: string; title: string; module: string }>;
  fetcher: any;
  onCancel: () => void;
  existing?: any;
}) {
  const [kind, setKind] = useState<"FILE" | "LINK">(existing?.kind === "LINK" ? "LINK" : "FILE");
  const [url, setUrl] = useState<string>(existing?.url ?? "");
  const [fileName, setFileName] = useState<string>(existing?.fileName ?? "");
  const [fileType, setFileType] = useState<string>(existing?.fileType ?? "");
  const [fileSize, setFileSize] = useState<number | "">(existing?.fileSize ?? "");
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  async function handleFile(e: React.ChangeEvent<HTMLInputElement>) {
    const input = e.target;
    const file = input.files?.[0];
    if (!file) return;
    // Clear the picker so choosing the same file again after an error still
    // fires onChange.
    input.value = "";
    if (file.size > MAX_DOCUMENT_BYTES) {
      const reason =
        `File too large (${formatBytes(file.size)}). Maximum is ${formatLimit(MAX_DOCUMENT_BYTES)}. ` +
        "Compress or split it, or use External link.";
      setUploadError(reason);
      showToast(uploadFailedMessage(reason), "error");
      return;
    }
    setUploading(true);
    setUploadError(null);
    try {
      const json = await uploadFile(file, "document");
      setUrl(json.url);
      setFileName(json.fileName ?? file.name);
      setFileType(json.fileType ?? file.type ?? "");
      setFileSize(json.fileSize ?? file.size);
      showToast(`"${file.name}" uploaded successfully. Click Add resource to save it.`);
    } catch (err: any) {
      const reason = err?.message || "Upload failed.";
      setUploadError(reason);
      showToast(uploadFailedMessage(reason), "error");
    } finally {
      setUploading(false);
    }
  }

  return (
    <fetcher.Form method="post" className="px-5 py-4 bg-gray-50 border-y border-gray-200 space-y-4">
      <input type="hidden" name="intent" value={existing ? "update_resource" : "create_resource"} />
      {existing && <input type="hidden" name="id" value={existing.id} />}
      <input type="hidden" name="kind" value={kind} />
      <input type="hidden" name="url" value={url} />
      <input type="hidden" name="fileName" value={fileName} />
      <input type="hidden" name="fileType" value={fileType} />
      <input type="hidden" name="fileSize" value={fileSize === "" ? "" : String(fileSize)} />

      <div className="flex gap-2">
        {(["FILE", "LINK"] as const).map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => {
              setKind(k);
              setUrl("");
              setFileName("");
              setFileType("");
              setFileSize("");
            }}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm border transition-colors ${
              kind === k
                ? "border-blue-500 bg-blue-50 text-blue-900 font-medium"
                : "border-gray-200 text-gray-600 hover:border-gray-300"
            }`}
          >
            {k === "FILE" ? <Paperclip size={13} /> : <Link2 size={13} />}
            {k === "FILE" ? "Upload a file" : "External link"}
          </button>
        ))}
      </div>

      {kind === "FILE" ? (
        <div>
          <p className="block text-sm font-medium text-gray-700 mb-1.5">
            File{" "}
            <span className="font-normal text-gray-500">(max {formatLimit(MAX_DOCUMENT_BYTES)})</span>
          </p>
          <div className="flex items-center gap-3">
            <label className="inline-flex items-center gap-2 text-sm border border-gray-300 bg-white hover:bg-gray-50 px-3 py-2 rounded-lg cursor-pointer transition-colors">
              {uploading ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}
              {uploading ? "Uploading…" : "Choose file"}
              <input
                type="file"
                className="hidden"
                onChange={handleFile}
                disabled={uploading}
                accept=".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.zip,.rtf"
              />
            </label>
            {fileName && !uploading && (
              <span className="text-sm text-gray-700 truncate">
                {fileName}{" "}
                <span className="text-gray-500">{formatBytes(Number(fileSize) || null)}</span>
              </span>
            )}
          </div>
          <p className="text-[11px] text-gray-500 mt-1">
            PDF, Word, Excel, PowerPoint, TXT, CSV, ZIP — up to {formatLimit(MAX_DOCUMENT_BYTES)}.
          </p>
          {uploadError && <p className="text-xs text-red-600 mt-1">{uploadError}</p>}
        </div>
      ) : (
        <div>
          <label htmlFor="resource-link" className="block text-sm font-medium text-gray-700 mb-1.5">Link</label>
          <input
            id="resource-link"
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://www.youtube.com/watch?v=… or any URL"
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500"
          />
          <p className="text-[11px] text-gray-500 mt-1">
            YouTube and Vimeo play inside the drawer. Note: an external link is served by that
            site, so it cannot be licence-checked the way an uploaded file is.
          </p>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <label className="block text-sm font-medium text-gray-700">
          Title
          <input
            name="title"
            defaultValue={existing?.title ?? ""}
            required
            placeholder="Module 1 Worksheet"
            className="mt-1.5 w-full font-normal text-gray-900 border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500"
          />
        </label>
        <label className="block text-sm font-medium text-gray-700">
          Show with
          <select
            name="lessonId"
            defaultValue={existing?.lessonId ?? ""}
            className="mt-1.5 w-full font-normal text-gray-900 border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:border-blue-500"
          >
            <option value="">The whole course</option>
            {lessons.map((l) => (
              <option key={l.id} value={l.id}>
                {l.module} › {l.title}
              </option>
            ))}
          </select>
        </label>
      </div>

      <label className="block text-sm font-medium text-gray-700">
        Description (optional)
        <input
          name="description"
          defaultValue={existing?.description ?? ""}
          placeholder="What is it for?"
          className="mt-1.5 w-full font-normal text-gray-900 border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500"
        />
      </label>

      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="px-4 py-2 text-sm text-gray-700 border border-gray-300 rounded-lg hover:bg-white transition-colors"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={!url || uploading || fetcher.state !== "idle"}
          className="px-5 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors"
        >
          {existing ? "Save changes" : "Add resource"}
        </button>
      </div>
    </fetcher.Form>
  );
}

function ResourceRow({
  r,
  i,
  total,
  lessons,
}: {
  r: any;
  i: number;
  total: number;
  lessons: Array<{ id: string; title: string; module: string }>;
}) {
  const rowFetcher = useFetcher<{ success?: boolean; error?: string }>();
  const [editing, setEditing] = useState(false);
  const lesson = lessons.find((l) => l.id === r.lessonId);

  useEffect(() => {
    if (rowFetcher.state === "idle" && rowFetcher.data?.success) setEditing(false);
  }, [rowFetcher.state, rowFetcher.data]);

  if (editing) {
    return (
      <li>
        <ResourceForm
          lessons={lessons}
          fetcher={rowFetcher}
          existing={r}
          onCancel={() => setEditing(false)}
        />
      </li>
    );
  }

  return (
    <li className={`flex items-center gap-3 px-5 py-3 ${r.isActive ? "" : "bg-gray-50"}`}>
      <span className="text-xs text-gray-500 w-4 text-right shrink-0">{i + 1}</span>
      <div
        className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${
          r.kind === "LINK" ? "bg-purple-50 text-purple-600" : "bg-blue-50 text-blue-600"
        }`}
      >
        {r.kind === "LINK" ? <Link2 size={15} /> : <Paperclip size={15} />}
      </div>

      <div className="flex-1 min-w-0">
        <p
          className={`text-sm font-medium truncate ${r.isActive ? "text-gray-900" : "text-gray-500"}`}
        >
          {r.title}
          {!r.isActive && (
            <span className="ml-2 text-[10px] font-semibold uppercase tracking-wider text-gray-500">
              hidden
            </span>
          )}
        </p>
        <p className="text-xs text-gray-500 truncate">
          {lesson ? `${lesson.module} › ${lesson.title}` : "Whole course"}
          {r.fileName ? ` · ${r.fileName}` : ""}
          {r.fileSize ? ` · ${formatBytes(r.fileSize)}` : ""}
        </p>
      </div>

      <rowFetcher.Form method="post" className="flex items-center shrink-0">
        <input type="hidden" name="intent" value="move_resource" />
        <input type="hidden" name="id" value={r.id} />
        <button
          type="submit"
          name="direction"
          value="up"
          disabled={i === 0}
          title="Move up"
          className="p-1.5 rounded text-gray-500 hover:text-gray-700 hover:bg-gray-100 disabled:opacity-30 disabled:hover:bg-transparent"
        >
          <ChevronUp size={14} />
        </button>
        <button
          type="submit"
          name="direction"
          value="down"
          disabled={i === total - 1}
          title="Move down"
          className="p-1.5 rounded text-gray-500 hover:text-gray-700 hover:bg-gray-100 disabled:opacity-30 disabled:hover:bg-transparent"
        >
          <ChevronDown size={14} />
        </button>
      </rowFetcher.Form>

      <button
        type="button"
        onClick={() => setEditing(true)}
        title="Edit"
        className="p-1.5 rounded text-gray-500 hover:text-gray-700 hover:bg-gray-100 shrink-0"
      >
        <Edit3 size={14} />
      </button>

      <rowFetcher.Form method="post" className="shrink-0">
        <input type="hidden" name="intent" value="toggle_resource" />
        <input type="hidden" name="id" value={r.id} />
        <button
          type="submit"
          title={r.isActive ? "Hide from learners" : "Show to learners"}
          className="p-1.5 rounded text-gray-500 hover:text-gray-700 hover:bg-gray-100"
        >
          {r.isActive ? <Eye size={14} /> : <EyeOff size={14} />}
        </button>
      </rowFetcher.Form>

      <rowFetcher.Form method="post" className="shrink-0">
        <input type="hidden" name="intent" value="delete_resource" />
        <input type="hidden" name="id" value={r.id} />
        <button
          type="submit"
          title="Delete"
          onClick={(e) => {
            if (!confirm(`Delete "${r.title}"?`)) e.preventDefault();
          }}
          className="p-1.5 rounded text-red-600 hover:text-red-700 hover:bg-red-50"
        >
          <Trash2 size={14} />
        </button>
      </rowFetcher.Form>
    </li>
  );
}

// ── Glossary ─────────────────────────────────────────────────────────────────

function GlossaryPanel({ glossary }: { glossary: any[] }) {
  const fetcher = useFetcher<{ success?: boolean; error?: string }>();
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.success) formRef.current?.reset();
  }, [fetcher.state, fetcher.data]);

  return (
    <section className="bg-white rounded-xl border border-gray-200">
      <div className="flex items-center gap-2 px-5 py-4 border-b border-gray-200">
        <BookMarked size={17} className="text-gray-500" />
        <h2 className="font-semibold text-gray-900">Glossary</h2>
        <span className="text-xs text-gray-500">({glossary.length})</span>
      </div>

      <p className="px-5 pt-3 text-xs text-gray-500">
        Terms for this course only. Learners open them from the course player&rsquo;s{" "}
        <strong>Glossary</strong> link; the link stays hidden until there is at least one term.
      </p>

      {fetcher.data?.error && (
        <div className="mx-5 mt-3 flex items-center gap-2 bg-red-50 border border-red-200 text-red-700 rounded-lg px-3 py-2 text-sm">
          <AlertCircle size={14} className="shrink-0" /> {fetcher.data.error}
        </div>
      )}

      <fetcher.Form
        ref={formRef}
        method="post"
        className="px-5 py-4 flex flex-col sm:flex-row gap-3 border-b border-gray-100"
      >
        <input type="hidden" name="intent" value="create_term" />
        <input
          name="term"
          required
          aria-label="Term"
          placeholder="Term (e.g. Margin Account)"
          className="sm:w-64 border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500"
        />
        <input
          name="definition"
          required
          aria-label="Definition"
          placeholder="Definition"
          className="flex-1 border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500"
        />
        <button
          type="submit"
          disabled={fetcher.state !== "idle"}
          className="flex items-center justify-center gap-1.5 text-sm text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-60 px-4 py-2 rounded-lg font-medium transition-colors shrink-0"
        >
          <Plus size={14} /> Add
        </button>
      </fetcher.Form>

      {glossary.length === 0 ? (
        <div className="px-5 py-10 text-center">
          <BookMarked size={26} className="mx-auto text-gray-300 mb-2" />
          <p className="text-sm text-gray-500">No terms yet.</p>
        </div>
      ) : (
        <ul className="divide-y divide-gray-100">
          {glossary.map((t) => (
            <GlossaryRow key={t.id} t={t} />
          ))}
        </ul>
      )}
    </section>
  );
}

function GlossaryRow({ t }: { t: any }) {
  const fetcher = useFetcher<{ success?: boolean; error?: string }>();
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.success) setEditing(false);
  }, [fetcher.state, fetcher.data]);

  if (editing) {
    return (
      <li className="px-5 py-3 bg-gray-50">
        {fetcher.data?.error && (
          <p role="alert" className="mb-3 flex items-center gap-2 bg-red-50 border border-red-200 text-red-700 rounded-lg px-3 py-2 text-sm">
            <AlertCircle size={14} className="shrink-0" /> {fetcher.data.error}
          </p>
        )}
        <fetcher.Form method="post" className="flex flex-col sm:flex-row gap-3">
          <input type="hidden" name="intent" value="update_term" />
          <input type="hidden" name="id" value={t.id} />
          <input
            name="term"
            aria-label="Term"
            defaultValue={t.term}
            required
            className="sm:w-64 border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500"
          />
          <input
            name="definition"
            aria-label="Definition"
            defaultValue={t.definition}
            required
            className="flex-1 border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-blue-500"
          />
          <div className="flex gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="px-3 py-2 text-sm text-gray-700 border border-gray-300 rounded-lg hover:bg-white"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="px-4 py-2 text-sm text-white bg-blue-600 rounded-lg hover:bg-blue-700"
            >
              Save
            </button>
          </div>
        </fetcher.Form>
      </li>
    );
  }

  return (
    <li className="flex items-start gap-3 px-5 py-3">
      <div className="sm:w-64 shrink-0">
        <p className="text-sm font-semibold text-gray-900">{t.term}</p>
      </div>
      <p className="flex-1 text-sm text-gray-600 leading-relaxed">{t.definition}</p>
      <button
        type="button"
        onClick={() => setEditing(true)}
        title="Edit"
        className="p-1.5 rounded text-gray-500 hover:text-gray-700 hover:bg-gray-100 shrink-0"
      >
        <Edit3 size={14} />
      </button>
      <fetcher.Form method="post" className="shrink-0">
        <input type="hidden" name="intent" value="delete_term" />
        <input type="hidden" name="id" value={t.id} />
        <button
          type="submit"
          title="Delete"
          onClick={(e) => {
            if (!confirm(`Delete "${t.term}"?`)) e.preventDefault();
          }}
          className="p-1.5 rounded text-red-600 hover:text-red-700 hover:bg-red-50"
        >
          <Trash2 size={14} />
        </button>
      </fetcher.Form>
    </li>
  );
}

// ── Step 3: Additional ────────────────────────────────────────────────────────

function AdditionalStep({ course }: { course: any }) {
  const fetcher = useFetcher<{ success?: boolean }>();
  useSavedToast(fetcher);
  // Derived from lesson durations - there is no separate stored value.
  const totalSeconds = (course.modules ?? [])
    .flatMap((m: any) => m.lessons ?? [])
    .reduce((sum: number, l: any) => sum + (Number(l.duration) || 0), 0);
  const totalHours = Math.floor(totalSeconds / 3600);
  const totalMins = Math.floor((totalSeconds % 3600) / 60);

  return (
    <fetcher.Form method="post" className="max-w-2xl space-y-6">
      <input type="hidden" name="intent" value="update_additional" />

      <div className="bg-white rounded-xl border border-gray-200 p-6 space-y-6">
        <div>
          <h3 className="font-semibold text-gray-900 mb-1">Overview</h3>
          <p className="text-sm text-gray-500">Provide essential course information to attract and inform potential students</p>
        </div>

        <div>
          <label htmlFor="course-whatYouLearn" className="block text-sm font-medium text-gray-700 mb-1.5">What Will I Learn?</label>
          <textarea id="course-whatYouLearn"
            name="whatYouLearn"
            defaultValue={course.whatYouLearn || ""}
            rows={4}
            placeholder="Define the key takeaways from this course (list one benefit per line)"
            className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:border-blue-500 resize-y"
          />
        </div>

        <div>
          <label htmlFor="course-targetAudience" className="block text-sm font-medium text-gray-700 mb-1.5">Target Audience</label>
          <textarea id="course-targetAudience"
            name="targetAudience"
            defaultValue={course.targetAudience || ""}
            rows={3}
            placeholder="Specify the target audience that will benefit the most from the course. (One Line Per target audience)"
            className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:border-blue-500 resize-y"
          />
        </div>

        <div>
          <p className="block text-sm font-medium text-gray-700 mb-2">Total Course Duration</p>
          <div className="flex gap-3 items-center">
            <span className="text-sm font-semibold text-gray-900">{totalHours} hour(s) {totalMins} min(s)</span>
          </div>
          <p className="text-xs text-gray-500 mt-1">Calculated from the duration of each lesson in the curriculum.</p>
        </div>

        <div>
          <label htmlFor="course-materialsIncluded" className="block text-sm font-medium text-gray-700 mb-1.5">Materials Included</label>
          <textarea id="course-materialsIncluded"
            name="materialsIncluded"
            defaultValue={course.materialsIncluded || ""}
            rows={4}
            placeholder="A list of assets you will be providing for the students in this course (One Per Line)"
            className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:border-blue-500 resize-y"
          />
        </div>

        <div>
          <label htmlFor="course-requirements" className="block text-sm font-medium text-gray-700 mb-1.5">Requirements/Instructions</label>
          <textarea id="course-requirements"
            name="requirements"
            defaultValue={course.requirements || ""}
            rows={4}
            placeholder="Additional requirements or special instructions for the students (One Line Per requirement)"
            className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:border-blue-500 resize-y"
          />
        </div>
      </div>

      <button
        type="submit"
        disabled={fetcher.state === "submitting"}
        className="px-6 py-2.5 text-sm font-medium text-white bg-blue-600 rounded-xl hover:bg-blue-700 disabled:opacity-60 shadow-sm"
      >
        {fetcher.state === "submitting" ? "Saving…" : "Save Additional Info"}
      </button>
    </fetcher.Form>
  );
}

// ── Main Component ────────────────────────────────────────────────────────────

export default function CourseBuilder() {
  const { course, resources, glossary } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const [activeStep, setActiveStep] = useState<1 | 2 | 3 | 4>(1);

  const isPublished = course.status === "PUBLISHED";

  const STEPS = [
    { num: 1, label: "Basics" },
    { num: 2, label: "Curriculum" },
    { num: 3, label: "Additional" },
    { num: 4, label: "Resources" },
  ] as const;

  return (
    <div className="min-h-screen bg-brand-beige -m-4 sm:-m-6 flex flex-col">
      {/* ── Top bar ──────────────────────────────────────────────────────────── */}
      <header className="bg-white border-b border-gray-200 px-4 sm:px-6 py-3 flex flex-wrap items-center gap-4 shrink-0 lg:sticky top-14 z-20">
        <Link to="/courses" aria-label="Back to courses" className="text-gray-500 hover:text-gray-700 transition-colors">
          <ArrowLeft size={18} />
        </Link>

        <div className="flex items-center gap-1 text-sm font-semibold text-gray-700">
          Course Builder
        </div>

        <div className="w-px h-5 bg-gray-200 mx-1" />

        {/* Step indicators */}
        <div className="flex flex-wrap items-center gap-1">
          {STEPS.map(({ num, label }, i) => (
            <div key={num} className="flex items-center gap-1">
              <button
                onClick={() => setActiveStep(num)}
                aria-current={activeStep === num ? "step" : undefined}
                className="flex items-center gap-1.5 px-2 py-1 rounded-lg hover:bg-gray-50 transition-colors"
              >
                <div className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold shrink-0 transition-colors ${
                  activeStep === num
                    ? "bg-blue-600 text-white"
                    : activeStep > num
                    ? "bg-blue-100 text-blue-600"
                    : "border-2 border-gray-300 text-gray-500"
                }`}>
                  {num}
                </div>
                <span className={`text-sm font-medium ${activeStep === num ? "text-gray-900" : "text-gray-500"}`}>
                  {label}
                </span>
              </button>
              {i < STEPS.length - 1 && <span className="text-gray-300 text-xs mx-0.5">—</span>}
            </div>
          ))}
        </div>

        <div className="ml-auto flex items-center gap-2">
          {/* Save as Draft — always targets DRAFT; no-op when already a draft */}
          <fetcher.Form method="post">
            <input type="hidden" name="intent" value="set_status" />
            <input type="hidden" name="status" value="DRAFT" />
            <button
              type="submit"
              disabled={!isPublished}
              className="flex items-center gap-1.5 text-sm text-gray-600 border border-gray-300 hover:bg-gray-50 px-3 py-1.5 rounded-lg transition-colors font-medium disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Cloud size={14} />
              {isPublished ? "Save as Draft" : "Draft"}
            </button>
          </fetcher.Form>

          {/* Publish / Unpublish — explicit target status */}
          <fetcher.Form method="post">
            <input type="hidden" name="intent" value="set_status" />
            <input type="hidden" name="status" value={isPublished ? "DRAFT" : "PUBLISHED"} />
            <button
              type="submit"
              onClick={(e) => { if (e.detail > 1) e.preventDefault(); }}
              className={`flex items-center gap-1.5 text-sm font-semibold px-4 py-1.5 rounded-lg transition-colors ${
                isPublished
                  ? "bg-gray-200 text-gray-700 hover:bg-gray-300"
                  : "bg-blue-600 text-white hover:bg-blue-700"
              }`}
            >
              {isPublished ? <><EyeOff size={14} /> Unpublish</> : <><Globe size={14} /> Publish</>}
            </button>
          </fetcher.Form>
        </div>
      </header>

      {/* ── Body ─────────────────────────────────────────────────────────────── */}
      <main className="flex-1 p-4 sm:p-6 overflow-y-auto">
        {/* All steps stay in place, so moving between them loses nothing that was typed. */}
        <div hidden={activeStep !== 1}><BasicsStep course={course} /></div>
        <div hidden={activeStep !== 2}><CurriculumStep course={course} fetcher={fetcher} /></div>
        <div hidden={activeStep !== 3}><AdditionalStep course={course} /></div>
        <div hidden={activeStep !== 4}><ResourcesStep course={course} resources={resources} glossary={glossary} /></div>
      </main>

      {/* ── Footer nav ───────────────────────────────────────────────────────── */}
      <footer className="bg-white border-t border-gray-200 px-6 py-3 flex items-center justify-between shrink-0">
        <button
          onClick={() => setActiveStep((v) => Math.max(1, v - 1) as 1 | 2 | 3 | 4)}
          disabled={activeStep === 1}
          className="flex items-center gap-2 text-sm text-gray-700 border border-gray-300 hover:bg-gray-50 px-4 py-2 rounded-lg disabled:opacity-30 disabled:cursor-not-allowed transition-colors font-medium"
        >
          <ChevronRight size={16} className="rotate-180" /> Back
        </button>
        <span className="text-xs text-gray-500">Step {activeStep} of 4</span>
        <button
          onClick={() => setActiveStep((v) => Math.min(4, v + 1) as 1 | 2 | 3 | 4)}
          disabled={activeStep === 4}
          className="flex items-center gap-2 text-sm text-white bg-blue-600 hover:bg-blue-700 px-4 py-2 rounded-lg disabled:opacity-30 disabled:cursor-not-allowed transition-colors font-medium"
        >
          Next <ChevronRight size={16} />
        </button>
      </footer>
    </div>
  );
}
