import type { ReactNode } from "react";
import { Form } from "react-router";
import { ArrowLeft, MonitorSmartphone } from "lucide-react";

/**
 * The look of the approved login mockup, shared by every page a signed-out
 * visitor meets (sign-in, codes, password reset, sign-up, redeem, not found)
 * so none of them drifts back to an older colour scheme.
 */

// ── Design tokens lifted from the approved login mockup ──────────────────────
export const PAGE_BG = "#f6e9dc";
export const CARD_BG = "#faf5ee";
export const FIELD_BORDER = "#d4cec8";
export const NAVY = "#0e2341";
export const GOLD = "#d49f4d";

// Top edge of the navy footer band. Traced from the mockup, normalised to a
// 1526×165 box so it stretches with the viewport (preserveAspectRatio="none").
const CURVE =
  "M0,129 C70,150 130,165 191,165 C330,165 420,155 609,152 C800,150 950,151 1150,149 C1260,146 1330,112 1420,76 C1470,55 1500,25 1526,0";

// ── Class names for the controls inside a card ───────────────────────────────
export const authLabel = "block text-[15px] font-bold text-[#0e2341]";
/** Without a border colour, for fields that turn red on an error. */
export const authInputBase =
  "w-full rounded-[11px] border bg-white/55 px-4 py-3 text-[16px] text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-brand-navy focus:ring-2 focus:ring-brand-navy/20";
export const authInput = `${authInputBase} border-[#d4cec8]`;
export const authCodeInput = `${authInput} text-center text-xl tracking-[0.4em]`;
const buttonBase =
  "block w-full rounded-[11px] bg-[#0e2341] px-4 py-3.5 text-center text-[15px] font-bold text-white transition-opacity hover:opacity-90 disabled:opacity-60";
export const authButton = `${buttonBase} tracking-[0.06em] uppercase`;
/** For a label that must keep its case, such as one with an email address in it. */
export const authButtonPlain = buttonBase;
export const authLink = "font-bold text-brand-green transition-opacity hover:opacity-75";
export const authHint = "text-xs text-slate-600";
export const authError = "rounded-lg border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-700";
export const authInfo = "rounded-lg border border-green-600/20 bg-green-600/10 px-4 py-3 text-sm text-green-800";
export const authWarning = "rounded-lg border border-amber-600/30 bg-amber-50 px-4 py-3 text-sm text-amber-900";

/** Doodles and the sage brush accent behind the page. Needs a `relative` parent. */
export function AuthBackdrop() {
  return (
    <>
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-cover bg-center bg-no-repeat lg:bg-[length:100%_100%]"
        style={{ backgroundImage: "url('/login/bg.png')" }}
      />
      <img
        src="/login/brush.png"
        alt=""
        aria-hidden
        className="pointer-events-none absolute top-0 right-0 w-[46%] max-w-[520px] select-none"
      />
    </>
  );
}

/** The hand-drawn underline below a heading. */
export function AuthSwash() {
  return (
    <svg aria-hidden viewBox="0 0 86 9" className="mt-2.5 h-[9px] w-[70px] lg:w-[86px]" fill="none">
      <path
        d="M1.5 6.2c14-3.6 30-5 43-4.4 13 .6 26 2.4 40 5"
        stroke={GOLD}
        strokeWidth="3.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Navy footer band with its wave; `children` sit above the link to the website. */
export function AuthFooter({ children }: { children?: ReactNode }) {
  return (
    <footer className="relative z-20 mt-auto">
      <svg
        aria-hidden
        viewBox="0 0 1526 165"
        preserveAspectRatio="none"
        // Decorative wave that rises above the footer over the bottom of the
        // card: it must not swallow clicks on "Create an account".
        className="pointer-events-none absolute bottom-full left-0 h-[62px] w-full sm:h-[110px] lg:h-[165px]"
      >
        <path d={`${CURVE} L1526,165 L0,165 Z`} fill={NAVY} />
        <path d={CURVE} fill="none" stroke={GOLD} strokeWidth="4" />
      </svg>

      <div style={{ backgroundColor: NAVY }} className="px-4 pt-4 pb-6 lg:pt-6 lg:pb-7">
        {children}
        <div className={`text-center ${children ? "mt-5 lg:mt-4" : ""}`}>
          <a
            href="https://www.teachmelikeatot.org"
            className="inline-flex items-center gap-2.5 text-[15px] transition-opacity hover:opacity-75 lg:text-[18px]"
            style={{ color: GOLD }}
          >
            <ArrowLeft size={20} strokeWidth={2.2} />
            Back to Teach Me Like a Tot
          </a>
        </div>
      </div>
    </footer>
  );
}

/** A whole page: backdrop, logo, heading, one card and the footer. */
export function AuthShell({
  title,
  subtitle,
  wide = false,
  children,
}: {
  title: string;
  subtitle?: ReactNode;
  /** A wider card, for pages with more than a couple of fields. */
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="relative flex min-h-screen flex-col overflow-hidden" style={{ backgroundColor: PAGE_BG }}>
      <AuthBackdrop />
      {/* Bottom padding clears the footer's wave, so it never covers the card. */}
      <main className="relative z-20 flex flex-1 flex-col items-center px-4 pt-8 pb-[86px] sm:pb-[134px] lg:pb-[180px]">
        <img src="/login/logo.png" alt="Teach Me Like a Tot" className="w-[150px] select-none sm:w-[170px]" />
        <h1
          className="mt-3 text-center text-[30px] leading-[1.1] font-extrabold tracking-[-0.02em] sm:text-[40px]"
          style={{ color: NAVY }}
        >
          {title}
        </h1>
        {subtitle && <p className="mt-2 max-w-[520px] text-center text-[15px] text-slate-700 sm:text-[17px]">{subtitle}</p>}
        <AuthSwash />
        <div
          className={`mt-6 w-full rounded-[26px] px-6 py-7 text-slate-700 shadow-[0_18px_50px_-12px_rgba(29,55,95,0.18)] sm:px-9 sm:py-8 ${
            wide ? "max-w-[560px]" : "max-w-[480px]"
          }`}
          style={{ backgroundColor: CARD_BG }}
        >
          {children}
        </div>
      </main>
      <AuthFooter />
    </div>
  );
}

/**
 * Device limit reached: says so plainly, lists the devices, and offers the
 * emailed release link (a form of its own, so never nest this in a form).
 */
export function DeviceLimitNotice({
  message,
  email,
  devices,
}: {
  message?: string;
  email: string;
  devices: Array<{ label: string; lastActiveAt: string }>;
}) {
  return (
    <div role="alert" className="rounded-xl border border-amber-600/30 bg-amber-50 px-4 py-4 text-sm text-amber-900">
      <p className="flex items-center gap-2 font-bold">
        <MonitorSmartphone size={17} className="shrink-0" /> Device limit reached
      </p>
      <p className="mt-2">{message}</p>
      {devices.length > 0 && (
        <ul className="mt-2 list-disc pl-5 text-amber-900/90">
          {devices.map((d, i) => (
            <li key={i}>
              {d.label} <span className="text-amber-800/70">(last active {new Date(d.lastActiveAt).toLocaleString()})</span>
            </li>
          ))}
        </ul>
      )}
      <Form method="post" action="/auth/release-devices" reloadDocument className="mt-3">
        <input type="hidden" name="intent" value="request" />
        <input type="hidden" name="email" value={email} />
        <button type="submit" className="rounded-lg bg-amber-700 px-4 py-2 text-sm font-semibold text-white hover:bg-amber-800">
          Email me a link to sign out my other devices
        </button>
      </Form>
    </div>
  );
}
