import { useEffect, useRef, useState } from "react";
import { Link, Form } from "react-router";
import {
  LayoutDashboard,
  HelpCircle,
  Settings,
  LogOut,
  Key,
  ArrowRight,
  ChevronDown,
  Mail,
  Menu,
  X,
  Award,
} from "lucide-react";

export type StudentNavItem =
  | "dashboard"
  | "resources"
  | "help"
  | "browse"
  | "certificates"
  | "quiz-history"
  | "settings"
  | "signout";

interface StudentSidebarProps {
  user: { name: string; email: string };
  active: StudentNavItem;
}

/** Accounts made from an order carry the email address as their name; that is not a name to greet someone by. */
export const learnerName = (user: { name: string }) => (user.name.includes("@") ? "" : user.name.trim());

/** The company logo in its white box, as in the admin and organization dashboards. */
function Logo({ className, onClick }: { className: string; onClick?: () => void }) {
  return (
    <Link to="/student" onClick={onClick} className={className}>
      <img src="/ig-logo.jpg" alt="Instructional Graphics LLC" className="w-full rounded-lg bg-white px-2 py-1.5" />
    </Link>
  );
}

const Portal = () => <p className="mt-3 px-2 text-xs font-semibold uppercase tracking-wider text-white">Learner portal</p>;

// ── Internal nav item ───────────────────────────────────────────────────────

function NavItem({
  icon: Icon,
  label,
  to,
  active = false,
  disabled = false,
  onClick,
}: {
  icon: React.ElementType;
  label: string;
  to?: string;
  active?: boolean;
  disabled?: boolean;
  onClick?: () => void;
}) {
  if (disabled) {
    return (
      <span
        className={`${NAV_LINK} text-white/35 cursor-not-allowed`}
        title="Coming soon"
      >
        <Icon size={18} />
        {label}
      </span>
    );
  }
  return (
    <Link
      to={to ?? "#"}
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      className={`${NAV_LINK} ${
        active ? "bg-[#2b62b5] text-white font-semibold" : "text-white/90 hover:bg-white/10"
      }`}
    >
      <Icon size={18} />
      {label}
    </Link>
  );
}

// ── Shared sidebar content (desktop aside + mobile drawer) ──────────────────

const NAV_LINK = "w-full flex items-center gap-3 px-3 py-2 rounded-lg text-base transition-colors";

function SidebarContent({
  active,
  onNavigate,
  showSettings = false,
  showCertificates = false,
}: {
  active?: StudentNavItem;
  onNavigate?: () => void;
  /**
   * The mobile drawer has no top-bar profile menu, so it lists Settings - and,
   * when the learner has earned one, Certificates - here instead. The menu
   * itself is deliberately short, like the organization portal's; these two
   * are the phone stand-in for the header menu, not additions to that list.
   */
  showSettings?: boolean;
  showCertificates?: boolean;
}) {
  return (
    <>
      <nav aria-label="Learner portal" className="flex-1 min-h-0 overflow-y-auto px-3 py-2 space-y-0.5">
        <NavItem
          icon={LayoutDashboard}
          label="Dashboard"
          to="/student"
          active={active === "dashboard"}
          onClick={onNavigate}
        />
        <NavItem
          icon={HelpCircle}
          label="Help & Support"
          to="/student/help"
          active={active === "help"}
          onClick={onNavigate}
        />
        {showCertificates && (
          <NavItem
            icon={Award}
            label="My Certificates"
            to="/student/certificates"
            active={active === "certificates"}
            onClick={onNavigate}
          />
        )}
        {showSettings && (
          <NavItem
            icon={Settings}
            label="Settings"
            to="/student/settings"
            active={active === "settings"}
            onClick={onNavigate}
          />
        )}
      </nav>

      {/* License key callout and Sign out, pinned to the bottom */}
      <div className="mt-auto shrink-0 mx-3 rounded-xl bg-brand-mustard/15 border border-brand-mustard/40 p-4">
        <div className="flex items-center gap-2 mb-2">
          <Key size={16} className="text-brand-mustard" />
          <p className="text-sm font-bold text-white">Have a License Key?</p>
        </div>
        <p className="text-xs text-white/70 leading-relaxed mb-3">
          Don't see a course you purchased? Enter your access key to unlock it
          instantly.
        </p>
        <Link
          to="/redeem"
          onClick={onNavigate}
          className="inline-flex items-center justify-center w-full gap-1.5 bg-brand-mustard hover:bg-brand-mustard/90 text-white text-xs font-semibold px-3 py-2 rounded-lg transition-colors"
        >
          Redeem Key
          <ArrowRight size={12} />
        </Link>
      </div>
      <Form method="post" action="/auth/logout" className="shrink-0 px-3 py-4">
        <button type="submit" className={`${NAV_LINK} text-white hover:bg-white/10`}>
          <LogOut size={18} />
          Sign out
        </button>
      </Form>
    </>
  );
}

// ── Desktop sidebar ─────────────────────────────────────────────────────────

export function StudentSidebar({ active }: StudentSidebarProps) {
  return (
    <aside className="hidden lg:flex w-60 shrink-0 h-screen sticky top-0 bg-[#062642] flex-col">
      <div className="p-4 pb-2">
        <Logo className="block" />
        <Portal />
      </div>
      <SidebarContent active={active} />
    </aside>
  );
}

// ── Mobile top bar: logo + hamburger that opens the sidebar as a drawer ─────

export function StudentMobileTopbar({
  active,
  certificatesEnabled = false,
}: { active?: StudentNavItem; certificatesEnabled?: boolean } = {}) {
  const [open, setOpen] = useState(false);

  // Escape closes; lock page scroll while the drawer is open.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [open]);

  return (
    <>
      <div className="lg:hidden bg-[#062642] pl-4 pr-3 py-2 flex items-center justify-between sticky top-0 z-30">
        <Logo className="block w-44" />
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label="Open menu"
          aria-expanded={open}
          aria-controls="student-mobile-nav"
          className="w-11 h-11 -mr-1 rounded-lg flex items-center justify-center text-white/90 hover:bg-white/10 transition-colors"
        >
          <Menu size={24} />
        </button>
      </div>

      {/* Drawer */}
      <div
        className={`lg:hidden fixed inset-0 z-50 ${open ? "" : "pointer-events-none"}`}
        aria-hidden={!open}
      >
        {/* Backdrop */}
        <div
          onClick={() => setOpen(false)}
          className={`absolute inset-0 bg-black/50 transition-opacity duration-200 ${open ? "opacity-100" : "opacity-0"}`}
        />
        {/* Panel */}
        <div
          id="student-mobile-nav"
          role="dialog"
          aria-modal="true"
          aria-label="Menu"
          className={`absolute inset-y-0 left-0 w-[85vw] max-w-xs bg-[#062642] shadow-2xl flex flex-col transition-transform duration-200 ease-out ${
            open ? "translate-x-0" : "-translate-x-full"
          }`}
        >
          <div className="p-4 pb-2">
            <div className="flex items-center gap-2">
              <Logo className="block min-w-0 flex-1" onClick={() => setOpen(false)} />
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Close menu"
                className="-mr-2 w-10 h-10 shrink-0 rounded-lg flex items-center justify-center text-white/80 hover:bg-white/10 transition-colors"
              >
                <X size={22} />
              </button>
            </div>
            <Portal />
          </div>
          <SidebarContent
            active={active}
            onNavigate={() => setOpen(false)}
            showSettings
            showCertificates={certificatesEnabled}
          />
        </div>
      </div>
    </>
  );
}

// ── Top bar with user profile pill (desktop) ────────────────────────────────

export function StudentTopbar({
  user,
  title,
  subtitle,
  organization,
  certificatesEnabled = false,
}: {
  user: { name: string; email: string };
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  /** Shown instead of the learner's own name, for an account that manages an organization. */
  organization?: string | null;
  /**
   * Shows "My Certificates" in the profile menu. It lives here rather than in
   * the left sidebar because that menu is deliberately fixed at two items
   * (Dashboard, Help & Support), and /student/certificates otherwise has no
   * inbound link at all.
   */
  certificatesEnabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  const initials = user.name
    .split(" ")
    .map((p) => p.charAt(0))
    .slice(0, 2)
    .join("")
    .toUpperCase();

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    function handleClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [open]);

  return (
    <div className="hidden lg:flex items-center justify-between gap-4 px-6 py-2 border-b border-gray-200 bg-white sticky top-0 z-20">
      {/* Left: the page's title, or else whose dashboard this is */}
      <div className="min-w-0 flex-1">
        {title ? (
          <h1 className="font-display text-2xl xl:text-3xl text-brand-navy leading-tight truncate">
            {title}
          </h1>
        ) : (
          <p className="font-bold text-brand-navy truncate">
            {organization ?? (learnerName(user) || "Instructional Graphics LLC")}
          </p>
        )}
        {subtitle && (
          <p className="text-black text-sm mt-0.5 truncate">
            {subtitle}
          </p>
        )}
      </div>

      {/* Right: user pill */}
      <div className="shrink-0">
      <div ref={ref} className="relative">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-1.5 bg-white hover:bg-white/80 border border-brand-beige-dark rounded-full pl-1 pr-2 py-1 transition-colors"
          aria-expanded={open}
          aria-haspopup="menu"
          aria-label={user.name}
          title={user.name}
        >
          <div className="w-8 h-8 rounded-full bg-brand-navy text-white flex items-center justify-center font-bold text-xs shrink-0">
            {initials}
          </div>
          <ChevronDown
            size={14}
            className={`text-brand-navy/50 transition-transform ${
              open ? "rotate-180" : ""
            }`}
          />
        </button>

        {open && (
          <div
            role="menu"
            className="absolute right-0 top-full mt-2 w-64 rounded-xl bg-white border border-brand-beige-dark shadow-lg overflow-hidden z-30"
          >
            <div className="px-4 py-3 border-b border-brand-beige-dark bg-brand-beige/40 flex items-center gap-3">
              <div className="w-9 h-9 rounded-full bg-brand-navy text-white flex items-center justify-center font-bold text-sm shrink-0">
                {initials}
              </div>
              <div className="min-w-0">
                <p className="text-sm text-brand-navy truncate flex items-center gap-1.5">
                  <Mail size={13} className="shrink-0 text-brand-navy/60" />
                  {user.email}
                </p>
              </div>
            </div>
            <div className="p-1">
              {certificatesEnabled && (
                <Link
                  to="/student/certificates"
                  role="menuitem"
                  onClick={() => setOpen(false)}
                  className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm text-brand-navy hover:bg-brand-green-dark hover:text-white font-medium transition-colors"
                >
                  <Award size={15} />
                  My Certificates
                </Link>
              )}
              <Link
                to="/student/settings"
                role="menuitem"
                onClick={() => setOpen(false)}
                className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm text-brand-navy hover:bg-brand-green-dark hover:text-white font-medium transition-colors"
              >
                <Settings size={15} />
                Settings
              </Link>
              <Form method="post" action="/auth/logout">
                <button
                  type="submit"
                  role="menuitem"
                  className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm text-brand-navy hover:bg-brand-green-dark hover:text-white font-medium transition-colors"
                >
                  <LogOut size={15} />
                  Sign Out
                </button>
              </Form>
            </div>
          </div>
        )}
        </div>
      </div>
    </div>
  );
}
