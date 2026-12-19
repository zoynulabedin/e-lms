import { data, redirect, Form, Link, useActionData, useLoaderData, useNavigation } from "react-router";
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "react-router";
import { MailCheck } from "lucide-react";
import { prisma } from "../utils/db.server";
import { issueReleaseToken, peekReleaseToken, RELEASE_MINUTES } from "../utils/mfa.server";
import { sendReleaseDevicesEmail } from "../utils/email.server";
import { rateLimitResponse, recordAttempt, TOO_MANY_ATTEMPTS } from "../utils/rate-limit.server";
import { AuthShell, authButton, authError, authInput, authLabel, authLink } from "../components/AuthShell";

/**
 * Device limit reached: the learner asks for an emailed link that signs out
 * every device on the account. Opening the link and confirming ends all
 * sessions; the learner then signs in normally on the device they want (so the
 * password, two-step verification and new-device checks all still apply - this
 * link never signs anyone in). An admin can do the same from Sessions / Users.
 */

export const meta: MetaFunction = () => [{ title: "Sign out your other devices" }];

export async function loader({ request }: LoaderFunctionArgs) {
  const token = new URL(request.url).searchParams.get("token") || "";
  // The link lifetime goes to the page as data: mfa.server is server-only.
  if (!token) return { mode: "request" as const, valid: false, token: "", releaseMinutes: RELEASE_MINUTES };
  return { mode: "confirm" as const, valid: !!(await peekReleaseToken(token)), token, releaseMinutes: RELEASE_MINUTES };
}

export async function action({ request }: ActionFunctionArgs) {
  const form = await request.formData();
  const intent = String(form.get("intent") || "");

  if (intent === "request") {
    const email = String(form.get("email") || "").trim().toLowerCase();
    if (!email) return data({ error: "Enter your email address." }, { status: 400 });
    const limited = rateLimitResponse("device_email", request, email);
    if (limited) return data({ error: TOO_MANY_ATTEMPTS }, { status: 429 });
    recordAttempt("device_email", request, email);
    const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    // Same answer whether or not the account exists (no account discovery).
    if (user) {
      const token = await issueReleaseToken(user.id);
      const sent = await sendReleaseDevicesEmail({ to: email, token });
      if (!sent.ok) console.error(`[release-devices] email to ${email} failed: ${sent.error}`);
    }
    return data({ sent: true });
  }

  if (intent === "confirm") {
    const token = String(form.get("token") || "");
    const found = await peekReleaseToken(token);
    if (!found) return data({ error: "This link has expired or was already used.", expired: true }, { status: 400 });
    const done = await prisma.$transaction(async (tx) => {
      const used = await tx.authToken.updateMany({ where: { id: found.id, usedAt: null }, data: { usedAt: new Date() } });
      if (used.count === 0) return false;
      await tx.userSession.updateMany({ where: { userId: found.userId, isActive: true }, data: { isActive: false } });
      return true;
    });
    if (!done) return data({ error: "This link has expired or was already used.", expired: true }, { status: 400 });
    console.warn(`[release-devices] all sessions of user ${found.userId} ended via emailed link`);
    return redirect("/auth/login?released=1");
  }

  return data({ error: "Unknown action." }, { status: 400 });
}

export default function ReleaseDevices() {
  const { mode, valid, token, releaseMinutes } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>() as { sent?: boolean; error?: string; expired?: boolean } | undefined;
  const nav = useNavigation();
  const busy = nav.state !== "idle";

  // A dead link offers a new one right here: the sign-in page only shows that
  // option while the device limit is refusing a sign-in.
  const deadLink = mode === "confirm" && (!valid || !!result?.expired);

  return (
    <AuthShell title="Sign out your other devices">
      <div className="space-y-5 text-[15px]">
        {result?.error && !result.expired && <div role="alert" className={authError}>{result.error}</div>}
        {result?.sent ? (
          <p role="status" className="flex items-start gap-3">
            <MailCheck className="mt-0.5 h-6 w-6 shrink-0 text-brand-green" />
            <span>
              If that email belongs to an account, a link is on its way. It works once and expires in {releaseMinutes} minutes.
              Open it on any device, confirm, then sign in here.
            </span>
          </p>
        ) : mode === "confirm" && !deadLink ? (
          <>
            <p>This signs your account out on <strong>every</strong> device. You can then sign in on the device you want to use.</p>
            <Form method="post">
              <input type="hidden" name="intent" value="confirm" />
              <input type="hidden" name="token" value={token} />
              <button type="submit" disabled={busy} className={authButton}>
                Sign out all my devices
              </button>
            </Form>
          </>
        ) : (
          <>
            {deadLink && (
              <div role="alert" className={authError}>
                This link has expired or was already used. If your devices are already signed out, just sign in. Otherwise,
                enter your email for a new link.
              </div>
            )}
            <Form method="post" className="space-y-4">
              <input type="hidden" name="intent" value="request" />
              <label htmlFor="email" className={authLabel}>Email address</label>
              <input id="email" name="email" type="email" autoComplete="email" required placeholder="Enter your email" className={authInput} />
              <button type="submit" disabled={busy} className={authButton}>
                Email me the link
              </button>
            </Form>
          </>
        )}
        <Link to="/auth/login" className={`block text-center ${authLink}`}>Back to sign in</Link>
      </div>
    </AuthShell>
  );
}
