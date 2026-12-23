import { redirect, data } from "react-router";
import {
  Form,
  Link,
  useLoaderData,
  useActionData,
} from "react-router";
import type { LoaderFunctionArgs, ActionFunctionArgs, MetaFunction } from "react-router";
import { isManualOrderId } from "../utils/manual-order";
import { prisma } from "../utils/db.server";
import {
  getSessionUser,
  hashPassword,
  verifyPassword,
  createSession,
  createSessionCookie,
  clearSessionCookie,
  invalidateSession,
} from "../utils/auth.server";
import { trustThisDevice } from "../utils/mfa.server";
import {
  secondStepFor,
  beginSecondStep,
  deviceLimitPayload,
  DeviceLimitError,
  type SignInUser,
} from "../utils/sign-in.server";
import { CheckCircle2, AlertCircle, BookOpen, ShieldAlert, Info } from "lucide-react";
import { rateLimitResponse, recordFailure } from "../utils/rate-limit.server";
import { emailDomainError, emailFormatError, nameError, normalizeName, passwordError } from "../utils/registration.server";
import { isPlaceholderEmail, normalizeLicenseKey } from "../utils/license";
import {
  resolveLicenseKey,
  lockUserAndFindActiveLicense,
  ensureEnrollment,
} from "../utils/license.server";
import { useState } from "react";
import {
  AuthShell,
  authButton,
  authButtonPlain,
  authError,
  authHint,
  authInput,
  authLabel,
  authLink,
  authWarning,
} from "../components/AuthShell";

const TOO_MANY_ATTEMPTS = "Too many attempts. Please wait a few minutes and try again.";
const ACCOUNT_EXISTS =
  "An account with this email already exists. Enter its password, or sign in first and redeem from your dashboard.";

/**
 * Everything the page renders and nothing more. Anyone holding a key gets
 * this without signing in, so the licence and course rows (buyer email, order
 * id, embed / video URLs...) are never sent whole.
 */
type RedeemPage = {
  /** The STORED key once found; otherwise what was typed, normalised. */
  key: string;
  /** null = no key yet, not found, or the lookup was rate-limited. */
  status: "PENDING" | "ACTIVE" | "REVOKED" | null;
  courseTitle: string | null;
  /** Pre-fills the account form; "" unless the key is unused and names its buyer. */
  prefillEmail: string;
  user: { email: string; role: string } | null;
  /** The key is an organization invitation: the account form is locked to its address. */
  invited: boolean;
  /** Masked invited address, set when someone else is signed in here. */
  invitedOther: string | null;
  error?: string;
};

/** "a***@school.org": enough for the invitee to recognise, without exposing the address to whoever holds the link. */
function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  return `${local.slice(0, 1)}***@${domain ?? ""}`;
}

export const meta: MetaFunction = () => [{ title: "Redeem your license" }];

export async function loader({ request }: LoaderFunctionArgs) {
  const url = new URL(request.url);
  // Keys are typed from paper: spaces, missing dashes, lowercase and a missing
  // LIC prefix all reduce to the canonical form (same as the action).
  const input = normalizeLicenseKey(url.searchParams.get("key"));
  const page: RedeemPage = {
    key: input,
    status: null,
    courseTitle: null,
    prefillEmail: "",
    user: null,
    invited: false,
    invitedOther: null,
  };
  if (!input) return page;

  // Per IP only (a no-op when the IP is unknown): a guesser changes the key on
  // every try, so a per-key bucket would never fill. Its own generous bucket,
  // so a classroom's typos on this page can't block redeeming (the action's
  // stricter "redeem" bucket is separate).
  if (rateLimitResponse("redeem_lookup", request)) {
    const limitedPage: RedeemPage = { ...page, error: TOO_MANY_ATTEMPTS };
    return data(limitedPage, { status: 429 });
  }

  const storedKey = await resolveLicenseKey(input);
  const license = storedKey
    ? await prisma.license.findUnique({
        where: { key: storedKey },
        select: {
          key: true,
          status: true,
          customerEmail: true,
          isBulk: true,
          assignedEmail: true,
          course: { select: { title: true } },
        },
      })
    : null;
  if (!license) {
    recordFailure("redeem_lookup", request);
    return page;
  }

  const sessionUser = await getSessionUser(request);
  // Often opened where someone else is signed in, e.g. the manager who sent the
  // invitation: say so up front instead of offering that account.
  const invitedTo = license.status === "PENDING" ? (license.assignedEmail?.toLowerCase() ?? null) : null;
  const invitedOther =
    invitedTo && sessionUser && sessionUser.email.toLowerCase() !== invitedTo ? maskEmail(invitedTo) : null;
  const found: RedeemPage = {
    key: license.key,
    status: license.status,
    courseTitle: license.course.title,
    // An organization invitation names its learner; a bulk key's email is
    // whoever ordered the batch, not the person redeeming.
    prefillEmail:
      license.status !== "PENDING" || invitedOther
        ? ""
        : license.assignedEmail
          ? license.assignedEmail
          : !license.isBulk && !isPlaceholderEmail(license.customerEmail)
            ? license.customerEmail
            : "",
    user: sessionUser ? { email: sessionUser.email, role: sessionUser.role } : null,
    invited: !!invitedTo,
    invitedOther,
  };
  return found;
}

export async function action({ request }: ActionFunctionArgs) {
  const formData = await request.formData();
  const input = normalizeLicenseKey(formData.get("key"));
  const name = String(formData.get("name") || "").trim();
  const email = String(formData.get("email") || "")
    .trim()
    .toLowerCase();
  const password = String(formData.get("password") || "");
  const intent = String(formData.get("intent") || "");

  if (!input) return data({ error: "License key is required." }, { status: 400 });

  // "Sign out and continue": end this browser's session, then show the same
  // invitation again with the form for the invited person.
  if (intent === "switch_account") {
    await invalidateSession(request);
    return redirect(`/redeem?key=${encodeURIComponent(input)}`, { headers: { "Set-Cookie": clearSessionCookie() } });
  }

  const limited = rateLimitResponse("redeem", request, input);
  if (limited) return limited;

  // From here on only the STORED key is used (a typed O/0 or I/1 slip resolves to it).
  const storedKey = await resolveLicenseKey(input);
  const license = storedKey
    ? await prisma.license.findUnique({
        where: { key: storedKey },
        select: {
          id: true,
          key: true,
          status: true,
          customerEmail: true,
          shopifyOrderId: true,
          courseId: true,
          assignedEmail: true,
          course: { select: { title: true } },
        },
      })
    : null;

  if (!license) {
    recordFailure("redeem", request, input);
    return data({ error: "Invalid license key." }, { status: 404 });
  }
  if (license.status === "REVOKED")
    return data({ error: "This license has been revoked." }, { status: 403 });
  if (license.status === "ACTIVE")
    return data(
      { error: "This license key has already been redeemed." },
      { status: 409 },
    );

  // An organization invitation is bound to the invited email address: a
  // forwarded link can't be used to take the seat with another account.
  const invitedTo = license.assignedEmail?.toLowerCase() ?? null;
  const notInvited = (who: string) =>
    invitedTo && who.toLowerCase() !== invitedTo
      ? data(
          {
            error:
              `This invitation is for ${maskEmail(invitedTo)}. Sign in or create your account with that email address, ` +
              "or ask your organization to invite the address you use.",
          },
          { status: 403 },
        )
      : null;

  // ─── Get or create user ───────────────────────────────────────────────────
  let userId: string;
  let userEmail: string = email;
  // Set when this form signed the visitor in with an email + password: the
  // session is only started after the key is activated, and an existing
  // account still goes through its second step (authenticator / new device).
  let signIn: { user: SignInUser; isNew: boolean } | null = null;

  if (intent === "redeem_existing") {
    // User is already logged in
    const sessionUser = await getSessionUser(request);
    if (!sessionUser)
      return redirect(
        `/auth/login?redirect=${encodeURIComponent(`/redeem?key=${encodeURIComponent(license.key)}`)}`,
      );
    // An admin opening a customer's link must not spend the key with one click.
    if (sessionUser.role === "ADMIN" && formData.get("confirmAdmin") !== "1") {
      return data(
        {
          error: `You're signed in as an admin, so this key would be used up for your admin account and the customer couldn't use it. Tick "Use this key for my admin account" to go ahead, or sign out first.`,
        },
        { status: 400 },
      );
    }
    const wrongInvitee = notInvited(sessionUser.email);
    if (wrongInvitee) return wrongInvitee;
    userId = sessionUser.id;
    userEmail = sessionUser.email;
  } else {
    // Register a new account on redeem
    if (!name || !email || password.length < 8) {
      return data(
        {
          error:
            "Name, email, and a password of at least 8 characters are required.",
        },
        { status: 400 },
      );
    }
    const wrongInvitee = notInvited(email);
    if (wrongInvitee) return wrongInvitee;
    // Second subject: the account email - one PENDING key must not become an
    // unlimited password oracle for an existing account.
    const limitedByEmail = rateLimitResponse("redeem", request, email);
    if (limitedByEmail) return limitedByEmail;

    const accountFields = {
      id: true,
      role: true,
      passwordHash: true,
      isBanned: true,
      isSuspended: true,
      mfaEnabledAt: true,
    } as const;
    let user = await prisma.user.findUnique({ where: { email }, select: accountFields });
    const isNew = !user;
    if (!user) {
      // A new account gets the same name / email / password checks as
      // /auth/register. No emailed code here: the key itself proves a purchase.
      const cleanName = normalizeName(name);
      const problem =
        nameError(cleanName) ??
        emailFormatError(email) ??
        passwordError(password, { email, name: cleanName }) ??
        (await emailDomainError(email));
      if (problem) return data({ error: problem }, { status: 400 });
      const passwordHash = await hashPassword(password);
      try {
        user = await prisma.user.create({
          data: { name: cleanName, email, passwordHash, role: "STUDENT" },
          select: accountFields,
        });
      } catch (e: any) {
        // Created a moment ago by a parallel submit with the same email.
        if (e?.code === "P2002") return data({ error: ACCOUNT_EXISTS }, { status: 409 });
        throw e;
      }
    } else {
      // Existing account: never issue a session without verifying the password.
      // The password is checked BEFORE the ban flags, so a valid key plus a
      // guessed password can't reveal that an account is banned or suspended.
      const ok = await verifyPassword(password, user.passwordHash);
      if (!ok) {
        recordFailure("redeem", request, email);
        return data({ error: ACCOUNT_EXISTS }, { status: 401 });
      }
      if (user.isBanned || user.isSuspended) {
        return data(
          { error: "This account is unavailable. Please contact support." },
          { status: 403 },
        );
      }
    }
    userId = user.id;
    signIn = { user: { id: user.id, email, role: user.role, mfaEnabledAt: user.mfaEnabledAt }, isNew };
  }

  // Activate license atomically: the conditional updateMany is the lock -
  // two people submitting the same key at once can't both win, and a failure
  // after the flip can't leave an ACTIVE key without an enrolment.
  // An unaddressed ADMIN key takes the redeemer's address, so the list and
  // "Resend Email" have a real one. A Shopify key's address belongs to the
  // order: when the order had none it stays the placeholder, so a later
  // Release Seat / "Resend Email" never treats this learner as the buyer.
  const redeemedEmail =
    (!license.shopifyOrderId || isManualOrderId(license.shopifyOrderId)) && isPlaceholderEmail(license.customerEmail) ? userEmail || null : null;
  const outcome = await prisma.$transaction(async (tx) => {
    // Already holds the course (e.g. a 3-seat buyer clicking the second email
    // link while signed in): leave this key PENDING so the seat isn't lost.
    // The user-row lock also stops two keys for one course landing at once.
    if (await lockUserAndFindActiveLicense(tx, userId, license.courseId, license.id)) {
      return "has_course" as const;
    }
    const r = await tx.license.updateMany({
      where: { key: license.key, status: "PENDING" },
      data: {
        status: "ACTIVE",
        userId,
        redeemedAt: new Date(),
        ...(redeemedEmail ? { customerEmail: redeemedEmail } : {}),
      },
    });
    if (r.count === 0) return "taken" as const;
    await ensureEnrollment(tx, userId, license.courseId);
    return "activated" as const;
  });

  const target = `/student/course/${license.courseId}`;
  const notActivated = () =>
    outcome === "has_course"
      ? {
          error: `You're already enrolled in ${license.course.title}. Your course is available in your learning dashboard.`,
          courseId: license.courseId,
          alreadyHave: true,
          invitation: !!invitedTo,
        }
      : { error: "This license key has already been redeemed." };

  const responseHeaders = new Headers();
  if (signIn) {
    // An existing account: its authenticator / new-device step comes first,
    // then the learner lands in the course.
    if (!signIn.isNew) {
      const step = await secondStepFor(request, signIn.user);
      if (step) {
        if (outcome !== "activated") return data(notActivated(), { status: 409 });
        return beginSecondStep(signIn.user, step, target);
      }
    }
    try {
      responseHeaders.append("Set-Cookie", createSessionCookie(await createSession(signIn.user.id, signIn.user.role, request)));
      // A brand-new account was just made in this browser: it is a known device.
      if (signIn.isNew) responseHeaders.append("Set-Cookie", await trustThisDevice(request, signIn.user.id));
    } catch (e) {
      if (e instanceof DeviceLimitError) {
        const p = deviceLimitPayload(e, signIn.user.email);
        return data(
          { ...p, error: outcome === "activated" ? `The course was added to your account. ${p.error}` : p.error },
          { status: 403 },
        );
      }
      throw e;
    }
  }

  if (outcome !== "activated") {
    return data(notActivated(), { status: 409, headers: responseHeaders });
  }
  return redirect(target, { headers: responseHeaders });
}

export default function Redeem() {
  const { key, status, courseTitle, prefillEmail, user, invited, invitedOther, error: loaderError } =
    useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Set when the account already holds this course: offer the way in. (The
  // inferred action type folds { error, courseId } into { error }, hence typeof.)
  const ownedCourseId =
    actionData && "courseId" in actionData && typeof actionData.courseId === "string"
      ? actionData.courseId
      : null;
  const isAdmin = user?.role === "ADMIN";
  // Device limit reached while signing in here: offer the emailed release link.
  const deviceLimitEmail =
    actionData && "deviceLimit" in actionData ? ((actionData.deviceLimit as { email?: string } | undefined)?.email ?? null) : null;

  return (
    <AuthShell title="Redeem Your License" subtitle="Enter your license key to unlock your course">
      {/* Already enrolled: the "You Already Have Access!" notice from the
          client's acceptance document, with the way into the dashboard. */}
      {actionData?.error && ownedCourseId && (
        <div role="status" className="mb-5 rounded-xl border border-sky-700/25 bg-sky-50 px-5 py-4">
          <p className="flex items-center gap-2 font-bold text-[#0e2341]">
            <Info size={17} className="shrink-0 text-sky-700" /> You Already Have Access!
          </p>
          <p className="mt-2 text-sm">{actionData.error}</p>
          <Link
            to="/student"
            className={`mt-4 ${authButton}`}
          >
            Go to My Dashboard
          </Link>
          <p className="mt-3 text-xs text-slate-600">
            {actionData && "invitation" in actionData && actionData.invitation
              ? "This invitation was not used. Let your organization know, so that it can give the license to someone else."
              : "This key was not used - you can give it to someone else."}
          </p>
        </div>
      )}
      {actionData?.error && !ownedCourseId && (
        <div role="alert" className={`mb-5 flex items-start gap-3 ${authError}`}>
          <AlertCircle size={16} className="shrink-0 mt-0.5" />
          <div>
            {actionData.error}
            {deviceLimitEmail && (
              <Form method="post" action="/auth/release-devices" reloadDocument className="mt-2">
                <input type="hidden" name="intent" value="request" />
                <input type="hidden" name="email" value={deviceLimitEmail} />
                <button type="submit" className={`text-left ${authLink}`}>
                  Email me a link to sign out my other devices
                </button>
              </Form>
            )}
          </div>
        </div>
      )}

      {/* Step 1: enter key first if not pre-filled (or the key was not found) */}
      {!status && (
        <Form method="get" className="space-y-5">
          {loaderError && (
            <div role="alert" className={`flex items-center gap-2 ${authError}`}>
              <AlertCircle size={15} className="shrink-0" />
              {loaderError}
            </div>
          )}
          {key && !loaderError && (
            <div role="alert" className={`flex items-center gap-2 ${authError}`}>
              <AlertCircle size={15} className="shrink-0" />
              <span>
                We couldn't find a license with the key <span className="font-mono">{key}</span>. Check for typos and try again.
              </span>
            </div>
          )}
          <div>
            <label
              htmlFor="key-input"
              className={`${authLabel} mb-2`}
            >
              License Key
            </label>
            {/* No pattern: "lic abcd efgh jkmn" is fine, the server normalises it. */}
            <input
              id="key-input"
              name="key"
              type="text"
              required
              defaultValue={key}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              className={`${authInput} font-mono tracking-widest uppercase`}
              placeholder="LIC-XXXX-XXXX-XXXX"
            />
          </div>
          <button
            type="submit"
            className={authButton}
          >
            Look up key
          </button>
        </Form>
      )}

      {/* Verified license + registration form */}
      {status === "PENDING" && (
        <div className="space-y-6">
          <div className="flex items-start gap-3 rounded-lg border border-green-600/20 bg-green-600/10 p-4">
            <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-brand-green" />
            <div>
              <p className="text-sm font-bold text-green-900">
                {invited ? "Your invitation is ready!" : "Valid license key!"}
              </p>
              <p className="mt-0.5 flex items-center gap-1 text-sm text-green-900">
                <BookOpen size={12} /> {courseTitle}
              </p>
              <code className="mt-1 block font-mono text-xs text-green-800">
                {key}
              </code>
            </div>
          </div>

          {user && invitedOther ? (
            // Signed in as somebody else: the seat only works for the invited address.
            <Form method="post" reloadDocument onSubmit={() => setIsSubmitting(true)} className="space-y-4">
              <input type="hidden" name="key" value={key} />
              <input type="hidden" name="intent" value="switch_account" />
              <div className={`flex items-start gap-3 ${authWarning}`}>
                <Info size={16} className="mt-0.5 shrink-0" />
                <p className="min-w-0">
                  This invitation was sent to <strong className="break-words">{invitedOther}</strong>, but you're signed
                  in here as <strong className="break-words">{user.email}</strong>. Sign out to accept it with the
                  invited email address.
                </p>
              </div>
              <button type="submit" disabled={isSubmitting} className={authButtonPlain}>
                {isSubmitting ? "Signing out…" : "Sign out and continue"}
              </button>
              <p className="text-center text-xs text-slate-600">
                Not your address? Ask your organization to invite the email you use.
              </p>
            </Form>
          ) : user ? (
            // Already logged in → just redeem
            <Form method="post" reloadDocument onSubmit={() => setIsSubmitting(true)} className="space-y-4">
              <input type="hidden" name="key" value={key} />
              <input type="hidden" name="intent" value="redeem_existing" />
              {isAdmin && (
                // Usually a customer's link opened from the admin side: one
                // click would spend their key, so make it a deliberate choice.
                <>
                  <div className={`flex items-start gap-3 ${authWarning}`}>
                    <ShieldAlert size={16} className="mt-0.5 shrink-0" />
                    <p>
                      You're signed in as an admin. Activating uses this key up for your admin
                      account, so the customer can't use it. Sign out first to redeem it as a
                      student.
                    </p>
                  </div>
                  <label className="flex cursor-pointer items-center gap-2.5 text-sm">
                    <input
                      type="checkbox"
                      name="confirmAdmin"
                      value="1"
                      required
                      className="w-4 h-4 rounded accent-brand-green"
                    />
                    Use this key for my admin account
                  </label>
                </>
              )}
              <button
                type="submit"
                disabled={isSubmitting}
                className={authButtonPlain}
              >
                {isSubmitting ? "Activating…" : `Activate as ${user.email}`}
              </button>
            </Form>
          ) : (
            // Create account & redeem
            <Form method="post" reloadDocument onSubmit={() => setIsSubmitting(true)} className="space-y-4">
              <input type="hidden" name="key" value={key} />
              <p className="text-sm">
                Create an account to access your course:
              </p>
              <div>
                <label className={`${authLabel} mb-2`}>
                  Full Name
                </label>
                <input
                  name="name"
                  type="text"
                  required
                  className={authInput}
                  placeholder="Jane Smith"
                />
              </div>
              <div>
                <label className={`${authLabel} mb-2`}>
                  Email
                </label>
                <input
                  name="email"
                  type="email"
                  defaultValue={prefillEmail}
                  required
                  readOnly={invited}
                  className={`${authInput} ${invited ? "opacity-75" : ""}`}
                  placeholder="you@example.com"
                />
                {invited && (
                  <p className={`mt-1.5 ${authHint}`}>Your invitation only works with this email address.</p>
                )}
              </div>
              <div>
                <label className={`${authLabel} mb-2`}>
                  Password
                </label>
                <input
                  name="password"
                  type="password"
                  required
                  minLength={8}
                  className={authInput}
                  placeholder="Min. 8 characters"
                />
              </div>
              <button
                type="submit"
                disabled={isSubmitting}
                className={authButton}
              >
                {isSubmitting
                  ? "Activating…"
                  : "Create account & activate course"}
              </button>
              <p className="text-center text-sm">
                Already have an account?{" "}
                <Link
                  to={`/auth/login?redirect=${encodeURIComponent(`/redeem?key=${encodeURIComponent(key)}`)}`}
                  className={authLink}
                >
                  Sign in
                </Link>
              </p>
            </Form>
          )}
        </div>
      )}

      {status && status !== "PENDING" && (
        <div className="text-center space-y-3">
          <AlertCircle className="mx-auto h-10 w-10 text-red-700" />
          <p className="font-bold text-[#0e2341]">
            {status === "REVOKED"
              ? "This license has been revoked."
              : "This license has already been redeemed."}
          </p>
          <Link
            to="/auth/login"
            className={`inline-block text-sm ${authLink}`}
          >
            Sign into your account →
          </Link>
        </div>
      )}
    </AuthShell>
  );
}
