import assert from "node:assert/strict";
import test from "node:test";
import { loadModule } from "./load-route.mjs";

/** The part of Prisma's `where` these handlers use. */
const matches = (row, where) => Object.entries(where).every(([field, want]) => {
  if (field === "OR") return want.some((either) => matches(row, either));
  if (want?.in) return want.in.includes(row[field]);
  return want?.not ? row[field] !== want.not : row[field] === want;
});

/** One paid order of `keys.length` seats at $10, held in memory. */
function shop(keys, buyer = null) {
  const order = {
    cancelledAt: null, financialStatus: "paid", totalPrice: String(keys.length * 10),
    lineItems: [{ lineItemId: "10", quantity: keys.length, courseIds: ["c"] }],
  };
  const licenses = keys.map((key, id) => ({
    id, key: `K${id}`, status: "PENDING", shopifyOrderId: "1", shopifyLineItemId: "10", courseId: "c",
    assignedEmail: null, redeemedAt: null, revokedReason: null, userId: key.user ? id : null,
    course: { title: "Course" }, user: null, ...key,
  }));
  const refunds = [];
  let dispute = null;
  const org = { id: "org", name: "School" };
  const prisma = {
    $transaction: (run) => run(prisma),
    $executeRaw: () => {},
    $queryRaw: () => [{ organizationId: null, ...order }],
    shopifyOrder: { findUnique: async () => order, update: ({ data }) => Object.assign(order, data) },
    shopifyRefund: { create: ({ data }) => refunds.push(data), findMany: () => refunds },
    shopifyDispute: { findUnique: () => dispute, upsert: ({ create }) => { dispute = create; } },
    license: {
      findMany: ({ where }) => licenses.filter((l) => matches(l, where)).map((l) => ({ ...l })),
      update: ({ where, data }) => Object.assign(licenses.find((l) => matches(l, where)), data),
      updateMany: ({ where, data }) => licenses.filter((l) => matches(l, where)).forEach((l) => Object.assign(l, data)),
      createMany: ({ data }) => licenses.push(...data),
      count: ({ where }) => licenses.filter((l) => matches(l, where)).length,
    },
    course: { findUnique: () => ({ id: "c", title: "Course" }) },
    organization: {
      upsert: ({ where }) => { assert.deepEqual(where, { shopifyCustomerId: "7" }); return org; },
      findUnique: () => org, findFirst: () => null,
    },
    user: { findUnique: () => buyer, update: () => { buyer.organization = org; } },
  };
  let nextKey = 0;
  const { processOrderPaid, processRefund, processOrderCancelled, processDispute } = loadModule("utils/shopify-orders.server.ts", {
    prisma,
    generateLicenseKey: () => `N${nextKey++}`,
    revokedFields: (revokedReason) => ({ status: "REVOKED", revokedReason }),
    sendAdminOrderNotification: () => ({ ok: true }),
    sendAdminRefundNotification: () => ({ ok: true }),
    sendOrgSeatsEmail: () => ({ ok: true }),
  });
  const done = async (outcome) => assert.equal((await outcome).status, 200);
  return {
    order, licenses,
    refund: async (quantity, amount = quantity * 10) => {
      await done(processRefund({
        id: refunds.length + 1, order_id: 1,
        refund_line_items: quantity ? [{ line_item_id: 10, quantity, subtotal: quantity * 10 }] : [],
        transactions: [{ kind: "refund", status: "success", amount: String(amount) }],
      }));
      return order.financialStatus;
    },
    chargeback: (status) => done(processDispute({ id: 5, order_id: 1, type: "chargeback", status })),
    cancel: () => done(processOrderCancelled({ id: 1, cancelled_at: "2026-12-20T10:00:00Z" })),
    paid: (delivery) => done(processOrderPaid(delivery)),
    left: () => licenses.filter((l) => l.status !== "REVOKED").map((l) => l.name),
  };
}

const redeemed = (name, day) => ({ name, status: "ACTIVE", redeemedAt: new Date(`2026-12-${day}`), user: { email: name } });
const seats = () => [
  redeemed("early", "01"), { name: "invited", assignedEmail: "ann@example.test" }, redeemed("late", "20"), { name: "free" },
];

test("a refund takes unassigned licenses first, then open invitations, then the latest redeemed", async () => {
  const { refund, left } = shop(seats());
  for (const names of [["early", "invited", "late"], ["early", "late"], ["early"], []]) {
    await refund(1);
    assert.deepEqual(left(), names);
  }
});

test("a chargeback that is won gives back every license except those refunded or cancelled meanwhile", async () => {
  const refunded = shop(seats());
  await refunded.chargeback("needs_response");
  assert.deepEqual(refunded.left(), []);
  await refunded.refund(2);
  await refunded.chargeback("won");
  assert.deepEqual(refunded.left(), ["early", "late"]);
  assert.deepEqual(refunded.licenses.map((l) => l.revokedReason), [null, "REFUND", null, "REFUND"]);

  const cancelled = shop(seats());
  await cancelled.chargeback("needs_response");
  await cancelled.cancel();
  await cancelled.chargeback("won");
  assert.deepEqual(cancelled.left(), []);
});

test("an order is refunded once all its units or all its money are back, not when its licenses are revoked", async () => {
  const revoked = { status: "REVOKED", revokedReason: "ORG_MANAGER" };
  const units = shop([revoked, revoked, {}]);
  assert.equal(await units.refund(1), "partially_refunded");
  assert.equal(await units.refund(2), "refunded");

  const money = shop([{ name: "a" }, { name: "b" }]);
  assert.equal(await money.refund(0, 5), "partially_refunded");
  // Items ticked, but less money returned than they cost: nobody loses access.
  assert.equal(await money.refund(2, 5), "partially_refunded");
  // The rest of the money: the three refunds add up to the order's total.
  assert.equal(await money.refund(0, 10), "refunded");
  assert.deepEqual(money.left(), ["a", "b"]);
  // A seat taken back afterwards, without money, changes nothing about that.
  assert.equal(await money.refund(1, 0), "refunded");
});

test("an organization order keeps Shopify's date, and a repeated delivery does not bring back a removed manager", async () => {
  const buyer = { id: "buyer", organization: null, _count: { sessions: 1 } };
  const { paid, order, licenses } = shop([], buyer);
  const delivery = {
    id: 1, email: "buyer@example.test", financial_status: "paid", total_price: "20", processed_at: "2026-11-30T15:00:00-05:00",
    customer: { id: 7 }, billing_address: { company: "School" }, line_items: [{ id: 10, title: "Course", sku: "c", quantity: 2, price: "10" }],
  };
  await paid(delivery);
  assert.equal(licenses.length, 2);
  assert.equal(order.processedAt.toISOString(), "2026-11-30T20:00:00.000Z");
  assert.equal(buyer.organization.name, "School");

  buyer.organization = null;
  await paid(delivery);
  assert.equal(licenses.length, 2);
  assert.equal(buyer.organization, null);
});
