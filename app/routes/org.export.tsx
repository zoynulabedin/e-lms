import type { LoaderFunctionArgs } from "react-router";
import { requireUser } from "../utils/auth.server";
import { csvCell } from "../utils/csv";
import { learnersByName } from "../utils/org-inventory";
import { loader as portalLoader } from "./org";

/**
 * GET /org/export?report=inventory|learners|orders&<page filters>
 * The rows an organization manager sees on Manage Licenses or Orders. They come
 * from the portal's own loader, so the file has the same membership check,
 * filters and organization scope as the page.
 */
export async function loader(args: LoaderFunctionArgs) {
  const url = new URL(args.request.url);
  const report = url.searchParams.get("report");
  if (report !== "inventory" && report !== "learners" && report !== "orders") {
    throw new Response("Unknown report", { status: 404 });
  }
  const section = report === "orders" ? "orders" : "licenses";
  // After a sign-in, land on the page, not on a download.
  await requireUser(args.request, { returnTo: `/org/${section}` });
  if (report === "learners") url.searchParams.set("tab", report);
  const view = await portalLoader({ ...args, request: new Request(url, args.request), params: { section } });

  let rows: unknown[][];
  if (view.section === "orders") {
    rows = [
      ["Order", "Order Date", "Course", "Status", "Issued", "Available", "Invited", "Active", "Revoked"],
      ...view.history.rows.map((o) => [
        o.number, day(o.date), o.title, o.status, o.issued, o.available, o.invited, o.active, o.revoked,
      ]),
    ];
  } else if (view.section === "licenses" && report === "learners") {
    rows = [
      ["Learner", "Email", "Course", "Bundle", "Order", "Status", "Invited / Activated", "Progress %", "Completed", "Last Activity"],
      ...learnersByName(view.licenses).map((l) => [
        l.name, l.email, l.course, l.bundle, l.order, label(l.state), l.state === "REVOKED" ? "" : day(l.since),
        l.state === "ACTIVE" ? l.progress?.completionPercent ?? 0 : "",
        day(l.progress?.completedAt), day(l.progress?.lastAccessedAt),
      ]),
    ];
  } else if (view.section === "licenses") {
    rows = [
      ["License", "Order", "Order Date", "Course", "Bundle", "Assigned Learner", "Email", "Status"],
      // Full keys stay on the page: a file is easily passed on, and an unused key works for whoever has it.
      ...view.licenses.map((l) => [`LIC-••••-••••-${l.key?.slice(-4)}`, l.order, day(l.date), l.course, l.bundle, l.name, l.email, label(l.state)]),
    ];
  } else {
    throw new Response("Unknown report", { status: 404 });
  }

  const name = report === "inventory" ? "licenses" : report;
  // The byte order mark lets Excel read accented names.
  return new Response("\uFEFF" + rows.map((row) => row.map(csvCell).join(",")).join("\n"), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${name}-${day(new Date())}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}

const day = (date: Date | null | undefined) => date?.toISOString().slice(0, 10) ?? "";
const label = (state: string) => state[0] + state.slice(1).toLowerCase();
