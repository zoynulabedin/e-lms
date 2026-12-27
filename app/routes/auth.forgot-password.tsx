import { data } from "react-router";
import { Form, Link, useActionData, useLoaderData, useNavigation } from "react-router";
import type { ActionFunctionArgs, MetaFunction } from "react-router";
import { prisma } from "../utils/db.server";
import { sendNoAccountEmail, sendPasswordResetEmail, SUPPORT_EMAIL_ADDRESS } from "../utils/email.server";
import { hashToken } from "../utils/auth.server";
import { rateLimitResponse, recordAttempt } from "../utils/rate-limit.server";
import crypto from "crypto";
import { Mail } from "lucide-react";
import { AuthShell, authButton, authError, authInput, authLabel, authLink } from "../components/AuthShell";

/** Stores a fresh reset token and emails the link. Never throws. */
async function issuePasswordReset(userId: string, email: string) {
  try {
    // The raw token goes in the email only; the DB keeps a SHA-256 of it so a
    // leaked backup / log can't be replayed as a live reset link.
    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    await prisma.$transaction([
      prisma.passwordReset.deleteMany({ where: { userId } }),
      prisma.passwordReset.create({
        data: { userId, token: hashToken(token), expiresAt },
      }),
    ]);
    const sent = await sendPasswordResetEmail({ to: email, token });
    if (!sent.ok) {
      console.error(`[forgot-password] reset email for user ${userId} failed: ${sent.error}`);
    }
  } catch (err) {
    console.error(`[forgot-password] could not issue a reset for user ${userId}:`, err);
  }
}

/**
 * An organization's contact without an account (it was deleted, or never made)
 * would wait for a link that cannot come. The page must not say so, but an
 * email to that mailbox can. It gives no access: that is for an admin to do.
 * Any other unknown address gets nothing. Never throws.
 */
async function explainNoAccount(email: string) {
  try {
    const organization = await prisma.organization.findFirst({
      where: { OR: [{ contactEmail: email }, { additionalContacts: { has: email } }] },
      select: { id: true, name: true },
    });
    if (!organization) return;
    console.warn(`[forgot-password] a contact of organization ${organization.id} has no account to reset`);
    await sendNoAccountEmail({ to: email, orgName: organization.name });
  } catch (err) {
    console.error("[forgot-password] could not look up an address without an account:", err);
  }
}

export const meta: MetaFunction = () => [{ title: "Reset your password" }];

export const loader = () => ({ supportEmail: SUPPORT_EMAIL_ADDRESS });

export async function action({ request }: ActionFunctionArgs) {
  const formData = await request.formData();
  const email = String(formData.get("email") || "")
    .trim()
    .toLowerCase();

  if (!email) {
    return data({ error: "Email is required." }, { status: 400 });
  }
  const limited = rateLimitResponse("forgot_password", request, email);
  if (limited) return limited;
  recordAttempt("forgot_password", request, email);

  const user = await prisma.user.findUnique({ where: { email } });

  // Always return success to prevent email enumeration. Not awaited: the DB
  // write and the Resend round trip happen only for addresses we know, so
  // waiting for them would let response time reveal who is registered.
  void (user ? issuePasswordReset(user.id, email) : explainNoAccount(email));

  return data({ success: true });
}

export default function ForgotPassword() {
  const { supportEmail } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === "submitting";

  return (
    <AuthShell title="Forgot password?" subtitle="Enter your email and we'll send a reset link">
      {actionData && "success" in actionData && actionData.success ? (
        <div role="status" className="space-y-4 text-center">
          <div className="mb-2 inline-flex h-12 w-12 items-center justify-center rounded-full bg-green-600/10">
            <Mail className="h-6 w-6 text-brand-green" />
          </div>
          <p className="font-bold text-[#0e2341]">Check your inbox</p>
          <p className="text-sm">
            If an account with that email exists, we've sent a password
            reset link. Check your spam folder if you don't see it.
          </p>
          <p className="text-sm">
            Nothing after a few minutes? There may be no account for that
            address. Check the spelling, or write to{" "}
            <a href={`mailto:${supportEmail}`} className={`break-words ${authLink}`}>{supportEmail}</a>.
          </p>
          <Link to="/auth/login" className={`inline-block text-sm ${authLink}`}>
            Back to sign in
          </Link>
        </div>
      ) : (
        <Form method="post" className="space-y-5">
          {actionData && "error" in actionData && actionData.error && (
            <div role="alert" className={authError}>{actionData.error}</div>
          )}
          <div>
            <label htmlFor="email" className={`${authLabel} mb-2`}>
              Email address
            </label>
            <input
              id="email"
              name="email"
              type="email"
              autoComplete="email"
              required
              className={authInput}
              placeholder="Enter your email"
            />
          </div>
          <button type="submit" disabled={isSubmitting} className={authButton}>
            {isSubmitting ? "Sending…" : "Send reset link"}
          </button>
          <p className="text-center text-sm">
            <Link to="/auth/login" className={authLink}>
              Back to sign in
            </Link>
          </p>
        </Form>
      )}
    </AuthShell>
  );
}
