import crypto from "crypto";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { data, Form, Link, useFetcher, useLoaderData } from "react-router";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { prisma } from "../utils/db.server";
import { requireAdmin, hashPassword, hashToken } from "../utils/auth.server";
import { sendOrgManagerInviteEmail } from "../utils/email.server";
import { emailFormatError } from "../utils/registration.server";
import { readAddresses } from "../utils/addresses";
import { describeRecord, recordOrigin, sharedNames, unmatchedRecords } from "../utils/organizations";
import { ScrollTable } from "../components/ScrollTable";
import { Menu, menuItem } from "../components/Menu";
import { Modal } from "../components/Modal";
import { Notice } from "../components/Notice";
import { toFirstField, useDraft } from "../components/useDraft";
import { Building2, ChevronDown, Key, Link as LinkIcon, Pencil, Plus, Search, UserPlus } from "lucide-react";

/**
 * Organizations (admin): every organization seat pool - created from company /
 * multi-seat Shopify orders, or by hand here - with its seat balance, orders
 * and managers. Managers invite learners themselves at /org.
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
/** What a merge moves: "1 license, 2 orders and 1 manager". */
const moved = (m: { licenses: number; orders: number; managers: number }) =>
  `${count(m.licenses, "license")}, ${count(m.orders, "order")} and ${count(m.managers, "manager")}`;
const PER_PAGE = 5;
const MAX_MANAGERS = 20;

/** The dashboard's "Needs attention" counts link to these lists. */
const LISTS: Record<string, string> = {
  unmatched: "Records with the same name as another organization, not linked to Shopify",
  unmanaged: "Organizations without a manager",
};

export async function loader({ request }: LoaderFunctionArgs) {
  await requireAdmin(request);
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
  const focus = q ? null : url.searchParams.get("id");
  const show = q || focus ? "" : url.searchParams.get("show") ?? "";
  const requestedPage = Number.parseInt(url.searchParams.get("page") || "1", 10);
  const contains = { contains: q, mode: "insensitive" as const };
  // The database only finds complete entries of a list, and an address is
  // often searched by a part of it. Only merged organizations have any.
  const withContacts = q
    ? await prisma.organization.findMany({ where: { additionalContacts: { isEmpty: false } }, select: { id: true, additionalContacts: true } })
    : [];
  const byContact = withContacts.filter((o) => o.additionalContacts.some((c) => c.includes(q.toLowerCase()))).map((o) => o.id);
  const where = q
    ? { OR: [{ name: contains }, { contactEmail: contains }, { id: { in: byContact } }, { managers: { some: { email: contains } } }] }
    : focus ? { id: focus }
    : show === "unmanaged" ? { managers: { none: {} } }
    : show === "unmatched" ? { id: { in: unmatchedRecords(await prisma.organization.findMany({ select: { id: true, name: true, shopifyCustomerId: true } })).map((o) => o.id) } }
    : {};

  const [total, matching] = await Promise.all([
    prisma.organization.count(),
    Object.keys(where).length ? prisma.organization.count({ where }) : null,
  ]);
  const totalCount = matching ?? total;
  const totalPages = Math.max(1, Math.ceil(totalCount / PER_PAGE));
  const page = requestedPage > 0 ? Math.min(requestedPage, totalPages) : 1;

  const orgs = await prisma.organization.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    take: PER_PAGE,
    skip: (page - 1) * PER_PAGE,
    select: {
      id: true,
      name: true,
      contactEmail: true,
      additionalContacts: true,
      shopifyCustomerId: true,
      createdAt: true,
      merges: {
        orderBy: { createdAt: "desc" },
        select: { id: true, mergedName: true, licenses: true, orders: true, managers: true, mergedBy: true, createdAt: true },
      },
      managers: { select: { id: true, email: true }, orderBy: { email: "asc" } },
      _count: { select: { orders: true } },
    },
  });
  const ids = orgs.map((o) => o.id);
  const [statusGroups, invitedGroups, mergeChoices] = await Promise.all([
    prisma.license.groupBy({ by: ["organizationId", "status"], where: { organizationId: { in: ids } }, _count: { _all: true } }),
    prisma.license.groupBy({
      by: ["organizationId"],
      where: { organizationId: { in: ids }, status: "PENDING", assignedEmail: { not: null } },
      _count: { _all: true },
    }),
    // Every record another one can be merged with, not just this page's.
    prisma.organization.findMany({
      orderBy: [{ name: "asc" }, { createdAt: "asc" }],
      select: {
        id: true, name: true, contactEmail: true, shopifyCustomerId: true, createdAt: true,
        _count: { select: { licenses: true, orders: true, managers: true } },
      },
    }),
  ]);
  return {
    q,
    focus,
    show: show in LISTS ? show : "",
    total,
    totalCount,
    page,
    totalPages,
    mergeChoices,
    orgs: orgs.map((o) => {
      const n = (s: string) => statusGroups.find((g) => g.organizationId === o.id && g.status === s)?._count._all ?? 0;
      const active = n("ACTIVE");
      const pending = n("PENDING");
      const revoked = n("REVOKED");
      const invited = invitedGroups.find((g) => g.organizationId === o.id)?._count._all ?? 0;
      return {
        ...o,
        orderCount: o._count.orders,
        seats: { issued: active + pending + revoked, active, pending, revoked, invited, available: pending - invited },
      };
    }),
  };
}

/** Makes one address a manager of the organization, opening an account if needed. */
async function addManager(org: { id: string; name: string }, email: string, adminEmail: string): Promise<{ added?: string; problem?: string }> {
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, organization: { select: { name: true } }, _count: { select: { sessions: true } } },
  });
  let userId = user?.id;
  if (user) {
    // Do not overwrite an assignment made by another admin after the lookup.
    const assigned = await prisma.user.updateMany({
      where: { id: user.id, email, OR: [{ organizationId: null }, { organizationId: org.id }] },
      data: { organizationId: org.id },
    });
    if (!assigned.count) {
      const other = user.organization?.name;
      return {
        problem: `${email} already manages ${other ?? "another organization"}. ` + (other && sameName(other, org.name)
          ? "If it is the same organization, merge the two records: Manage › Link / Merge Organization."
          : "Remove them there first."),
      };
    }
  } else {
    ({ id: userId } = await prisma.user.create({
      data: {
        email,
        name: email,
        role: "CORPORATE",
        organizationId: org.id,
        passwordHash: await hashPassword(crypto.randomBytes(32).toString("hex")),
      },
      select: { id: true },
    }));
  }
  // Nobody has signed in to this account yet: it is new, or its first link has
  // expired or went to a mistyped address. It needs a 7-day set-password link.
  let setPasswordToken: string | null = null;
  if (userId && !user?._count.sessions) {
    setPasswordToken = crypto.randomBytes(32).toString("hex");
    await prisma.$transaction([
      prisma.passwordReset.deleteMany({ where: { userId } }),
      prisma.passwordReset.create({
        data: { userId, token: hashToken(setPasswordToken), expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) },
      }),
    ]);
  }
  const sent = await sendOrgManagerInviteEmail({ to: email, orgName: org.name, setPasswordToken });
  console.warn(`[organizations] ${adminEmail} made ${email} a manager of "${org.name}"`);
  return {
    added: `${email} now manages "${org.name}"${sent.ok ? " and was emailed" : ""}.`,
    problem: sent.ok ? undefined : `The email to ${email} could not be sent (${sent.error}). Add them again to send it.`,
  };
}

/**
 * Folds one organization record into another. Licenses, orders and managers are
 * re-pointed, never copied or deleted, so keys, invitations, learner access and
 * progress stay exactly as they were. A person manages at most one organization,
 * so moving managers cannot create a duplicate.
 */
async function mergeOrganizations(keepId: string, mergeId: string, mergedBy: string) {
  return prisma.$transaction(async (tx) => {
    // Hold both rows (in one order, so two merges cannot deadlock): an order
    // arriving now waits, then finds the kept record when Shopify retries.
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id IN (${keepId}, ${mergeId}) ORDER BY id FOR UPDATE`;
    const [keep, merge] = await Promise.all([keepId, mergeId].map((id) => tx.organization.findUnique({ where: { id } })));
    if (!keep || !merge) return { error: "One of these organizations no longer exists. Reload and try again." };
    if (keep.shopifyCustomerId && merge.shopifyCustomerId) {
      return { error: "Both records are linked to different Shopify customers, so they cannot be merged." };
    }

    const from = { where: { organizationId: mergeId }, data: { organizationId: keepId } };
    const { count: licenses } = await tx.license.updateMany(from);
    const { count: orders } = await tx.shopifyOrder.updateMany(from);
    const { count: managers } = await tx.user.updateMany(from);
    await tx.organizationMerge.updateMany(from);
    await tx.organizationMerge.create({
      data: {
        organizationId: keepId,
        mergedOrganizationId: mergeId,
        mergedName: merge.name,
        mergedContactEmail: merge.contactEmail,
        mergedShopifyCustomerId: merge.shopifyCustomerId,
        licenses, orders, managers, mergedBy,
      },
    });
    // Deleted before the update: a Shopify customer id can be on one row only.
    await tx.organization.delete({ where: { id: mergeId } });
    const contactEmail = keep.contactEmail ?? merge.contactEmail;
    const contacts = [...keep.additionalContacts, merge.contactEmail, ...merge.additionalContacts];
    await tx.organization.update({
      where: { id: keepId },
      data: {
        contactEmail,
        shopifyCustomerId: keep.shopifyCustomerId ?? merge.shopifyCustomerId,
        additionalContacts: [...new Set(contacts.filter((c): c is string => !!c && c !== contactEmail))],
      },
    });
    return { name: merge.name, licenses, orders, managers };
  }, { timeout: 20000 });
}

export async function action({ request }: ActionFunctionArgs) {
  const admin = await requireAdmin(request);
  const form = await request.formData();
  const intent = String(form.get("intent") || "");
  const orgId = String(form.get("orgId") || "");

  if (intent === "create" || intent === "edit") {
    const name = String(form.get("name") || "").trim().slice(0, 120);
    const contactEmail = String(form.get("contactEmail") || "").trim().toLowerCase() || null;
    if (!name) return data({ error: "Enter the organization's name." }, { status: 400 });
    if (contactEmail && !EMAIL_RE.test(contactEmail)) return data({ error: "Contact email is not valid." }, { status: 400 });
    if (intent === "edit") {
      // The dialog is one form: whichever of its two buttons is pressed, the
      // details are saved and the managers typed in are added.
      const managers = readAddresses(form.get("managers"));
      const invalid = managers.filter(emailFormatError);
      if (form.has("addManager") && !managers.length) return data({ error: "Enter the email address of the manager to add." }, { status: 400 });
      if (invalid.length) return data({ error: `Nothing was saved yet. Please check: ${invalid.join(", ")}` }, { status: 400 });
      if (managers.length > MAX_MANAGERS) return data({ error: `Add at most ${MAX_MANAGERS} managers at a time.` }, { status: 400 });
      const before = orgId
        ? await prisma.organization.findUnique({ where: { id: orgId }, select: { name: true, contactEmail: true, additionalContacts: true } })
        : null;
      if (!before) return data({ error: "Organization not found." }, { status: 404 });
      const changed = name !== before.name || (form.has("contactEmail") && contactEmail !== before.contactEmail);
      // One of its other contacts becomes the main one: they change places.
      const swap = !!contactEmail && before.additionalContacts.includes(contactEmail);
      const result = await prisma.organization.updateMany({
        where: { id: orgId },
        data: {
          name,
          ...(form.has("contactEmail") ? { contactEmail } : {}),
          ...(swap ? { additionalContacts: before.additionalContacts.flatMap((c) => c === contactEmail ? before.contactEmail ?? [] : c) } : {}),
        },
      });
      if (!result.count) return data({ error: "Organization not found." }, { status: 404 });
      const done = changed || !managers.length ? [`Saved changes to "${name}".`] : [];
      const problems: string[] = [];
      for (const email of managers) {
        const result = await addManager({ id: orgId, name }, email, admin.email);
        if (result.added) done.push(result.added);
        if (result.problem) problems.push(result.problem);
      }
      if (!done.length) return data({ error: problems.join(" ") }, { status: 409 });
      return data({ success: true, message: done.join(" "), ...(problems.length && { error: problems.join(" ") }) });
    }
    const org = await prisma.organization.create({ data: { name, contactEmail }, select: { id: true } });
    console.warn(`[organizations] ${admin.email} created organization "${name}"`);
    return data({ success: true, message: `Organization "${name}" created. Add a manager, then add licenses with Generate Bulk Keys (choose this organization).`, id: org.id });
  }

  const org = orgId ? await prisma.organization.findUnique({ where: { id: orgId }, select: { id: true, name: true } }) : null;
  if (!org) return data({ error: "Organization not found." }, { status: 404 });


  if (intent === "link_shopify") {
    const customerId = String(form.get("shopifyCustomerId") || "").trim();
    if (!/^\d{5,20}$/.test(customerId)) {
      return data({ error: "Enter the customer's numeric Shopify ID (the number at the end of its page address in Shopify)." }, { status: 400 });
    }
    try {
      const linked = await prisma.organization.updateMany({
        where: { id: org.id, shopifyCustomerId: null },
        data: { shopifyCustomerId: customerId },
      });
      if (!linked.count) return data({ error: "This organization is already linked to a Shopify customer." }, { status: 409 });
    } catch (e: any) {
      if (e?.code !== "P2002") throw e;
      return data({ error: "Another organization is already linked to that Shopify customer. Merge the two records instead." }, { status: 409 });
    }
    console.warn(`[organizations] ${admin.email} linked "${org.name}" to Shopify customer ${customerId}`);
    return data({ success: true, message: `"${org.name}" is linked. That customer's next organization order will be added to it.` });
  }

  // Linked to the wrong customer: only the link goes, orders stay where they are.
  if (intent === "unlink_shopify") {
    const customerId = String(form.get("shopifyCustomerId") || "");
    const unlinked = await prisma.organization.updateMany({
      where: { id: org.id, shopifyCustomerId: customerId },
      data: { shopifyCustomerId: null },
    });
    if (!unlinked.count) return data({ error: "This organization is no longer linked to that customer." }, { status: 409 });
    console.warn(`[organizations] ${admin.email} removed the link of "${org.name}" to Shopify customer ${customerId}`);
    return data({ success: true, message: `"${org.name}" is no longer linked to Shopify customer ${customerId}. Its orders, licenses and managers are unchanged.` });
  }

  if (intent === "merge") {
    const mergeId = String(form.get("mergeId") || "");
    if (form.get("confirm") !== "1") return data({ error: "Confirm the merge first." }, { status: 400 });
    if (!mergeId || mergeId === org.id) return data({ error: "Choose a different organization to merge." }, { status: 400 });
    const merged = await mergeOrganizations(org.id, mergeId, admin.email);
    if ("error" in merged) return data({ error: merged.error }, { status: 409 });
    console.warn(`[organizations] ${admin.email} merged "${merged.name}" (${mergeId}) into "${org.name}" (${org.id})`);
    return data({
      success: true,
      message: `"${merged.name}" was merged into "${org.name}": ${moved(merged)} moved.`,
      id: org.id,
    });
  }

  if (intent === "remove_manager") {
    const userId = String(form.get("userId") || "");
    const r = await prisma.user.updateMany({ where: { id: userId, organizationId: org.id }, data: { organizationId: null } });
    if (r.count === 0) return data({ error: "That person is not a manager here." }, { status: 404 });
    console.warn(`[organizations] ${admin.email} removed a manager (${userId}) from "${org.name}"`);
    return data({ success: true, message: "Manager removed. Their own courses are not affected." });
  }

  if (intent === "rename") {
    const name = String(form.get("name") || "").trim().slice(0, 120);
    if (!name) return data({ error: "Enter a name." }, { status: 400 });
    await prisma.organization.update({ where: { id: org.id }, data: { name } });
    return data({ success: true, message: `Renamed to "${name}".` });
  }

  return data({ error: "Unknown action." }, { status: 400 });
}

const primaryButton = "inline-flex items-center justify-center gap-1.5 bg-brand-navy text-white px-4 py-2 rounded-md text-sm font-semibold hover:bg-brand-navy-dark disabled:opacity-50";
const field = "w-full px-3 py-2 text-sm border border-gray-300 rounded-md bg-white";

export default function Organizations() {
  const { orgs, mergeChoices, q, focus, show, total, totalCount, page, totalPages } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";
  const result = fetcher.data as { success?: boolean; message?: string; error?: string; id?: string } | undefined;
  const [editor, setEditor] = useState<{ id?: string; merge?: boolean } | null>(null);
  const org = orgs.find((o) => o.id === editor?.id);
  const [search, setSearch] = useDraft(q);

  function openEditor(id?: string, merge?: boolean) {
    fetcher.reset();
    setEditor({ id, merge });
  }

  useEffect(() => {
    // Editing the name or removing a manager can move the row out of the search.
    if (!busy && (result?.id || (editor?.id && !org))) setEditor(null);
  }, [busy, result, org, editor]);

  // Once a manager was added the field is free for the next one. Removing one keeps what was typed.
  const managerField = useRef<HTMLInputElement>(null);
  const managers = org?.managers.length ?? 0;
  const managersBefore = useRef(managers);
  useEffect(() => {
    if (managers > managersBefore.current && managerField.current) managerField.current.value = "";
    managersBefore.current = managers;
  }, [managers]);

  function pageLink(n: number) {
    const params = new URLSearchParams({ page: String(n) });
    if (q) params.set("q", q);
    if (focus) params.set("id", focus);
    if (show) params.set("show", show);
    return `?${params}`;
  }
  const shared = sharedNames(mergeChoices);
  const firstPage = Math.max(1, Math.min(page - 2, totalPages - 4));
  const pageButton = "rounded-md border border-gray-200 px-3 py-1.5 font-semibold hover:bg-gray-50";

  return (
    <div className="space-y-5 text-brand-navy">
      <div className="flex flex-wrap justify-between items-center gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight">Organizations</h1>
          <p className="text-sm text-gray-600 mt-0.5">Manage organization accounts, managers, and license activity across all organizations.</p>
        </div>
        <button type="button" onClick={() => openEditor()} className={primaryButton}>
          <Plus size={16} /> Create Organization
        </button>
      </div>
      <Notice results={[!editor && result?.success ? result : null]}
        more={result?.id && <Link to={`/organizations?id=${encodeURIComponent(result.id)}`} className="ml-2 underline">View organization</Link>} />

      <section className="bg-white shadow-sm border border-gray-200 rounded-xl p-5">
        <div className="flex flex-wrap items-center justify-between gap-4 mb-5">
          <div>
            <h2 className="text-xl font-bold mb-2">Directory of all organizations</h2>
            <Form method="get" className="flex flex-wrap items-center gap-2">
              <div className="relative w-full sm:w-96">
                <Search size={15} className="absolute left-3 inset-y-0 my-auto text-gray-500" />
                <input type="search" name="q" maxLength={100} value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name, contact or manager email…" aria-label="Search organizations" className={`${field} pl-9`} />
              </div>
              <button type="submit" className={primaryButton}>Search</button>
              {(q || focus || show) && <Link to="/organizations" onClick={toFirstField} className="text-sm underline">Show all</Link>}
            </Form>
            {show && <p className="mt-2 text-sm font-semibold">{LISTS[show]}</p>}
          </div>
          <div className="border-l border-gray-200 pl-6 pr-2 text-sm text-gray-600">
            <strong className="block text-3xl tabular-nums text-brand-navy">{total}</strong>
            {total === 1 ? "organization" : "organizations"}
          </div>
        </div>

        {orgs.length === 0 ? (
          <div className="p-10 text-center text-gray-500">
            <Building2 size={30} className="mx-auto mb-2 opacity-60" />
            {q || focus || show ? "No organizations match." : "No organizations yet."}
          </div>
        ) : (
          <>
            <ScrollTable label="Organizations">
              <table className="min-w-full text-sm text-center tabular-nums">
                <thead className="bg-stone-100 text-xs text-stone-700 uppercase">
                  <tr>
                    {["Organization", "Managers", "Issued", "Pending", "Active", "Revoked", "Orders", "Actions"].map((h) => (
                      <th key={h} scope="col" className="px-2 xl:px-3 py-3 first:text-left">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-200">
                  {orgs.map((o) => {
                    // Records with the same name also say where they come from.
                    const twin = shared(o);
                    const title = twin ? describeRecord(o) : o.name;
                    return (
                    <tr key={o.id} className="hover:bg-gray-50">
                      <th scope="row" className="px-2 xl:px-3 py-3 text-left min-w-52 max-w-xs break-words">
                        {o.name}
                        <p className="text-xs text-gray-500 font-normal break-all">{o.contactEmail ?? "No contact email"}</p>
                        {twin && (
                          <p className="text-xs text-gray-600 font-normal">
                            {recordOrigin(o)}
                            {!o.contactEmail && o.managers.length > 0 && ` · manager ${o.managers[0].email}`}
                          </p>
                        )}
                      </th>
                      <td>
                        {o.managers.length || (
                          <button type="button" onClick={() => openEditor(o.id)} aria-label={`Add a manager to ${title}`}
                            className="whitespace-nowrap px-2 py-1 text-xs font-semibold leading-snug text-amber-800">
                            No manager <span className="block underline">Add a manager</span>
                          </button>
                        )}
                      </td>
                      <td>{o.seats.issued}</td>
                      <td>
                        {o.seats.pending}
                        {o.seats.invited > 0 && <p className="text-xs text-gray-600">{o.seats.invited} invited</p>}
                      </td>
                      <td>{o.seats.active}</td>
                      <td>{o.seats.revoked}</td>
                      <td>
                        <Link to={`/orders?organizationId=${encodeURIComponent(o.id)}`} aria-label={`${o.orderCount} orders for ${title}`} className="-m-2 p-2 underline font-semibold">
                          {o.orderCount}
                        </Link>
                      </td>
                      <td className="px-2 xl:px-3">
                        <div className="flex items-center justify-center gap-4 font-semibold">
                          <Link to={`/licenses?organizationId=${encodeURIComponent(o.id)}`} aria-label={`Keys for ${title}`} className="-m-2 inline-flex items-center gap-1 p-2 hover:underline">
                            <Key size={14} /> Keys
                          </Link>
                          <Menu label={`Manage ${title}`} button={<>Manage <ChevronDown size={15} /></>}
                            className="inline-flex items-center gap-3 rounded-md border border-gray-300 bg-white px-4 py-1.5 shadow-sm hover:bg-gray-50">
                            <button type="button" onClick={() => openEditor(o.id)} className={menuItem}><Pencil size={15} /> Edit Organization</button>
                            <button type="button" onClick={() => openEditor(o.id, true)} className={menuItem}><LinkIcon size={15} /> Link / Merge Organization</button>
                          </Menu>
                        </div>
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </ScrollTable>
            <p className="pb-3 pt-2 text-xs italic text-gray-500">Pending licenses are not in use yet: available or invited.</p>
            <div className="flex flex-wrap items-center justify-between gap-3 pt-4 border-t border-gray-200 text-sm">
              <span role="status" className="text-gray-600">
                Showing {(page - 1) * PER_PAGE + 1}–{(page - 1) * PER_PAGE + orgs.length} of {totalCount} {totalCount === 1 ? "organization" : "organizations"}
              </span>
              {totalPages > 1 && (
                <nav aria-label="Organization pages" className="flex flex-wrap gap-1.5">
                  {page > 1 && <Link to={pageLink(page - 1)} className={pageButton}>Previous</Link>}
                  {Array.from({ length: Math.min(5, totalPages) }, (_, i) => i + firstPage).map((n) => (
                    <Link key={n} to={pageLink(n)} aria-current={n === page ? "page" : undefined}
                      className={n === page ? "bg-brand-navy rounded-md text-white px-3 py-1.5" : pageButton}>{n}</Link>
                  ))}
                  {page < totalPages && <Link to={pageLink(page + 1)} className={pageButton}>Next</Link>}
                </nav>
              )}
            </div>
          </>
        )}
      </section>

      {editor && (
        <Modal key={`${editor.id ?? "create"}-${!!editor.merge}`} wide busy={busy} message={result?.message} error={result?.error} onClose={() => setEditor(null)}
          title={editor.merge ? "Link / Merge Organization" : editor.id ? "Edit Organization" : "Create Organization"}>
          <div className="space-y-5 p-6 text-brand-navy">
          {/* Starts afresh once the Shopify link has changed who can be merged. */}
          {editor.merge && org ? <MergeOrganization key={org.shopifyCustomerId} org={org} choices={mergeChoices} fetcher={fetcher} /> : <>
          <fetcher.Form id="organization" method="post" className="space-y-3 text-sm" onSubmit={(e) => {
            const name = String(new FormData(e.currentTarget).get("name"));
            const twin = !editor.id && mergeChoices.find((c) => sameName(c.name, name));
            if (twin && !confirm(`There is already an organization with this name: ${describeRecord(twin)}. Create another one?`)) e.preventDefault();
          }}>
            <input type="hidden" name="intent" value={editor.id ? "edit" : "create"} />
            {editor.id && <input type="hidden" name="orgId" value={editor.id} />}
            <label className="block space-y-1">
              <span className="font-semibold">Organization name</span>
              <input name="name" required maxLength={120} defaultValue={org?.name} className={field} />
            </label>
            <label className="block space-y-1">
              <span className="font-semibold">Contact email (optional)</span>
              <input name="contactEmail" type="email" defaultValue={org?.contactEmail ?? ""} className={field} />
            </label>
            {org && (
              <p className="text-xs text-gray-600">
                Created {new Date(org.createdAt).toLocaleDateString("en-US", { timeZone: "UTC" })}
                {` · ${org.shopifyCustomerId ? `Shopify customer ${org.shopifyCustomerId}` : "Not linked to Shopify"}`}<br />
                {org.additionalContacts.length > 0 && <>Other contacts: {org.additionalContacts.join(", ")}<br /></>}
                {org.seats.active} in use · {org.seats.invited} invited · {org.seats.available} available
              </p>
            )}
            <button disabled={busy} type="submit" className={primaryButton}>{editor.id ? "Save changes" : "Create"}</button>
          </fetcher.Form>
          {org && (
            <section className="pt-4 border-t border-gray-200 text-sm space-y-3">
              <h3 className="font-bold">Managers</h3>
              {org.managers.length === 0 && (
                <div className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-900">
                  <p>Nobody can sign in for this organization yet. A manager gets an email with a link to sign in and assign licenses.</p>
                  {org.contactEmail && (
                    <button type="button" disabled={busy} className={`${primaryButton} max-w-full break-all`}
                      onClick={() => fetcher.submit({ intent: "edit", orgId: org.id, name: org.name, managers: org.contactEmail!, addManager: "1" }, { method: "post", flushSync: true })}>
                      <UserPlus size={14} className="shrink-0" /> Add {org.contactEmail}
                    </button>
                  )}
                </div>
              )}
              <ul className="space-y-2">
                {org.managers.map((m) => (
                  <li key={m.id} className="flex items-center justify-between gap-4">
                    <span className="break-all">{m.email}</span>
                    <fetcher.Form method="post" onSubmit={(e) => { if (!confirm(`Remove ${m.email} as a manager of ${org.name}?`)) e.preventDefault(); }}>
                      <input type="hidden" name="intent" value="remove_manager" />
                      <input type="hidden" name="orgId" value={org.id} />
                      <input type="hidden" name="userId" value={m.id} />
                      <button type="submit" disabled={busy} aria-label={`Remove ${m.email}`} className="-m-2 p-2 text-red-700 hover:underline">Remove</button>
                    </fetcher.Form>
                  </li>
                ))}
              </ul>
              {/* Part of the form above, so that neither button ignores what was typed for the other. */}
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <input ref={managerField} form="organization" name="managers" inputMode="email" autoCapitalize="none" autoComplete="off"
                    aria-label="Manager emails" aria-describedby="manager-hint" placeholder="manager@company.com" className={`${field} min-w-0`} />
                  <button form="organization" type="submit" name="addManager" value="1" disabled={busy} className={`${primaryButton} shrink-0`}><UserPlus size={14} /> Add manager</button>
                </div>
                <p id="manager-hint" className="text-xs text-gray-600">Several addresses: separate them with commas.</p>
              </div>
            </section>
          )}
          {org && org.merges.length > 0 && <MergeHistory merges={org.merges} />}
          </>}
          </div>
        </Modal>
      )}
    </div>
  );
}

type LoaderData = ReturnType<typeof useLoaderData<typeof loader>>;
type Organization = LoaderData["orgs"][number];
type MergeChoice = LoaderData["mergeChoices"][number];

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

function MergeOrganization({ org, choices, fetcher }: {
  org: Organization; choices: MergeChoice[]; fetcher: ReturnType<typeof useFetcher<typeof action>>;
}) {
  const busy = fetcher.state !== "idle";
  const [otherId, setOtherId] = useState("");
  const [keepId, setKeepId] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const self = choices.find((c) => c.id === org.id);
  // Two different Shopify customers are never merged.
  const candidates = choices.filter((c) => c.id !== org.id && !(c.shopifyCustomerId && org.shopifyCustomerId));
  const barred = choices.some((c) => c.id !== org.id && sameName(c.name, org.name) && !candidates.includes(c));
  const matches = candidates.filter((c) => sameName(c.name, org.name));
  const others = candidates.filter((c) => !matches.includes(c));
  const other = candidates.find((c) => c.id === otherId);
  const describe = (c: MergeChoice) => `${describeRecord(c)} · ${count(c._count.licenses, "license")}`;
  const option = (c: MergeChoice) => <option key={c.id} value={c.id}>{describe(c)}</option>;

  function choose(id: string) {
    setOtherId(id);
    setConfirmed(false);
    // The Shopify-linked record is preferred; the admin can switch it.
    setKeepId(candidates.find((c) => c.id === id)?.shopifyCustomerId ? id : org.id);
  }

  const pair = self && other ? [self, other] : [];
  const keep = pair.find((c) => c.id === keepId);
  const gone = pair.find((c) => c.id !== keepId);
  return (
    <div className="space-y-5 text-sm">
      <fetcher.Form method="post" className="space-y-3">
        <p>Combine <strong>{describeRecord(org)}</strong> with another record of the same organization.</p>
        <label className="block space-y-1">
          <span className="font-semibold">Organization to combine with</span>
          <select required value={otherId} onChange={(e) => choose(e.target.value)} className={field}>
            <option value="" disabled>{candidates.length ? "Choose…" : "No other organization can be merged"}</option>
            {matches.length > 0 && <optgroup label="Same name">{matches.map(option)}</optgroup>}
            {others.length > 0 && <optgroup label={matches.length ? "Other organizations" : "Organizations"}>{others.map(option)}</optgroup>}
          </select>
        </label>
        {barred && (
          <p className="text-gray-600">
            Another record named {org.name} is not listed: it belongs to a different Shopify customer, and two Shopify customers are never merged.
          </p>
        )}
        {keep && gone && (
          <>
            <fieldset className="space-y-2">
              <legend className="font-semibold">Main record to keep</legend>
              {pair.map((c) => (
                <label key={c.id} className="flex items-start gap-2">
                  <input type="radio" checked={keepId === c.id} onChange={() => { setKeepId(c.id); setConfirmed(false); }} className="mt-1" />
                  <span className="min-w-0 break-words">{describe(c)}{c.shopifyCustomerId && <strong> (recommended)</strong>}</span>
                </label>
              ))}
            </fieldset>
            <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-amber-900 space-y-1">
              <p>
                {moved(gone._count)} will move to <strong>{keep.name}</strong>. Learner access and progress do not change.
              </p>
              {gone.contactEmail && gone.contactEmail !== keep.contactEmail && <p>{gone.contactEmail} is kept as a contact.</p>}
              <p>The other record is then removed. This cannot be undone.</p>
            </div>
            <label className="flex items-start gap-2 font-semibold">
              <input type="checkbox" name="confirm" value="1" required checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} className="mt-1" />
              These are the same organization. Merge them.
            </label>
            <input type="hidden" name="intent" value="merge" />
            <input type="hidden" name="orgId" value={keep.id} />
            <input type="hidden" name="mergeId" value={gone.id} />
          </>
        )}
        <button type="submit" disabled={busy || !confirmed} className={primaryButton}>Merge organizations</button>
      </fetcher.Form>
      <Section title="Shopify customer">
        {org.shopifyCustomerId ? (
          <fetcher.Form method="post" className="space-y-2"
            onSubmit={(e) => { if (!confirm(`Remove the link between ${org.name} and Shopify customer ${org.shopifyCustomerId}? Their next organization order will then create a new record, unless you link them again.`)) e.preventDefault(); }}>
            <input type="hidden" name="intent" value="unlink_shopify" />
            <input type="hidden" name="orgId" value={org.id} />
            <input type="hidden" name="shopifyCustomerId" value={org.shopifyCustomerId} />
            <p>Linked to Shopify customer {org.shopifyCustomerId}.</p>
            <p className="text-gray-600">Is this the wrong customer? Remove the link, then enter the right one. Orders and licenses stay where they are.</p>
            <button type="submit" disabled={busy} className="font-semibold text-red-700 hover:underline disabled:opacity-50">Remove link</button>
          </fetcher.Form>
        ) : (
          <fetcher.Form method="post" className="space-y-2">
            <input type="hidden" name="intent" value="link_shopify" />
            <input type="hidden" name="orgId" value={org.id} />
            <p className="text-gray-600">
              If the customer has no record here yet, link their Shopify ID. Their next organization order (with a company name, or two or more seats of a course) is then added here.
            </p>
            <div className="flex gap-2">
              <input name="shopifyCustomerId" required inputMode="numeric" aria-label="Shopify customer ID" placeholder="Shopify customer ID" className={`${field} min-w-0`} />
              <button type="submit" disabled={busy} className={`${primaryButton} shrink-0`}>Link customer</button>
            </div>
          </fetcher.Form>
        )}
      </Section>
      {org.merges.length > 0 && <MergeHistory merges={org.merges} />}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2 border-t border-gray-200 pt-4 text-sm">
      <h3 className="font-bold">{title}</h3>
      {children}
    </section>
  );
}

function MergeHistory({ merges }: { merges: Organization["merges"] }) {
  return (
    <Section title="Merge history">
      <ul className="space-y-1 text-xs text-gray-600">
        {merges.map((m) => (
          <li key={m.id}>
            {new Date(m.createdAt).toLocaleDateString("en-US", { timeZone: "UTC" })}: “{m.mergedName}” merged by {m.mergedBy} ({moved(m)})
          </li>
        ))}
      </ul>
    </Section>
  );
}
