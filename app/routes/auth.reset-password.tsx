import { redirect, data } from "react-router";
import {
  Form,
  Link,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import type { LoaderFunctionArgs, ActionFunctionArgs } from "react-router";
import { prisma } from "../utils/db.server";
import { hashPassword, hashToken } from "../utils/auth.server";
import { rateLimitResponse, recordFailure } from "../utils/rate-limit.server";
import { Eye, EyeOff } from "lucide-react";
import { AuthShell, authButton, authError, authInput, authLabel, authLink } from "../components/AuthShell";
import { useState } from "react";

export async function loader({ request }: LoaderFunctionArgs) {
  const url = new URL(request.url);
  const token = url.searchParams.get("token");
  if (!token) return data({ valid: false, token: "" });

  const reset = await prisma.passwordReset.findUnique({ where: { token: hashToken(token) } });
  if (!reset || reset.expiresAt < new Date()) {
    return data({ valid: false, token });
  }

  return data({ valid: true, token });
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

  return redirect("/auth/login?reset=1");
}

export default function ResetPassword() {
  const { valid, token } = useLoaderData<typeof loader>();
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
