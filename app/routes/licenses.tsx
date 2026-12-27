import { useLoaderData, Form, Link, useFetcher } from "react-router";
import type { LoaderFunctionArgs, ActionFunctionArgs } from "react-router";
import { data } from "react-router";
import { Prisma } from "@prisma/client";
import { prisma } from "../utils/db.server";
import { requireAdmin } from "../utils/auth.server";
import { generateLicenseKey } from "../utils/auth.server";
import { sendLicenseEmail, sendSeatInvitationEmail } from "../utils/email.server";
import {
  PLACEHOLDER_EMAIL,
  isPlaceholderEmail,
  normalizeLicenseKey,
  OPEN_CHARGEBACK,
  REVOKE_REASON,
  chargebackLabel,
  revokeReasonLabel,
  isMoneyRevocation,
  isPaymentRevocation,
  resolveQuestion,
} from "../utils/license";
import {
  revokedFields,
  lockSeat,
  lockUserAndFindActiveLicense,
  ensureEnrollment,
  deleteEmptyManualOrders,
} from "../utils/license.server";
import { emailFormatError } from "../utils/registration.server";
import {
  cleanOrderName,
  isManualOrderId,
  manualOrderIdBase,
  MANUAL_ORDER_STATUS,
  nextManualOrder,
  typedOrderNumber,
} from "../utils/manual-order";
import { orderTitles, seatOf } from "../utils/org-inventory";
import { describeRecord, sharedNames } from "../utils/organizations";
import { OrderNumber } from "../components/OrderNumber";
import { ScrollTable } from "../components/ScrollTable";
import { useCallback, useState, useEffect, type ChangeEvent, type ReactNode } from "react";
import { Email } from "../components/Email";
import { Menu, menuItem } from "../components/Menu";
import { Modal } from "../components/Modal";
import { Notice } from "../components/Notice";
import { useDraft } from "../components/useDraft";
import {
  Plus,
  X,
  Ban,
  Key,
  AlertCircle,
  Copy,
  Check,
  ChevronLeft,
  ChevronRight,
  Mail,
  Loader2,
  Trash2,
  ShoppingBag,
  AtSign,
  UserPlus,
  UserMinus,
  RotateCcw,
} from "lucide-react";

const PER_PAGE = 20;

/**
 * A key as it appears in the server log: only the last block. Logs end up in
 * Plesk's error log and in `npm run report` output, and a released or restored
 * key is redeemable by whoever reads it. The last 4 characters still find it
 * with the search box on this page.
 */
const logKey = (key: string | null | undefined) => (key ? `LIC-****-****-${key.slice(-4)}` : "?");

/**
 * A key that has never reached ANYONE.
 *
 * "Not redeemed" is not enough on its own: a customer who buys on Friday and
 * redeems on Monday holds a paid, emailed key that is still PENDING with no
 * user attached, and it must survive the clean-up. So this also requires that
 * the key never came from an order (`shopifyOrderId: null`) and was never
 * addressed to a real person (`customerEmail` is still the bulk placeholder).
 * What is left is pure over-generation, which loses nothing but the key. A
 * released seat keeps its redeemedAt (see "release"), so it is never in here.
 *
 * Used as the `where` fragment for BOTH the count the admin is shown and the
 * delete that follows, so the number and the rows can never disagree.
 */
const NO_BUYER = [
  { customerEmail: PLACEHOLDER_EMAIL },
  { customerEmail: "pending@customer.com" },
  { customerEmail: { endsWith: "@placeholder.com" } },
];

const NEVER_ISSUED = {
  userId: null,
  redeemedAt: null,
  // A manual key may have a placeholder buyer but an outstanding invitation,
  // or belong to an organization whose managers have yet to assign it.
  assignedEmail: null,
  organizationId: null,
  status: "PENDING",
  shopifyOrderId: null,
  // The SQL mirror of isPlaceholderEmail() in utils/license.ts.
  OR: NO_BUYER,
} as const;

/**
 * Counted alongside, so the clean-up dialog can say what it is leaving behind:
 * every other unused key, released seats (which keep redeemedAt) included.
 */
const ISSUED_BUT_UNREDEEMED = {
  userId: null,
  status: "PENDING",
  NOT: NEVER_ISSUED,
} as const;

export async function loader({ request }: LoaderFunctionArgs) {
  await requireAdmin(request);

  const url = new URL(request.url);
  const VALID_STATUS = ["ALL", "ACTIVE", "PENDING", "REVOKED"] as const;
  type StatusFilter = (typeof VALID_STATUS)[number];
  const rawStatus = url.searchParams.get("status") || "ALL";
  const statusFilter: StatusFilter = (VALID_STATUS as readonly string[]).includes(rawStatus)
    ? (rawStatus as StatusFilter)
    : "ALL";
  const rawPage = parseInt(url.searchParams.get("page") || "1", 10);
  const requestedPage = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;
  // The Users page links here with ?q=<email>.
  const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
  const organizationId = url.searchParams.get("organizationId")?.trim() || "";
  const orderId = url.searchParams.get("orderId")?.trim() || "";
  const courseId = url.searchParams.get("courseId")?.trim() || "";

  // A search narrows the status filter, never replaces it. Keys are matched
  // both loosely and in canonical form, so "lic abcd efgh jkmn" finds
  // LIC-ABCD-EFGH-JKMN. An order is found by its number ("#1001", with or
  // without the "#"), a manual one also by its short name ("Demo" lists
  // Demo-001 and Demo-002), or by Shopify's internal order id.
  const orderQ = typedOrderNumber(q);
  const search = q
    ? {
        OR: [
          { key: { contains: q, mode: "insensitive" as const } },
          { key: normalizeLicenseKey(q) },
          { shopifyOrderId: orderQ },
          { shopifyOrderName: { contains: orderQ, mode: "insensitive" as const } },
          { customerEmail: { contains: q, mode: "insensitive" as const } },
          { user: { email: { contains: q, mode: "insensitive" as const } } },
          { user: { name: { contains: q, mode: "insensitive" as const } } },
          { assignedEmail: { contains: q, mode: "insensitive" as const } },
          { organization: { name: { contains: q, mode: "insensitive" as const } } },
        ],
      }
    : {};
  const where = {
    ...(organizationId ? { organizationId } : {}),
    ...(orderId ? { shopifyOrderId: orderId } : {}),
    ...(courseId ? { courseId } : {}),
    ...(statusFilter !== "ALL" ? { status: statusFilter } : {}),
    ...search,
  };

  // Counted first so the requested page can be clamped: deleting the last row
  // of the last page would otherwise leave the admin staring at an empty table.
  const totalCount = await prisma.license.count({ where });
  const totalPages = Math.max(1, Math.ceil(totalCount / PER_PAGE));
  const page = Math.min(requestedPage, totalPages);

  const [licenses, courses, unusedGroups, keptGroups, attentionOrders, organizations, orders, orderGroups, orderDetails, dispute] = await Promise.all([
    prisma.license.findMany({
      where,
      include: {
        course: { select: { id: true, title: true } },
        user: { select: { id: true, name: true, email: true, role: true } },
        organization: { select: { id: true, name: true } },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: PER_PAGE,
      skip: (page - 1) * PER_PAGE,
    }),
    prisma.course.findMany({
      orderBy: { title: "asc" },
      select: { id: true, title: true },
    }),
    // How many keys per course have never been handed to anyone. These are the
    // only ones the bulk clean-up will touch.
    prisma.license.groupBy({
      by: ["courseId"],
      where: NEVER_ISSUED,
      _count: { _all: true },
    }),
    prisma.license.groupBy({
      by: ["courseId"],
      where: ISSUED_BUT_UNREDEEMED,
      _count: { _all: true },
    }),
    // Paid Shopify orders with line items that matched no course: the buyer
    // paid and got no key for them. Listed until resolved (or cancelled).
    prisma.shopifyOrder.findMany({
      where: { unmappedAt: { not: null }, cancelledAt: null },
      orderBy: { unmappedAt: "desc" },
      take: 25,
      select: { orderId: true, orderName: true, customerEmail: true, unmappedItems: true, unmappedAt: true },
    }),
    prisma.organization.findMany({
      orderBy: { name: "asc" },
      select: { id: true, name: true, contactEmail: true, shopifyCustomerId: true, createdAt: true },
    }),
    prisma.shopifyOrder.findMany({
      orderBy: [{ processedAt: "desc" }, { orderId: "desc" }],
      select: { orderId: true, orderName: true, organizationId: true, processedAt: true, financialStatus: true, cancelledAt: true },
    }),
    // The summary covers the whole order, even when the filtered page only
    // shows some of its courses or pending keys.
    orderId
      ? prisma.license.groupBy({
          by: ["status", "courseId"],
          where: { shopifyOrderId: orderId },
          _count: { _all: true },
        })
      : [],
    orderId ? prisma.shopifyOrder.findUnique({ where: { orderId }, select: { lineItems: true } }) : null,
    orderId ? prisma.shopifyDispute.findFirst({ where: { orderId, ...OPEN_CHARGEBACK }, select: { status: true } }) : null,
  ]);

  const order = orders.find((o) => o.orderId === orderId);
  const orderCourses = new Set(orderGroups.map((g) => g.courseId));
  const bought = orderTitles(orderDetails?.lineItems, new Map(courses.map((c) => [c.id, c.title])));
  const totals = { ACTIVE: 0, PENDING: 0, REVOKED: 0 };
  for (const g of orderGroups) totals[g.status] += g._count._all;
  const orderSummary = orderId && (order || orderGroups.length)
    ? {
        name: order?.orderName ?? `#${orderId}`,
        manual: isManualOrderId(orderId),
        processedAt: order?.processedAt,
        payment: order?.cancelledAt ? "Cancelled" : order?.financialStatus,
        dispute: dispute && chargebackLabel(dispute.status),
        courses: bought.length ? bought : courses.filter((c) => orderCourses.has(c.id)).map((c) => c.title),
        issued: totals.ACTIVE + totals.PENDING + totals.REVOKED,
        pending: totals.PENDING,
        active: totals.ACTIVE,
        revoked: totals.REVOKED,
      }
    : null;

  const unusedByCourse: Record<string, number> = {};
  for (const g of unusedGroups) unusedByCourse[g.courseId] = g._count._all;
  const keptByCourse: Record<string, number> = {};
  for (const g of keptGroups) keptByCourse[g.courseId] = g._count._all;

  return {
    licenses, courses, statusFilter, q, page, totalPages, totalCount,
    organizationId, orderId, courseId, orderSummary,
    orders: orders.map(({ orderId, orderName, organizationId }) => ({ orderId, orderName, organizationId })),
    unusedByCourse, keptByCourse, organizations,
    attentionOrders: attentionOrders.map((o) => ({
      ...o,
      unmappedItems: Array.isArray(o.unmappedItems) ? o.unmappedItems.map(String) : [],
    })),
  };
}

/** Reserved by an organization for a learner who has not accepted yet. */
const isInvited = (license: { status: string; assignedEmail: string | null }) =>
  license.status === "PENDING" && !!license.assignedEmail;

/** Emails a key: to the learner an organization gives it to, or to the person who bought it. */
function sendKey(
  to: string,
  licenseKey: string,
  license: { course: { title: string } | null; organization: { name: string } | null; user?: { email: string } | null },
  toLearner: boolean,
) {
  const courseTitle = license.course?.title ?? "Your Course";
  return toLearner
    ? sendSeatInvitationEmail({
        to, licenseKey, courseTitle, orgName: license.organization?.name ?? "Your organization", accepted: !!license.user,
      })
    : sendLicenseEmail({ to, licenseKey, courseTitle });
}

/**
 * Why a license of an organization can't be reserved for this learner as well,
 * or null. A second one would stay reserved for someone who cannot use it.
 */
async function secondSeat(
  tx: Prisma.TransactionClient,
  license: { id: string; courseId: string; organizationId: string | null; organization: { name: string } | null },
  email: string,
) {
  if (!license.organizationId) return null;
  await lockSeat(tx, license.organizationId, license.courseId, email);
  const held = await tx.license.findFirst({
    where: { ...seatOf(license.organizationId, license.courseId, email), id: { not: license.id } },
    select: { status: true },
  });
  return held && `${email} ${held.status === "ACTIVE" ? "already has this course" : "is already invited to this course"} at ${license.organization?.name}.`;
}

export async function action({ request }: ActionFunctionArgs) {
  const admin = await requireAdmin(request);

  const formData = await request.formData();
  const intent = formData.get("intent");

  if (intent === "resend_email") {
    const id = formData.get("id") as string;
    if (!id) return data({ error: "Missing license ID" }, { status: 400 });

    const license = await prisma.license.findUnique({
      where: { id },
      include: { course: true, organization: { select: { name: true } }, user: { select: { email: true } } },
    });
    if (!license) return data({ error: "License not found" }, { status: 404 });
    if (license.status === "REVOKED") {
      return data({ error: "This license is revoked - cannot resend an activation email." }, { status: 400 });
    }
    // A key that is taken goes to its learner, not to the buyer of the order:
    // a reserved seat opens for nobody else, and a redeemed one is theirs.
    const invited = isInvited(license);
    const to = invited ? license.assignedEmail! : license.user?.email ?? license.customerEmail;
    if (!invited && isPlaceholderEmail(to)) {
      return data(
        { error: `Key ${license.key} has no customer email.` + (license.status === "PENDING" ? " Use Change Email to add one." : "") },
        { status: 400 },
      );
    }

    const sent = await sendKey(to, license.key, license, invited || !!(license.organization && license.user));
    if (!sent.ok) {
      return data({ error: `Email to ${to} could not be sent: ${sent.error}` }, { status: 502 });
    }
    if (invited) {
      await prisma.license.updateMany({ where: { id, assignedEmail: to, status: "PENDING" }, data: { invitedAt: new Date() } });
    }

    return data({ success: true, message: `${invited ? "Invitation" : "Email"} resent to ${to}.` });
  }

  if (intent === "revoke") {
    const id = formData.get("id") as string;
    if (!id) return data({ error: "Missing license ID" }, { status: 400 });
    // updateMany never throws on a missing row (unlike update → P2025 → 500).
    // Access is enforced from license status (see utils/access.server.ts), so
    // the student loses the course immediately — no enrollment cleanup needed.
    // The reason is recorded so the list can say why, and so Restore can tell
    // an admin's own revoke from a Shopify refund.
    const r = await prisma.license.updateMany({
      where: { id, status: { not: "REVOKED" } },
      data: revokedFields(REVOKE_REASON.ADMIN),
    });
    if (r.count === 0)
      return data({ error: "License not found or already revoked." }, { status: 404 });

    const revoked = await prisma.license.findUnique({
      where: { id },
      select: { key: true, course: { select: { title: true } }, user: { select: { email: true } } },
    });
    console.warn(
      `[licenses] ${admin.email} revoked key ${revoked?.key ? logKey(revoked.key) : id} ` +
        `(course "${revoked?.course?.title ?? "?"}"` +
        (revoked?.user ? `, held by ${revoked.user.email}` : ", unredeemed") +
        ")",
    );
    return data({
      success: true,
      message: `Key ${revoked?.key} revoked` + (revoked?.user ? ` — ${revoked.user.email} no longer has access.` : "."),
    });
  }

  if (intent === "restore") {
    const id = formData.get("id") as string;
    if (!id) return data({ error: "Missing license ID" }, { status: 400 });

    const license = await prisma.license.findUnique({
      where: { id },
      select: {
        id: true,
        key: true,
        status: true,
        userId: true,
        courseId: true,
        organizationId: true,
        assignedEmail: true,
        revokedReason: true,
        course: { select: { title: true } },
        user: { select: { email: true } },
        organization: { select: { name: true } },
      },
    });
    if (!license) return data({ error: "License not found." }, { status: 404 });
    if (license.status !== "REVOKED") {
      return data({ error: "Only a revoked key can be restored." }, { status: 400 });
    }
    // The customer got their money back, so handing the course back has to be
    // a deliberate choice rather than a stray click.
    if (isPaymentRevocation(license.revokedReason) && formData.get("confirmRefunded") !== "1") {
      return data(
        {
          error:
            "This key was revoked because the order was refunded, cancelled or charged back in Shopify. " +
            "Confirm to restore it anyway.",
        },
        { status: 400 },
      );
    }

    const { userId, courseId } = license;
    let outcome: "restored" | "changed" | { heldBy: string } | { refused: string };
    if (userId) {
      // Back to its holder. Locking the user row makes this wait for (or block)
      // a redeem or grant of the same course, so they can't end up with two
      // live keys for one course.
      outcome = await prisma.$transaction(async (tx) => {
        const other = await lockUserAndFindActiveLicense(tx, userId, courseId, license.id);
        if (other) return { heldBy: other.key };
        const refused = license.user && await secondSeat(tx, license, license.user.email);
        if (refused) return { refused };
        // Pinned to the holder and the reason checked above: if the account
        // was deleted or a refund re-revoked the key meanwhile, nothing changes.
        const r = await tx.license.updateMany({
          where: { id: license.id, status: "REVOKED", userId, revokedReason: license.revokedReason },
          data: { status: "ACTIVE", revokedAt: null, revokedReason: null },
        });
        if (r.count === 0) return "changed" as const;
        await ensureEnrollment(tx, userId, courseId);
        return "restored" as const;
      });
    } else {
      // Nobody holds it (their account was deleted, or it was revoked before
      // anyone redeemed it), so it goes back to unused. redeemedAt and
      // customerEmail stay as they are: they are what keeps a key that has
      // been out in the world away from "Delete Unused Keys".
      outcome = await prisma.$transaction(async (tx) => {
        const refused = license.assignedEmail && await secondSeat(tx, license, license.assignedEmail);
        if (refused) return { refused };
        const r = await tx.license.updateMany({
          where: { id: license.id, status: "REVOKED", userId: null, revokedReason: license.revokedReason },
          data: { status: "PENDING", revokedAt: null, revokedReason: null },
        });
        return r.count === 0 ? "changed" as const : "restored" as const;
      });
    }

    if (outcome === "changed") {
      return data(
        { error: "This key changed while you were looking at it. Reload and try again." },
        { status: 409 },
      );
    }
    if (outcome !== "restored") {
      return data(
        { error: "refused" in outcome ? outcome.refused : `This student already has access to the course through key ${outcome.heldBy}.` },
        { status: 409 },
      );
    }

    console.warn(
      `[licenses] ${admin.email} restored key ${logKey(license.key)} ` +
        `(course "${license.course?.title ?? "?"}"` +
        (userId ? `, held by ${license.user?.email ?? "?"}` : ", back to unused") +
        `, was: ${revokeReasonLabel(license.revokedReason)})`,
    );

    return data({
      success: true,
      message: userId
        ? `Access restored — ${license.user?.email ?? "the student"} can open "${license.course?.title ?? "the course"}" again.`
        : license.assignedEmail
          ? `Key ${license.key} restored — it is reserved for ${license.assignedEmail} again, and the invitation they were sent works.`
          : `Key ${license.key} restored — nobody holds it, so it is unused again and can be redeemed.`,
    });
  }

  if (intent === "grant") {
    const email = String(formData.get("email") || "").trim().toLowerCase();
    const courseId = String(formData.get("courseId") || "").trim();
    if (!email) return data({ error: "Enter the email of the account." }, { status: 400 });
    if (!courseId) return data({ error: "Please select a course." }, { status: 400 });

    const course = await prisma.course.findUnique({
      where: { id: courseId },
      select: { id: true, title: true },
    });
    if (!course) return data({ error: "Selected course does not exist." }, { status: 400 });

    // Emails are stored lowercased everywhere (register, redeem, Users page).
    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true },
    });
    if (!user) {
      return data(
        { error: "No account with that email. Create it on the Users page first." },
        { status: 404 },
      );
    }

    let granted: { key: string } | { heldBy: string };
    try {
      granted = await prisma.$transaction(async (tx) => {
        const existing = await lockUserAndFindActiveLicense(tx, user.id, course.id);
        if (existing) return { heldBy: existing.key };
        // A real key, already redeemed by them, so the grant shows up in this
        // list and the export like any other licence and can be revoked or
        // released the same way.
        const created = await tx.license.create({
          data: {
            key: generateLicenseKey(),
            courseId: course.id,
            userId: user.id,
            customerEmail: user.email,
            status: "ACTIVE",
            redeemedAt: new Date(),
            isBulk: false,
          },
          select: { key: true },
        });
        await ensureEnrollment(tx, user.id, course.id);
        return { key: created.key };
      });
    } catch (e: any) {
      // Foreign key: the account was deleted between the lookup and the insert.
      if (e?.code === "P2003") {
        return data(
          { error: "That account no longer exists. Reload and try again." },
          { status: 409 },
        );
      }
      throw e;
    }

    if ("heldBy" in granted) {
      return data(
        { error: `${user.email} already has access to "${course.title}".` },
        { status: 409 },
      );
    }

    console.warn(
      `[licenses] ${admin.email} granted course "${course.title}" to ${user.email} (key ${logKey(granted.key)})`,
    );

    return data({
      success: true,
      message: `Access granted — ${user.email} can open "${course.title}" now. Their key is ${granted.key}. No email was sent, so let them know.`,
    });
  }

  if (intent === "release") {
    const id = formData.get("id") as string;
    if (!id) return data({ error: "Missing license ID" }, { status: 400 });

    const license = await prisma.license.findUnique({
      where: { id },
      select: {
        key: true,
        status: true,
        userId: true,
        courseId: true,
        customerEmail: true,
        shopifyOrderId: true,
        course: { select: { title: true } },
        user: { select: { email: true } },
      },
    });
    if (!license) return data({ error: "License not found." }, { status: 404 });
    if (license.status !== "ACTIVE" || !license.userId) {
      return data({ error: "Only a key someone is using can be released." }, { status: 400 });
    }
    const holderId = license.userId;
    const fromShopify = !!license.shopifyOrderId && !isManualOrderId(license.shopifyOrderId);
    const holder = license.user?.email ?? license.customerEmail;

    // The seat gets a NEW key string: the old one stops working, so the
    // previous holder can't simply redeem it again and take the seat back.
    // - redeemedAt is kept: it is what keeps a released seat out of "Delete
    //   Unused Keys" (Restore keeps it for the same reason).
    // - An admin key's address is usually its holder's (grant, or redeem
    //   filling in a batch key), so it is cleared: "Resend Email" must not mail
    //   the new key to the person who just lost the seat. A Shopify key keeps
    //   its buyer, who gets the new key from "Resend Email".
    // - isBulk: the redeem page must not pre-fill whatever address is stored.
    // - assignedEmail: an organization's seat was reserved for the person who
    //   just lost it. Without it the seat is available again for its managers.
    const releaseAs = (key: string) =>
      prisma.license.updateMany({
        where: { id, status: "ACTIVE", userId: holderId },
        data: {
          key,
          status: "PENDING",
          userId: null,
          assignedEmail: null,
          invitedAt: null,
          isBulk: true,
          ...(fromShopify ? {} : { customerEmail: PLACEHOLDER_EMAIL }),
        },
      });
    let newKey = generateLicenseKey();
    let r: { count: number };
    try {
      r = await releaseAs(newKey);
    } catch (e: any) {
      // The fresh key collided with an existing one (keys are unique): draw once more.
      if (e?.code !== "P2002") throw e;
      newKey = generateLicenseKey();
      r = await releaseAs(newKey);
    }
    if (r.count === 0) {
      return data(
        { error: "This key changed while you were looking at it. Reload and try again." },
        { status: 409 },
      );
    }

    // Access follows ACTIVE licences, so a second key for the same course
    // keeps it open - say so rather than claim they lost access.
    const stillHeld = await prisma.license.findFirst({
      where: { userId: holderId, courseId: license.courseId, status: "ACTIVE" },
      select: { key: true },
    });

    console.warn(
      `[licenses] ${admin.email} released key ${logKey(license.key)} from ${holder} ` +
        `(course "${license.course?.title ?? "?"}"), new key ${logKey(newKey)}`,
    );

    const buyer =
      fromShopify && !isPlaceholderEmail(license.customerEmail) ? license.customerEmail : null;
    // Keys redeemed before the redeem page stopped filling in Shopify keys can
    // carry the holder's own address instead of a buyer's - don't call the
    // person who just lost the seat "the buyer".
    const buyerIsHolder =
      !!buyer && !!license.user?.email && buyer.toLowerCase() === license.user.email.toLowerCase();
    const resendHint = !buyer
      ? ". "
      : buyerIsHolder
        ? ` ("Resend Email" would send it to ${buyer}, who held the seat until now - copy the key instead if they shouldn't get it). `
        : ` ("Resend Email" sends it to the buyer, ${buyer}). `;
    return data({
      success: true,
      message:
        `Seat released — key ${license.key} no longer works. The seat's new key is ${newKey}: ` +
        "give it to the next learner" +
        resendHint +
        (stillHeld
          ? `${holder} still has the course through key ${stillHeld.key}.`
          : `${holder} no longer has access; their progress is kept.`),
    });
  }

  if (intent === "delete_license") {
    const id = formData.get("id") as string;
    if (!id) return data({ error: "Missing license ID" }, { status: 400 });

    const license = await prisma.license.findUnique({
      where: { id },
      select: {
        key: true,
        status: true,
        userId: true,
        redeemedAt: true,
        shopifyOrderId: true,
        shopifyLineItemId: true,
        customerEmail: true,
        revokedReason: true,
        course: { select: { title: true } },
        user: { select: { email: true } },
      },
    });
    if (!license) return data({ error: "License not found." }, { status: 404 });

    const inUse = !!license.userId || !!license.redeemedAt;

    // A licence someone actually holds is not something to lose to a stray
    // click, so the UI has to send an explicit acknowledgement. Revoking keeps
    // the record and removes access just as effectively; deleting is for
    // clearing out keys that should never have existed.
    if (inUse && formData.get("confirm") !== "DELETE") {
      return data(
        {
          error:
            "This key has already been redeemed. Deleting it needs the typed confirmation, " +
            "or use Revoke Access to remove the course without destroying the record.",
        },
        { status: 400 },
      );
    }

    // Guarded delete rather than delete-by-id: if the licence was redeemed
    // between the read above and this write, the row no longer matches and
    // nothing is destroyed. deleteMany also never throws on a missing row.
    //
    // The unused guard deliberately does NOT pin the status. A bulk key whose
    // holder's account was deleted comes back as REVOKED with userId null
    // (see users.tsx), and pinning PENDING made those impossible to clear.
    //
    // Only the licence row goes. A Shopify order's own row stays: it carries
    // the cancellation, and the webhook locks it before the keys, so deleting
    // it here (after the key) could also deadlock with a refund.
    const r = await prisma.license.deleteMany({
      where: inUse ? { id } : { id, userId: null, redeemedAt: null },
    });
    if (r.count === 0) {
      return data(
        { error: "License not deleted — it was redeemed while you were looking at it." },
        { status: 409 },
      );
    }

    const manual = isManualOrderId(license.shopifyOrderId);
    const orderGone = manual && (await deleteEmptyManualOrders()) > 0;

    // For the message below: how much of the order is left, and whether
    // Shopify cancelled it (then nothing is issued for it again).
    const order = license.shopifyOrderId && !manual
      ? {
          left: await prisma.license.count({ where: { shopifyOrderId: license.shopifyOrderId } }),
          cancelled: !!(
            await prisma.shopifyOrder.findUnique({
              where: { orderId: license.shopifyOrderId },
              select: { cancelledAt: true },
            })
          )?.cancelledAt,
        }
      : null;

    // There is no audit table in this app; a log line is the minimum record of
    // who destroyed what.
    console.warn(
      `[licenses] ${admin.email} deleted key ${logKey(license.key)} ` +
        `(${license.status}, course "${license.course?.title ?? "?"}"` +
        (license.userId
          ? `, held by ${license.user?.email ?? license.customerEmail}`
          : license.redeemedAt
            ? ", redeemed before, no holder"
            : ", unredeemed") +
        (license.shopifyOrderId ? `, order ${license.shopifyOrderId}` : "") +
        ")",
    );

    // What happens when Shopify sends the order again (the dialog says the
    // same, but only this side knows whether the order was cancelled). Refunded
    // and cancelled seats are remembered on the order, not on this key, so they
    // never come back. A key that knows its line item is topped up on its own;
    // an older one only comes back with the whole order, once no key is left.
    let shopifyNote = "";
    if (order) {
      shopifyNote =
        license.status === "REVOKED" && isMoneyRevocation(license.revokedReason)
          ? " It was refunded or cancelled in Shopify, so no new key is issued in its place."
          : order.cancelled
            ? " Its order was cancelled in Shopify, so no new key is issued in its place."
            : license.shopifyLineItemId
              ? " If Shopify sends its order again, a new key is issued in its place."
              : order.left === 0
                ? " It was the last key of its Shopify order. If Shopify sends that order again, new keys are issued for every license of it that was not refunded."
                : ` New keys are issued for its Shopify order only once all keys of that order have been deleted (${order.left} left).`;
    }

    return data({
      success: true,
      message:
        (license.userId
          ? "License deleted — the student has lost access to that course."
          : "License key deleted.") +
        (orderGone ? " It was the last key of its manual order, so the order is removed too." : shopifyNote),
    });
  }

  if (intent === "delete_unused") {
    const courseId = (formData.get("courseId") as string)?.trim();
    if (!courseId) return data({ error: "Please select a course." }, { status: 400 });

    const course = await prisma.course.findUnique({
      where: { id: courseId },
      select: { title: true },
    });
    if (!course) return data({ error: "Selected course does not exist." }, { status: 400 });

    // Scoped to NEVER_ISSUED, so anything redeemed, sold or emailed since the
    // admin opened the dialog is simply not in the set and survives.
    const r = await prisma.license.deleteMany({ where: { courseId, ...NEVER_ISSUED } });

    if (r.count === 0) {
      return data(
        { error: `No never-issued keys left for "${course.title}".` },
        { status: 404 },
      );
    }

    console.warn(
      `[licenses] ${admin.email} deleted ${r.count} unused key(s) for course "${course.title}"`,
    );

    return data({
      success: true,
      message: `${r.count} never-issued key${r.count > 1 ? "s" : ""} deleted for "${course.title}".`,
    });
  }

  // N8: a key emailed to the wrong address. Only an unused key can be
  // re-addressed. It gets a NEW key string, so the copy that went to the wrong
  // inbox stops working - correcting the email never adds a second seat.
  if (intent === "change_email") {
    const id = String(formData.get("id") || "");
    const newEmail = String(formData.get("newEmail") || "").trim().toLowerCase();
    if (!id) return data({ error: "Missing license ID" }, { status: 400 });
    // The same check as when the learner opens the account: an address it
    // refuses would hold a key nobody can use.
    const invalid = emailFormatError(newEmail);
    if (invalid) return data({ error: invalid }, { status: 400 });
    const license = await prisma.license.findUnique({
      where: { id },
      select: {
        key: true, status: true, userId: true, customerEmail: true, assignedEmail: true, organizationId: true, courseId: true,
        course: { select: { title: true } }, organization: { select: { name: true } },
      },
    });
    if (!license) return data({ error: "License not found." }, { status: 404 });
    if (license.status !== "PENDING" || license.userId) {
      return data(
        { error: "Only an unused key can be re-addressed. This one is already redeemed or revoked - use Release Seat to move a redeemed seat." },
        { status: 400 },
      );
    }
    // An organization's seat is reserved for that learner, so its managers can't
    // give it to someone else as well. The buyer of the order stays on it.
    const invited = isInvited(license);
    const reserve = invited || !!license.organizationId;
    let newKey = generateLicenseKey();
    const readdress = (key: string) =>
      prisma.$transaction(async (tx) => {
        const refused = await secondSeat(tx, { id, ...license }, newEmail);
        if (refused) return { refused, count: 0 };
        const { count } = await tx.license.updateMany({
          where: { id, status: "PENDING", userId: null, assignedEmail: license.assignedEmail },
          data: { key, ...(reserve ? { assignedEmail: newEmail, invitedAt: new Date() } : { customerEmail: newEmail }) },
        });
        return { count, refused: null };
      });
    let r: Awaited<ReturnType<typeof readdress>>;
    try {
      r = await readdress(newKey);
    } catch (e: any) {
      if (e?.code !== "P2002") throw e;
      newKey = generateLicenseKey();
      r = await readdress(newKey);
    }
    if (r.refused) return data({ error: r.refused }, { status: 409 });
    if (r.count === 0) {
      return data({ error: "This key changed while you were looking at it. Reload and try again." }, { status: 409 });
    }
    const sent = await sendKey(newEmail, newKey, license, reserve);
    console.warn(
      `[licenses] ${admin.email} re-addressed key ${logKey(license.key)} from ${license.assignedEmail ?? license.customerEmail} to ${newEmail} (new key ${logKey(newKey)})`,
    );
    return data({
      success: true,
      message:
        `${invited ? "Invitation re-addressed to" : reserve ? "License reserved for" : "Key re-addressed to"} ${newEmail}. ` +
        `The old key ${license.key} no longer works; the new key is ${newKey}` +
        (sent.ok ? " and was emailed to them." : "."),
      ...(!sent.ok && { error: `The email to ${newEmail} could not be sent (${sent.error}). Give them the new key yourself, or use Resend.` }),
    });
  }

  // The admin has dealt with an order's unissued items by hand (issued the
  // missing keys, refunded, or confirmed nothing is owed): stop listing it.
  if (intent === "resolve_unmapped") {
    const orderId = String(formData.get("orderId") || "");
    if (!orderId) return data({ error: "Missing order id." }, { status: 400 });
    const r = await prisma.shopifyOrder.updateMany({
      where: { orderId, unmappedAt: { not: null } },
      data: { unmappedItems: Prisma.DbNull, unmappedAt: null },
    });
    if (r.count === 0) {
      return data({ error: "That order no longer needs attention." }, { status: 404 });
    }
    console.warn(`[licenses] ${admin.email} marked Shopify order ${orderId} resolved (unissued items handled by hand)`);
    return data({ success: true, message: "Order marked as resolved." });
  }

  if (intent === "generate_bulk") {
    const rawCount = formData.get("count") as string;
    const courseId = (formData.get("courseId") as string)?.trim();
    const customerEmail = ((formData.get("customerEmail") as string) || "")
      .trim()
      .toLowerCase();
    const organizationId = String(formData.get("organizationId") || "") || null;
    const rawReference = String(formData.get("reference") || "").trim();
    const reference = cleanOrderName(rawReference);
    const count = parseInt(rawCount, 10);

    if (!count || isNaN(count) || count < 1 || count > 200) {
      return data(
        { error: "Count must be between 1 and 200." },
        { status: 400 },
      );
    }

    if (!courseId) {
      return data({ error: "Please select a course." }, { status: 400 });
    }
    const course = await prisma.course.findUnique({ where: { id: courseId } });
    if (!course) {
      return data(
        { error: "Selected course does not exist." },
        { status: 400 },
      );
    }

    const organization = organizationId && await prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true } });
    if (organizationId && !organization) {
      return data({ error: "Selected organization does not exist." }, { status: 400 });
    }
    if (organizationId && !rawReference) {
      return data({ error: "Enter a manual order name for the organization's keys, e.g. Demo." }, { status: 400 });
    }
    if (rawReference && !reference) {
      return data(
        { error: "The manual order name can be up to 30 letters, numbers, spaces and dashes, and starts with a letter or number." },
        { status: 400 },
      );
    }

    const generate = () =>
      prisma.$transaction(async (tx) => {
        let order: { orderId: string; orderName: string } | null = null;
        if (reference) {
          order = nextManualOrder(reference, await tx.shopifyOrder.findMany({
            where: { orderId: { startsWith: manualOrderIdBase(reference) } },
            select: { orderId: true, orderName: true },
          }));
          await tx.shopifyOrder.create({
            data: {
              ...order,
              organizationId,
              customerEmail: customerEmail || null,
              financialStatus: MANUAL_ORDER_STATUS,
              lineItems: [{ title: course.title, quantity: count, courseIds: [courseId] }],
            },
          });
        }
        await tx.license.createMany({
          data: Array.from({ length: count }, () => ({
            key: generateLicenseKey(),
            courseId,
            customerEmail: customerEmail || PLACEHOLDER_EMAIL,
            status: "PENDING" as const,
            isBulk: true,
            organizationId,
            shopifyOrderId: order?.orderId ?? null,
            shopifyOrderName: order?.orderName ?? null,
          })),
        });
        return order;
      });
    let order: Awaited<ReturnType<typeof generate>>;
    for (let attempt = 1; ; attempt++) {
      try {
        order = await generate();
        break;
      } catch (e: any) {
        // Another batch took this order number (or a key collided): nothing
        // was saved, so number it again.
        if (e?.code !== "P2002" || attempt === 3) throw e;
      }
    }

    return data({
      success: true,
      message:
        `${count} license key${count > 1 ? "s" : ""} generated for "${course.title}"` +
        (order ? ` under order ${order.orderName}` : "") +
        (organization ? ` for ${organization.name}.` : ".") +
        (customerEmail ? ` No email was sent to ${customerEmail}${organization ? "." : `: use Resend Email in the key's menu.`}` : ""),
    });
  }

  return data({ error: "Unknown action." }, { status: 400 });
}

// ── Delete a single licence ─────────────────────────────────────────

function DeleteLicenseDialog({
  license,
  onClose,
  onDone,
}: {
  license: any;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  // Its own fetcher, not the page's. The page-level one is shared by every
  // row action (revoke, restore, release) and the bulk-generate modal, so a
  // previous result would still be sitting in fetcher.data when this dialog
  // mounts - and the success effect below would close it before the admin had
  // done anything.
  const fetcher = useFetcher<any>();
  const inUse = !!license.userId || !!license.redeemedAt;
  // Redeemed once but held by nobody now: a released seat (PENDING), or a key
  // whose holder's account was deleted. Still typed-DELETE (inUse): a released
  // seat's key may already be with the next learner.
  const noHolder = inUse && !license.userId;
  const released = noHolder && license.status === "PENDING";
  const fromShopify = !!license.shopifyOrderId && !isManualOrderId(license.shopifyOrderId);
  const [typed, setTyped] = useState("");
  const busy = fetcher.state !== "idle";

  // Shown whether or not the key was redeemed: a paid key that is still
  // waiting in the customer's inbox comes back the same way. Refunded and
  // cancelled seats never do. Keys minted before line items were recorded
  // can't be topped up one at a time.
  const shopifyNote = fromShopify && (
    <div className="rounded-lg bg-amber-50 border border-amber-200 text-amber-800 px-4 py-3 text-sm flex items-start gap-2">
      <ShoppingBag size={14} className="shrink-0 mt-0.5" />
      <span>
        This key came from Shopify order{" "}
        <strong>
          {license.shopifyOrderName
            ? `${license.shopifyOrderName} (id ${license.shopifyOrderId})`
            : license.shopifyOrderId}
        </strong>.{" "}
        {license.status === "REVOKED" && isMoneyRevocation(license.revokedReason)
          ? "It was refunded or cancelled in Shopify, so no new key is issued in its place."
          : license.shopifyLineItemId
            ? "If Shopify sends that order again, a new key is issued in its place, unless the order has been cancelled."
            : "New keys are issued for that order only once all its keys have been deleted, and none if the order has been cancelled."}
      </span>
    </div>
  );

  // Close once the delete has gone through. An error keeps the dialog open so
  // the message is read where it was caused.
  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.success) {
      onDone(fetcher.data.message ?? "License deleted.");
      onClose();
    }
  }, [fetcher.state, fetcher.data, onClose, onDone]);

  return (
    <Modal wide busy={busy} error={fetcher.data?.error} onClose={onClose} title={<><Trash2 size={16} className="text-red-600" /> Delete license key</>}>
      <fetcher.Form method="post">
      <input type="hidden" name="intent" value="delete_license" />
      <input type="hidden" name="id" value={license.id} />
      <div className="p-6 space-y-4">
        <div className="rounded-lg bg-gray-50 border border-gray-200 px-4 py-3 text-sm">
          <p className="font-mono font-semibold text-gray-900 break-all">{license.key}</p>
          <p className="text-gray-600 mt-1">{license.course?.title ?? "Unknown course"}</p>
          <p className="text-gray-500 text-xs mt-1">
            {license.userId
              ? `Held by ${license.user?.email ?? license.customerEmail}`
              : released
                ? "Released seat - redeemed before, nobody holds it now"
                : noHolder
                  ? "Redeemed before - nobody holds it now"
                  : "Never redeemed"}
            {" \u00b7 "}
            {license.status}
          </p>
        </div>

        {inUse ? (
          <>
            <div className="rounded-lg bg-red-50 border border-red-200 text-red-800 px-4 py-3 text-sm space-y-2">
              <p className="font-semibold">
                {noHolder ? "This key was redeemed before." : "This key has been redeemed."}
              </p>
              <ul className="list-disc pl-5 space-y-1 text-[13px]">
                <li>
                  {released
                    ? "It is a released seat: nobody holds it now, but if you already gave the key to the next learner, it stops working for them."
                    : noHolder
                      ? "Nobody holds it now."
                      : "The student loses access to this course immediately."}
                </li>
                <li>The key itself is gone and cannot be re-created.</li>
                <li>
                  This row is also the only record of the license. It disappears
                  from the license export, and the license counts on the
                  dashboard and in Reports go down.
                </li>
                <li>
                  Their progress is kept, and a certificate they have already
                  earned stays valid.
                </li>
                <li>
                  Quiz attempts are kept too, so a replacement key will not
                  give them fresh attempts.
                </li>
              </ul>
              <p className="text-[13px]">
                <a href="/reports/export" className="underline font-medium">
                  Export the license list
                </a>{" "}
                first if you need a record of it.
              </p>
            </div>

            {shopifyNote}

            <div className="rounded-lg bg-blue-50 border border-blue-200 text-blue-800 px-4 py-3 text-sm">
              <strong>Revoke Access</strong> removes the course just as
              effectively and keeps the record. Delete is for keys that should
              never have existed.
            </div>

            <label className="block text-sm font-medium text-gray-700">
              Type <span className="font-mono font-semibold">DELETE</span> to confirm
              <input
                name="confirm"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                className="mt-1.5 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm font-mono font-normal focus:outline-none focus:border-red-500"
                placeholder="DELETE"
              />
            </label>
          </>
        ) : (
          <>
            <p className="text-sm text-gray-600">
              {isInvited(license)
                ? `This key is reserved for ${license.assignedEmail}, who has not accepted the invitation yet. The link they were sent stops working, and the organization has one license less.`
                : license.organization
                ? `Nobody has used this key yet, but it is one of the licenses of ${license.organization.name}, which has one less afterwards.`
                : isPlaceholderEmail(license.customerEmail)
                ? "Nobody has used this key, so nothing is lost but the key itself."
                : `Nobody has redeemed this key yet, but it is addressed to ${license.customerEmail}. If they already have it, it stops working.`}
            </p>
            {shopifyNote}
          </>
        )}
      </div>

      <div className="sticky bottom-0 flex justify-end gap-2 px-6 py-4 bg-gray-50 border-t border-gray-200">
        <button
          type="button"
          disabled={busy}
          onClick={onClose}
          className="px-4 py-2 text-sm text-gray-700 border border-gray-300 rounded-lg hover:bg-white disabled:opacity-50 transition-colors"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={busy || (inUse && typed !== "DELETE")}
          className="inline-flex items-center gap-2 px-5 py-2 text-sm font-medium text-white bg-red-600 rounded-lg hover:bg-red-700 disabled:opacity-50 transition-colors"
        >
          {busy ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
          Delete key
        </button>
      </div>
      </fetcher.Form>
    </Modal>
  );
}

// ── Bulk clean-up of keys nobody ever received ──────────────────────────

function CleanupDialog({
  courses,
  unusedByCourse,
  keptByCourse,
  onClose,
  onDone,
}: {
  courses: Array<{ id: string; title: string }>;
  unusedByCourse: Record<string, number>;
  keptByCourse: Record<string, number>;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  // Own fetcher, for the same reason as the delete dialog.
  const fetcher = useFetcher<any>();
  const [courseId, setCourseId] = useState("");
  const count = courseId ? (unusedByCourse[courseId] ?? 0) : 0;
  const kept = courseId ? (keptByCourse[courseId] ?? 0) : 0;
  const busy = fetcher.state !== "idle";

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.success) {
      onDone(fetcher.data.message ?? "Keys deleted.");
      onClose();
    }
  }, [fetcher.state, fetcher.data, onClose, onDone]);

  return (
    <Modal busy={busy} error={fetcher.data?.error} onClose={onClose} title={<><Trash2 size={16} className="text-red-600" /> Delete unused keys</>}>
      <div className="p-6 space-y-4">
        <p className="text-sm text-gray-600">
          Deletes the never-issued keys of the selected course that belong to{" "}
          <strong>no organization, order or customer</strong>. The filters on
          the license list do not limit this cleanup.
        </p>
        <p className="text-xs text-gray-500">
          Redeemed, revoked, purchased, invited and customer-addressed keys
          are kept, and so are all keys of an organization.
        </p>

        <div>
          <label htmlFor="unused-course" className="block text-sm font-medium text-gray-700 mb-1.5">Course</label>
          <select
            id="unused-course"
            value={courseId}
            onChange={(e) => setCourseId(e.target.value)}
            className="w-full border border-gray-300 rounded-lg py-2 pl-3 pr-8 text-sm focus:border-brand-navy focus:ring-brand-navy"
          >
            <option value="">Select a course…</option>
            {courses.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title} ({unusedByCourse[c.id] ?? 0} never issued)
              </option>
            ))}
          </select>
        </div>

        {courseId && (
          <div className="rounded-lg bg-gray-50 border border-gray-200 px-4 py-3 text-sm space-y-1">
            <p className={count > 0 ? "text-gray-900 font-medium" : "text-gray-500"}>
              {count > 0
                ? `${count} never-issued key${count > 1 ? "s" : ""} will be deleted.`
                : "No never-issued keys for this course."}
            </p>
            {kept > 0 && (
              <p className="text-gray-600 text-[13px]">
                {kept} other unredeemed key{kept > 1 ? "s" : ""} already went to a
                customer or an organization and {kept > 1 ? "are" : "is"} being kept.
              </p>
            )}
          </div>
        )}
      </div>

      <div className="sticky bottom-0 flex justify-end gap-2 px-6 py-4 bg-gray-50 border-t border-gray-200">
        <button
          type="button"
          disabled={busy}
          onClick={onClose}
          className="px-4 py-2 text-sm text-gray-700 border border-gray-300 rounded-lg hover:bg-white disabled:opacity-50 transition-colors"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy || !courseId || count === 0}
          onClick={() =>
            fetcher.submit({ intent: "delete_unused", courseId }, { method: "post" })
          }
          className="inline-flex items-center gap-2 px-5 py-2 text-sm font-medium text-white bg-red-600 rounded-lg hover:bg-red-700 disabled:opacity-50 transition-colors"
        >
          {busy ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
          Delete {count > 0 ? count : ""} key{count === 1 ? "" : "s"}
        </button>
      </div>
    </Modal>
  );
}

// ── Give an existing account a course directly ──────────────────────────

function GrantAccessDialog({
  courses,
  defaultEmail,
  onClose,
  onDone,
}: {
  courses: Array<{ id: string; title: string }>;
  defaultEmail: string;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  // Own fetcher, for the same reason as the delete dialog.
  const fetcher = useFetcher<any>();
  const busy = fetcher.state !== "idle";

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.success) {
      onDone(fetcher.data.message ?? "Access granted.");
      onClose();
    }
  }, [fetcher.state, fetcher.data, onClose, onDone]);

  return (
    <Modal busy={busy} error={fetcher.data?.error} onClose={onClose} title={<><UserPlus size={16} className="text-brand-navy" /> Grant course access</>}>
      <fetcher.Form method="post">
        <input type="hidden" name="intent" value="grant" />
        <div className="p-6 space-y-4">
          <p className="text-sm text-gray-600">
            Opens a course for an account that already exists, with no key to
            send and wait on. A key is still created, already redeemed by
            them, so it appears in this list and can be revoked or released
            like any other. No email is sent.
          </p>

          <div>
            <label htmlFor="grant-email" className="block text-sm font-medium text-gray-700 mb-1.5">
              Account email <span className="text-red-600">*</span>
            </label>
            <input
              id="grant-email"
              type="email"
              name="email"
              required
              defaultValue={defaultEmail}
              placeholder="student@example.com"
              className="w-full border border-gray-300 rounded-lg shadow-sm focus:border-brand-navy focus:ring-brand-navy py-2 px-3 text-sm"
            />
          </div>

          <div>
            <label htmlFor="grant-course" className="block text-sm font-medium text-gray-700 mb-1.5">
              Course <span className="text-red-600">*</span>
            </label>
            {courses.length === 0 ? (
              <div className="rounded-lg bg-amber-50 border border-amber-200 text-amber-700 px-4 py-3 text-sm">
                No courses exist yet. Please{" "}
                <a href="/courses" className="underline font-medium">
                  add a course
                </a>{" "}
                first.
              </div>
            ) : (
              <select
                id="grant-course"
                name="courseId"
                required
                defaultValue=""
                className="w-full border border-gray-300 rounded-lg shadow-sm focus:border-brand-navy focus:ring-brand-navy py-2 pl-3 pr-8 text-sm"
              >
                <option value="" disabled>
                  Select a course…
                </option>
                {courses.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.title}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        <div className="sticky bottom-0 flex justify-end gap-2 px-6 py-4 bg-gray-50 border-t border-gray-200">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="px-4 py-2 text-sm text-gray-700 border border-gray-300 rounded-lg hover:bg-white disabled:opacity-50 transition-colors"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy || courses.length === 0}
            className="inline-flex items-center gap-2 px-5 py-2 text-sm font-medium text-white bg-brand-navy rounded-lg hover:bg-brand-navy-dark disabled:opacity-50 transition-colors"
          >
            {busy ? <Loader2 size={14} className="animate-spin" /> : <UserPlus size={14} />}
            Grant access
          </button>
        </div>
      </fetcher.Form>
    </Modal>
  );
}

/** Same colours as the role badges on the Users page. */
const roleBadge: Record<string, { label: string; className: string }> = {
  ADMIN: { label: "Admin", className: "bg-purple-100 text-purple-700" },
  STUDENT: { label: "Student", className: "bg-blue-100 text-blue-700" },
  CORPORATE: { label: "Corporate", className: "bg-amber-100 text-amber-700" },
};

const statusStyles: Record<string, string> = {
  ACTIVE: "bg-green-100 text-green-800",
  PENDING: "bg-yellow-100 text-yellow-800",
  REVOKED: "bg-red-100 text-red-800",
};

/** Copy text to clipboard; falls back to execCommand on non-secure (http) origins. */
async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to legacy path
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function useCopy(text: string) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    const ok = await copyToClipboard(text);
    if (!ok) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  const status = <span role="status" className="sr-only">{copied && "Copied"}</span>;
  return { copied, copy, status };
}

/** Key chip shown in the table — click the chip or the icon to copy. */
function InlineCopyKey({ licenseKey }: { licenseKey: string }) {
  const { copied, copy, status } = useCopy(licenseKey);
  return (
    <>
      <button
        type="button"
        onClick={copy}
        title={copied ? "Copied!" : "Click to copy"}
        className="group/key -my-2 inline-flex items-center gap-1.5 py-2 text-xs font-bold text-brand-navy hover:underline cursor-pointer"
      >
        <span className="select-all">{licenseKey}</span>
        {copied ? (
          <Check size={12} className="text-green-600 shrink-0" />
        ) : (
          <Copy
            size={12}
            className="text-gray-500 group-hover/key:text-gray-700 shrink-0"
          />
        )}
      </button>
      {status}
    </>
  );
}

/** Menu variant. The menu stays open to show that the key was copied. */
function CopyKeyButton({ licenseKey }: { licenseKey: string }) {
  const { copied, copy, status } = useCopy(licenseKey);
  return (
    <>
      <button type="button" className={menuItem} onClick={(e) => { e.stopPropagation(); copy(); }}>
        {copied
          ? <><Check size={12} className="text-green-600" /> <span className="text-green-700">Copied!</span></>
          : <><Copy size={12} /> Copy Key</>}
      </button>
      {status}
    </>
  );
}

const fieldClass = "mt-1 block w-full h-9.5 xl:h-9 rounded-md border border-gray-300 bg-white px-2 text-sm xl:text-xs 2xl:text-[13px] font-normal focus:ring-brand-navy focus:border-brand-navy";

type Filters = { q: string; organizationId: string; orderId: string; courseId: string; status: string };

function LicenseFilters({ filters, orders, courses, organizations, organizationOptions }: {
  filters: Filters;
  orders: { orderId: string; orderName: string | null; organizationId: string | null }[];
  courses: { id: string; title: string }[];
  organizations: { id: string }[];
  organizationOptions: ReactNode;
}) {
  const { organizationId, orderId, courseId } = filters;
  const [draft, setDraft] = useDraft(filters);
  const control = (name: keyof Filters) => ({
    name, className: fieldClass, value: draft[name],
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setDraft({ ...draft, [name]: e.target.value }),
  });
  return (
    <Form
      method="get"
      className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-[1.1fr_1.35fr_0.85fr_2.05fr_0.85fr_auto] items-end bg-white p-4 shadow-sm border border-gray-200 rounded-lg text-xs text-gray-700 font-semibold"
    >
      <label className="min-w-0">
        Search
        <input {...control("q")} type="search" aria-label="Search licenses" placeholder="Key, name, email…" />
      </label>
      <label className="min-w-0">
        Organization
        <select {...control("organizationId")}>
          <option value="">All organizations</option>
          {organizationId && !organizations.some((o) => o.id === organizationId) && (
            <option value={organizationId}>Unknown organization</option>
          )}
          {organizationOptions}
        </select>
      </label>
      <label className="min-w-0">
        Order / allocation
        <select {...control("orderId")}>
          <option value="">All orders</option>
          {orderId && !orders.some((o) => o.orderId === orderId) && (
            <option value={orderId}>#{orderId}</option>
          )}
          {/* Only the chosen organization's orders. */}
          {orders.filter((o) => !draft.organizationId || o.organizationId === draft.organizationId).map((o) => (
            <option key={o.orderId} value={o.orderId}>{o.orderName ?? `#${o.orderId}`}</option>
          ))}
        </select>
      </label>
      <label className="min-w-0">
        Course
        <select {...control("courseId")}>
          <option value="">All courses</option>
          {courseId && !courses.some((c) => c.id === courseId) && (
            <option value={courseId}>Unknown course</option>
          )}
          {courses.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
        </select>
      </label>
      <label className="min-w-0">
        License status
        <select {...control("status")}>
          <option value="ALL">All statuses</option>
          <option value="ACTIVE">Active</option>
          <option value="PENDING">Pending</option>
          <option value="REVOKED">Revoked</option>
        </select>
      </label>
      <div className="flex gap-2 text-sm font-medium">
        <button type="submit" className="bg-brand-navy text-white px-5 py-2 rounded-md hover:bg-brand-navy-dark">
          Apply
        </button>
        <Link to="/licenses" className="px-4 py-2 rounded-md border border-gray-300 text-brand-navy hover:bg-gray-50">
          Reset
        </Link>
      </div>
    </Form>
  );
}

// ── Generate a batch of keys ─────────────────────────────────────────

function GenerateDialog({ courses, organizationOptions, organizationId, onClose, onDone }: {
  courses: { id: string; title: string }[];
  organizationOptions: ReactNode[];
  organizationId: string;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const fetcher = useFetcher<any>();
  const busy = fetcher.state !== "idle";
  const [bulkOrg, setBulkOrg] = useState(organizationId);

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.success) {
      onDone(fetcher.data.message);
      onClose();
    }
  }, [fetcher.state, fetcher.data, onClose, onDone]);

  return (
    <Modal busy={busy} error={fetcher.data?.error} onClose={onClose} title={<><Key size={16} className="text-brand-navy" /> Generate Bulk License Keys</>}>
      {/* flushSync disables the button before a double click's second click, which would make a second order. */}
      <fetcher.Form method="post" className="p-6 space-y-4"
        onSubmit={(e) => { e.preventDefault(); fetcher.submit(e.currentTarget, { flushSync: true }); }}>
        <input type="hidden" name="intent" value="generate_bulk" />

        <div>
          <label htmlFor="bulk-course" className="block text-sm font-medium text-gray-700 mb-1.5">
            Course <span className="text-red-600">*</span>
          </label>
          {courses.length === 0 ? (
            <div className="rounded-lg bg-amber-50 border border-amber-200 text-amber-700 px-4 py-3 text-sm">
              No courses exist yet. Please{" "}
              <a href="/courses" className="underline font-medium">
                add a course
              </a>{" "}
              before generating license keys.
            </div>
          ) : (
            <select
              id="bulk-course"
              name="courseId"
              required
              defaultValue=""
              className="w-full border border-gray-300 rounded-lg shadow-sm focus:border-brand-navy focus:ring-brand-navy py-2 pl-3 pr-8 text-sm"
            >
              <option value="" disabled>
                Select a course…
              </option>
              {courses.map((c: any) => (
                <option key={c.id} value={c.id}>
                  {c.title}
                </option>
              ))}
            </select>
          )}
        </div>

        <div>
          <label htmlFor="bulk-email" className="block text-sm font-medium text-gray-700 mb-1.5">
            Customer Email{" "}
            <span className="text-gray-500 font-normal">(optional)</span>
          </label>
          <input
            id="bulk-email"
            type="email"
            name="customerEmail"
            placeholder="customer@example.com"
            className="w-full border border-gray-300 rounded-lg shadow-sm focus:border-brand-navy focus:ring-brand-navy py-2 px-3 text-sm"
          />
          <p className="text-xs text-gray-500 mt-1">
            Leave blank for unassigned bulk keys. No email is sent to this address.
          </p>
        </div>

        {organizationOptions.length > 0 && (
          <div>
            <label htmlFor="bulk-organization" className="block text-sm font-medium text-gray-700 mb-1.5">
              Organization <span className="text-gray-500 font-normal">(optional)</span>
            </label>
            <select
              id="bulk-organization"
              name="organizationId"
              value={bulkOrg}
              onChange={(e) => setBulkOrg(e.target.value)}
              className="w-full border border-gray-300 rounded-lg shadow-sm focus:border-brand-navy focus:ring-brand-navy py-2 pl-3 pr-8 text-sm"
            >
              <option value="">None</option>
              {organizationOptions}
            </select>
            <p className="text-xs text-gray-500 mt-1">Adds the keys to that organization, for its managers to assign.</p>
          </div>
        )}

        <div>
          <label htmlFor="manual-reference" className="block text-sm font-medium text-gray-700 mb-1.5">
            Manual Order / Reference Number{bulkOrg && <span className="text-red-600"> *</span>}
          </label>
          <input
            id="manual-reference"
            name="reference"
            maxLength={30}
            required={!!bulkOrg}
            placeholder="e.g., Demo"
            className="w-full border border-gray-300 rounded-lg shadow-sm focus:border-brand-navy focus:ring-brand-navy py-2 px-3 text-sm"
          />
          <p className="text-xs text-gray-500 mt-1">
            Required for manual organization orders. Type only the name; the number is added: Demo-001, then Demo-002.
          </p>
        </div>

        <div>
          <label htmlFor="bulk-count" className="block text-sm font-medium text-gray-700 mb-1.5">
            Number of Keys <span className="text-red-600">*</span>
          </label>
          <input
            id="bulk-count"
            type="number"
            name="count"
            defaultValue={10}
            min={1}
            max={200}
            required
            className="w-full border border-gray-300 rounded-lg shadow-sm focus:border-brand-navy focus:ring-brand-navy py-2 px-3 text-sm"
          />
          <p className="text-xs text-gray-500 mt-1">
            Min 1, max 200 keys per batch.
          </p>
        </div>

        <div className="pt-2 flex justify-end gap-3">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-50 transition-colors"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy || courses.length === 0}
            className="px-4 py-2 text-sm font-medium text-white bg-brand-navy rounded-lg hover:bg-brand-navy-dark transition-colors shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {busy ? "Generating…" : "Generate Keys"}
          </button>
        </div>
      </fetcher.Form>
    </Modal>
  );
}

export default function LicenseManagement() {
  const {
    licenses, courses, statusFilter, q, page, totalPages, totalCount,
    organizationId, orderId, courseId, orders, orderSummary,
    unusedByCourse, keptByCourse, attentionOrders, organizations,
  } = useLoaderData<typeof loader>();
  const [generateOpen, setGenerateOpen] = useState(false);
  /** The licence the admin is about to delete, or null when the dialog is shut. */
  const [pendingDelete, setPendingDelete] = useState<any | null>(null);
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [grantOpen, setGrantOpen] = useState(false);
  /** Set by a dialog once its delete succeeded, so the page can confirm it
   *  after the dialog has closed. */
  const [notice, setNotice] = useState<{ ok: string } | null>(null);
  const onDone = useCallback((ok: string) => setNotice({ ok }), []);
  const fetcher = useFetcher<typeof action>();

  const busy = fetcher.state !== "idle";

  const filters = { q, organizationId, orderId, courseId, status: statusFilter };
  const filterUrl = (changes: Partial<typeof filters> & { page?: number } = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries({ ...filters, ...changes })) {
      if (value && !(key === "status" && value === "ALL")) params.set(key, String(value));
    }
    return params.size ? `/licenses?${params}` : "/licenses";
  };
  // Distinguish identical names in both selectors.
  const shared = sharedNames(organizations);
  const organizationOptions = organizations.map((org) => (
    <option key={org.id} value={org.id}>{shared(org) ? describeRecord(org) : org.name}</option>
  ));

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-wrap justify-between items-center gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-brand-navy">License Management</h1>
          <p className="mt-1 text-sm text-gray-600">Search, filter and manage individual keys across organizations and orders.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2 xl:[&_button]:px-3 xl:[&_button]:text-[13px]">
          <button
            onClick={() => setCleanupOpen(true)}
            title="Delete keys that were generated but never redeemed"
            className="flex items-center gap-2 border border-gray-300 bg-white text-brand-navy px-4 py-2 rounded-md font-medium text-sm hover:bg-gray-50 transition-colors"
          >
            Delete unused keys
          </button>
          <button
            onClick={() => setGrantOpen(true)}
            title="Give an existing account a course without sending a key"
            className="flex items-center gap-2 border border-gray-300 bg-white text-brand-navy px-4 py-2 rounded-md font-medium text-sm hover:bg-gray-50 transition-colors"
          >
            Grant access
          </button>
          <button
            onClick={() => setGenerateOpen(true)}
            className="flex items-center gap-2 bg-brand-navy text-white px-4 py-2 rounded-md font-medium text-sm hover:bg-brand-navy-dark transition-colors shadow-sm"
          >
            <Plus size={16} /> Generate bulk keys
          </button>
        </div>
      </div>

      <Notice results={[notice, fetcher.data]} />

      {/* Paid Shopify orders with items that issued no key. Before, these
          existed only in the admin email and the server log. */}
      {attentionOrders.length > 0 && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-4">
          <div className="flex items-start gap-2 text-amber-900">
            <AlertCircle size={16} className="shrink-0 mt-0.5" />
            <div className="flex-1 min-w-0">
              <p className="text-sm font-semibold">
                Paid orders with items that issued no key ({attentionOrders.length})
              </p>
              <p className="text-xs text-amber-800 mt-0.5">
                These products are not linked to a course here: check their SKU in Shopify or the Shopify
                Product ID in the course builder. Issue the missing keys with Generate Bulk Keys or Grant
                Access, then mark the order resolved.
              </p>
              <ul className="mt-3 space-y-2">
                {attentionOrders.map((o) => (
                  <li
                    key={o.orderId}
                    className="rounded-md bg-white border border-amber-200 px-3 py-2 text-xs flex flex-wrap items-start justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <p className="font-semibold text-gray-900">
                        Order {o.orderName ?? `#${o.orderId}`}{" "}
                        <span className="font-normal text-gray-500">
                          · {o.customerEmail || "no email on the order"}
                          {o.unmappedAt ? ` · ${new Date(o.unmappedAt).toLocaleDateString("en-US", { timeZone: "UTC" })}` : ""}
                        </span>
                      </p>
                      {o.unmappedItems.map((item, i) => (
                        <p key={i} className="text-gray-600 font-mono [overflow-wrap:anywhere] mt-0.5">
                          {item}
                        </p>
                      ))}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <Link
                        to={`/licenses?orderId=${encodeURIComponent(o.orderId)}`}
                        className="py-1 text-brand-navy hover:underline"
                      >
                        Keys for this order
                      </Link>
                      <fetcher.Form method="post" onSubmit={(e) => { if (!confirm(resolveQuestion(o.orderName))) e.preventDefault(); }}>
                        <input type="hidden" name="intent" value="resolve_unmapped" />
                        <input type="hidden" name="orderId" value={o.orderId} />
                        <button
                          type="submit"
                          disabled={busy}
                          className="border border-amber-300 text-amber-900 px-2.5 py-1 rounded-md font-medium hover:bg-amber-100 disabled:opacity-50"
                        >
                          Mark resolved
                        </button>
                      </fetcher.Form>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      )}

      <LicenseFilters filters={filters} orders={orders} courses={courses} organizations={organizations} organizationOptions={organizationOptions} />

      {orderSummary && (
        <section className="flex flex-wrap items-center justify-between gap-4 rounded-lg bg-brand-navy text-white px-5 py-4">
          <div className="min-w-0 flex-1 basis-64">
            <h2 className="font-semibold break-words">Order {orderSummary.name}</h2>
            <p className="mt-1 text-xs text-white/90">
              {[
                orderSummary.processedAt && new Date(orderSummary.processedAt).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }),
                `${orderSummary.payment?.replace(/_/g, " ") ?? ""} ${orderSummary.manual ? "manual" : "Shopify"} order`
                  .trim().replace(/^[a-z]/, (letter) => letter.toUpperCase()),
                orderSummary.dispute,
                ...orderSummary.courses,
              ].filter(Boolean).join(" • ")}
            </p>
          </div>
          <dl className="grid grid-cols-4 gap-4 sm:gap-14">
            {(["issued", "pending", "active", "revoked"] as const).map((status) => (
              <div key={status} className="flex flex-col-reverse">
                <dt className="text-xs capitalize">{status}</dt>
                <dd className="text-2xl font-bold tabular-nums">{orderSummary[status]}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}

      <div className="bg-white shadow-sm border border-gray-200 rounded-lg">
        <div className="p-4 flex flex-wrap gap-3 items-center">
          <h2 className="text-lg font-bold text-brand-navy mr-auto">Matching license keys</h2>
          {q && (
            <Link to={filterUrl({ q: "" })} className="inline-flex items-center gap-1 text-xs text-gray-600 hover:underline">
              <X size={12} /> Clear search
            </Link>
          )}
          <span role="status" className="text-xs text-gray-600">
            {totalCount} record{totalCount !== 1 ? "s" : ""}
          </span>
        </div>

        {/* "relative" keeps the hidden labels inside from widening the page on a phone. */}
        <div className="mx-3">
        <ScrollTable label="License keys" className="relative">
          <table className="min-w-full">
            <thead className="bg-stone-100">
              <tr>
                {[
                  "License Key",
                  "Course",
                  "Organization",
                  "Order",
                  "Assigned Learner",
                  "Status",
                  "Created",
                  "Actions",
                ].map((h) => (
                  <th
                    key={h}
                    scope="col"
                    className="px-3 py-2.5 text-left text-xs font-semibold text-gray-600 uppercase first:rounded-l-md last:rounded-r-md"
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="bg-white divide-y divide-gray-200 text-sm">
              {licenses.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-6 py-12 text-center">
                    <div className="flex flex-col items-center gap-2 text-gray-500">
                      <Key size={32} className="opacity-30" />
                      <p className="font-medium text-gray-600">No licenses found</p>
                      <p className="text-xs text-gray-500">
                        {filterUrl() !== "/licenses" ? "Try changing or resetting the filters." : "Generate keys or connect Shopify to get started."}
                      </p>
                    </div>
                  </td>
                </tr>
              ) : (
                licenses.map((license) => (
                  <tr key={license.id} className="hover:bg-gray-50">
                    <td className="px-3 py-3 whitespace-nowrap">
                      <InlineCopyKey licenseKey={license.key} />
                    </td>
                    <td className="px-3 py-3 text-xs text-gray-700 min-w-32 max-w-52">
                      {license.course?.title ?? (
                        <span className="text-red-600 text-xs italic">
                          Missing course
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-3 text-xs text-brand-navy min-w-28 max-w-44 break-words">
                      {license.organization?.name ?? "—"}
                    </td>
                    {/* The Shopify order the key was bought with: its number as
                        staff see it in Shopify; a click lists every key from it. */}
                    <td className="px-3 py-3 min-w-26 [overflow-wrap:anywhere] text-xs">
                      {license.shopifyOrderId ? (
                        <Link
                          to={`/licenses?orderId=${encodeURIComponent(license.shopifyOrderId)}`}
                          title={`${isManualOrderId(license.shopifyOrderId) ? "Manual order" : `Shopify order id ${license.shopifyOrderId}`} - show every key from this order`}
                          className="-my-2 inline-block py-2 font-semibold text-brand-navy hover:underline"
                        >
                          <OrderNumber>{license.shopifyOrderName ?? `#${license.shopifyOrderId}`}</OrderNumber>
                        </Link>
                      ) : (
                        <span className="text-gray-400">—</span>
                      )}
                      {!isPlaceholderEmail(license.customerEmail) && license.customerEmail !== license.user?.email && (
                        <p className="mt-1 text-[11px] text-gray-600 whitespace-normal max-w-40">
                          <span className="sr-only">Customer </span><Email address={license.customerEmail} tight />
                        </p>
                      )}
                    </td>
                    <td className="px-3 py-3 min-w-36 max-w-52 text-xs break-words">
                      {license.user ? (
                        <>
                          <div className="flex flex-wrap items-center gap-1.5 mb-0.5 font-medium">
                            {license.user.name}
                            <span className={`px-1.5 rounded text-[10px] font-semibold uppercase ${roleBadge[license.user.role]?.className ?? "bg-gray-100 text-gray-700"}`}>
                              {roleBadge[license.user.role]?.label ?? license.user.role}
                            </span>
                          </div>
                          <p className="text-gray-600"><Email address={license.user.email} /></p>
                        </>
                      ) : license.assignedEmail ? (
                        <p className="text-brand-navy">
                          {license.status === "PENDING" && <strong>Invited </strong>}
                          <Email address={license.assignedEmail} />
                        </p>
                      ) : "—"}
                    </td>
                    <td className="px-3 py-3 whitespace-nowrap">
                      <span
                        className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold capitalize ${statusStyles[license.status] ?? "bg-gray-100 text-gray-800"}`}
                      >
                        {license.status.toLowerCase()}
                      </span>
                      {license.status === "REVOKED" && (
                        <p className="text-[11px] text-gray-500 mt-1 max-w-28 whitespace-normal">
                          {revokeReasonLabel(license.revokedReason)}
                        </p>
                      )}
                      {/* Redeemed once, free again (Release Seat, or a restore
                          after the holder's account was deleted). */}
                      {license.status === "PENDING" && !license.userId && license.redeemedAt && (
                        <p className="text-[11px] text-gray-500 mt-1">Released seat</p>
                      )}
                    </td>
                    <td className="px-3 py-3 whitespace-nowrap text-gray-500 text-xs">
                      {new Date(license.createdAt).toLocaleDateString("en-US", { timeZone: "UTC" })}
                    </td>
                    <td className="px-1.5 py-3 whitespace-nowrap text-sm font-medium">
                      <Menu label={`View / … ${license.key}`} button="View / …" className="px-1.5 py-1 rounded text-xs font-bold text-brand-navy hover:bg-gray-100">
                        <fieldset disabled={busy} className="divide-y divide-gray-100 text-xs">
                          <div className="pb-1">
                            {license.status !== "REVOKED" && (
                              <fetcher.Form method="post">
                                <input type="hidden" name="intent" value="resend_email" />
                                <input type="hidden" name="id" value={license.id} />
                                <button type="submit" className={menuItem}>
                                  <Mail size={12} /> {isInvited(license) ? "Resend Invitation" : "Resend Email"}
                                </button>
                              </fetcher.Form>
                            )}
                            <CopyKeyButton licenseKey={license.key} />
                            {license.status === "PENDING" && !license.userId && (
                              <fetcher.Form method="post">
                                <input type="hidden" name="intent" value="change_email" />
                                <input type="hidden" name="id" value={license.id} />
                                <input type="hidden" name="newEmail" defaultValue="" />
                                <button
                                  type="submit"
                                  className={menuItem}
                                  onClick={(e) => {
                                    const next = prompt(
                                      isInvited(license)
                                        ? "Correct email for this invitation. The link already sent stops working and a new invitation goes to the new address."
                                        : license.organization
                                          ? `Learner who gets this license of ${license.organization.name}. It is reserved for this address with a new key, and the invitation is emailed.`
                                          : "Correct email for this key. A new key is emailed to the new address, and the one sent to the wrong address stops working.",
                                      license.assignedEmail ?? (license.organization || isPlaceholderEmail(license.customerEmail) ? "" : license.customerEmail),
                                    );
                                    if (!next) {
                                      e.preventDefault();
                                      return;
                                    }
                                    const field = e.currentTarget.form?.elements.namedItem("newEmail") as HTMLInputElement | null;
                                    if (field) field.value = next;
                                  }}
                                >
                                  <AtSign size={12} /> Change Email
                                </button>
                              </fetcher.Form>
                            )}
                          </div>
                          {license.status !== "REVOKED" && (
                            <div className="py-1">
                              {license.status === "ACTIVE" && license.userId && (
                                <fetcher.Form method="post">
                                  <input type="hidden" name="intent" value="release" />
                                  <input type="hidden" name="id" value={license.id} />
                                  <button
                                    type="submit"
                                    className={menuItem}
                                    onClick={(e) => {
                                      if (
                                        !confirm(
                                          `${license.user?.email ?? license.customerEmail} loses access now and this key stops working. ` +
                                            "A new key is issued for the seat - give it to the next learner. Their progress is kept.",
                                        )
                                      )
                                        e.preventDefault();
                                    }}
                                  >
                                    <UserMinus size={12} /> Release Seat
                                  </button>
                                </fetcher.Form>
                              )}
                              <fetcher.Form method="post">
                                <input type="hidden" name="intent" value="revoke" />
                                <input type="hidden" name="id" value={license.id} />
                                <button
                                  type="submit"
                                  className={`${menuItem} text-red-600 hover:bg-red-50`}
                                  onClick={(e) => {
                                    const effect = license.user
                                      ? `${license.user.email} loses access to this course now.`
                                      : isInvited(license)
                                        ? `The invitation for ${license.assignedEmail} stops working.`
                                        : "It can no longer be redeemed.";
                                    if (!confirm(`Revoke ${license.key}? ${effect}`)) e.preventDefault();
                                  }}
                                >
                                  <Ban size={12} /> Revoke Access
                                </button>
                              </fetcher.Form>
                            </div>
                          )}
                          {license.status === "REVOKED" && (
                            <div className="py-1">
                              <fetcher.Form method="post">
                                <input type="hidden" name="intent" value="restore" />
                                <input type="hidden" name="id" value={license.id} />
                                {/* The server refuses a refunded / cancelled key
                                    without this, so the question is asked here. */}
                                {isPaymentRevocation(license.revokedReason) && (
                                  <input type="hidden" name="confirmRefunded" value="1" />
                                )}
                                <button
                                  type="submit"
                                  className={`${menuItem} text-green-700 hover:bg-green-50`}
                                  onClick={(e) => {
                                    const ok = isPaymentRevocation(license.revokedReason)
                                      ? confirm("This key was refunded, cancelled or charged back in Shopify - restore access anyway?")
                                      : confirm(
                                          license.userId
                                            ? `Give ${license.user?.email ?? license.customerEmail} access to this course again?`
                                            : license.assignedEmail
                                              ? `Restore this key? It is reserved for ${license.assignedEmail} again, and the invitation they were sent works.`
                                              : "Restore this key? Nobody holds it, so it becomes unused and can be redeemed again.",
                                        );
                                    if (!ok) e.preventDefault();
                                  }}
                                >
                                  <RotateCcw size={12} /> Restore Access
                                </button>
                              </fetcher.Form>
                            </div>
                          )}
                          <div className="pt-1">
                            <button
                              type="button"
                              onClick={() => setPendingDelete(license)}
                              className={`${menuItem} text-red-600 hover:bg-red-50`}
                            >
                              <Trash2 size={12} /> Delete Key
                            </button>
                          </div>
                        </fieldset>
                      </Menu>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </ScrollTable>
        </div>

        <div className="px-4 py-3 border-t border-gray-200 flex flex-wrap items-center justify-between gap-3">
          <span className="text-xs text-gray-600">
            {totalCount ? `Showing ${(page - 1) * PER_PAGE + 1}–${(page - 1) * PER_PAGE + licenses.length} of ${totalCount} ${statusFilter === "ALL" ? "" : `${statusFilter.toLowerCase()} `}${totalCount === 1 ? "key" : "keys"}${orderId ? " for this order" : ""}.` : "No matching licenses"}
          </span>
          {orderId && (
            <Link to={filterUrl({ orderId: "" })} className="px-3 py-1 text-xs font-medium text-brand-navy rounded-md border border-gray-300 hover:bg-gray-50">
              Clear order filter
            </Link>
          )}
        </div>
        {totalPages > 1 && (
          <div className="px-6 py-3 border-t border-gray-200 flex items-center justify-between bg-gray-50">
            <span className="text-xs text-gray-500">
              Page {page} of {totalPages}
            </span>
            <div className="flex items-center gap-1">
              <Link
                to={filterUrl({ page: page - 1 })}
                aria-disabled={page <= 1}
                className={`inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium rounded-md border transition-colors ${
                  page <= 1
                    ? "border-gray-200 text-gray-300 cursor-not-allowed pointer-events-none"
                    : "border-gray-300 text-gray-700 hover:bg-white"
                }`}
              >
                <ChevronLeft size={13} /> Prev
              </Link>
              <Link
                to={filterUrl({ page: page + 1 })}
                aria-disabled={page >= totalPages}
                className={`inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium rounded-md border transition-colors ${
                  page >= totalPages
                    ? "border-gray-200 text-gray-300 cursor-not-allowed pointer-events-none"
                    : "border-gray-300 text-gray-700 hover:bg-white"
                }`}
              >
                Next <ChevronRight size={13} />
              </Link>
            </div>
          </div>
        )}
      </div>

      {/* Delete confirmation. A dialog rather than window.confirm because the
          consequences depend on who holds the key, and the admin has to be able
          to see that before deciding. */}
      {pendingDelete && (
        <DeleteLicenseDialog
          license={pendingDelete}
          onClose={() => setPendingDelete(null)}
          onDone={onDone}
        />
      )}

      {/* Bulk clean-up of keys nobody ever received */}
      {cleanupOpen && (
        <CleanupDialog
          courses={courses}
          unusedByCourse={unusedByCourse}
          keptByCourse={keptByCourse}
          onClose={() => setCleanupOpen(false)}
          onDone={onDone}
        />
      )}

      {/* Give an existing account a course. Arriving from the Users page
          (?q=<email>) pre-fills the address. */}
      {grantOpen && (
        <GrantAccessDialog
          courses={courses}
          defaultEmail={/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(q) ? q : ""}
          onClose={() => setGrantOpen(false)}
          onDone={onDone}
        />
      )}

      {generateOpen && (
        <GenerateDialog
          courses={courses}
          organizationOptions={organizationOptions}
          // On one organization's keys, the new ones are meant for it.
          organizationId={organizations.some((o) => o.id === organizationId) ? organizationId : ""}
          onClose={() => setGenerateOpen(false)}
          onDone={onDone}
        />
      )}
    </div>
  );
}
