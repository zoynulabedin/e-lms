import { Link } from "react-router";
import { HelpCircle, IdCard, LayoutGrid, ShoppingCart } from "lucide-react";
import { DashboardShell } from "./DashboardShell";

/** The menu of the organization portal. */
export const orgNav = [
  { to: "/org", label: "Dashboard", icon: LayoutGrid, end: true },
  { to: "/org/licenses", label: "Manage Licenses", icon: IdCard },
  { to: "/org/orders", label: "Orders", icon: ShoppingCart },
  { to: "/org/help", label: "Help & Support", icon: HelpCircle },
];

/**
 * A wrong or outdated address in the portal, such as a bookmark of an order
 * that is no longer there. The manager keeps the organization's logo and menu.
 */
export function OrgError({ organization, message }: { organization: string; message: string }) {
  return (
    <DashboardShell items={orgNav} organization={organization}>
      <title>{`Page not found · ${organization}`}</title>
      <link rel="icon" type="image/png" href="/ig-icon.png" />
      <div className="text-brand-navy-deeper">
        <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight">Page not found</h1>
        <p className="mt-1 text-sm text-gray-600">{message} The link may be out of date.</p>
        <Link to="/org" className="mt-4 inline-block rounded-lg bg-brand-navy px-5 py-2.5 text-sm font-semibold text-white hover:bg-brand-navy-dark">
          Go to dashboard
        </Link>
      </div>
    </DashboardShell>
  );
}
