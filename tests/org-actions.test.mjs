import assert from "node:assert/strict";
import test from "node:test";
import { loadRoute } from "./load-route.mjs";

const org = { id: "ours", name: "Academy" };
const scope = { organizationId: org.id, organization: { managers: { some: { id: "manager" } } } };
const seat = { id: "seat", key: "old-key", course: { title: "Markets" } };
const email = "learner@example.test";
const invite = { intent: "invite", offer: "markets", orderId: "order-2", emails: email };

function portal(license, organization = org, mail = { ok: true }, lineItems = null) {
  const outbox = [], locks = [];
  // Reserving a license runs in one transaction, behind the lock for its learner.
  const db = { license };
  const { action } = loadRoute("org", {
    lockSeat: (tx, ...seat) => { assert.equal(tx, db); locks.push(seat); },
    requireUser: () => ({ id: "manager", email: "manager@example.test" }),
    prisma: {
      user: { findUnique: ({ where }) => { assert.equal(where.id, "manager"); return { organization }; } },
      shopifyOrder: { findMany: ({ where }) => {
        assert.deepEqual(where, { organizationId: org.id });
        return [{ orderId: "order-2", lineItems }];
      } },
      license,
      $transaction: (work) => work(db),
    },
    rateLimitResponse: () => null,
    recordAttempt: () => {},
    revokedFields: (reason) => ({ status: "REVOKED", revokedReason: reason }),
    generateLicenseKey: () => "new-key",
    emailFormatError: (address) => /^[^\s@]+@[^\s@]+\.[a-z]+$/.test(address) ? null : "not an address",
    sendSeatInvitationEmail: (message) => { outbox.push(message); return mail; },
  });
  const post = (fields) => action({
    params: { section: "licenses" },
    request: new Request("https://lms.test/org/licenses?organizationId=other", {
      method: "POST", body: new URLSearchParams({ organizationId: "other", ...fields }),
    }),
  });
  return { post, outbox, locks };
}

test("a forged organization ID cannot supply membership or access another organization's order or seat", async () => {
  const nonManager = portal({}, null);
  assert.equal((await nonManager.post(invite)).init.status, 403);
  const { post, outbox } = portal({
    findFirst: ({ where }) => {
      assert.deepEqual(where, { organizationId: org.id, id: "foreign" });
      return null;
    },
  });
  assert.equal((await post({ ...invite, orderId: "foreign" })).init.status, 404);
  for (const intent of ["resend", "cancel", "revoke"]) {
    assert.equal((await post({ intent, id: "foreign" })).init.status, 404);
  }
  assert.deepEqual(outbox, []);
});

test("invitations skip enrolled and invited learners across orders and reserve only a free seat on the chosen order", async () => {
  const available = { ...scope, courseId: "markets", shopifyOrderId: "order-2", status: "PENDING", assignedEmail: null };
  const checks = [];
  const { post, outbox, locks } = portal({
    findFirst: ({ where }) => {
      if (where.OR) {
        const address = where.OR[0].user.email;
        checks.push(address);
        assert.deepEqual(where, {
          organizationId: org.id, courseId: "markets",
          OR: [{ status: "ACTIVE", user: { email: address } }, { status: "PENDING", assignedEmail: address }],
        });
        return address === email ? null : { id: "seat-on-order-1" };
      }
      assert.deepEqual(where, available);
      return seat;
    },
    updateMany: ({ where, data }) => {
      assert.deepEqual(where, { ...available, id: seat.id, key: seat.key });
      assert.equal(data.assignedEmail, email);
      assert.ok(data.invitedAt instanceof Date);
      return { count: 1 };
    },
  });
  const emails = ["invited@example.test", "active@example.test", email];
  const result = await post({ ...invite, emails: [...emails, email.toUpperCase()].join(", ") });
  assert.deepEqual(checks, emails);
  assert.deepEqual(locks, emails.map((address) => [org.id, "markets", address]));
  assert.match(result.data.ok, /Invited 1/);
  assert.deepEqual(outbox, [{ to: email, orgName: org.name, courseTitle: seat.course.title, licenseKey: seat.key }]);
});

test("a bundle's licenses are given only when the manager chooses the course under the bundle", async () => {
  const line = { lineItemId: "both", title: "Course Bundle", productId: "77", quantity: 3, courseIds: ["markets", "money"] };
  let taken;
  const { post } = portal({
    findFirst: ({ where }) => { if (where.OR?.[0].user) return null; taken = where; return seat; },
    updateMany: () => ({ count: 1 }),
  }, org, { ok: true }, [line]);
  const available = { ...scope, courseId: "markets", shopifyOrderId: "order-2", status: "PENDING", assignedEmail: null };
  await post({ ...invite, offer: "markets bundle:77" });
  assert.deepEqual(taken, { ...available, shopifyLineItemId: { in: ["both"] } });
  await post(invite);
  assert.deepEqual(taken, { ...available, OR: [{ shopifyLineItemId: null }, { shopifyLineItemId: { notIn: ["both"] } }] });
});

test("when another manager takes the same license first, the next free one is given", async () => {
  const free = [{ ...seat, id: "taken" }, { ...seat, id: "next", key: "next-key" }];
  const { post, outbox } = portal({
    findFirst: ({ where }) => where.OR ? null : free[0],
    updateMany: ({ where }) => ({ count: free.shift() && where.id === "next" ? 1 : 0 }),
  });
  assert.match((await post(invite)).data.ok, /Invited 1/);
  assert.deepEqual(outbox.map((m) => m.licenseKey), ["next-key"]);
});

test("a database problem in the middle of a list says who was invited and keeps the others", async () => {
  let calls = 0;
  const { post, outbox } = portal({
    findFirst: ({ where }) => { if (where.OR) return null; if (++calls === 2) throw new Error("timeout"); return seat; },
    updateMany: () => ({ count: 1 }),
  });
  const { data } = await post({ ...invite, emails: "a@school.test, b@school.test, c@school.test" });
  assert.match(data.ok, /Invited 1: a@school\.test/);
  assert.match(data.error, /went wrong: b@school\.test, c@school\.test/);
  assert.deepEqual(data.left, ["b@school.test", "c@school.test"]);
  assert.equal(outbox.length, 1);
});

test("addresses pasted from a mail program are read, and one bad address stops the whole list", async () => {
  const { post, outbox } = portal({
    findFirst: ({ where }) => where.OR ? null : seat,
    updateMany: () => ({ count: 1 }),
  });
  const pasted = `"Doe, Jane" <Jane@school.test>; Roy, Bob <bob@school.test>
    'cat@school.test', (dee@school.test) mailto:eve@school.test\u200b;jane@school.test.`;
  assert.match((await post({ ...invite, emails: pasted })).data.ok, /Invited 5/);
  assert.deepEqual(outbox.splice(0).map((m) => m.to), ["jane", "bob", "cat", "dee", "eve"].map((name) => `${name}@school.test`));
  const rows = "First\tLast\tEmail\nJane\tDoe\tjane@school.test\n\u2022 bob@school.test\n2. o'neil@school.test";
  assert.match((await post({ ...invite, emails: rows })).data.ok, /Invited 3/);
  assert.deepEqual(outbox.splice(0).map((m) => m.to), ["jane@school.test", "bob@school.test", "o'neil@school.test"]);

  const refused = await post({ ...invite, emails: "ann@school.test, bobschool.test, Cat <cat@school>" });
  assert.equal(refused.init.status, 400);
  assert.match(refused.data.error, /check: bobschool\.test, cat@school$/);
  assert.deepEqual(outbox, []);
});

test("a manager is told when an invitation email could not be sent", async () => {
  const { post } = portal({
    findFirst: ({ where }) => where.OR ? null : seat,
    updateMany: () => ({ count: 1 }),
  }, org, { ok: false, error: "mail server down" });
  const { data } = await post(invite);
  assert.equal(data.ok, undefined);
  assert.match(data.error, /could not be sent: learner@example\.test/);
  assert.doesNotMatch(data.error, /Invited 1/);

  // Sending it again: the mail service's own words are for the log, and the
  // date stays that of the invitation that was sent.
  const invitedAt = new Date("2026-12-01"), dates = [];
  const again = portal({
    findFirst: () => ({ ...seat, status: "PENDING", assignedEmail: email, invitedAt }),
    updateMany: ({ data }) => { dates.push(data.invitedAt); return { count: 1 }; },
  }, org, { ok: false, error: "mail server down" });
  const resent = (await again.post({ intent: "resend", id: seat.id })).data;
  assert.equal(dates.at(-1), invitedAt);
  assert.equal(resent.ok, undefined);
  assert.match(resent.error, /learner@example\.test could not be sent/);
  assert.doesNotMatch(resent.error, /server down/);
});

test("an exhausted order cannot fall back to the whole pool unless the manager chooses all orders", async () => {
  const { post, outbox } = portal({
    findFirst: ({ where }) => where.OR || where.shopifyOrderId ? null : seat,
    updateMany: ({ where }) => {
      assert.deepEqual(where, {
        ...scope, courseId: "markets", status: "PENDING", assignedEmail: null, id: seat.id, key: seat.key,
      });
      return { count: 1 };
    },
  });
  assert.ok((await post(invite)).data.error);
  assert.deepEqual(outbox, []);
  assert.ok((await post({ ...invite, orderId: "" })).data.ok);
  assert.equal(outbox.length, 1);
});

test("a failed conditional write cannot send an invitation or resend a stale key", async () => {
  const { post, outbox } = portal({
    findFirst: ({ where }) => where.OR ? null : { ...seat, status: "PENDING", assignedEmail: where.id ? email : null },
    updateMany: () => ({ count: 0 }),
  });
  assert.ok((await post(invite)).data.error);
  assert.equal((await post({ intent: "resend", id: seat.id })).init.status, 409);
  assert.deepEqual(outbox, []);
});

test("resend, cancel and revoke recheck membership, key and current holder before writing", async () => {
  let holder = { status: "PENDING", assignedEmail: email };
  const writes = [];
  const { post, outbox } = portal({
    findFirst: ({ where }) => {
      assert.deepEqual(where, { id: seat.id, organizationId: org.id });
      return { ...seat, ...holder };
    },
    updateMany: ({ where, data }) => {
      assert.deepEqual(where, { ...scope, id: seat.id, key: seat.key, ...holder });
      writes.push(data);
      return { count: 1 };
    },
  });
  assert.ok((await post({ intent: "resend", id: seat.id, emails: "other@example.test" })).data.ok);
  assert.ok(writes[0].invitedAt instanceof Date);
  assert.ok((await post({ intent: "cancel", id: seat.id })).data.ok);
  holder = { status: "ACTIVE", userId: "holder" };
  assert.ok((await post({ intent: "revoke", id: seat.id })).data.ok);
  // A cancelled invitation frees the license; an activated one is used up.
  assert.deepEqual(writes.slice(1), [
    { key: "new-key", assignedEmail: null, invitedAt: null },
    { status: "REVOKED", revokedReason: "ORG_MANAGER" },
  ]);
  assert.equal((await post({ intent: "release", id: seat.id })).init.status, 400);
  assert.deepEqual(outbox.map((m) => m.to), [email]);
});
