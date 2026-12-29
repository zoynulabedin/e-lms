import {
  Form,
  isRouteErrorResponse,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useLocation,
  useNavigate,
} from "react-router";
import { useMemo } from "react";

import type { Route } from "./+types/root";
import "./app.css";
import { AuthShell, authButton, authLink } from "./components/AuthShell";
import { OrgError } from "./components/OrgError";

export function headers() {
  return {
    // 'unsafe-inline' stays for React Router's hydration script; 'unsafe-eval'
    // and the blanket https: script source are gone. frame-ancestors blocks
    // clickjacking, HSTS pins HTTPS, nosniff stops MIME confusion.
    "Content-Security-Policy": [
      "default-src 'self'",
      // challenges.cloudflare.com: the Turnstile check on the sign-up form (only loaded when its keys are set).
      "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://challenges.cloudflare.com",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "img-src 'self' data: blob: https:",
      "media-src 'self' blob: https:",
      "connect-src 'self' https:",
      "font-src 'self' https://fonts.gstatic.com data:",
      "frame-src 'self' https:",
      "frame-ancestors 'none'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join("; "),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "DENY",
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  };
}

/** For the pages that have no title of their own. */
export const meta: Route.MetaFunction = () => [{ title: "Teach Me Like a Tot" }];

export const links: Route.LinksFunction = () => [
  { rel: "preconnect", href: "https://fonts.googleapis.com" },
  {
    rel: "preconnect",
    href: "https://fonts.gstatic.com",
    crossOrigin: "anonymous",
  },
  {
    rel: "stylesheet",
    href: "https://fonts.googleapis.com/css2?family=Inter:ital,opsz,wght@0,14..32,100..900;1,14..32,100..900&family=ADLaM+Display&display=swap",
  },
];

export function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <Meta />
        <Links />
      </head>
      <body>
        {children}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  return <Outlet />;
}

/** Short, readable id so a user can quote it and we can grep the log for it. */
function newErrorId(): string {
  const rnd =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().replace(/-/g, "")
      : Math.random().toString(16).slice(2);
  return rnd.slice(0, 8).toUpperCase();
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  const navigate = useNavigate();
  const location = useLocation();
  // entry.server's handleError already stamped server-thrown errors with an
  // id and logged it; reuse that so the code on screen matches the log line.
  // Errors that never touched the server (render/hydration) get a fresh id.
  const errorId = useMemo(() => {
    const stamped =
      error && typeof error === "object"
        ? (error as { __errorId?: string }).__errorId
        : undefined;
    return stamped ?? newErrorId();
  }, [error]);

  let status = 500;
  let title = "Something went wrong";
  let message = "An unexpected error occurred. Please try again.";
  let showStack = false;
  let stack: string | undefined;
  // Only genuine crashes get an id + log line; 404/403 are normal traffic.
  let isUnexpected = false;
  // The page belongs to another account: offer the way to it.
  let otherAccount = false;

  if (isRouteErrorResponse(error)) {
    status = error.status;
    // Loaders/actions throw data({ message }) or data({ error }) with the
    // human-readable reason - prefer that over a generic line.
    const detail =
      error.data && typeof error.data === "object"
        ? (error.data as { message?: string; error?: string }).message ??
          (error.data as { message?: string; error?: string }).error
        : typeof error.data === "string"
          ? error.data
          : undefined;
    if (error.status === 404) {
      title = "Page not found";
      message = detail || "The page you're looking for doesn't exist or has been moved.";
    } else if (error.status === 401 || error.status === 403) {
      title = "Access denied";
      message = detail || "You don't have permission to view this page.";
      otherAccount = !!(error.data as { otherAccount?: boolean } | null)?.otherAccount;
    } else if (error.status === 429) {
      title = "Slow down";
      message = detail || "Too many requests. Please wait a few minutes and try again.";
    } else if (error.status === 500) {
      title = "Server error";
      message = detail || error.statusText || message;
    } else {
      title = `Error ${error.status}`;
      message = detail || error.statusText || message;
    }
  } else if (error instanceof Error) {
    // Prisma schema-drift errors are a deploy mistake, not a bug: say so
    // plainly rather than "an unexpected error occurred". No data is exposed.
    const code = (error as { code?: string }).code;
    const text = `${error.message} ${(error as { meta?: unknown }).meta ? JSON.stringify((error as { meta?: any }).meta) : ""}`;
    const schemaDrift =
      code === "P2021" ||
      code === "P2022" ||
      /does not exist in the current database|column .* does not exist|relation .* does not exist/i.test(text);

    isUnexpected = !schemaDrift;

    if (schemaDrift) {
      title = "Database is out of date";
      message =
        "The app was deployed but its database migrations have not been applied yet. " +
        "Run `npm run migrate:prod` on the server (or just restart the app — it migrates on boot) and reload this page.";
      showStack = false;
    } else {
      message = import.meta.env.DEV ? error.message : message;
      stack = import.meta.env.DEV ? error.stack : undefined;
      showStack = !!stack;
    }
  }

  // Log once, with enough context to find the request in the host's log.
  // Runs on the server for document requests and in the browser for errors
  // during client-side navigation.
  useMemo(() => {
    if (!isUnexpected) return;
    const stamped =
      error && typeof error === "object" && (error as { __errorId?: string }).__errorId;
    // Server errors are already logged by handleError in entry.server.
    if (stamped) return;
    const where = `${location.pathname}${location.search}`;
    console.error(`[app] ${errorId} error at ${where}:`, error);
  }, [errorId, isUnexpected, location.pathname, location.search, error]);

  // Only the organization portal names an organization, and only to its manager.
  const organization = isRouteErrorResponse(error) && (error.data as { organization?: string } | null)?.organization;
  if (organization) return <OrgError organization={organization} message={message} />;

  return (
    <AuthShell wide title={title} subtitle={message}>
      <title>{title}</title>
      <div className="space-y-5 text-center">
        <p className="text-sm font-bold tracking-[0.06em] text-slate-600 uppercase">Error {status}</p>

        {/* Reference for support */}
        {isUnexpected && (
          <p className="text-xs text-slate-600">
            Reference:{" "}
            <code className="rounded border border-[#d4cec8] bg-white/70 px-1.5 py-0.5 font-mono text-slate-800">
              {errorId}
            </code>
            <span className="mt-1 block">Quote this code when reporting the problem.</span>
          </p>
        )}

        <button type="button" onClick={() => navigate("/")} className={authButton}>
          Go to dashboard
        </button>
        {otherAccount && (
          <Form method="post" action="/auth/logout" reloadDocument>
            <button className={`text-sm ${authLink}`}>Sign out and use another account</button>
          </Form>
        )}
        <button type="button" onClick={() => navigate(-1)} className={`text-sm ${authLink}`}>
          ← Go back
        </button>

        {/* Dev stack trace */}
        {showStack && stack && (
          <details className="text-left">
            <summary className="mb-2 cursor-pointer text-xs text-slate-600 hover:text-slate-900">
              Stack trace (dev only)
            </summary>
            <pre className="overflow-x-auto rounded-lg border border-[#d4cec8] bg-white/70 p-4 text-xs whitespace-pre-wrap text-red-700">
              {stack}
            </pre>
          </details>
        )}
      </div>
    </AuthShell>
  );
}
