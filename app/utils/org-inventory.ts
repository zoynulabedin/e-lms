import type { LicenseStatus } from "@prisma/client";
import { isManualOrderId } from "./manual-order";

function emptyBalance() {
  return { issued: 0, available: 0, invited: 0, active: 0, revoked: 0 };
}

export type Balance = ReturnType<typeof emptyBalance>;

type Group = {
  courseId: string;
  shopifyOrderId: string | null;
  shopifyLineItemId: string | null;
  status: LicenseStatus;
  _count: { _all: number; assignedEmail: number };
};

// Issued = available + invited + active + revoked. An unredeemed key is
// available until it is reserved for an invited learner. Use the same null test
// as the invitation claim, without inferring state from payment or dates.
function addGroup(balance: Balance, { status, _count }: Group) {
  balance.issued += _count._all;
  if (status === "PENDING") {
    balance.invited += _count.assignedEmail;
    balance.available += _count._all - _count.assignedEmail;
  } else if (status === "ACTIVE") balance.active += _count._all;
  else balance.revoked += _count._all;
}

function sumBalances(rows: Balance[]) {
  const total = emptyBalance();
  for (const row of rows) {
    for (const field of Object.keys(total) as (keyof Balance)[]) total[field] += row[field];
  }
  return total;
}

type OrderRow = {
  orderId: string;
  orderName: string | null;
  processedAt: Date;
  cancelledAt: Date | null;
  financialStatus: string | null;
  lineItems: unknown;
};

/**
 * "Issued" for a manual order, otherwise the payment state Shopify gave. An
 * undecided or lost chargeback is named: it is why the licenses are revoked.
 */
function orderStatus({ orderId, cancelledAt, financialStatus }: OrderRow, disputed: boolean) {
  if (cancelledAt) return "Cancelled";
  if (isManualOrderId(orderId)) return "Issued";
  if (disputed && financialStatus !== "refunded") return "Payment disputed";
  const status = financialStatus?.replace(/_/g, " ");
  return status ? status[0].toUpperCase() + status.slice(1) : null;
}

/** The lines Shopify (or a manual batch) gave an order; see shopify-orders.server.ts. */
export function orderLines(lineItems: unknown) {
  return (Array.isArray(lineItems) ? lineItems : []).map((line: any) => ({
    id: String(line?.lineItemId ?? ""),
    title: String(line?.title ?? ""),
    productId: line?.productId ? String(line.productId) : null,
    quantity: Number(line?.quantity) || 1,
    courseIds: (Array.isArray(line?.courseIds) ? line.courseIds : []).map(String) as string[],
  }));
}

/** Course names of an order. A bundle has the name it was sold under. */
export function orderTitles(lineItems: unknown, titles: Map<string, string>) {
  const names = orderLines(lineItems).flatMap(line =>
    line.courseIds.length > 1 ? [line.title] : line.courseIds.flatMap(id => titles.get(id) ?? []));
  return [...new Set(names)];
}

type Bundle = { id: string; title: string; lines: string[]; courseIds: string[] };

/**
 * The course bundles among an organization's orders. A bundle seat is one
 * license per course, all of them on the bundle's own order line.
 */
export function bundlesOf(orders: { lineItems: unknown }[]) {
  const bundles = new Map<string, Bundle>();
  for (const line of orders.flatMap(order => orderLines(order.lineItems))) {
    if (line.courseIds.length < 2 || !line.id) continue;
    const id = `bundle:${line.productId ?? line.title}`;
    const bundle = bundles.get(id) ?? { id, title: line.title, lines: [], courseIds: [] };
    bundle.lines.push(line.id);
    bundle.courseIds = [...new Set([...bundle.courseIds, ...line.courseIds])];
    bundles.set(id, bundle);
  }
  return [...bundles.values()];
}

/** What already gives this person the course in an organization: a license in use, or an open invitation. */
export const seatOf = (organizationId: string, courseId: string, email: string) => ({
  organizationId,
  courseId,
  OR: [
    { status: "ACTIVE" as const, user: { email } },
    { status: "PENDING" as const, assignedEmail: email },
  ],
});

/** The licenses of one bundle or, without its ID, those that came with none. */
export function onLinesOf(bundles: Bundle[], id?: string) {
  const bundle = id && bundles.find(b => b.id === id);
  if (bundle) return { shopifyLineItemId: { in: bundle.lines } };
  const lines = bundles.flatMap(b => b.lines);
  // "notIn" alone would also drop the licenses without an order line.
  return lines.length ? { OR: [{ shopifyLineItemId: null }, { shopifyLineItemId: { notIn: lines } }] } : {};
}

/** What a learner can be given: a course, or a course and the bundle to take it from. */
const offerId = (listing: string, courseId: string) => listing === courseId ? courseId : `${courseId} ${listing}`;

/**
 * `listings` shows what the organization bought: every license counts under its
 * bundle or, bought singly, under its course. `offers` splits the bundles up by
 * course.
 */
export function inventoryByCourseAndOrder(
  groups: Group[],
  courses: { id: string; title: string }[],
  orders: OrderRow[],
  disputed = new Set<string>(),
) {
  const total = emptyBalance();
  const bundles = bundlesOf(orders);
  const bundleOfLine = new Map(bundles.flatMap(({ id, lines }) => lines.map(line => [line, id])));
  const listings = new Map([
    ...courses.map(({ id, title }) => ({ id, title, bundle: false })),
    ...bundles.map(({ id, title }) => ({ id, title, bundle: true })),
  ].map(listing => [listing.id, { ...listing, ...emptyBalance() }]));
  const offers = new Map(["", ...bundles.map(b => b.id)].flatMap(bundle => courses.map(({ id, title }) => {
    const offer = offerId(bundle || id, id);
    return [offer, { id: offer, title, bundle, ...emptyBalance() }];
  })));
  // Start from the organization's orders, including ones with no seats left.
  // A license has no FK to ShopifyOrder. Never use a key to look up an order
  // outside this list or coalesce unnumbered keys into a fictional purchase.
  type OrderPart = Balance & { id: string; title: string; offer: string };
  const byOrder = new Map(orders.map(order => [order.orderId, new Map<string, OrderPart>()]));
  for (const group of groups) {
    addGroup(total, group);
    const { courseId } = group;
    const listing = listings.get(bundleOfLine.get(group.shopifyLineItemId ?? "") ?? courseId);
    if (listing) addGroup(listing, group);
    const id = listing?.id ?? courseId;
    const offer = offerId(id, courseId);
    if (offers.has(offer)) addGroup(offers.get(offer)!, group);
    const order = group.shopifyOrderId && byOrder.get(group.shopifyOrderId);
    if (!order) continue;
    const part = order.get(offer) ?? { id, title: listing?.title ?? "—", offer, ...emptyBalance() };
    addGroup(part, group);
    order.set(offer, part);
  }
  return {
    total,
    listings: [...listings.values()].filter(listing => listing.issued),
    offers: [...offers.values()].filter(offer => offer.issued),
    orders: orders.map((order) => ({
      id: order.orderId,
      number: order.orderName || `#${order.orderId}`,
      date: order.processedAt,
      status: orderStatus(order, disputed.has(order.orderId)),
      lines: [...byOrder.get(order.orderId)!.values()],
    })),
  };
}

export type Inventory = ReturnType<typeof inventoryByCourseAndOrder>;

export function orderHistory(orders: Inventory["orders"], params: URLSearchParams) {
  const number = (params.get("number") ?? "").trim();
  const courseId = params.get("courseId") || "";
  const availability = params.get("availability") || "";
  const query = number.replace(/^#/, "").toLowerCase();
  const rows = orders.flatMap(order => {
    if (!order.number.toLowerCase().includes(query)) return [];
    const lines = courseId ? order.lines.filter(c => c.id === courseId) : order.lines;
    if (courseId && !lines.length) return [];
    const counts = sumBalances(lines);
    if (availability === "available" && !counts.available) return [];
    if (availability === "none" && counts.available) return [];
    return [{
      id: order.id, number: order.number, date: order.date, status: order.status,
      title: [...new Set(lines.map(c => c.title))].join(", "), ...counts,
    }];
  });
  return { rows, total: sumBalances(rows), number, courseId, availability };
}

/** Licenses that have (or had) a learner, by learner name. */
export function learnersByName<T extends { name?: string | null; email?: string | null }>(licenses: readonly T[]): T[] {
  const label = (l: T) => l.name ?? l.email ?? "";
  return licenses.filter(label).sort((a, b) => label(a).localeCompare(label(b), "en", { sensitivity: "base" }));
}
