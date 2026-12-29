import { useEffect, useRef, useState, type ReactNode } from "react";
import { Form, NavLink } from "react-router";
import { LogOut, Menu, X, type LucideIcon } from "lucide-react";

type Props = {
  items: { to: string; label: string; icon: LucideIcon; end?: boolean }[];
  children: ReactNode;
} & (
  | { admin: true; organization?: never }
  | { organization: string; admin?: never }
);

export function DashboardShell({ items, children, admin, organization }: Props) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const active = admin ? "bg-[#214f78]" : "bg-[#2b62b5]";
  const closeMenu = () => setMobileOpen(false);
  const portal = admin ? "Platform admin" : "Organization portal";

  // Opening the menu moves the focus into it; Escape, or leaving it, closes it.
  // So does turning a phone sideways, where the menu has its own column.
  const menu = useRef<HTMLElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!mobileOpen) return;
    menu.current?.querySelector("button")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setMobileOpen(false);
      opener.current?.focus();
    };
    const wide = window.matchMedia("(min-width: 48rem)");
    document.addEventListener("keydown", onKey);
    wide.addEventListener("change", closeMenu);
    return () => {
      document.removeEventListener("keydown", onKey);
      wide.removeEventListener("change", closeMenu);
    };
  }, [mobileOpen]);

  return (
    <div className="flex min-h-screen bg-brand-beige [color-scheme:light]">
      {mobileOpen && (
        <div className="fixed inset-0 bg-black/40 z-40 md:hidden" onClick={closeMenu} />
      )}
      <aside
        id="dashboard-menu"
        ref={menu}
        onBlur={(e) => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) closeMenu(); }}
        className={`fixed inset-y-0 left-0 z-50 md:sticky md:top-0 md:h-screen md:z-auto w-60 shrink-0 bg-[#062642] text-white flex flex-col md:visible md:translate-x-0 ${
          mobileOpen ? "visible translate-x-0" : "invisible -translate-x-full"
        }`}
      >
        <div className="p-4 pb-2">
          <div className="flex items-center gap-2">
            {/* The client's final logo, for the organization portal; it has no margin of its own. */}
            {organization
              ? <img src="/ig-logo-official.png" alt="Instructional Graphics LLC" className="min-w-0 flex-1 rounded-lg bg-white px-4 py-2.5" />
              : <img src="/ig-logo.jpg" alt="Instructional Graphics LLC" className="min-w-0 flex-1 rounded-lg bg-white px-2 py-1.5" />}
            <button type="button" aria-label="Close menu" className="-mr-2 p-2.5 md:hidden" onClick={closeMenu}>
              <X size={18} />
            </button>
          </div>
          <p className="mt-3 px-2 text-xs font-semibold uppercase tracking-wider">{portal}</p>
        </div>
        <nav aria-label={portal} className="flex-1 px-3 py-2 space-y-0.5 overflow-y-auto">
          {items.map(({ to, label, icon: Icon, end }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              onClick={closeMenu}
              className={({ isActive }) =>
                `flex items-center gap-3 px-3 py-1.5 rounded-lg text-base transition-colors ${
                  isActive ? `${active} text-white font-semibold` : "text-white/90 hover:bg-white/10"
                }`
              }
            >
              <Icon size={18} /> {label}
            </NavLink>
          ))}
        </nav>

        <div className="px-3 py-5">
          <Form method="post" action="/auth/logout">
            <button type="submit" className="w-full flex items-center gap-3 hover:bg-white/10 px-3 py-1.5 rounded-lg">
              <LogOut size={18} /> Sign out
            </button>
          </Form>
        </div>
      </aside>
      <div className="flex-1 min-w-0">
        <header className="sticky top-0 z-30 h-14 bg-white border-b border-gray-200 flex items-center gap-4 px-5 text-brand-navy">
          <button
            ref={opener}
            type="button"
            className="-m-3 p-3 md:hidden"
            aria-label="Open menu"
            aria-controls="dashboard-menu"
            aria-expanded={mobileOpen}
            onClick={() => setMobileOpen(true)}
          >
            <Menu size={20} />
          </button>
          <span className="font-bold truncate">{organization ?? "Instructional Graphics LLC"}</span>
          <span className="ml-auto hidden shrink-0 whitespace-nowrap font-semibold text-sm sm:block">{admin ? "Platform admin" : "Organization manager"}</span>
        </header>
        <main className="p-4 sm:p-6">{children}</main>
      </div>
    </div>
  );
}
