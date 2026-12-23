import { redirect, data } from "react-router";
import {
  Form,
  Link,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import type { LoaderFunctionArgs, ActionFunctionArgs, MetaFunction } from "react-router";
import { prisma } from "../utils/db.server";
import { clearSessionCookie, getSessionUser, hashPassword, hashToken, invalidateSession } from "../utils/auth.server";
import { rateLimitResponse, recordFailure } from "../utils/rate-limit.server";
import { Eye, EyeOff } from "lucide-react";
import { AuthShell, authButton, authError, authInfo, authInput, authLabel, authLink } from "../components/AuthShell";
import { useState } from "react";

export const meta: MetaFunction = () => [{ title: "Choose a new password" }];

export async function loader({ request }: LoaderFunctionArgs) {
  const url = new URL(request.url);
  const token = url.searchParams.get("token");
  if (!token) return data({ valid: false, token: "", signedInAs: null });

  const reset = await prisma.passwordReset.findUnique({ where: { token: hashToken(token) } });
  if (!reset || reset.expiresAt < new Date()) {
    return data({ valid: false, token, signedInAs: null });
  }

  // The link can belong to someone other than the person signed in here, e.g.
  // an admin opening the invitation of a manager they just added.
  const current = await getSessionUser(request);
  const signedInAs = current && current.id !== reset.userId ? current.email : null;
  return data({ valid: true, token, signedInAs });
}

export async function action({ request }: ActionFunctionArgs) {
  const formData = await request.formData();
  const token = String(formData.get("token") || "");
  const password = String(formData.get("password") || "");

  if (password.length < 8) {
    return data(
      { error: "Password must be at least 8 characters." },
      { status: 400 },
    );
  }

  const limited = rateLimitResponse("reset_password", request);
  if (limited) return limited;

  const tokenHash = hashToken(token);
  const reset = await prisma.passwordReset.findUnique({ where: { token: tokenHash } });
  if (!reset || reset.expiresAt < new Date()) {
    recordFailure("reset_password", request);
    return data(
      { error: "This reset link has expired or is invalid." },
      { status: 400 },
    );
  }

  const passwordHash = await hashPassword(password);
  // Consume the token exactly once; ONLY the request that actually deleted
  // it may change the password and sign out the existing sessions.
  const applied = await prisma.$transaction(async (tx) => {
    const consumed = await tx.passwordReset.deleteMany({ where: { token: tokenHash } });
    if (consumed.count === 0) return false;
    await tx.user.update({ where: { id: reset.userId }, data: { passwordHash } });
    await tx.userSession.updateMany({ where: { userId: reset.userId, isActive: true }, data: { isActive: false } });
    return true;
  });
  if (!applied) {
    return data({ error: "This reset link has already been used." }, { status: 400 });
  }

  // End whatever session this browser still has. Otherwise the sign-in page
  // would see it and open that account (an admin's dashboard, for instance)
  // instead of asking for the password just set.
  await invalidateSession(request);
  return redirect("/auth/login?reset=1", { headers: { "Set-Cookie": clearSessionCookie() } });
}

export default function ResetPassword() {
  const { valid, token, signedInAs } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === "submitting";
  const [showPw, setShowPw] = useState(false);

  return (
    <AuthShell title="Set new password">
      {!valid ? (
        <div className="space-y-4 text-center">
          <p role="alert" className={authError}>This reset link is invalid or has expired.</p>
          <Link to="/auth/forgot-password" className={`inline-block text-sm ${authLink}`}>
            Request a new link
          </Link>
        </div>
      ) : (
        <Form method="post" className="space-y-5">
          <input type="hidden" name="token" value={token} />
          {actionData?.error && <div role="alert" className={authError}>{actionData.error}</div>}
          {signedInAs && (
            <p className={authInfo}>
              You're signed in as <strong className="break-all">{signedInAs}</strong> in this browser. Saving this
              password signs that account out here, so you can sign in with the new one.
            </p>
          )}
          <div>
            <label htmlFor="password" className={`${authLabel} mb-2`}>
              New Password
            </label>
            <div className="relative">
              <input
                id="password"
                name="password"
                type={showPw ? "text" : "password"}
                autoComplete="new-password"
                required
                minLength={8}
                className={`${authInput} pr-12`}
                placeholder="Min. 8 characters"
              />
              <button
                type="button"
                onClick={() => setShowPw((v) => !v)}
                aria-label={showPw ? "Hide password" : "Show password"}
                className="absolute inset-y-0 right-4 flex items-center text-slate-500 transition-colors hover:text-slate-700"
              >
                {showPw ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </div>
          </div>
          <button type="submit" disabled={isSubmitting} className={authButton}>
            {isSubmitting ? "Updating…" : "Update password"}
          </button>
        </Form>
      )}
    </AuthShell>
  );
}
