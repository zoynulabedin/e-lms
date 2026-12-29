import { useEffect, useRef, useState, type ReactNode } from "react";
import { data, Form, Link, useActionData, useFetcher, useLoaderData, useNavigation } from "react-router";
import type { ActionFunctionArgs, HeadersFunction, LinksFunction, LoaderFunctionArgs, MetaFunction, ShouldRevalidateFunction } from "react-router";
import type { Prisma } from "@prisma/client";
import { prisma } from "../utils/db.server";
import { requireUser, generateLicenseKey } from "../utils/auth.server";
import { hasOwnCourses } from "../utils/access.server";
import { sendSeatInvitationEmail, SUPPORT_EMAIL_ADDRESS } from "../utils/email.server";
import { lockSeat, revokedFields } from "../utils/license.server";
import { OPEN_CHARGEBACK, REVOKE_REASON } from "../utils/license";
import { rateLimitResponse, recordAttempt } from "../utils/rate-limit.server";
import { emailFormatError } from "../utils/registration.server";
import { addFromFile, readAddresses } from "../utils/addresses";
import { bundlesOf, inventoryByCourseAndOrder, learnersByName, onLinesOf, orderHistory, seatOf, type Inventory } from "../utils/org-inventory";
import { DashboardShell } from "../components/DashboardShell";
import { Email } from "../components/Email";
import { OrderNumber } from "../components/OrderNumber";
import { ScrollTable } from "../components/ScrollTable";
import { Notice } from "../components/Notice";
import { toFirstField } from "../components/useDraft";
import { AlsoInBundle, OrgDashboard, OrgOrders, OrgHelp, OrgNotLinked, SummaryCards, ExportLink, useFilters } from "../components/OrgDashboard";
import { orgNav as navItems } from "../components/OrgError";
import { Mail, Upload, UserMinus, RotateCcw, X } from "lucide-react";

export const links: LinksFunction = () => [{ rel: "icon", type: "image/png", href: "/ig-icon.png" }];

export const meta: MetaFunction<typeof loader> = ({ data }) => {
  const page = navItems.find(({ to }) => to === (data?.section === "dashboard" ? "/org" : `/org/${data?.section}`));
  return [{ title: data?.org && page ? `${page.label} · ${data.org.name}` : "Organization portal" }];
};

/** The pages show license keys and learners: no copy stays behind in the browser after signing out. */
export const headers: HeadersFunction = () => ({ "Cache-Control": "private, no-store" });

/** Also after a refusal, which often means that the list on the screen is out of date. */
export const shouldRevalidate: ShouldRevalidateFunction = ({ formMethod, defaultShouldRevalidate }) =>
  formMethod === "POST" || defaultShouldRevalidate;

const MAX_INVITES = 50;

async function managedOrg(userId: string) {
  const me = await prisma.user.findUnique({
    where: { id: userId },
    select: { organization: { select: { id: true, name: true } } },
  });
  return me?.organization ?? null;
}

const statuses = {
  AVAILABLE: "Available",
  INVITED: "Invited",
  ACTIVE: "Active",
  REVOKED: "Revoked",
};

export async function loader({ request, params }: LoaderFunctionArgs) {
  const user = await requireUser(request);
  const org = await managedOrg(user.id);
  const section = params.section ?? "dashboard";
  // Made for a manager, but not linked yet: their portal says so, instead of
  // leaving them in the individual learner's dashboard.
  if (!org && user.role === "CORPORATE") {
    return {
      org, section: section === "help" ? section : "unlinked",
      email: user.email, supportEmail: SUPPORT_EMAIL_ADDRESS, ownCourses: await hasOwnCourses(user.id),
    } as const;
  }
  if (!org) {
    const message = `You're signed in as ${user.email}, and this account isn't linked to an organization yet. ` +
      `If it should be, write to ${SUPPORT_EMAIL_ADDRESS} and we'll link it.`;
    throw data({ message, otherAccount: true }, { status: 403 });
  }

  // With the organization's name, the error page stays inside the portal; see root.tsx.
  const refuse = (message: string, status = 404) => data({ message, organization: org.name }, { status });
  if (section === "help") return { org, section, supportEmail: SUPPORT_EMAIL_ADDRESS } as const;
  if (section !== "dashboard" && section !== "licenses" && section !== "orders") {
    throw refuse("There is no such page in the organization portal.");
  }

  const scope = { organizationId: org.id };
  const [groups, courses, orders] = await Promise.all([
    prisma.license.groupBy({
      by: ["courseId", "shopifyOrderId", "shopifyLineItemId", "status"],
      where: scope,
      _count: { _all: true, assignedEmail: true },
    }),
    prisma.course.findMany({
      where: { licenses: { some: scope } },
      select: { id: true, title: true },
      orderBy: [{ title: "asc" }, { id: "asc" }],
    }),
    prisma.shopifyOrder.findMany({
      where: scope,
      select: { orderId: true, orderName: true, processedAt: true, cancelledAt: true, financialStatus: true, lineItems: true },
      orderBy: [{ processedAt: "desc" }, { orderId: "desc" }],
    }),
  ]);
  const disputes = await prisma.shopifyDispute.findMany({
    where: { orderId: { in: orders.map(order => order.orderId) }, ...OPEN_CHARGEBACK },
    select: { orderId: true },
  });
  const inventory = inventoryByCourseAndOrder(groups, courses, orders, new Set(disputes.map(d => d.orderId)));
  const search = new URL(request.url).searchParams;
  if (section === "dashboard") {
    return {
      org, section, supportEmail: SUPPORT_EMAIL_ADDRESS, courses: inventory.listings, total: inventory.total,
      history: orderHistory(inventory.orders, new URLSearchParams()), ownCourses: await hasOwnCourses(user.id),
    } as const;
  }

  // A course, or a bundle of courses.
  const courseId = search.get("courseId") || "";
  if (courseId && !inventory.listings.some(listing => listing.id === courseId)) {
    throw refuse("This course is not among your organization's licenses.");
  }
  const orderId = section === "licenses" && search.get("orderId") || "";
  const orderById = new Map(inventory.orders.map(order => [order.id, order]));
  if (orderId && !orderById.has(orderId)) {
    throw refuse("This order is not among your organization's orders.");
  }
  // Bundles that have the chosen course as well: their licenses are listed there.
  const bundles = bundlesOf(orders);
  const alsoIn = bundles
    .filter(b => b.courseIds.includes(courseId) && (!orderId || orderById.get(orderId)!.lines.some(line => line.id === b.id)))
    .map(({ id, title }) => ({ id, title }));
  if (section === "orders") {
    return { org, section, courses: inventory.listings, history: orderHistory(inventory.orders, search), alsoIn } as const;
  }

  const status = search.get("status") || "";
  if (status && !Object.hasOwn(statuses, status)) throw refuse("Unknown license status.", 400);
  const tab = search.get("tab") === "learners" ? "learners" : "inventory";
  const isBundle = bundles.some(b => b.id === courseId);

  const selected = await prisma.license.findMany({
    where: {
      ...scope,
      ...(courseId && { ...onLinesOf(bundles, courseId), ...(!isBundle && { courseId }) }),
      ...(orderId && { shopifyOrderId: orderId }),
    },
    select: {
      id: true, key: true, status: true, shopifyOrderId: true, shopifyLineItemId: true,
      assignedEmail: true, invitedAt: true, redeemedAt: true, createdAt: true, userId: true, courseId: true,
      course: { select: { title: true } },
      user: { select: { name: true, email: true } },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const stateOf = (k: (typeof selected)[number]) =>
    k.status !== "PENDING" ? k.status : k.assignedEmail === null ? "AVAILABLE" : "INVITED";
  // The figures describe the course and order, whichever status is listed
  // below them: "Issued" is always everything that was issued.
  const count = (state: keyof typeof statuses) => selected.filter(k => stateOf(k) === state).length;
  const counts = {
    issued: selected.length, available: count("AVAILABLE"), invited: count("INVITED"),
    active: count("ACTIVE"), revoked: count("REVOKED"),
  };
  const keys = selected.filter(k => !status || stateOf(k) === status);
  // Progress is shared with the organization only while its license is what
  // gives the learner access, so never for a revoked one.
  const holders = keys.flatMap(k => k.status === "ACTIVE" && k.userId ? [k.userId] : []);
  const progress = tab === "learners" && holders.length
    ? await prisma.progress.findMany({
        where: { userId: { in: holders }, courseId: { in: courses.map(course => course.id) } },
        select: { userId: true, courseId: true, completionPercent: true, completedAt: true, lastAccessedAt: true },
      })
    : [];
  const progressOf = new Map(progress.map(p => [`${p.userId} ${p.courseId}`, p]));
  const licenses = keys.map(k => ({
    id: k.id,
    // Only for the list that shows it, and only to a manager of this organization (see `scope`).
    key: tab === "inventory" ? k.key : undefined,
    order: k.shopifyOrderId ? orderById.get(k.shopifyOrderId)?.number : null,
    date: (k.shopifyOrderId && orderById.get(k.shopifyOrderId)?.date) || k.createdAt,
    course: k.course.title,
    bundle: bundles.find(b => k.shopifyLineItemId && b.lines.includes(k.shopifyLineItemId))?.title,
    state: stateOf(k),
    name: k.user?.name,
    email: k.user?.email ?? k.assignedEmail,
    since: k.status === "ACTIVE" ? k.redeemedAt : k.invitedAt,
    progress: k.status === "ACTIVE" ? progressOf.get(`${k.userId} ${k.courseId}`) : undefined,
  } as const));
  // Newest order first; the query's order is kept within each one.
  licenses.sort((a, b) => +new Date(b.date) - +new Date(a.date) || (a.order ?? "").localeCompare(b.order ?? ""));
  return { org, section, inventory, counts, licenses, alsoIn, tab, courseId, orderId, status } as const;
}

/**
 * Reserves an available license for a learner. When another manager takes the
 * same one first, the next one is tried; null when none is left, "taken" when
 * the learner has one already.
 */
const claimSeat = (organizationId: string, courseId: string, available: Prisma.LicenseWhereInput, email: string) =>
  prisma.$transaction(async (tx) => {
    await lockSeat(tx, organizationId, courseId, email);
    if (await tx.license.findFirst({ where: seatOf(organizationId, courseId, email), select: { id: true } })) return "taken";
    for (let attempt = 0; attempt < 20; attempt++) {
      const seat = await tx.license.findFirst({
        where: available,
        orderBy: { createdAt: "asc" },
        select: { id: true, key: true, course: { select: { title: true } } },
      });
      if (!seat) return null;
      const claimed = await tx.license.updateMany({
        where: { ...available, id: seat.id, key: seat.key },
        data: { assignedEmail: email, invitedAt: new Date() },
      });
      if (claimed.count) return seat;
    }
    return null;
  });

/** `left`: the addresses an invitation run did not reach, to try again. */
type ActionResult = { ok?: string; error?: string; left?: string[] };

const TOO_MANY_INVITATIONS = "The hourly limit for invitation emails is reached. Please continue in an hour.";
const CHANGED = "Nothing was done: that license changed in the meantime. The list now shows its current state.";

export async function action({ request, params }: ActionFunctionArgs) {
  const user = await requireUser(request);
  const org = await managedOrg(user.id);
  if (!org) return data<ActionResult>({ error: "You don't manage an organization." }, { status: 403 });
  if (params.section && params.section !== "licenses") {
    return data<ActionResult>({ error: "Unknown action." }, { status: 405 });
  }
  // Verify membership again at write time, including when a manager was
  // removed after opening this page.
  const scope = { organizationId: org.id, organization: { managers: { some: { id: user.id } } } };
  const form = await request.formData();
  const intent = String(form.get("intent") || "");

  if (intent === "invite") {
    const limited = rateLimitResponse("org_invite", request, user.id);
    if (limited) return data<ActionResult>({ error: TOO_MANY_INVITATIONS }, { status: 429 });
    // A course, or a bundle and the course of it to give.
    const [courseId, bundleId] = String(form.get("offer") || "").split(/ (.*)/s);
    const emails = readAddresses(form.get("emails"));
    if (!courseId) return data<ActionResult>({ error: "Choose a course." }, { status: 400 });
    if (emails.length === 0) return data<ActionResult>({ error: "Enter at least one email address." }, { status: 400 });
    if (emails.length > MAX_INVITES) return data<ActionResult>({ error: `At most ${MAX_INVITES} invitations at a time.` }, { status: 400 });
    // The same check as when the learner opens the account: an address it
    // refuses would hold a license nobody can accept.
    const bad = emails.filter(emailFormatError);
    if (bad.length) return data<ActionResult>({ error: `Nobody was invited yet. Please check: ${bad.join(", ")}` }, { status: 400 });

    const orderId = String(form.get("orderId") || "");
    const orders = await prisma.shopifyOrder.findMany({
      where: { organizationId: org.id }, select: { orderId: true, lineItems: true },
    });
    if (orderId && !orders.some(order => order.orderId === orderId)) {
      return data<ActionResult>({ error: "Order not found." }, { status: 404 });
    }
    const available = {
      ...scope, courseId, status: "PENDING" as const, assignedEmail: null,
      ...onLinesOf(bundlesOf(orders), bundleId),
      ...(orderId && { shopifyOrderId: orderId }),
    };
    const invited: string[] = [];
    const unsent: string[] = [];
    const skipped: string[] = [];
    const left: string[] = [];
    let failed: string[] = [];
    for (const [i, email] of emails.entries()) {
      let seat: Awaited<ReturnType<typeof claimSeat>>;
      try {
        seat = await claimSeat(org.id, courseId, available, email);
      } catch (e) {
        // Say who was invited so far, rather than losing the whole list.
        console.error(`[org] invitations of ${org.name} stopped at ${email}:`, e);
        failed = emails.slice(i);
        break;
      }
      if (!seat || seat === "taken") {
        (seat ? skipped : left).push(email);
        continue;
      }
      recordAttempt("org_invite", request, user.id);
      const sent = await sendSeatInvitationEmail({ to: email, orgName: org.name, courseTitle: seat.course.title, licenseKey: seat.key });
      if (sent.ok) {
        invited.push(email);
      } else {
        // The license stays reserved, so Resend works once the email problem is fixed.
        console.error(`[org] invitation to ${email} (${org.name}) not sent: ${sent.error}`);
        unsent.push(email);
      }
    }
    const problems = [];
    if (unsent.length) problems.push(`License reserved, but the email could not be sent: ${unsent.join(", ")}. Use Resend on the Learner Progress tab to try again.`);
    if (skipped.length) problems.push(`Already invited or enrolled: ${skipped.join(", ")}.`);
    if (left.length) problems.push(`Not invited, because no license is available for this selection: ${left.join(", ")}.`);
    if (failed.length) problems.push(`Not invited, because something went wrong: ${failed.join(", ")}. Please try again in a moment.`);
    return data<ActionResult>({
      ...(invited.length && { ok: `Invited ${invited.length}: ${invited.join(", ")}.` }),
      ...(problems.length && { error: problems.join(" ") }),
      left: [...left, ...failed],
    });
  }

  const id = String(form.get("id") || "");
  const key = id
    ? await prisma.license.findFirst({
        where: { id, organizationId: org.id },
        select: {
          id: true, key: true, status: true, userId: true, assignedEmail: true, invitedAt: true,
          course: { select: { title: true } }, user: { select: { email: true } },
        },
      })
    : null;
  if (!key) return data<ActionResult>({ error: "That license is not part of your organization." }, { status: 404 });

  if (intent === "resend") {
    if (key.status !== "PENDING" || !key.assignedEmail) return data<ActionResult>({ error: "That invitation was already accepted or cancelled." }, { status: 400 });
    const limited = rateLimitResponse("org_invite", request, user.id);
    if (limited) return data<ActionResult>({ error: TOO_MANY_INVITATIONS }, { status: 429 });
    const invitation = { ...scope, id: key.id, key: key.key, status: "PENDING" as const, assignedEmail: key.assignedEmail };
    const updated = await prisma.license.updateMany({ where: invitation, data: { invitedAt: new Date() } });
    if (!updated.count) return data<ActionResult>({ error: CHANGED }, { status: 409 });
    recordAttempt("org_invite", request, user.id);
    const sent = await sendSeatInvitationEmail({ to: key.assignedEmail, orgName: org.name, courseTitle: key.course.title, licenseKey: key.key });
    if (!sent.ok) {
      console.error(`[org] invitation to ${key.assignedEmail} (${org.name}) not sent again: ${sent.error}`);
      await prisma.license.updateMany({ where: invitation, data: { invitedAt: key.invitedAt } });
      return data<ActionResult>({ error: `The email to ${key.assignedEmail} could not be sent. Check the address, or try again later.` });
    }
    return data<ActionResult>({ ok: `Invitation sent again to ${key.assignedEmail}.` });
  }

  // An activated license is used up: withdrawing access revokes it, and it
  // never returns to Available. The holder stays on record.
  if (intent === "revoke") {
    const revoked = key.status === "ACTIVE" && (await prisma.license.updateMany({
      where: { ...scope, id: key.id, key: key.key, status: "ACTIVE", userId: key.userId },
      data: revokedFields(REVOKE_REASON.ORG_MANAGER),
    })).count;
    if (!revoked) return data<ActionResult>({ error: CHANGED }, { status: 409 });
    const who = key.user?.email ?? "The learner";
    console.warn(`[org] ${user.email} (${org.name}) revoked the "${key.course.title}" license held by ${who}`);
    return data<ActionResult>({
      ok: `${who} no longer has access to "${key.course.title}" through this license (their progress is kept). The license is now revoked.`,
    });
  }

  // Cancel an invitation: the seat gets a NEW key string, so the link already
  // sent stops working.
  if (intent === "cancel") {
    if (key.status !== "PENDING" || !key.assignedEmail) return data<ActionResult>({ error: CHANGED }, { status: 409 });
    const rekey = (k: string) =>
      prisma.license.updateMany({
        where: {
          ...scope, id: key.id, key: key.key,
          status: "PENDING", assignedEmail: key.assignedEmail,
        },
        data: { key: k, assignedEmail: null, invitedAt: null },
      });
    let r: { count: number };
    try {
      r = await rekey(generateLicenseKey());
    } catch (e: any) {
      if (e?.code !== "P2002") throw e;
      r = await rekey(generateLicenseKey());
    }
    if (r.count === 0) return data<ActionResult>({ error: CHANGED }, { status: 409 });
    const who = key.assignedEmail;
    console.warn(`[org] ${user.email} (${org.name}) cancelled the "${key.course.title}" invitation for ${who}`);
    return data<ActionResult>({
      ok: `Invitation for ${who} cancelled. The license is available again.`,
    });
  }

  return data<ActionResult>({ error: "Unknown action." }, { status: 400 });
}

export default function OrgPortal() {
  const view = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  // Kept above the portal's pages: a long list of invitations takes a while,
  // and the manager may have opened another page before its result arrives.
  const invite = useFetcher<typeof action>();
  return (
    // Licenses and orders only exist for an organization.
    <DashboardShell items={view.org ? navItems : navItems.filter(item => item.end || item.to === "/org/help")}
      organization={view.org?.name ?? "Instructional Graphics LLC"}>
      <div className="space-y-4 text-brand-navy-deeper tabular-nums">
        <Notice results={[result, invite.data]} />
        {view.section === "unlinked" && <OrgNotLinked {...view} />}
        {view.section === "dashboard" && <OrgDashboard name={view.org.name} {...view} />}
        {view.section === "orders" && <OrgOrders {...view} />}
        {view.section === "help" && <OrgHelp email={view.supportEmail} />}
        {view.section === "licenses" && <ManageLicenses {...view} invite={invite} />}
      </div>
    </DashboardShell>
  );
}

type LicenseView = Extract<Awaited<ReturnType<typeof loader>>, { section: "licenses" }>;

const panel = "rounded-xl border border-gray-200 bg-white px-5 py-4 shadow-sm";
const control = "block mt-1 w-full min-w-0 min-h-[38px] rounded-lg border border-gray-300 px-3 py-2 text-sm font-normal bg-white text-gray-800";
const primary = "min-h-[38px] bg-brand-navy hover:bg-brand-navy-dark text-white text-sm font-semibold px-5 py-2 rounded-lg disabled:opacity-50";

type InviteProps = Pick<LicenseView, "inventory" | "courseId" | "orderId"> & {
  invite: ReturnType<typeof useFetcher<typeof action>>;
};

function InviteLearners({ inventory, courseId, orderId, invite }: InviteProps) {
  const { orders } = inventory;
  /** What can be given from an order; without one, from all of them. */
  const offersOf = (id: string) => {
    const order = orders.find(o => o.id === id);
    if (!order) return inventory.offers;
    return inventory.offers.flatMap(o => {
      const line = order.lines.find(l => l.offer === o.id);
      return line ? [{ ...o, available: line.available }] : [];
    });
  };
  const pick = (order: string, wanted: string) => {
    const list = offersOf(order);
    return (list.find(o => o.id === wanted) ?? (list.length === 1 ? list[0] : undefined))?.id ?? "";
  };
  const [chosen, setChosen] = useState(pick(orderId, courseId));
  const [orderChosen, setOrderChosen] = useState(orderId);
  // Follow the filters above, but keep the addresses typed so far.
  useEffect(() => {
    setChosen(now => pick(orderId, courseId || now));
    setOrderChosen(orderId);
  }, [courseId, orderId]);
  const busy = invite.state !== "idle";
  const [upload, setUpload] = useState<{ ok?: string; error?: string }>({});
  // Once the invitations are out, keep only the addresses still to be invited.
  const left = invite.data?.left;
  const emails = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (left && emails.current) emails.current.value = left.join(", ");
    if (left) setUpload({});
  }, [left]);
  // Read in the browser and put in the field, where the manager checks the list before sending it.
  async function addFile(file: File) {
    if (!emails.current || busy) return;
    const list = file.size > 1_000_000 ? null : addFromFile(emails.current.value, await file.text());
    if (!list) return setUpload({ error: `${file.name} can't be read. Save the list as a CSV or text file and upload that one.` });
    const total = list.emails.length;
    if (total > MAX_INVITES) {
      return setUpload({ error: `Nothing was added from ${file.name}: that would make ${total} addresses, and at most ${MAX_INVITES} learners can be invited at a time.` });
    }
    if (list.added) emails.current.value = list.emails.join(", ");
    const more = list.rows.length - 10;
    const missing = list.rows.length > 0 &&
      `No address in ${list.rows.length === 1 ? "row" : "rows"} ${list.rows.slice(0, 10).join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
    const added = `${list.added || "No new"} ${list.added === 1 ? "address" : "addresses"} added from ${file.name}.`;
    setUpload({ [list.added ? "ok" : "error"]: [added, missing, list.added > 0 && "Check the list, then send the invitations."].filter(Boolean).join(" ") });
  }
  const offers = offersOf(orderChosen);
  const offer = offers.find(o => o.id === chosen);
  const bundles = inventory.listings.filter(l => l.bundle && offers.some(o => o.bundle === l.id));
  // A course that was chosen first narrows the orders. Afterwards the course follows the order, so all of them stay open.
  const available = (order: Inventory["orders"][number]) =>
    order.lines.reduce((n, line) => n + (!offer || orderChosen || line.offer === offer.id ? line.available : 0), 0);
  function chooseOrder(id: string) {
    const next = pick(id, chosen);
    setOrderChosen(id);
    setChosen(id || inventory.offers.find(o => o.id === next)?.available ? next : "");
  }
  const remaining = offer?.available ?? 0;
  const options = (bundle: string) => offers.filter(o => o.bundle === bundle).map(o => (
    <option key={o.id} value={o.id} disabled={!o.available}>{o.title} ({o.available} left)</option>
  ));
  return (
    <section className={panel} id="invite">
      <h2 className="text-lg font-bold flex gap-2 items-center"><Mail size={18} /> Invite learners</h2>
      <p className="text-sm text-gray-600">
        Each invited learner receives an email with a link to join.
        {bundles.length > 0 && " For a course bundle, invite the learner to each of its courses."}
        {" "}To resend or cancel an invitation, open Learner Progress below.
      </p>
      <invite.Form method="post" action="/org/licenses" onSubmit={(e) => { if (busy) e.preventDefault(); }}
        className="mt-3 grid gap-3 items-start text-sm font-semibold lg:grid-cols-[1.7fr_1fr] min-[87.5rem]:grid-cols-[1.9fr_0.85fr_1.3fr_auto]">
        <input type="hidden" name="intent" value="invite" />
        <label className="min-w-0">Course
          <select name="offer" required value={chosen} onChange={e => setChosen(e.target.value)} className={control}>
            <option value="" disabled>Choose…</option>
            {options("")}
            {bundles.map(b => <optgroup key={b.id} label={b.title}>{options(b.id)}</optgroup>)}
          </select>
        </label>
        <label className="min-w-0">Order
          <select name="orderId" value={orderChosen} onChange={e => chooseOrder(e.target.value)} className={control}>
            <option value="">All available orders</option>
            {orders.map(o => {
              const left = available(o);
              return <option key={o.id} value={o.id} disabled={!left}>{o.number} ({left} left)</option>;
            })}
          </select>
        </label>
        <div className="min-w-0">
          <label>Email addresses
            <textarea ref={emails} name="emails" required rows={1} readOnly={busy} placeholder="learner@school.org, another@school.org"
              className={`${control} max-h-40 field-sizing-content placeholder:whitespace-nowrap`} />
          </label>
          {/* Without a name, so the file itself is never sent. */}
          <label className="mt-2 inline-flex cursor-pointer items-center gap-1.5 rounded text-brand-navy hover:underline has-focus-visible:outline-2 has-focus-visible:outline-offset-2">
            <Upload size={15} aria-hidden /> Upload a list (CSV or text file)
            <input type="file" accept=".csv,.txt,text/csv,text/plain" className="sr-only" onChange={e => {
              const file = e.target.files?.[0];
              e.target.value = ""; // the same file can be chosen again
              if (file) addFile(file);
            }} />
          </label>
        </div>
        {/* While busy not "disabled", which would take the focus from someone using the keyboard. */}
        <button disabled={!inventory.total.available || (!!offer && !remaining)} aria-disabled={busy} className={`${primary} aria-disabled:opacity-50 lg:mt-6 lg:justify-self-start`}>
          {busy ? "Sending…" : "Send invitations"}
        </button>
      </invite.Form>
      <p role="status" className={`text-sm ${upload.error ? "text-red-700" : "text-gray-700"} ${upload.error || upload.ok ? "mt-2" : ""}`}>{upload.error ?? upload.ok}</p>
      {offer && (
        <p className={`mt-2 text-sm ${remaining ? "text-gray-600" : "text-amber-800"}`}>
          {remaining || "No"} {remaining === 1 ? "license is" : "licenses are"} available for this selection
          {offer.bundle && ` (${bundles.find(b => b.id === offer.bundle)?.title})`}.
        </p>
      )}
    </section>
  );
}

function ManageLicenses({ inventory, counts, licenses, alsoIn, tab, courseId, orderId, status, invite }: LicenseView & Pick<InviteProps, "invite">) {
  const filters = { courseId, orderId, status };
  const filtered = courseId || orderId || status;
  const selection = JSON.stringify(filters);
  const view = { tab: tab === "learners" ? tab : "", ...filters };
  const { chosen, apply: choose } = useFilters(view);
  const linkTo = (change: Partial<typeof view>) =>
    `/org/licenses?${new URLSearchParams(Object.entries({ ...view, ...change }).filter(([, value]) => value))}`;
  return (
    <>
      <div>
        <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight">Manage Licenses</h1>
        <p className="mt-1 text-sm text-gray-600">Assign and track your organization's licenses.</p>
      </div>
      <section aria-label="Filters" className={`${panel} grid gap-4 lg:grid-cols-[2fr_1fr_1fr] xl:grid-cols-3 text-sm font-semibold`}>
        <label className="min-w-0">Course
          <select value={chosen.courseId} onChange={e => choose({ courseId: e.target.value })} className={control}>
            <option value="">All courses</option>
            {inventory.listings.map(c => <option key={c.id} value={c.id}>{c.title}</option>)}
          </select>
        </label>
        <label>Order
          <select value={chosen.orderId} onChange={e => choose({ orderId: e.target.value })} className={control}>
            <option value="">All orders</option>
            {inventory.orders.map(o => <option key={o.id} value={o.id}>{o.number}</option>)}
          </select>
        </label>
        <label>Status
          <select value={chosen.status} onChange={e => choose({ status: e.target.value })} className={control}>
            <option value="">All statuses</option>
            {Object.entries(statuses).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
        {filtered && (
          <Link to={tab === "learners" ? "/org/licenses?tab=learners" : "/org/licenses"} preventScrollReset onClick={toFirstField} className="justify-self-start text-brand-navy hover:underline">Clear filters</Link>
        )}
      </section>
      <SummaryCards counts={counts} />
      <InviteLearners inventory={inventory} courseId={courseId} orderId={orderId} invite={invite} />
      <section id="licenses" className={panel}>
        <div className="mb-4 flex flex-wrap items-end justify-between gap-3 border-b border-gray-200">
          <nav aria-label="License views" className="flex gap-5 text-base font-bold">
            {([["inventory", "License Inventory"], ["learners", "Learner Progress"]] as const).map(([id, label]) => (
              <Link key={id} to={linkTo({ tab: id === "learners" ? id : "" })} preventScrollReset aria-current={tab === id ? "page" : undefined}
                className={`-mb-px border-b-2 px-1 pb-2.5 ${tab === id ? "border-brand-navy text-brand-navy" : "border-transparent text-gray-500 hover:text-brand-navy"}`}>
                {label}
              </Link>
            ))}
          </nav>
          <div className="pb-2.5"><ExportLink filters={{ report: tab, ...filters }} /></div>
        </div>
        {tab === "learners"
          ? <LearnerTable key={`learners-${selection}`} licenses={licenses} none={filtered ? "No matching learners." : "No learners yet."} />
          : <LicenseTable key={`licenses-${selection}`} licenses={licenses} none={filtered ? "No matching licenses." : "No licenses yet."} />}
        <AlsoInBundle bundles={alsoIn} linkTo={id => linkTo({ courseId: id, status: "" })} />
      </section>
    </>
  );
}

type Row = LicenseView["licenses"][number];

const table = "w-full text-sm text-left [&_th]:py-2 [&_td]:py-2.5";

function StatusBadge({ state }: { state: Row["state"] }) {
  const color = {
    ACTIVE: "bg-green-100 text-green-800", REVOKED: "bg-red-100 text-red-800",
    INVITED: "bg-blue-100 text-blue-800", AVAILABLE: "bg-[#f8e089] text-gray-800",
  }[state];
  return <span className={`whitespace-nowrap rounded-md px-2 py-1 text-xs font-semibold ${color}`}>{statuses[state]}</span>;
}

function TableHead({ labels }: { labels: string[] }) {
  return (
    <thead className="bg-stone-100 text-xs uppercase">
      <tr>{labels.map(label => <th key={label} scope="col">{label}</th>)}</tr>
    </thead>
  );
}

function usePager(rows: Row[], size: number, note = "") {
  const [page, setPage] = useState(0);
  const current = Math.min(page, Math.max(0, Math.ceil(rows.length / size) - 1));
  const start = current * size;
  const end = Math.min(rows.length, start + size);
  const pager = rows.length > 0 && (
    <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-xs text-gray-600" aria-live="polite">
      Showing {start + 1}–{end} of {rows.length} {rows.length === 1 ? "license" : "licenses"}{note}
      {rows.length > size && (
        <div className="flex gap-2 text-brand-navy font-semibold [&_button]:rounded-md [&_button]:border [&_button]:border-gray-300 [&_button]:px-3 [&_button]:py-1.5">
          {/* Not "disabled": on the last page the button would lose the focus of someone using the keyboard. */}
          <button type="button" aria-disabled={!start} className="hover:bg-gray-50 aria-disabled:opacity-40" onClick={() => start && setPage(current - 1)}>Previous</button>
          <button type="button" aria-disabled={end === rows.length} className="hover:bg-gray-50 aria-disabled:opacity-40" onClick={() => end < rows.length && setPage(current + 1)}>Next</button>
        </div>
      )}
    </div>
  );
  return [rows.slice(start, end), pager] as const;
}

function LicenseTable({ licenses, none }: Pick<LicenseView, "licenses"> & { none: string }) {
  const [rows, pager] = usePager(licenses, 5);
  return (
    <>
      <ScrollTable label="License inventory" pin>
        <table className={`${table} [&_th]:px-3 [&_td]:px-3`}>
          <TableHead labels={["License", "Order", "Course", "Assigned learner", "Status"]} />
          <tbody className="divide-y divide-gray-200">
            {rows.map(l => (
              <tr key={l.id}>
                <td className="whitespace-nowrap font-bold text-brand-navy">{l.key}</td>
                <td>{l.order ? <OrderNumber>{l.order}</OrderNumber> : "—"}</td>
                <td className="min-w-40 sm:min-w-56 lg:min-w-36">{l.course}{l.bundle && <p className="text-xs text-gray-600">{l.bundle}</p>}</td>
                <td>{l.name ?? (l.email ? <Email address={l.email} /> : "—")}{l.name && <p className="text-xs text-gray-600"><Email address={l.email} /></p>}</td>
                <td><StatusBadge state={l.state} /></td>
              </tr>
            ))}
            {!licenses.length && <tr><td colSpan={5}>{none}</td></tr>}
          </tbody>
        </table>
      </ScrollTable>
      {pager}
    </>
  );
}

const day = (date: Date | string | null | undefined) =>
  date ? new Date(date).toLocaleDateString("en-US", { timeZone: "UTC" }) : "—";

function LearnerTable({ licenses, none }: Pick<LicenseView, "licenses"> & { none: string }) {
  const learners = learnersByName(licenses);
  const people = new Set(learners.map(l => l.email)).size;
  // One row per license: a learner with two courses has two.
  const [rows, pager] = usePager(learners, 10, ` · ${people} ${people === 1 ? "learner" : "learners"}`);
  return (
    <>
      <ScrollTable label="Learner progress" pin>
        <table className={`${table} [&_th]:px-2 [&_td]:px-2`}>
          <TableHead labels={["Learner", "Course", "Order", "Status", "Progress", "Completed", "Last activity", "Actions"]} />
          <tbody className="divide-y divide-gray-200">
            {rows.map(l => (
              <tr key={l.id}>
                <td className="font-medium">
                  {/* Narrow on a phone, where this column stays in view. */}
                  <div className="max-sm:w-32">
                    {l.name ?? <Email address={l.email} tight />}
                    {l.name && <p className="text-xs font-normal text-gray-600"><Email address={l.email} tight /></p>}
                  </div>
                </td>
                <td className="min-w-40 sm:min-w-56 lg:min-w-36">{l.course}{l.bundle && <p className="text-xs text-gray-600">{l.bundle}</p>}</td>
                <td>{l.order ? <OrderNumber>{l.order}</OrderNumber> : "—"}</td>
                <td>
                  <StatusBadge state={l.state} />
                  {l.since && l.state !== "REVOKED" && <p className="mt-1 text-xs text-gray-600">{day(l.since)}</p>}
                </td>
                <td className="whitespace-nowrap">
                  {l.state === "ACTIVE" ? (
                    <span className="flex items-center gap-2">
                      <span className="h-2 w-16 lg:w-10 2xl:w-24 overflow-hidden rounded-full bg-gray-200" aria-hidden>
                        <span className="block h-full bg-ig-green" style={{ width: `${l.progress?.completionPercent ?? 0}%` }} />
                      </span>
                      {l.progress?.completionPercent ?? 0}%
                    </span>
                  ) : "—"}
                </td>
                <td>{day(l.progress?.completedAt)}</td>
                <td>{day(l.progress?.lastAccessedAt)}</td>
                <td><LearnerActions learner={l} /></td>
              </tr>
            ))}
            {!rows.length && <tr><td colSpan={8}>{none}</td></tr>}
          </tbody>
        </table>
      </ScrollTable>
      {pager}
    </>
  );
}

function LearnerActions({ learner }: { learner: Row }) {
  const busy = useNavigation().state !== "idle";
  const button = "inline-flex items-center gap-1 py-1.5 text-xs whitespace-nowrap hover:underline aria-disabled:opacity-50";
  const form = (intent: string, label: string, icon: ReactNode, color: string, question?: string) => (
    <Form method="post" preventScrollReset onSubmit={(e) => { if (busy || (question && !confirm(question))) e.preventDefault(); }}>
      <input type="hidden" name="intent" value={intent} />
      <input type="hidden" name="id" value={learner.id} />
      {/* Not "disabled": the button would lose the focus of someone using the keyboard. */}
      <button type="submit" aria-disabled={busy} aria-label={`${label}: ${learner.email}, ${learner.course}`} className={`${button} ${color}`}>{icon} {label}</button>
    </Form>
  );
  if (learner.state === "INVITED") {
    return (
      <>
        {form("resend", "Resend", <RotateCcw size={12} />, "text-brand-navy")}
        {form("cancel", "Cancel invitation", <X size={12} />, "text-red-700", `The invitation for ${learner.email} will be cancelled and the license becomes available again. Continue?`)}
      </>
    );
  }
  if (learner.state !== "ACTIVE") return <>—</>;
  return form("revoke", "Revoke access", <UserMinus size={12} />, "text-red-700",
    `Revoke ${learner.email}'s access to "${learner.course}"? Their progress is kept, but this license cannot be assigned to anyone else.`);
}
