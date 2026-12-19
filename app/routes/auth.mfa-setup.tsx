import { data, redirect, Form, Link, useActionData, useLoaderData, useNavigation } from "react-router";
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "react-router";
import { KeyRound } from "lucide-react";
import { prisma } from "../utils/db.server";
import { getSessionUser, createSession, createSessionCookie, DeviceLimitError } from "../utils/auth.server";
import {
  readPending,
  clearPendingCookie,
  generateTotpSecret,
  encryptSecret,
  decryptSecret,
  otpauthUri,
  qrSvg,
  formatSecret,
  matchTotp,
  issueRecoveryCodes,
  trustThisDevice,
} from "../utils/mfa.server";
import { rateLimitResponse, recordFailure } from "../utils/rate-limit.server";
import { landingFor } from "../utils/sign-in.server";
import { AuthShell, authButton, authCodeInput, authError, authWarning } from "../components/AuthShell";

/**
 * Authenticator set-up. Reached
 *  - during sign-in by an admin without one (pending sign-in "mfa_setup"):
 *    admins are never let in on a password alone; or
 *  - by a signed-in account without one (requireAdmin sends admins here).
 * Learners turn it on from their Settings page instead.
 */

export const meta: MetaFunction = () => [{ title: "Set up two-step verification" }];

// After a successful set-up the loader would redirect away (MFA is now on)
// before the one-time recovery codes are ever shown, so it doesn't re-run.
export function shouldRevalidate({
  actionResult,
  defaultShouldRevalidate,
}: {
  actionResult?: unknown;
  defaultShouldRevalidate: boolean;
}) {
  if (actionResult && typeof actionResult === "object" && "codes" in actionResult) return false;
  return defaultShouldRevalidate;
}

async function whoIsSettingUp(request: Request) {
  const pending = readPending(request);
  if (pending?.purpose === "mfa_setup") return { userId: pending.userId, mode: "pending" as const, next: pending.redirectTo };
  const session = await getSessionUser(request);
  if (!session) return null;
  return { userId: session.id, mode: "session" as const, next: "" };
}

export async function loader({ request }: LoaderFunctionArgs) {
  const who = await whoIsSettingUp(request);
  if (!who) throw redirect("/auth/login");
  const user = await prisma.user.findUnique({
    where: { id: who.userId },
    select: { email: true, role: true, mfaSecret: true, mfaEnabledAt: true },
  });
  if (!user) throw redirect("/auth/login");
  if (user.mfaEnabledAt) throw redirect(landingFor(user.role));

  // Keep a secret that was generated but not confirmed yet, so reloading the
  // page doesn't invalidate a QR code already scanned.
  let secret = user.mfaSecret ? decryptSecret(user.mfaSecret) : null;
  if (!secret) {
    secret = generateTotpSecret();
    await prisma.user.update({ where: { id: who.userId }, data: { mfaSecret: encryptSecret(secret), mfaLastStep: null } });
  }
  return {
    email: user.email,
    isAdmin: user.role === "ADMIN",
    qr: await qrSvg(otpauthUri(secret, user.email)),
    manualKey: formatSecret(secret),
  };
}

export async function action({ request }: ActionFunctionArgs) {
  const who = await whoIsSettingUp(request);
  if (!who) return data({ error: "Your sign-in timed out. Please sign in again." }, { status: 401 });
  const limited = rateLimitResponse("mfa_verify", request, who.userId);
  if (limited) return data({ error: "Too many wrong codes. Please wait 15 minutes and try again." }, { status: 429 });

  const user = await prisma.user.findUnique({
    where: { id: who.userId },
    select: { id: true, email: true, role: true, mfaSecret: true, mfaEnabledAt: true },
  });
  const secret = user?.mfaSecret ? decryptSecret(user.mfaSecret) : null;
  if (!user || !secret) return data({ error: "Set-up expired. Reload the page and scan the new code." }, { status: 400 });
  if (user.mfaEnabledAt) return redirect(landingFor(user.role));

  const form = await request.formData();
  const step = matchTotp(secret, String(form.get("code") || ""), null);
  if (step === null) {
    recordFailure("mfa_verify", request, user.id);
    return data({ error: "That code is not correct. Check the time on your phone is set automatically, then try the newest code." }, { status: 400 });
  }
  await prisma.user.update({ where: { id: user.id }, data: { mfaEnabledAt: new Date(), mfaLastStep: step } });
  const codes = await issueRecoveryCodes(user.id);
  console.warn(`[mfa] two-step verification turned on for ${user.email}`);

  const next = who.next || `${landingFor(user.role)}${user.role === "ADMIN" ? "?toast=welcome" : ""}`;
  if (who.mode === "session") return data({ codes, next });

  // Finishing a sign-in: the session starts now; the codes are shown first.
  const headers = new Headers();
  headers.append("Set-Cookie", clearPendingCookie());
  headers.append("Set-Cookie", await trustThisDevice(request, user.id));
  try {
    headers.append("Set-Cookie", createSessionCookie(await createSession(user.id, user.role, request)));
    return data({ codes, next }, { headers });
  } catch (e) {
    if (e instanceof DeviceLimitError) {
      return data(
        {
          codes,
          next: "/auth/login",
          warning: `Two-step verification is on, but this account is already signed in on ${e.limit} device(s). Sign out on one of them, then sign in again.`,
        },
        { headers },
      );
    }
    throw e;
  }
}

export default function MfaSetup() {
  const { email, isAdmin, qr, manualKey } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>() as { error?: string; codes?: string[]; next?: string; warning?: string } | undefined;
  const nav = useNavigation();
  const busy = nav.state !== "idle";

  return (
    <AuthShell
      wide
      title="Set up two-step verification"
      subtitle={
        <>
          {isAdmin
            ? "Administrator accounts must use an authenticator app in addition to the password."
            : "Protect your account with an authenticator app."}{" "}
          <span className="text-slate-600">({email})</span>
        </>
      }
    >
      <div className="space-y-5">
        {result?.codes ? (
          <>
            <p className="flex items-center gap-2 font-bold text-[#0e2341]"><KeyRound size={17} /> Save your recovery codes</p>
            <p className="text-sm">
              If you lose your phone, each of these codes lets you sign in once. Store them somewhere safe - they are shown only now.
            </p>
            <ul className="grid grid-cols-2 gap-2 rounded-lg border border-[#d4cec8] bg-white/70 p-4 font-mono text-sm text-slate-800">
              {result.codes.map((c) => <li key={c}>{c}</li>)}
            </ul>
            {result.warning && <p role="alert" className={authWarning}>{result.warning}</p>}
            <Link to={result.next ?? "/"} className={authButton}>
              I've saved them - continue
            </Link>
          </>
        ) : (
          <>
            <ol className="list-decimal space-y-1 pl-5 text-sm">
              <li>Install Google Authenticator on your phone (or another authenticator app, such as Microsoft Authenticator or 1Password).</li>
              <li>In the app, tap + and scan this QR code, or type the key below.</li>
              <li>Enter the 6-digit Google Authenticator code the app shows for Teach Me Like a Tot.</li>
            </ol>
            <div className="flex flex-col items-center gap-3">
              <div className="h-[200px] w-[200px] rounded-lg bg-white p-2" aria-label="QR code for your authenticator app" dangerouslySetInnerHTML={{ __html: qr }} />
              <p className="text-center text-xs text-slate-600">Key: <span data-testid="mfa-key" className="font-mono text-slate-800 select-all">{manualKey}</span></p>
            </div>
            {result?.error && <div role="alert" className={authError}>{result.error}</div>}
            <Form method="post" className="space-y-3">
              <input
                name="code"
                required
                autoComplete="one-time-code"
                inputMode="numeric"
                maxLength={6}
                placeholder="123456"
                aria-label="6-digit Google Authenticator code"
                className={authCodeInput}
              />
              <button type="submit" disabled={busy} className={authButton}>
                {busy ? "Checking…" : "Turn on two-step verification"}
              </button>
            </Form>
          </>
        )}
      </div>
    </AuthShell>
  );
}
