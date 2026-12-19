import { data, Link, useLoaderData } from "react-router";
import type { LoaderFunctionArgs } from "react-router";
import { getSessionUser } from "../utils/auth.server";
import { AuthShell, authButton, authLink } from "../components/AuthShell";

/**
 * Catch-all for unknown URLs. Returning (not throwing) a 404 renders this
 * friendly page with the right status code and keeps the server log clean.
 */
export async function loader({ request }: LoaderFunctionArgs) {
  const url = new URL(request.url);
  const user = await getSessionUser(request).catch(() => null);
  return data(
    {
      path: url.pathname,
      home: user ? (user.role === "ADMIN" ? "/" : "/student") : "/auth/login",
    },
    { status: 404 },
  );
}

export function meta() {
  return [{ title: "Page not found" }];
}

export default function NotFound() {
  const { path, home } = useLoaderData<typeof loader>();

  return (
    <AuthShell title="Page not found" subtitle="The page you're looking for doesn't exist or has been moved.">
      <div className="space-y-5 text-center">
        <p className="font-mono text-xs break-all text-slate-600">{path}</p>
        <Link to={home} className={authButton}>
          Go to dashboard
        </Link>
        <Link to="/catalog" className={`inline-block text-sm ${authLink}`}>
          Browse courses
        </Link>
      </div>
    </AuthShell>
  );
}
