import { Outlet } from "react-router";
import { Toast } from "../components/Toast";
import { DashboardShell } from "../components/DashboardShell";
import type { LinksFunction, LoaderFunctionArgs, MetaFunction } from "react-router";
import { requireAdmin } from "../utils/auth.server";
import {
  LayoutDashboard,
  BookText,
  Key,
  Settings,
  Users,
  BarChart2,
  Globe,
  Shield,
  HelpCircle,
  MessageSquare,
  Youtube,
  Award,
  ShoppingBag,
  Building2,
} from "lucide-react";

export async function loader({ request }: LoaderFunctionArgs) {
  await requireAdmin(request);
  return null;
}

const navItems = [
  { to: "/", label: "Dashboard", icon: LayoutDashboard, end: true },
  { to: "/courses", label: "Courses", icon: BookText },
  { to: "/licenses", label: "License Keys", icon: Key },
  { to: "/orders", label: "Orders", icon: ShoppingBag },
  { to: "/organizations", label: "Organizations", icon: Building2 },
  { to: "/sessions", label: "Sessions", icon: Shield },
  { to: "/users", label: "Users", icon: Users },
  { to: "/quiz-review", label: "Quiz Review", icon: HelpCircle },
  { to: "/feedback", label: "Feedback", icon: MessageSquare },
  { to: "/watch-videos", label: "Watch & Learn", icon: Youtube },
  { to: "/reports", label: "Reports", icon: BarChart2 },
  { to: "/certificate-design", label: "Certificate", icon: Award },
  { to: "/settings", label: "Settings", icon: Settings },
  { to: "/catalog", label: "Student Catalog", icon: Globe },
];

/** Admin pages carry the IG mark in the browser tab, learner pages keep theirs. */
export const links: LinksFunction = () => [{ rel: "icon", type: "image/png", href: "/ig-icon.png" }];

/** The browser tab's title, for every admin page without its own. */
export const meta: MetaFunction = ({ location }) => {
  const page = navItems.find(({ to, end }) => end ? location.pathname === to : location.pathname.startsWith(to));
  return [{ title: `${page?.label ?? "Admin"} · Instructional Graphics` }];
};

export default function Layout() {
  return (
    <DashboardShell items={navItems} admin>
      <Outlet />
      <Toast />
    </DashboardShell>
  );
}
