/**
 * Learner feedback from a course's feedback slide. Pure (no server imports):
 * the course player reads the Storyline message with it, and the server runs
 * the same clean-up again on what the browser sends.
 */

export type FeedbackAnswer = { question: string; answer: string };
export type Feedback = {
  /** 1-5, or null when the slide has no rating (or it was left empty). */
  rating: number | null;
  comment: string | null;
  /** Any further questions on the slide. */
  answers: FeedbackAnswer[];
};

export const MAX_COMMENT = 4_000;
const MAX_QUESTION = 200;
const MAX_ANSWER = 2_000;
const MAX_ANSWERS = 20;

function text(value: unknown, max: number): string {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return "";
  // A NUL byte can't be stored in a Postgres text column.
  return String(value).replace(/\u0000/g, "").trim().slice(0, max);
}

/**
 * `{ rating, comment, answers }` as a Storyline trigger sends it, cleaned up;
 * null when the learner left everything empty. `answers` is an object of
 * question -> answer, or the list this function returns.
 */
export function normalizeFeedback(input: unknown): Feedback | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;

  const pairs: Array<[unknown, unknown]> = Array.isArray(raw.answers)
    ? raw.answers.map((a) => [(a as FeedbackAnswer | null)?.question, (a as FeedbackAnswer | null)?.answer])
    : raw.answers && typeof raw.answers === "object"
      ? Object.entries(raw.answers)
      : [];
  const answers: FeedbackAnswer[] = [];

  // 0 is a Storyline number variable nobody has set, not a score.
  const ratingText = text(raw.rating, MAX_ANSWER);
  const ratingNumber = Number(ratingText);
  let rating: number | null = null;
  if (ratingNumber >= 1 && ratingNumber <= 5) rating = Math.round(ratingNumber);
  // "Excellent", or 8 out of 10: not a 1-5 score, but still an answer.
  else if (ratingText && ratingNumber !== 0) answers.push({ question: "Rating", answer: ratingText });

  for (const [q, a] of pairs) {
    if (answers.length >= MAX_ANSWERS) break;
    const question = text(q, MAX_QUESTION);
    const answer = text(a, MAX_ANSWER);
    if (question && answer) answers.push({ question, answer });
  }

  const comment = text(raw.comment, MAX_COMMENT) || null;
  return rating === null && !comment && answers.length === 0 ? null : { rating, comment, answers };
}

/** The answers as stored in the database (JSON), back as a typed list. */
export function readAnswers(stored: unknown): FeedbackAnswer[] {
  return normalizeFeedback({ answers: stored })?.answers ?? [];
}
