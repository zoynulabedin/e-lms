import { Link, useLoaderData, type LoaderFunctionArgs } from "react-router";
import { ArrowRight, Award, BarChart2, Building2, Key, UserPlus, Users } from "lucide-react";
import { Email } from "../components/Email";
import { prisma } from "../utils/db.server";
import { requireAdmin } from "../utils/auth.server";
import { chargebackLabel, isPlaceholderEmail, OPEN_CHARGEBACK, PENDING_CHARGEBACK } from "../utils/license";
import { orderTitles } from "../utils/org-inventory";
import { unmatchedRecords } from "../utils/organizations";
import { OrderNumber } from "../components/OrderNumber";
import { ScrollTable } from "../components/ScrollTable";

export async function loader({ request }: LoaderFunctionArgs) {
  await requireAdmin(request);

  const [learners, orgRecords, statuses, courses, recent, unmappedOrders, missingManagers, ungradedAnswers, chargebacks] =
    await Promise.all([
      prisma.user.count({ where: { role: "STUDENT" } }),
      prisma.organization.findMany({ select: { name: true, shopifyCustomerId: true } }),
      prisma.license.groupBy({ by: ["status"], _count: { _all: true } }),
      prisma.course.findMany({
        select: {
          id: true,
          title: true,
          _count: { select: { enrollments: true, progress: { where: { isCompleted: true } } } },
        },
        orderBy: [{ title: "asc" }, { id: "asc" }],
      }),
      // No organization filter: individual purchases belong here too.
      prisma.shopifyOrder.findMany({
        orderBy: [{ processedAt: "desc" }, { orderId: "desc" }],
        take: 5,
        select: {
          orderId: true,
          orderName: true,
          customerEmail: true,
          organization: { select: { name: true } },
          cancelledAt: true,
          unmappedAt: true,
          financialStatus: true,
          lineItems: true,
        },
      }),
      prisma.shopifyOrder.count({ where: { unmappedAt: { not: null }, cancelledAt: null } }),
      prisma.organization.count({ where: { managers: { none: {} } } }),
      // Quiz Review only lists answers whose question still exists.
      prisma.quizAttemptAnswer.count({ where: { isCorrect: null, questionId: { not: null } } }),
      prisma.shopifyDispute.findMany({ where: PENDING_CHARGEBACK, distinct: ["orderId"], select: { orderId: true } }),
    ]);

  const inventory = { ACTIVE: 0, PENDING: 0, REVOKED: 0 };
  for (const row of statuses) inventory[row.status] = row._count._all;
  const progress = courses.map((c) => ({
    id: c.id,
    title: c.title,
    enrolled: c._count.enrollments,
    completed: c._count.progress,
  }));

  const ids = recent.map((order) => order.orderId);
  const [seats, disputes] = await Promise.all([
    prisma.license.groupBy({
      by: ["shopifyOrderId", "courseId", "status"],
      where: { shopifyOrderId: { in: ids } },
      _count: { _all: true },
    }),
    prisma.shopifyDispute.findMany({
      where: { orderId: { in: ids }, ...OPEN_CHARGEBACK },
      select: { orderId: true, status: true },
    }),
  ]);
  const titles = new Map(courses.map((c) => [c.id, c.title]));
  const orders = recent.map((order) => {
    const groups = seats.filter((group) => group.shopifyOrderId === order.orderId);
    const bought = orderTitles(order.lineItems, titles);
    const keyed = new Set(groups.flatMap((group) => titles.get(group.courseId) ?? []));
    const dispute = disputes.find((d) => d.orderId === order.orderId);
    // Use the Orders page's seat balance and status labels, even when
    // several flags apply to one order.
    const issues: string[] = [];
    if (order.cancelledAt) issues.push("Cancelled");
    else if (order.financialStatus === "refunded") issues.push("Refunded");
    else if (order.financialStatus === "partially_refunded") issues.push("Partially refunded");
    if (dispute) issues.push(chargebackLabel(dispute.status));
    if (order.unmappedAt) issues.push("Needs attention");
    return {
      id: order.orderId,
      number: order.orderName ?? `#${order.orderId}`,
      customer: order.organization?.name ?? (isPlaceholderEmail(order.customerEmail) ? "—" : order.customerEmail),
      courses: (bought.length ? bought : [...keyed]).join(", "),
      seats: groups.reduce((total, g) => total + (g.status === "REVOKED" ? 0 : g._count._all), 0),
      issues,
    };
  });

  return {
    learners, organizations: orgRecords.length, duplicateOrgs: unmatchedRecords(orgRecords).length, inventory, progress, orders,
    unmappedOrders, missingManagers, ungradedAnswers, chargebacks: chargebacks.length,
  };
}

const card = "min-w-0 rounded-xl border border-gray-200 bg-white p-5 shadow-sm";
const heading = "text-xl font-bold text-brand-navy-deeper";
const more = "inline-flex items-center gap-1 text-sm font-semibold text-ig-green hover:underline";
const table = "w-full text-left text-sm [&_th]:px-3 [&_th]:py-2 [&_td]:px-3 [&_td]:py-2.5";
const tableHead = "bg-ig-green/10 text-brand-navy text-xs [&_th:first-child]:rounded-l-md [&_th:last-child]:rounded-r-md";

export default function Dashboard() {
  const { learners, organizations, duplicateOrgs, inventory, progress, orders, unmappedOrders, missingManagers, ungradedAnswers, chargebacks } =
    useLoaderData<typeof loader>();
  const issued = inventory.ACTIVE + inventory.PENDING + inventory.REVOKED;
  const metrics = [
    { label: "Registered learners", value: learners, icon: Users },
    { label: "Organizations", value: organizations, icon: Building2 },
    { label: "Pending licenses", value: inventory.PENDING, icon: Key },
    { label: "Course completions", value: progress.reduce((sum, c) => sum + c.completed, 0), icon: Award },
  ];
  const statuses = [
    { label: "Active", value: inventory.ACTIVE, color: "bg-ig-green" },
    { label: "Pending", value: inventory.PENDING, color: "bg-[#e9b04f]" },
    { label: "Revoked", value: inventory.REVOKED, color: "bg-[#c24b3d]" },
  ];
  const attention = [
    ...(chargebacks ? [{ label: "Open chargebacks", count: chargebacks, to: "/orders?filter=open_disputes" }] : []),
    { label: "Unmatched organization records", count: duplicateOrgs, to: "/organizations?show=unmatched" },
    { label: "Order sync issues", count: unmappedOrders, to: "/orders?filter=attention" },
    { label: "Unassigned managers", count: missingManagers, to: "/organizations?show=unmanaged" },
    { label: "Quiz answers awaiting review", count: ungradedAnswers, to: "/quiz-review" },
  ];

  return (
    <div className="space-y-5 text-brand-navy-deeper tabular-nums">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight">Dashboard</h1>
          <p className="mt-0.5 text-sm text-gray-600">Admin overview</p>
        </div>
        <div className="flex flex-wrap gap-2 text-sm font-semibold">
          <Link
            to="/users"
            className="flex items-center gap-2 rounded-lg border border-gray-200 bg-white px-4 py-2 text-ig-green shadow-sm hover:bg-gray-50"
          >
            <UserPlus size={16} /> Add User
          </Link>
          <a
            href="/reports/export"
            className="flex items-center gap-2 rounded-lg bg-brand-navy px-4 py-2 text-white shadow-sm hover:bg-brand-navy-dark"
          >
            <BarChart2 size={16} /> Export Report
          </a>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {metrics.map(({ label, value, icon: Icon }) => (
          <div key={label} className={`${card} flex items-center gap-3`}>
            <span className="shrink-0 rounded-lg bg-ig-green/10 p-2.5 text-ig-green">
              <Icon size={22} aria-hidden />
            </span>
            <div>
              <p className="text-sm font-semibold">{label}</p>
              <p className="text-3xl font-bold text-ig-green">{value}</p>
            </div>
          </div>
        ))}
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <section className={card}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className={heading}>License inventory</h2>
            <Link to="/licenses" className={more}>View license keys <ArrowRight size={14} /></Link>
          </div>
          <p className="mt-3 text-2xl font-bold text-ig-green">{issued} issued</p>
          <div className="my-3 flex h-4 overflow-hidden rounded-md bg-gray-100" aria-hidden>
            {statuses.map(({ label, value, color }) => (
              <span key={label} className={color} style={{ width: `${issued ? (value / issued) * 100 : 0}%` }} />
            ))}
          </div>
          <dl className="space-y-1 text-sm">
            {statuses.map(({ label, value, color }) => (
              <div key={label} className="flex justify-between">
                <dt className="flex items-center gap-2">
                  <span className={`h-3.5 w-3.5 rounded-sm ${color}`} /> {value} {label}
                </dt>
                <dd className="font-semibold">{value}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-3 text-xs italic text-gray-500">Pending licenses are not in use yet: available or invited.</p>
        </section>

        <section className={card}>
          <h2 className={heading}>Learner progress</h2>
          <div className="mt-3 max-h-56 overflow-auto">
            <table className={table}>
              <thead className={tableHead}>
                <tr>
                  <th scope="col">Course</th>
                  <th scope="col" className="text-center">Enrolled</th>
                  <th scope="col" className="text-center">Completed</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {progress.map((c) => (
                  <tr key={c.id}>
                    <td>{c.title}</td>
                    <td className="text-center">{c.enrolled}</td>
                    <td className="text-center">{c.completed}</td>
                  </tr>
                ))}
                {!progress.length && <tr><td colSpan={3}>No courses yet.</td></tr>}
              </tbody>
            </table>
          </div>
          <p className="mt-3 text-xs italic text-gray-500">Completion data where tracked.</p>
        </section>
      </div>

      <div className="grid gap-5 xl:grid-cols-[3fr_2fr]">
        <section className={card}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className={heading}>Recent orders</h2>
            <Link to="/orders" className={more}>View orders <ArrowRight size={14} /></Link>
          </div>
          <ScrollTable label="Recent orders" className="mt-3">
            <table className={table}>
              <thead className={tableHead}>
                <tr>
                  {["Order", "Customer", "Course", "Seats", "Status"].map((label) => (
                    <th key={label} scope="col" className={label === "Seats" || label === "Status" ? "text-center" : ""}>{label}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {orders.map((order) => (
                  <tr key={order.id}>
                    <td>
                      <Link to={`/orders?q=${encodeURIComponent(order.number)}`} className="font-semibold text-ig-green hover:underline">
                        <OrderNumber>{order.number}</OrderNumber>
                      </Link>
                    </td>
                    <td className="min-w-32 [overflow-wrap:anywhere]">
                      {order.customer?.includes("@") ? <Email address={order.customer} tight /> : order.customer ?? "—"}
                    </td>
                    <td className="min-w-28">{order.courses || "—"}</td>
                    <td className="text-center">{order.seats}</td>
                    <td className="text-center">
                      {order.issues.length ? order.issues.map((issue) => (
                        <span key={issue} className="my-0.5 mx-auto block w-fit rounded-md bg-amber-100 px-2 py-1 text-xs font-semibold text-amber-900">{issue}</span>
                      )) : (
                        <span className="rounded-md bg-green-100 px-2 py-1 text-xs font-semibold text-green-800">OK</span>
                      )}
                    </td>
                  </tr>
                ))}
                {!orders.length && <tr><td colSpan={5}>No orders yet.</td></tr>}
              </tbody>
            </table>
          </ScrollTable>
        </section>

        <section className={card}>
          <h2 className={heading}>Needs attention</h2>
          <ul className="mt-1 divide-y divide-gray-100 border-b border-gray-100 text-sm">
            {attention.map(({ label, count, to }) => (
              <li key={label}>
                <Link to={to} className="flex items-center justify-between gap-2 py-3 hover:underline">
                  {label} <span className="font-bold text-ig-green">{count}</span>
                </Link>
              </li>
            ))}
          </ul>
          <Link to="/organizations" className={`${more} mt-3`}>Review organizations <ArrowRight size={14} /></Link>
        </section>
      </div>
    </div>
  );
}
