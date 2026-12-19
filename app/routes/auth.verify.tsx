import { data, redirect, Form, Link, useActionData, useLoaderData, useNavigation } from "react-router";
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "react-router";
import { useState } from "react";
import { prisma } from "../utils/db.server";
import {
  readPending,
  clearPendingCookie,
  verifyUserTotp,
  undoUserTotp,
  consumeRecoveryCode,
  restoreRecoveryCode,
  consumeNewDeviceCode,
  issueNewDeviceCode,
  trustThisDevice,
} from "../utils/mfa.server";
import { sendNewDeviceCodeEmail } from "../utils/email.server";
import { rateLimitResponse, recordFailure, recordAttempt, TOO_MANY_ATTEMPTS } from "../utils/rate-limit.server";
import { finishSignIn, deviceLimitPayload, DeviceLimitError } from "../utils/sign-in.server";
import {
  AuthShell,
  DeviceLimitNotice,
  authButton,
  authCodeInput,
  authError,
  authHint,
  authInfo,
  authLabel,
  authLink,
} from "../components/AuthShell";

/**
 * Second sign-in step, after a correct password (see utils/sign-in.server.ts):
 *   purpose "mfa"        → code from the authenticator app, or a recovery code
 *   purpose "new_device" → the 6-digit code emailed for an unknown browser
 * Wrong codes are counted per account (5 per 15 minutes); an emailed code dies
 * after 5 wrong tries or 10 minutes; an authenticator code works once.
 */

export const meta: MetaFunction = () => [{ title: "Confirm it's you" }];

function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  return `${local.slice(0, 2)}***@${domain ?? ""}`;
}

export async function loader({ request }: LoaderFunctionArgs) {
  const pending = readPending(request);
  if (!pending || pending.purpose === "mfa_setup") throw redirect("/auth/login");
  const user = await prisma.user.findUnique({ where: { id: pending.userId }, select: { email: true } });
  if (!user) throw redirect("/auth/login");
  return { purpose: pending.purpose, maskedEmail: maskEmail(user.email) };
}

export async function action({ request }: ActionFunctionArgs) {
  const pending = readPending(request);
  if (!pending || pending.purpose === "mfa_setup") {
    return data({ error: "Your sign-in timed out. Please sign in again.", expired: true }, { status: 401 });
  }
  const user = await prisma.user.findUnique({
    where: { id: pending.userId },
    select: { id: true, email: true, role: true, isBanned: true, isSuspended: true },
  });
  if (!user) return data({ error: "Your sign-in timed out. Please sign in again.", expired: true }, { status: 401 });

  const form = await request.formData();
  const intent = String(form.get("intent") || "verify");

  if (intent === "resend" && pending.purpose === "new_device") {
    const limited = rateLimitResponse("device_email", request, user.email);
    if (limited) return data({ error: TOO_MANY_ATTEMPTS }, { status: 429 });
    recordAttempt("device_email", request, user.email);
    const code = await issueNewDeviceCode(user.id);
    const sent = await sendNewDeviceCodeEmail({ to: user.email, code });
    return data(sent.ok ? { info: "A new code is on its way." } : { error: "The email could not be sent. Please try again in a moment." });
  }

  const limited = rateLimitResponse("mfa_verify", request, user.id);
  if (limited) return data({ error: "Too many wrong codes. Please wait 15 minutes and try again." }, { status: 429 });

  const code = String(form.get("code") || "").trim();
  let ok = false;
  if (pending.purpose === "mfa") {
    ok = intent === "recovery" ? await consumeRecoveryCode(user.id, code) : await verifyUserTotp(user.id, code);
  } else {
    const r = await consumeNewDeviceCode(user.id, code);
    if (r === "expired") {
      recordFailure("mfa_verify", request, user.id);
      return data({ error: "That code has expired. Use \"Send a new code\" below." }, { status: 400 });
    }
    ok = r === "ok";
  }
  if (!ok) {
    recordFailure("mfa_verify", request, user.id);
    return data(
      {
        error:
          intent === "recovery"
            ? "That recovery code is not valid or was already used."
            : pending.purpose === "mfa"
              ? "That Google Authenticator code is not correct. Enter the code the app shows right now (it changes every 30 seconds)."
              : "That code is not correct.",
      },
      { status: 400 },
    );
  }
  if (user.isBanned || user.isSuspended) {
    return data({ error: "This account is unavailable. Please contact support." }, { status: 403 });
  }

  // Passed: this browser is now known, so the next sign-in here needs no email code.
  const trusted = await trustThisDevice(request, user.id);
  try {
    return await finishSignIn(request, user, pending.redirectTo, [trusted, clearPendingCookie()]);
  } catch (e) {
    if (e instanceof DeviceLimitError) {
      // Refused, so the code bought nothing: give it back. The learner signs
      // their devices out and comes straight back here, often with the same
      // authenticator code still on screen - and a recovery code is too
      // precious to lose to a full device list.
      if (pending.purpose === "mfa") {
        if (intent === "recovery") await restoreRecoveryCode(user.id, code);
        else await undoUserTotp(user.id, code);
      }
      // This browser did prove itself: keep it trusted, so signing in after
      // the devices are released doesn't need a second emailed code.
      const headers = new Headers();
      headers.append("Set-Cookie", trusted);
      headers.append("Set-Cookie", clearPendingCookie());
      return data(deviceLimitPayload(e, user.email), { status: 403, headers });
    }
    throw e;
  }
}

export default function Verify() {
  const { purpose, maskedEmail } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>() as
    | { error?: string; info?: string; expired?: boolean; deviceLimit?: { email: string; devices: Array<{ label: string; lastActiveAt: string }> } }
    | undefined;
  const nav = useNavigation();
  const busy = nav.state !== "idle";
  const [useRecovery, setUseRecovery] = useState(false);

  return (
    <AuthShell
      title="Confirm it's you"
      subtitle={
        purpose === "mfa"
          ? useRecovery
            ? "Enter one of your recovery codes. Each code works once."
            : "Open Google Authenticator (or the authenticator app you set up) and enter the 6-digit code shown for Teach Me Like a Tot."
          : `This device is new to your account. We emailed a 6-digit code to ${maskedEmail}.`
      }
    >
      {result?.deviceLimit ? (
        <DeviceLimitNotice message={result.error} email={result.deviceLimit.email} devices={result.deviceLimit.devices} />
      ) : (
        <div className="space-y-5">
          {result?.error && (
            <div role="alert" className={authError}>
              {result.error}
              {result.expired && (
                <Link to="/auth/login" className={`mt-1 block ${authLink}`}>Sign in again</Link>
              )}
            </div>
          )}
          {result?.info && <div role="status" className={authInfo}>{result.info}</div>}
          <Form method="post" className="space-y-4">
            <input type="hidden" name="intent" value={useRecovery ? "recovery" : "verify"} />
            <label htmlFor="code" className={authLabel}>
              {useRecovery ? "Recovery code" : purpose === "mfa" ? "Google Authenticator code" : "Code from your email"}
            </label>
            <input
              id="code"
              name="code"
              required
              autoFocus
              autoComplete="one-time-code"
              inputMode={useRecovery ? "text" : "numeric"}
              maxLength={useRecovery ? 16 : 6}
              placeholder={useRecovery ? "XXXXX-XXXXX" : "123456"}
              className={authCodeInput}
            />
            <button type="submit" disabled={busy} className={authButton}>
              {busy ? "Checking…" : "Continue"}
            </button>
          </Form>
          <div className="flex items-center justify-between gap-4 text-sm">
            {purpose === "mfa" ? (
              <button type="button" onClick={() => setUseRecovery((v) => !v)} className={`text-left ${authLink}`}>
                {useRecovery ? "Use my Google Authenticator code" : "Lost your phone? Use a recovery code"}
              </button>
            ) : (
              <Form method="post">
                <input type="hidden" name="intent" value="resend" />
                <button type="submit" disabled={busy} className={authLink}>Send a new code</button>
              </Form>
            )}
            <Link to="/auth/login" className="text-slate-600 hover:text-slate-900">Cancel</Link>
          </div>
          {purpose === "mfa" && (
            <p className={authHint}>
              No phone and no recovery codes? Contact support: an administrator can reset two-step verification after confirming who you are.
            </p>
          )}
        </div>
      )}
    </AuthShell>
  );
}
