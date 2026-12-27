import { Fragment } from "react";
import { Form, Link, useSubmit } from "react-router";
import { ChevronDown, ChevronRight, CircleCheck, Download, Layers, Mail, MessageCircleQuestion, Search, ShoppingCart, Users } from "lucide-react";
import type { Balance, Inventory, orderHistory } from "../utils/org-inventory";
import { Email } from "./Email";
import { OrderNumber } from "./OrderNumber";
import { ScrollTable } from "./ScrollTable";
import { toFirstField, useDraft } from "./useDraft";

type History = ReturnType<typeof orderHistory>;

const card = "rounded-xl border border-gray-200 bg-white shadow-sm";
const heading = "text-xl font-bold text-brand-navy-deeper";
const link = "inline-flex items-center gap-1 font-semibold text-brand-navy hover:underline";
const field = "mt-1 block w-full min-h-[38px] rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-normal text-gray-800";

/** What each state means, in the same words on every page. Together they make up all licenses issued. */
const meaning = {
  available: "Unassigned",
  invited: "Reserved, not yet accepted",
  active: "Assigned",
  revoked: "Access withdrawn",
};

/** `overview` is the dashboard's version, with a color for each figure. */
export function SummaryCards({ counts, overview = false }: { counts: Balance; overview?: boolean }) {
  const cards: [string, number, string, string][] = overview ? [
    ["Total issued", counts.issued, "text-brand-navy", ""],
    ["Available", counts.available, "text-[#7a5410]", meaning.available],
    ["Invited", counts.invited, "text-blue-800", meaning.invited],
    ["Active", counts.active, "text-ig-green", meaning.active],
    ["Revoked", counts.revoked, "text-red-800", meaning.revoked],
  ] : [
    ["Total issued", counts.issued, "text-brand-navy", ""],
    ["Available", counts.available, "text-ig-green", meaning.available],
    ["Invited", counts.invited, "text-brand-navy", meaning.invited],
    ["Active", counts.active, "text-brand-navy", meaning.active],
    ["Revoked", counts.revoked, "text-brand-navy", meaning.revoked],
  ];
  return (
    <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5 [&>:first-child]:sm:max-lg:col-span-2">
      {cards.map(([label, count, color, note]) => (
        <div key={label} className={`${card} px-4 py-3`}>
          <dt className="text-sm font-semibold">{label}</dt>
          <dd className={`mt-1 text-3xl font-bold ${color}`}>{count}</dd>
          {note && <dd className="mt-0.5 text-sm text-gray-600">{note}</dd>}
        </div>
      ))}
    </dl>
  );
}

function OrderHistory({ history: { rows, number, courseId, availability, total }, compact = false }: { history: History; compact?: boolean }) {
  const columns = compact
    ? ["Order", "Course", "Issued", "Available", "Invited", "Active", "Revoked", "Actions"]
    : ["Order", "Date", "Course", "Status", "Issued", "Available", "Invited", "Active", "Revoked", "Actions"];
  const figures = columns.slice(columns.indexOf("Issued"), -1);
  // The Orders page colors its figures; the dashboard's short version does not.
  const tint = (count: number, color: string) => (!compact && count ? `font-semibold ${color}` : "");
  return (
    <ScrollTable label="Order history" pin>
      <table className={`w-full text-sm text-left [&_th]:py-2 [&_td]:py-2.5 [&_th]:px-1.5 [&_td]:px-1.5 ${compact ? "xl:[&_th]:px-3 xl:[&_td]:px-3" : "xl:[&_th]:px-2 xl:[&_td]:px-2"}`}>
        <thead className={`text-xs font-bold uppercase ${compact ? "bg-stone-100" : "bg-[#e3e9f2]"}`}>
          <tr>
            {columns.map(label => (
              <th key={label} scope="col" className={figures.includes(label) ? "text-center" : ""}>{label}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-200">
          {rows.map(row => (
            <tr key={row.id}>
              <th scope="row" className="text-brand-navy">
                <OrderNumber>{row.number}</OrderNumber>
                {compact && <span className="block whitespace-nowrap text-xs font-normal">{new Date(row.date).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" })}</span>}
              </th>
              {!compact && <td className="whitespace-nowrap">{new Date(row.date).toLocaleDateString("en-US", { timeZone: "UTC" })}</td>}
              <td className="min-w-40 sm:min-w-56 lg:min-w-36">{row.title || "—"}</td>
              {!compact && <td>{row.status ?? "—"}</td>}
              <td className={`text-center ${compact ? "" : "font-semibold"}`}>{row.issued}</td>
              <td className={`text-center ${tint(row.available, "text-ig-green")}`}>{row.available}</td>
              <td className={`text-center ${compact ? "" : "text-blue-700"}`}>{row.invited}</td>
              <td className={`text-center ${tint(row.active, "")}`}>{row.active}</td>
              <td className={`text-center ${tint(row.revoked, "text-red-700")}`}>{row.revoked}</td>
              <td>
                <Link className={`-my-2 inline-block whitespace-nowrap py-2 hover:underline ${compact ? "font-semibold text-brand-navy" : "font-medium text-blue-700"}`} to={`/org/licenses?${new URLSearchParams({
                  orderId: row.id, ...(courseId && { courseId }),
                })}`}>View Licenses</Link>
              </td>
            </tr>
          ))}
          {!rows.length && <tr><td colSpan={columns.length}>{number || courseId || availability ? "No matching orders." : "No orders yet."}</td></tr>}
        </tbody>
        {!compact && rows.length > 0 && (
          <tfoot className="bg-[#e3e9f2] text-center font-bold">
            <tr>
              <th scope="row" className="text-left">Totals</th><td colSpan={3} />
              <td>{total.issued}</td><td className="text-[#0f6f3c]">{total.available}</td><td className="text-blue-700">{total.invited}</td>
              <td>{total.active}</td><td className="text-red-700">{total.revoked}</td><td />
            </tr>
          </tfoot>
        )}
      </table>
    </ScrollTable>
  );
}

type DashboardProps = Pick<Inventory, "total"> & {
  name: string; courses: Inventory["listings"]; history: History; supportEmail: string; ownCourses: boolean;
};

const mailto = (to: string, subject: string, lines: string[]) =>
  `mailto:${to}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(lines.join("\r\n"))}`;

/** A pre-populated email to IG, for the manager to complete and send. */
function licenseRequestLink(email: string, organization: string) {
  return mailto(email, `Request Additional Licenses - ${organization}`, [
    "Hello,", "", "Our organization would like to request additional course licenses.", "",
    `Organization: ${organization}`, "", "Course:", "Number of additional licenses:", "",
    "Additional information:", "", "Thank you.",
  ]);
}

/** Only for a manager who is a learner as well: the portal's menu has no way to the learner dashboard. */
const OwnCourses = () => (
  <p className="text-sm text-gray-600">
    You also have courses of your own. <Link to="/student" className={link}>Open my courses <ChevronRight size={14} /></Link>
  </p>
);

/** The portal of a manager's account that no organization is linked to yet. */
export function OrgNotLinked({ email, supportEmail, ownCourses }: { email: string; supportEmail: string; ownCourses: boolean }) {
  const request = mailto(supportEmail, "Link my account to our organization", [
    "Hello,", "", "Please link my account to our organization.", "",
    `Account: ${email}`, "Organization:", "Order number (if you have one):", "", "Thank you.",
  ]);
  return (
    <>
      <div>
        <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight">Welcome</h1>
        <p className="text-sm text-gray-600 mt-1">Manage your organization's licenses and learners.</p>
      </div>
      <section className="flex flex-wrap items-center justify-between gap-4 rounded-xl bg-[#0b2c50] px-5 py-4 text-white">
        <div className="min-w-0">
          <h2 className="text-lg font-bold">Your account isn't linked to an organization yet</h2>
          <p className="text-sm text-white/90">Once it is, your licenses, learners and orders appear here.</p>
        </div>
        <div className="flex flex-wrap gap-3 text-sm font-bold text-brand-navy-deeper">
          <a href={request} className="rounded-lg bg-[#e8c558] px-5 py-2.5 hover:bg-[#f0d272]">Ask us to link it</a>
          <Link to="/org" className="rounded-lg bg-white px-5 py-2.5 hover:bg-gray-100">Check again</Link>
        </div>
      </section>
      <section className={`${card} px-5 py-4 text-sm`}>
        <p>You're signed in as <strong><Email address={email} /></strong>.</p>
        <p className="mt-1 text-gray-600">
          If your organization uses another address, sign out and sign in with that one. Or write to{" "}
          <a href={request} className="font-semibold text-brand-navy underline"><Email address={supportEmail} /></a>.
        </p>
      </section>
      {ownCourses && <OwnCourses />}
    </>
  );
}

export function OrgDashboard({ name, total, courses, history, supportEmail, ownCourses }: DashboardProps) {
  return (
    <>
      <div className="flex flex-wrap lg:flex-nowrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight break-words">Welcome, {name}</h1>
          <p className="text-sm text-gray-600 mt-1">Manage your organization's licenses and learners.</p>
        </div>
        <a href={licenseRequestLink(supportEmail, name)}
          className="inline-flex shrink-0 items-center gap-2 rounded-lg bg-brand-navy px-5 py-2.5 text-sm font-semibold text-white hover:bg-brand-navy-dark">
          <Mail size={17} /> Request Additional Licenses
        </a>
      </div>
      <section className="flex flex-wrap items-center justify-between gap-4 rounded-xl bg-[#0b2c50] px-5 py-4 text-white">
        <div>
          <h2 className="text-lg font-bold">Your organization at a glance</h2>
          <p className="text-sm text-white/90">{total.available} unassigned {total.available === 1 ? "license is" : "licenses are"} available across {history.rows.length} {history.rows.length === 1 ? "order" : "orders"}.</p>
        </div>
        <div className="flex flex-wrap gap-3 text-sm font-bold text-brand-navy-deeper">
          <Link to="/org/licenses#invite" className="rounded-lg bg-[#e8c558] px-5 py-2.5 hover:bg-[#f0d272]">Assign licenses</Link>
          <Link to="/org/orders" className="rounded-lg bg-white px-5 py-2.5 hover:bg-gray-100">View orders</Link>
        </div>
      </section>
      <SummaryCards counts={total} overview />
      <section>
        <h2 className={heading}>Your organization's courses</h2>
        <div className="mt-3 grid gap-3 lg:grid-cols-3">
          {!courses.length && <p className="text-sm">No licenses yet.</p>}
          {courses.map(course => (
            <div key={course.id} className={`${card} flex flex-col p-4 text-sm`}>
              <h3 className="font-bold text-base mb-1">{course.title}</h3>
              <p className="mt-auto">{course.issued} issued{course.bundle && " (one license per course)"}</p>
              <p>
                {(["active", "available", "invited", "revoked"] as const).map((state, i) => (
                  <Fragment key={state}>{i > 0 && " / "}<span className="whitespace-nowrap">{course[state]} {state}</span></Fragment>
                ))}
              </p>
              <div className="my-2 h-2 flex overflow-hidden rounded-full bg-gray-100" aria-hidden>
                {([["bg-ig-green", course.active], ["bg-blue-600", course.invited], ["bg-[#e8c558]", course.available], ["bg-red-800", course.revoked]] as const).map(([color, count]) => (
                  <span key={color} className={color} style={{ width: `${course.issued ? (count / course.issued) * 100 : 0}%` }} />
                ))}
              </div>
              <Link className={link} to={`/org/licenses?courseId=${encodeURIComponent(course.id)}`}>View course licenses <ChevronRight size={14} /></Link>
            </div>
          ))}
        </div>
      </section>
      <section className={`${card} p-5`}>
        <div className="flex flex-wrap justify-between items-center gap-2 mb-3">
          <h2 className={heading}>Order history</h2>
          <Link className={`${link} text-sm border border-gray-300 rounded-md px-3 py-1.5`} to="/org/orders">View all orders</Link>
        </div>
        <OrderHistory history={{ ...history, rows: history.rows.slice(0, 5) }} compact />
      </section>
      {ownCourses && <OwnCourses />}
    </>
  );
}

/** Downloads the rows behind the page's current filters. A plain link: it is a file, not a page. */
export function ExportLink({ filters }: { filters: Record<string, string> }) {
  const params = new URLSearchParams(Object.entries(filters).filter(([, value]) => value));
  return (
    <a href={`/org/export?${params}`}
      className="inline-flex items-center gap-2 rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-semibold text-brand-navy hover:bg-gray-50">
      <Download size={16} /> Export CSV
    </a>
  );
}

/** Filters that apply as soon as one is chosen. */
export function useFilters<Filters extends Record<string, string>>(filters: Filters) {
  const submit = useSubmit();
  const [chosen, setChosen] = useDraft(filters);
  const apply = (change: Partial<Filters>) => {
    const next = { ...chosen, ...change };
    setChosen(next);
    submit(Object.fromEntries(Object.entries(next).filter(([, value]) => value)),
      { method: "get", replace: true, preventScrollReset: true });
  };
  return { chosen, setChosen, apply };
}

/** Where the rest of a chosen course's licenses are. */
export function AlsoInBundle({ bundles, linkTo }: { bundles: readonly { id: string; title: string }[]; linkTo: (id: string) => string }) {
  if (!bundles.length) return null;
  return (
    <p className="mt-3 text-xs text-gray-600">
      Licenses for this course that were bought in a bundle are listed under{" "}
      {bundles.map((bundle, i) => (
        <Fragment key={bundle.id}>
          {i > 0 && ", "}
          <Link to={linkTo(bundle.id)} preventScrollReset className="font-semibold text-brand-navy underline">{bundle.title}</Link>
        </Fragment>
      ))}.
    </p>
  );
}

export function OrgOrders({ history, courses, alsoIn }: {
  history: History; courses: { id: string; title: string }[]; alsoIn: readonly { id: string; title: string }[];
}) {
  const { number, courseId, availability, rows, total } = history;
  const { chosen, setChosen, apply } = useFilters({ number, courseId, availability });
  const metrics = [
    { label: "Orders", value: rows.length, icon: ShoppingCart },
    { label: "Total issued", value: total.issued, icon: Layers },
    { label: "Available", value: total.available, icon: CircleCheck, note: meaning.available },
    { label: "Active", value: total.active, icon: Users, note: meaning.active },
  ];
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight">Orders</h1>
          <p className="text-sm text-gray-600 mt-1">Track license availability and usage by order.</p>
        </div>
        <ExportLink filters={{ report: "orders", number, courseId, availability }} />
      </div>
      <dl className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {metrics.map(({ label, value, icon: Icon, note }) => (
          <div key={label} className="flex items-center gap-4 rounded-xl bg-[#0b2c50] px-5 py-4 text-white">
            <Icon size={24} className={label === "Available" ? "text-green-400" : ""} />
            <div className="sm:border-l sm:border-white/30 sm:pl-4">
              <dt className="text-sm font-semibold">{label}</dt><dd className="text-2xl font-bold">{value}</dd>
              {note && <dd className="text-xs text-white/85">{note}</dd>}
            </div>
          </div>
        ))}
      </dl>
      <section className={`${card} p-5`}>
        <Form method="get" onSubmit={(e) => { e.preventDefault(); apply({}); }}
          className="grid gap-3 lg:grid-cols-2 xl:grid-cols-[1fr_1.6fr_0.8fr_auto] items-end text-sm font-semibold">
          <label>Order number
            <span className="relative block">
              <Search size={16} className="absolute left-3 inset-y-0 my-auto text-gray-500" aria-hidden />
              <input type="search" name="number" value={chosen.number} onChange={e => setChosen({ ...chosen, number: e.target.value })}
                placeholder="Search order number…" className={`${field} pl-9`} />
            </span>
          </label>
          <label className="min-w-0">Course
            <select name="courseId" value={chosen.courseId} onChange={e => apply({ courseId: e.target.value })} className={field}>
              <option value="">All courses</option>
              {courses.map(c => <option key={c.id} value={c.id}>{c.title}</option>)}
            </select>
          </label>
          <label>Availability
            <select name="availability" value={chosen.availability} onChange={e => apply({ availability: e.target.value })} className={field}>
              <option value="">All orders</option>
              <option value="available">Licenses available</option>
              <option value="none">None available</option>
            </select>
          </label>
          <div className="flex gap-3">
            <button className="min-h-[38px] rounded-lg px-5 py-2 bg-brand-navy hover:bg-brand-navy-dark text-white">Search</button>
            {(number || courseId || availability) && <Link to="/org/orders" onClick={toFirstField} className={link}>Reset</Link>}
          </div>
        </Form>
        <h2 className={`${heading} mt-6 mb-3`}>Order history</h2>
        <p role="status" className="sr-only">{rows.length} {rows.length === 1 ? "order" : "orders"}</p>
        <OrderHistory history={history} />
        <AlsoInBundle bundles={alsoIn} linkTo={id => `/org/orders?${new URLSearchParams({ courseId: id })}`} />
        <p className="text-xs italic mt-4">Total issued = available + invited + active + revoked. Invited licenses are reserved and not available for reassignment.</p>
      </section>
    </>
  );
}

// The client's own wording; each answer ends with a link to the page it names.
const FAQS = [
  ["How do I assign licenses to learners?", "Go to Manage Licenses, select the course and order, enter the learner email addresses and send the invitations.", "/org/licenses#invite", "Manage Licenses"],
  ["What if a learner does not receive an invitation?", "Ask the learner to check their spam or junk folder and confirm that the email address is correct. Contact support if assistance is needed.", "/org/licenses?tab=learners&status=INVITED", "View invitations"],
  ["How do I correct an incorrect invitation email?", "An unaccepted invitation may be cancelled and reissued using the correct email address. Contact support if the license has already been activated.", "/org/licenses?tab=learners&status=INVITED", "View invitations"],
  ["How do I view available licenses by order?", "Select Orders to view available, invited, active and revoked licenses associated with each order.", "/org/orders", "Orders"],
  ["How do I request additional licenses?", "Select Request Additional Licenses from your dashboard and complete the email request.", "/org", "Dashboard"],
  ["How do I track learner progress and export reports?", "Open the Learner Progress tab under Manage Licenses. Apply the desired filters and select Export CSV.", "/org/licenses?tab=learners", "Learner Progress"],
  ["I forgot my password. What should I do?", "Select Forgot Password on the login page and follow the password reset instructions."],
];

export function OrgHelp({ email }: { email: string }) {
  return (
    <div className="max-w-6xl space-y-7">
      <div>
        <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight">Help &amp; Support</h1>
        <p className="text-sm text-gray-600 mt-1">Find answers to common organization questions or contact our team.</p>
      </div>
      <a href={`mailto:${email}`} className="flex max-w-xl flex-col sm:flex-row gap-4 items-start sm:items-center bg-[#0b2c50] text-white p-6 rounded-xl shadow-sm hover:bg-brand-navy-dark">
        <Mail size={46} className="shrink-0 rounded-lg border border-white/30 p-2" />
        <div className="min-w-0">
          <p className="text-xs font-bold uppercase text-[#e3a945] tracking-wider">Email us</p>
          <p className="text-lg font-bold"><Email address={email} /></p>
          <p className="text-sm mt-1">We typically respond within 1 business day.</p>
          <p className="text-sm mt-1">Monday – Friday, 9 AM – 5 PM (Eastern)</p>
        </div>
      </a>
      <section>
        <h2 className={`${heading} flex items-center gap-2`}><MessageCircleQuestion size={24} aria-hidden /> Frequently asked questions</h2>
        <div className={`${card} mt-3 divide-y divide-gray-200`}>
          {FAQS.map(([question, answer, to, action]) => (
            <details key={question} className="group">
              <summary className="flex items-center justify-between gap-3 px-5 py-4 cursor-pointer font-semibold">
                {question}<ChevronDown size={18} className="shrink-0 text-gray-500 group-open:rotate-180" />
              </summary>
              <div className="px-5 pb-4 text-sm text-gray-700">
                <p>{answer}</p>
                {to && <Link className="mt-1 inline-block font-semibold text-ig-green underline" to={to}>{action}</Link>}
              </div>
            </details>
          ))}
        </div>
      </section>
    </div>
  );
}
