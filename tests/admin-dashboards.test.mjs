import assert from "node:assert/strict";
import test from "node:test";
import { loadRoute, renderRoute } from "./load-route.mjs";

const requireAdmin = () => ({ id: "admin", email: "admin@example.test" });
const get = (path) => ({ request: new Request("https://lms.test" + path) });
const post = (fields) => ({
  request: new Request("https://lms.test", { method: "POST", body: new URLSearchParams(fields) }),
});
const group = (status, count, fields = {}) => ({ status, _count: { _all: count }, ...fields });

test("admin loaders and actions check access before reading or changing records", async () => {
  const denied = new Error("denied");
  for (const name of ["home", "licenses", "organizations", "orders"]) {
    const { loader, action } = loadRoute(name, { requireAdmin() { throw denied; } });
    await assert.rejects(loader(get("/")), (error) => error === denied);
    if (name !== "home") await assert.rejects(action(post({})), (error) => error === denied);
  }
});

test("admin overview uses actual status totals, completions and outstanding reviews", async () => {
  const prisma = {
    user: { count: ({ where }) => { assert.equal(where.role, "STUDENT"); return 15; } },
    organization: { findMany: () => [
      { name: "School", shopifyCustomerId: "1" }, { name: "school ", shopifyCustomerId: null },
      { name: "Academy", shopifyCustomerId: null }, { name: "College", shopifyCustomerId: "2" },
    ], count: (args) => {
      assert.deepEqual(args.where, { managers: { none: {} } });
      return 1;
    } },
    course: { findMany: ({ select }) => {
      assert.equal(select._count.select.enrollments, true);
      assert.deepEqual(select._count.select.progress.where, { isCompleted: true });
      return [{ id: "c", title: "Course", _count: { enrollments: 10, progress: 6 } }];
    } },
    license: { groupBy: ({ by, where }) => {
      if (!by.includes("shopifyOrderId")) return [group("PENDING", 4), group("ACTIVE", 12)];
      assert.deepEqual(where.shopifyOrderId.in, ["org-order", "individual-order"]);
      return [
        group("PENDING", 4, { shopifyOrderId: "org-order", courseId: "c" }),
        group("ACTIVE", 3, { shopifyOrderId: "org-order", courseId: "c" }),
        group("ACTIVE", 1, { shopifyOrderId: "individual-order", courseId: "c" }),
      ];
    } },
    shopifyOrder: {
      count: ({ where }) => {
        assert.deepEqual(where, { unmappedAt: { not: null }, cancelledAt: null });
        return 2;
      },
      findMany: ({ where, orderBy }) => {
        assert.equal(where?.organizationId, undefined);
        assert.equal(orderBy[0].processedAt, "desc");
        return [
          { orderId: "org-order", orderName: "#123", organization: { name: "School" }, financialStatus: "partially_refunded" },
          { orderId: "individual-order", customerEmail: "buyer@example.test", unmappedAt: new Date(), financialStatus: "paid" },
        ];
      },
    },
    shopifyDispute: { findMany: ({ where }) => [
      { orderId: "org-order", status: "won" }, { orderId: "individual-order", status: "lost" }, { orderId: "older", status: "needs_response" },
    ].filter((d) => (where.orderId?.in.includes(d.orderId) ?? true) && where.OR.some(({ status }) =>
      status && (status.in ? status.in.includes(d.status) : d.status !== status.not))) },
    quizAttemptAnswer: { count: ({ where }) => {
      assert.deepEqual(where, { isCorrect: null, questionId: { not: null } });
      return 5;
    } },
  };

  const { loader, default: Dashboard } = loadRoute("home", { requireAdmin, prisma });
  const result = await loader(get("/"));
  assert.deepEqual(result.inventory, { PENDING: 4, ACTIVE: 12, REVOKED: 0 });
  assert.deepEqual(result.progress, [{ id: "c", title: "Course", enrolled: 10, completed: 6 }]);
  assert.deepEqual([result.learners, result.organizations], [15, 4]);
  assert.equal(result.duplicateOrgs, 1);
  assert.deepEqual([result.missingManagers, result.unmappedOrders, result.ungradedAnswers], [1, 2, 5]);
  // A decided chargeback is shown on its order, but there is nothing left to do.
  assert.equal(result.chargebacks, 1);
  assert.deepEqual(result.orders.map((o) => [o.customer, o.courses, o.seats, o.issues]), [
    ["School", "Course", 7, ["Partially refunded"]],
    ["buyer@example.test", "Course", 1, ["Chargeback lost", "Needs attention"]],
  ]);
  const html = renderRoute(Dashboard, result, "/");
  assert.match(html, /16 issued/);
  assert.match(html, /Recent orders.*School.*buyer<wbr\/>@example.test/s);
  for (const href of ["/reports/export", "/users", "/orders?filter=attention", "/orders?filter=open_disputes", "/quiz-review", "/orders?q=%23123"]) {
    assert.ok(html.includes(`href="${href}"`));
  }
  const empty = renderRoute(Dashboard, {
    ...result, inventory: { PENDING: 0, ACTIVE: 0, REVOKED: 0 }, progress: [], orders: [],
  }, "/");
  assert.match(empty, /0 issued.*No courses yet.*No orders yet/s);
  assert.doesNotMatch(empty, /NaN/);
});

test("license filters intersect search and pagination while the summary covers the entire order", async () => {
  let filter, cleanup;
  const prisma = {
    license: {
      count: ({ where }) => { filter = where; return 21; },
      findMany: ({ where, skip, take }) => {
        assert.deepEqual(where, filter);
        assert.equal(skip, where.shopifyOrderId ? 20 : 0);
        assert.equal(take, 20);
        return [];
      },
      groupBy: ({ where, by }) => {
        if (!by.includes("status")) {
          if (!where.NOT) cleanup = where;
          return [];
        }
        assert.deepEqual(where, { shopifyOrderId: "123" });
        return [
          group("PENDING", 22, { courseId: "a" }),
          group("PENDING", 3, { courseId: "b" }),
          group("ACTIVE", 7, { courseId: "a" }),
          group("REVOKED", 2, { courseId: "b" }),
        ];
      },
      deleteMany: ({ where }) => {
        assert.deepEqual(where, { ...cleanup, courseId: "a" });
        return { count: 0 };
      },
    },
    course: {
      findMany: () => [{ id: "a", title: "A" }, { id: "b", title: "B" }],
      findUnique: () => ({ title: "A" }),
    },
    organization: { findMany: () => [] },
    shopifyOrder: {
      findMany: ({ where }) => where ? [] : [{ orderId: "123", orderName: "#501" }],
      findUnique: ({ where }) => {
        assert.equal(where.orderId, "123");
        return { lineItems };
      },
    },
    shopifyDispute: { findFirst: () => null },
  };
  let lineItems = null;
  const { loader, action } = loadRoute("licenses", { requireAdmin, prisma });
  const page = await loader(get("/licenses?q=Sam&status=PENDING&organizationId=x&orderId=123&courseId=a&page=999"));
  const { OR, ...exact } = filter;
  assert.deepEqual(exact, { organizationId: "x", shopifyOrderId: "123", courseId: "a", status: "PENDING" });
  assert.ok(OR.some((q) => q.assignedEmail?.contains === "Sam"));
  assert.ok(OR.some((q) => q.user?.name?.contains === "Sam"));
  assert.equal(page.page, 2);
  const { name, issued, pending, active, revoked, courses } = page.orderSummary;
  assert.deepEqual([name, issued, pending, active, revoked, courses], ["#501", 34, 25, 7, 2, ["A", "B"]]);

  // An order for a course bundle is listed under the name it was sold under.
  lineItems = [{ lineItemId: "1", title: "Bundle", productId: "9", quantity: 17, courseIds: ["a", "b"] }];
  assert.deepEqual((await loader(get("/licenses?orderId=123&page=2"))).orderSummary.courses, ["Bundle"]);

  const all = await loader(get("/licenses"));
  assert.deepEqual(filter, {}); // Keep individual licenses in the same inventory.
  assert.equal(all.orderSummary, null);
  assert.equal(cleanup.assignedEmail, null);
  assert.equal(cleanup.shopifyOrderId, null);
  assert.equal(cleanup.organizationId, null);
  assert.equal(cleanup.redeemedAt, null);
  const result = await action(post({ intent: "delete_unused", courseId: "a" }));
  assert.equal(result.init.status, 404);
});

test("organization directory paginates search results and aggregates only visible organizations", async () => {
  let filter;
  const prisma = {
    organization: {
      count: (args) => {
        if (!args) return 160;
        filter = args.where;
        return 101;
      },
      findMany: ({ where, skip, take }) => {
        if (!where) return [];
        if (where.additionalContacts) {
          return [{ id: "merged", additionalContacts: ["office@old-school.test"] }, { id: "other", additionalContacts: ["a@b.test"] }];
        }
        assert.deepEqual(where, filter);
        assert.deepEqual([skip, take], [100, 5]);
        return [{ id: "org", name: "School", merges: [], additionalContacts: [], managers: [{ id: "m" }], _count: { orders: 3 } }];
      },
    },
    license: { groupBy: ({ by, where }) => {
      assert.deepEqual(where.organizationId.in, ["org"]);
      if (!by.includes("status")) {
        assert.equal(where.status, "PENDING");
        assert.deepEqual(where.assignedEmail, { not: null });
        return [{ organizationId: "org", _count: { _all: 1 } }];
      }
      return [group("PENDING", 4), group("ACTIVE", 7), group("REVOKED", 1)]
        .map((g) => ({ ...g, organizationId: "org" }));
    } },
  };
  const { loader, default: Directory } = loadRoute("organizations", { requireAdmin, prisma });
  const url = "/organizations?q=school&page=150";
  const result = await loader(get(url));
  const search = { contains: "school", mode: "insensitive" };
  assert.deepEqual(filter.OR, [
    { name: search }, { contactEmail: search }, { id: { in: ["merged"] } }, { managers: { some: { email: search } } },
  ]);
  assert.deepEqual([result.total, result.totalCount, result.page, result.totalPages], [160, 101, 21, 21]);
  assert.equal(result.orgs[0].orderCount, 3);
  assert.deepEqual(result.orgs[0].seats, { issued: 12, pending: 4, active: 7, revoked: 1, invited: 1, available: 3 });
  const html = renderRoute(Directory, result, url);
  assert.ok(html.includes('href="/orders?organizationId=org"'));
  assert.ok(html.includes('href="/licenses?organizationId=org"'));
  assert.match(html, /Create Organization.*Edit Organization.*Link \/ Merge Organization/s);
});

test("organization edits update only name and contact and cannot reassign another organization's manager", async () => {
  const edits = [], managerWrites = [];
  const prisma = {
    organization: {
      findUnique: () => ({ id: "ours", name: "School", contactEmail: "main@example.test", additionalContacts: ["second@example.test", "third@example.test"] }),
      updateMany: (args) => { edits.push(args); return { count: 1 }; },
    },
    user: {
      findUnique: () => ({ id: "manager", organization: { name: "Bridgepoint" }, _count: { sessions: 1 } }),
      updateMany: (args) => { managerWrites.push(args); return { count: 0 }; },
    },
  };
  const { action } = loadRoute("organizations", { requireAdmin, prisma, emailFormatError: () => null });
  const edit = { intent: "edit", orgId: "ours", name: " School ", shopifyCustomerId: "forged" };
  assert.equal((await action(post({ ...edit, contactEmail: "bad" }))).init.status, 400);
  assert.equal((await action(post({ ...edit, contactEmail: "School@Example.Test" }))).data.success, true);
  assert.equal((await action(post(edit))).data.success, true);
  assert.deepEqual(edits, [
    { where: { id: "ours" }, data: { name: "School", contactEmail: "school@example.test" } },
    { where: { id: "ours" }, data: { name: "School" } },
  ]);
  // One of the contacts taken over in a merge becomes the main one: they change places.
  assert.equal((await action(post({ ...edit, contactEmail: "second@example.test" }))).data.success, true);
  assert.deepEqual(edits[2].data, {
    name: "School", contactEmail: "second@example.test", additionalContacts: ["main@example.test", "third@example.test"],
  });
  const email = "other@example.test";
  const refused = await action(post({ ...edit, name: "School", managers: email, addManager: "1" }));
  assert.equal(refused.init.status, 409);
  assert.match(refused.data.error, /already manages Bridgepoint\. Remove them there first/);
  assert.equal((await action(post({ intent: "remove_manager", orgId: "ours", userId: "manager" }))).init.status, 404);
  assert.deepEqual(managerWrites, [
    {
      where: { id: "manager", email, OR: [{ organizationId: null }, { organizationId: "ours" }] },
      data: { organizationId: "ours" },
    },
    { where: { id: "manager", organizationId: "ours" }, data: { organizationId: null } },
  ]);
});

test("a merge moves everything to the main record with its contacts and history, never between two Shopify customers", async () => {
  const record = (id, name, contactEmail, shopifyCustomerId, additionalContacts = []) =>
    ({ id, name, contactEmail, shopifyCustomerId, additionalContacts });
  let records = [
    record("hand", "School by hand", "old@example.test", null, ["main@example.test", "third@example.test"]),
    record("shop", "School", "main@example.test", "77"),
    record("other", "Other", "other@example.test", "88"),
  ];
  const moves = [], history = [];
  const movable = (name, count) => ({ updateMany: (args) => { moves.push([name, args]); return { count }; } });
  const prisma = {
    $transaction: (run) => run(prisma),
    $queryRaw: () => {},
    organization: {
      findUnique: async ({ where }) => records.find((r) => r.id === where.id) ?? null,
      delete: ({ where }) => { records = records.filter((r) => r.id !== where.id); },
      update: ({ where, data }) => Object.assign(records.find((r) => r.id === where.id), data),
    },
    license: movable("licenses", 10), shopifyOrder: movable("orders", 2), user: movable("managers", 1),
    organizationMerge: { ...movable("history", 0), create: ({ data }) => history.push(data) },
  };
  const { action } = loadRoute("organizations", { requireAdmin, prisma });
  const merge = (orgId, mergeId, confirm = "1") => action(post({ intent: "merge", orgId, mergeId, confirm }));
  assert.equal((await merge("shop", "hand", "")).init.status, 400);
  assert.equal((await merge("shop", "shop")).init.status, 400);
  assert.equal((await merge("shop", "other")).init.status, 409);
  assert.deepEqual(moves, []);

  assert.match((await merge("shop", "hand")).data.message, /10 licenses, 2 orders and 1 manager moved/);
  const move = { where: { organizationId: "hand" }, data: { organizationId: "shop" } };
  assert.deepEqual(moves, ["licenses", "orders", "managers", "history"].map((name) => [name, move]));
  assert.deepEqual(records[0], record("shop", "School", "main@example.test", "77", ["old@example.test", "third@example.test"]));
  assert.equal(records.length, 2);
  assert.deepEqual(history, [{
    organizationId: "shop", mergedOrganizationId: "hand", mergedName: "School by hand", mergedContactEmail: "old@example.test",
    mergedShopifyCustomerId: null, licenses: 10, orders: 2, managers: 1, mergedBy: "admin@example.test",
  }]);

  // Kept the other way round, the Shopify link moves along: later orders find the kept record.
  records.push(record("hand", "School by hand", null, null));
  await merge("hand", "shop");
  assert.deepEqual(records.at(-1), record("hand", "School by hand", "main@example.test", "77", ["old@example.test", "third@example.test"]));
});

test("each manual batch becomes its own numbered order and leaves existing records alone", async () => {
  const orders = [{ orderId: "manual:demo-001", orderName: "Demo-001" }, { orderId: "manual:demo-west-007", orderName: "demo-west-007" }];
  const keys = [];
  let next = 0, collide = true;
  const prisma = {
    course: { findUnique: () => ({ title: "Course" }) },
    organization: { findUnique: ({ where }) => where.id === "ours" ? { name: "School" } : null },
    shopifyOrder: {
      findMany: ({ where }) => orders.filter((o) => o.orderId.startsWith(where.orderId.startsWith)),
      create: ({ data }) => {
        if (collide) { collide = false; throw Object.assign(new Error("taken"), { code: "P2002" }); }
        orders.push(data);
      },
    },
    license: { createMany: ({ data }) => keys.push(...data) },
    $transaction: (run) => run(prisma),
  };
  const { action } = loadRoute("licenses", { requireAdmin, prisma, generateLicenseKey: () => "key-" + ++next });
  const batch = { intent: "generate_bulk", organizationId: "ours", courseId: "course", count: "2", reference: "Demo" };
  assert.match((await action(post(batch))).data.message, /Demo-002/);
  // A finished number typed as the name is not numbered twice, and the name keeps its first spelling.
  assert.match((await action(post({ ...batch, count: "1", reference: "demo - 001" }))).data.message, /Demo-003 for School\.$/);
  for (const bad of [{ reference: "" }, { reference: "=x" }, { organizationId: "missing" }]) {
    assert.equal((await action(post({ ...batch, ...bad }))).init.status, 400);
  }
  assert.match((await action(post({ ...batch, organizationId: "", reference: "", count: "1", customerEmail: "ann@example.test" }))).data.message,
    /generated for "Course"\. No email was sent to ann@example\.test: use Resend Email/);
  assert.deepEqual(keys.map((k) => [k.shopifyOrderId, k.shopifyOrderName, k.organizationId]), [
    ["manual:demo-002", "Demo-002", "ours"], ["manual:demo-002", "Demo-002", "ours"],
    ["manual:demo-003", "Demo-003", "ours"], [null, null, null],
  ]);
  assert.equal(orders.at(-1).financialStatus, "issued");
});

test("the directory's Orders link intersects an exact organization ID with search and attention filters", async () => {
  let filter;
  const prisma = {
    organization: { findUnique: ({ where }) => { assert.equal(where.id, "org"); return { name: "School" }; } },
    shopifyOrder: {
      count: ({ where }) => { filter = where; return 26; },
      findMany: ({ where, skip }) => {
        assert.deepEqual(where, filter);
        assert.equal(skip, 25);
        return [{ orderId: "123", orderName: "#501", organization: { id: "org", name: "School" } }];
      },
    },
    license: { groupBy: () => [] },
    shopifyDispute: { findMany: () => [] },
    course: { findMany: () => [] },
  };
  const { loader, default: Orders } = loadRoute("orders", {
    requireAdmin, prisma, shopifyAdminConfigured: () => false, shopifyAdminOrderUrl: () => null,
  });
  const url = "/orders?organizationId=org&q=501&filter=attention&page=2";
  const result = await loader(get(url));
  assert.equal(filter.organizationId, "org");
  assert.equal(filter.cancelledAt, null);
  assert.deepEqual(filter.unmappedAt, { not: null });
  assert.ok(filter.OR.some((part) => part.orderName?.contains === "501"));
  assert.equal(result.organizationId, "org");
  const html = renderRoute(Orders, result, url);
  assert.ok(html.includes('href="/licenses?orderId=123&amp;organizationId=org"'));
  assert.ok(html.includes('href="/orders?q=501&amp;organizationId=org&amp;filter=attention&amp;page=1"'));
});

test("a released organization seat is no longer reserved for the learner who lost it", async () => {
  const writes = [];
  const prisma = { license: {
    findUnique: () => ({
      id: "seat", key: "LIC-OLD", status: "ACTIVE", userId: "learner", courseId: "c", customerEmail: "buyer@example.test",
      shopifyOrderId: "5550", course: { title: "Course" }, user: { email: "learner@example.test" },
    }),
    updateMany: (args) => { writes.push(args); return { count: 1 }; },
    findFirst: () => null,
  } };
  const { action } = loadRoute("licenses", { requireAdmin, prisma, generateLicenseKey: () => "LIC-NEW" });
  await action(post({ intent: "release", id: "seat" }));
  assert.deepEqual(writes[0].where, { id: "seat", status: "ACTIVE", userId: "learner" });
  const { status, userId, assignedEmail, invitedAt } = writes[0].data;
  assert.deepEqual({ status, userId, assignedEmail, invitedAt }, { status: "PENDING", userId: null, assignedEmail: null, invitedAt: null });
});

test("a taken key is emailed to its learner, and an organization's seat is reserved for the address it is sent to", async () => {
  const mails = [], writes = [], lookups = [];
  let license, held = null;
  const mail = (kind) => ({ to, licenseKey, accepted }) => { mails.push([accepted ? "reminder" : kind, to, licenseKey]); return { ok: true }; };
  const prisma = { license: {
    findUnique: () => ({ id: "seat", key: "LIC-OLD", status: "PENDING", userId: null, assignedEmail: null, customerEmail: "buyer@example.test", courseId: "markets", ...license }),
    findFirst: ({ where }) => { lookups.push(where); return held; },
    updateMany: (args) => { writes.push(args); return { count: 1 }; },
  }, $transaction: (work) => work(prisma) };
  const locks = [];
  const { action } = loadRoute("licenses", {
    requireAdmin, prisma, generateLicenseKey: () => "LIC-NEW", emailFormatError: () => null,
    lockSeat: (tx, ...seat) => { assert.equal(tx, prisma); locks.push(seat); },
    lockUserAndFindActiveLicense: () => null, ensureEnrollment: () => {},
    sendLicenseEmail: mail("purchase"), sendSeatInvitationEmail: mail("invitation"),
  });
  const seat = { organizationId: "ours", organization: { name: "School" } };
  const cases = [
    [{}, ["purchase", "buyer@example.test"], "customerEmail"],
    [{ ...seat, assignedEmail: "ann@example.test" }, ["invitation", "ann@example.test"], "assignedEmail"],
    [seat, ["purchase", "buyer@example.test"], "assignedEmail"],
  ];
  for (const [state, resent, changed] of cases) {
    license = state;
    assert.equal((await action(post({ intent: "resend_email", id: "seat" }))).data.success, true);
    assert.deepEqual(mails.pop(), [...resent, "LIC-OLD"]);
    writes.length = 0;
    const { data } = await action(post({ intent: "change_email", id: "seat", newEmail: "new@example.test" }));
    assert.match(data.message, /LIC-NEW/);
    assert.equal(writes[0].where.assignedEmail, state.assignedEmail ?? null);
    assert.deepEqual(Object.keys(writes[0].data).filter((field) => /Email/.test(field)), [changed]);
    assert.equal(writes[0].data[changed], "new@example.test");
    assert.deepEqual(mails.pop(), [changed === "assignedEmail" ? "invitation" : "purchase", "new@example.test", "LIC-NEW"]);
  }
  // Someone who has the course from this organization, or an invitation to it, gets no second license of it.
  held = { status: "PENDING" };
  writes.length = lookups.length = 0;
  const refused = await action(post({ intent: "change_email", id: "seat", newEmail: "new@example.test" }));
  assert.equal(refused.init.status, 409);
  assert.match(refused.data.error, /new@example\.test is already invited to this course at School/);
  assert.deepEqual([writes, mails], [[], []]);
  assert.deepEqual(lookups, [{
    organizationId: "ours", courseId: "markets", id: { not: "seat" },
    OR: [{ status: "ACTIVE", user: { email: "new@example.test" } }, { status: "PENDING", assignedEmail: "new@example.test" }],
  }]);
  assert.deepEqual(locks.at(-1), ["ours", "markets", "new@example.test"]);
  // Nor does restoring a withdrawn invitation give them a second one.
  license = { ...seat, status: "REVOKED", assignedEmail: "new@example.test", revokedReason: "ADMIN" };
  const restored = await action(post({ intent: "restore", id: "seat" }));
  assert.equal(restored.init.status, 409);
  assert.match(restored.data.error, /already invited to this course at School/);
  assert.deepEqual(writes, []);
  held = null;
  assert.equal((await action(post({ intent: "restore", id: "seat" }))).data.success, true);
  assert.equal(writes.splice(0)[0].data.status, "PENDING");
  // The same for a license that was in use, when they were invited again meanwhile.
  license = { ...license, userId: "ann", user: { email: "new@example.test" } };
  held = { status: "PENDING" };
  assert.match((await action(post({ intent: "restore", id: "seat" }))).data.error, /already invited to this course at School/);
  held = null;
  assert.equal((await action(post({ intent: "restore", id: "seat" }))).data.success, true);
  assert.equal(writes.splice(0)[0].data.status, "ACTIVE");
  // In use, it goes to the learner; the organization bought it, not they.
  const taken = { status: "ACTIVE", userId: "ann", user: { email: "ann.now@example.test" } };
  for (const [state, kind] of [[{ ...seat, ...taken, assignedEmail: "ann@example.test" }, "reminder"], [taken, "purchase"]]) {
    license = state;
    await action(post({ intent: "resend_email", id: "seat" }));
    assert.deepEqual(mails.pop(), [kind, "ann.now@example.test", "LIC-OLD"]);
  }
});

test("a manual order goes with its last key, a Shopify order never does", async () => {
  let shopifyOrderId, cleanups = 0, left = 1;
  const prisma = {
    license: {
      findUnique: () => ({ key: "LIC-A", status: "PENDING", userId: null, redeemedAt: null, shopifyOrderId, course: { title: "Markets" }, user: null }),
      deleteMany: () => ({ count: 1 }),
      count: () => 3,
    },
    shopifyOrder: { findUnique: () => ({ cancelledAt: null }) },
  };
  const { action } = loadRoute("licenses", {
    requireAdmin, prisma, deleteEmptyManualOrders: () => { cleanups++; return left ? 0 : 1; },
  });
  const remove = async () => (await action(post({ intent: "delete_license", id: "seat" }))).data.message;
  shopifyOrderId = "555";
  assert.doesNotMatch(await remove(), /order is removed/);
  assert.equal(cleanups, 0);
  shopifyOrderId = "manual:demo-001";
  assert.equal(await remove(), "License key deleted.");
  left = 0;
  assert.match(await remove(), /last key of its manual order, so the order is removed too/);
});

test("managers are added one by one: refusals are reported apart, and unopened accounts get a password link", async () => {
  const links = [], mails = [], saved = [];
  const accounts = {
    "signed.in@example.test": { id: "1", _count: { sessions: 2 } },
    "never@example.test": { id: "2", _count: { sessions: 0 } },
    "elsewhere@example.test": { id: "3", _count: { sessions: 1 } },
  };
  const prisma = {
    organization: {
      findUnique: () => ({ id: "ours", name: "School", contactEmail: null, additionalContacts: [] }),
      updateMany: ({ data }) => { saved.push(data.name); return { count: 1 }; },
    },
    user: {
      findUnique: ({ where }) => accounts[where.email] ?? null,
      updateMany: ({ where }) => ({ count: where.id === "3" ? 0 : 1 }),
      create: ({ data }) => { assert.equal(data.organizationId, "ours"); return { id: "new" }; },
    },
    passwordReset: { deleteMany: () => {}, create: ({ data }) => links.push(data.userId) },
    $transaction: () => {},
  };
  const { action } = loadRoute("organizations", {
    requireAdmin, prisma, emailFormatError: (address) => address.includes("@") ? null : "bad", hashPassword: () => "hash", hashToken: () => "hash",
    sendOrgManagerInviteEmail: (message) => { mails.push(message); return message.to === "new@example.test" ? { ok: false, error: "refused" } : { ok: true }; },
  });
  // The dialog is one form with two buttons.
  const save = (fields) => action(post({ intent: "edit", orgId: "ours", name: "School", contactEmail: "", ...fields }));
  const add = (managers) => save({ managers, addManager: "1" });
  const { data } = await add("signed.in@example.test, Never <never@example.test>; new@example.test elsewhere@example.test");
  assert.match(data.message, /^signed\.in@example\.test .* emailed\. never@example\.test .* emailed\. new@example\.test now manages "School"\.$/);
  assert.match(data.error, /new@example\.test could not be sent.*elsewhere@example\.test already manages/);
  assert.deepEqual(links, ["2", "new"]);
  assert.deepEqual(mails.map((m) => !!m.setPasswordToken), [false, true, true]);
  assert.equal((await add("elsewhere@example.test")).init.status, 409);
  mails.length = saved.length = 0;
  assert.equal((await add("signed.in@example.test, nobody")).init.status, 400);
  assert.equal((await add("")).init.status, 400);
  assert.deepEqual([mails, saved], [[], []]);
  // Neither button ignores what was typed for the other.
  assert.match((await save({ managers: "signed.in@example.test" })).data.message, /^signed\.in@example\.test now manages "School" and was emailed\.$/);
  assert.match((await save({ name: "Academy", managers: "signed.in@example.test", addManager: "1" })).data.message,
    /^Saved changes to "Academy"\. signed\.in@example\.test now manages "Academy" and was emailed\.$/);
  assert.equal((await save({ managers: "" })).data.message, 'Saved changes to "School".');
});

test("a manager of another record with the same name is sent to the merge, and a record without a manager says so", async () => {
  const org = { id: "ours", name: "Demo Academy", contactEmail: "buyer@example.test", additionalContacts: [] };
  const { action, default: Directory } = loadRoute("organizations", {
    requireAdmin, emailFormatError: () => null,
    prisma: {
      organization: { findUnique: () => org, updateMany: () => ({ count: 1 }) },
      user: { findUnique: () => ({ id: "1", organization: { name: "demo academy" }, _count: { sessions: 1 } }), updateMany: () => ({ count: 0 }) },
    },
  });
  const refused = await action(post({ intent: "edit", orgId: "ours", name: "Demo Academy", managers: "buyer@example.test", addManager: "1" }));
  assert.match(refused.data.error, /already manages demo academy\. If it is the same organization, merge the two records/);

  const row = { ...org, shopifyCustomerId: "123", createdAt: "2026-12-20", merges: [], orderCount: 1, seats: { issued: 3, pending: 3, active: 0, revoked: 0, invited: 0, available: 3 } };
  const page = (managers) => renderRoute(Directory, {
    orgs: [{ ...row, managers }], mergeChoices: [row], q: "", focus: null, show: "", total: 1, totalCount: 1, page: 1, totalPages: 1,
  }, "/organizations");
  assert.match(page([]), /No manager.*Add a manager/);
  assert.doesNotMatch(page([{ id: "m", email: "m@example.test" }]), /No manager/);
});

test("a corporate account is made for an organization, can be linked later, and the last manager's deletion is reported", async () => {
  const organizations = { school: { id: "school", name: "School", _count: { managers: 0 } } };
  const accounts = { ann: { email: "ann@example.test", role: "CORPORATE", organizationId: null, _count: { sessions: 1 } } };
  const created = [], updated = [];
  const prisma = {
    $transaction: (run) => typeof run === "function" ? run(prisma) : Promise.all(run),
    $queryRaw: () => [{ email: "ann@example.test" }],
    organization: { findUnique: ({ where }) => organizations[where.id] ?? null },
    user: {
      findUnique: ({ where }) => accounts[where.id] ?? null, findFirst: () => null, delete: () => {},
      create: ({ data }) => created.push(data), update: ({ data }) => updated.push(data),
    },
    userSession: { deleteMany: () => {}, updateMany: () => {} },
    license: { findMany: () => [], updateMany: () => ({ count: 0 }) },
  };
  const { action } = loadRoute("users", { requireAdmin, prisma, hashPassword: () => "hash", revokedFields: () => ({}) });
  const create = (fields) => action(post({ intent: "create_user", name: "Ann", email: "Ann@Example.test", password: "long enough", ...fields }));
  assert.match((await create({ role: "CORPORATE", organizationId: "" })).data.error, /Choose the organization/);
  assert.match((await create({ role: "CORPORATE", organizationId: "gone" })).data.error, /no longer exists/);
  assert.equal(created.length, 0);
  assert.equal((await create({ role: "CORPORATE", organizationId: "school" })).data.message, 'User ann@example.test created. They manage "School".');
  assert.equal((await create({ role: "STUDENT", organizationId: "school" })).data.message, "User ann@example.test created.");
  assert.deepEqual(created.map((u) => [u.role, u.organizationId]), [["CORPORATE", "school"], ["STUDENT", null]]);

  const edit = (fields) => action(post({ intent: "edit_user", userId: "ann", name: "Ann", email: "ann@example.test", role: "CORPORATE", ...fields }));
  assert.match((await edit({ organizationId: "school" })).data.message, /They now manage "School"\.$/);
  // A form without the field leaves the organization alone.
  assert.equal((await edit({})).data.message, "Saved changes to ann@example.test.");
  accounts.ann.organizationId = "school";
  assert.match((await edit({ organizationId: "" })).data.message, /no longer manage an organization\.$/);
  assert.match((await edit({ organizationId: "gone" })).data.error, /no longer exists/);
  assert.deepEqual(updated.map((u) => u.organizationId), ["school", undefined, null]);

  const remove = async () => (await action(post({ intent: "delete_user", userId: "ann" }))).data.message;
  assert.match(await remove(), /"School" has no manager now, so nobody can sign in for it/);
  organizations.school._count.managers = 1;
  assert.equal(await remove(), "User ann@example.test deleted.");
});

test("a wrong Shopify customer can be unlinked, but only the one the admin was looking at", async () => {
  const organization = { shopifyCustomerId: "12345" };
  const { action } = loadRoute("organizations", { requireAdmin, prisma: { organization: {
    findUnique: () => ({ id: "ours", name: "School" }),
    updateMany: ({ where, data }) => {
      assert.equal(where.id, "ours");
      if (where.shopifyCustomerId !== organization.shopifyCustomerId) return { count: 0 };
      Object.assign(organization, data);
      return { count: 1 };
    },
  } } });
  const unlink = (shopifyCustomerId) => action(post({ intent: "unlink_shopify", orgId: "ours", shopifyCustomerId }));
  assert.equal((await unlink("99999")).init.status, 409);
  assert.equal(organization.shopifyCustomerId, "12345");
  assert.equal((await unlink("12345")).data.success, true);
  assert.equal(organization.shopifyCustomerId, null);
});

test("deleting a learner frees an organization's seat under a new key", async () => {
  const seats = [
    { id: "seat", key: "LIC-OLD", userId: "ann", assignedEmail: "ann@example.test", status: "ACTIVE", shopifyOrderId: "1" },
    { id: "handed", key: "LIC-HANDED", userId: "ann", assignedEmail: null, status: "ACTIVE", shopifyOrderId: "2" },
  ];
  const prisma = {
    $transaction: (run) => run(prisma),
    $queryRaw: () => [{ email: "ann@example.test" }],
    user: { findUnique: () => ({ email: "ann@example.test", role: "STUDENT" }), delete: () => {} },
    userSession: { deleteMany: () => {} },
    license: {
      findMany: ({ where }) => { assert.deepEqual(where, { userId: "ann", assignedEmail: { not: null } }); return seats.filter((s) => s.assignedEmail); },
      update: ({ where, data }) => Object.assign(seats.find((s) => s.id === where.id), data),
      updateMany: ({ where, data }) => {
        const found = seats.filter((s) => where.userId && s.userId === where.userId && (!where.status || s.status !== where.status.not));
        found.forEach((s) => Object.assign(s, data));
        return { count: found.length };
      },
    },
  };
  const { action } = loadRoute("users", { requireAdmin, prisma, generateLicenseKey: () => "LIC-NEW", revokedFields: () => ({ status: "REVOKED" }) });
  assert.equal((await action(post({ intent: "delete_user", userId: "ann" }))).data.success, true);
  assert.deepEqual(seats.map(({ key, status, userId, assignedEmail }) => [key, status, userId, assignedEmail]), [
    ["LIC-NEW", "PENDING", null, null], ["LIC-HANDED", "PENDING", null, null],
  ]);
});

test("the course list knows which keys were bought in Shopify and which belong to organizations", async () => {
  const { loader } = loadRoute("courses", {
    requireAdmin,
    prisma: {
      course: { findMany: () => [{ id: "money" }, { id: "markets" }] },
      license: { groupBy: async ({ by }) => by.includes("organizationId")
        ? [group(undefined, 5, { courseId: "money", organizationId: "a" }), group(undefined, 1, { courseId: "money", organizationId: "b" })]
        : [group(undefined, 9, { courseId: "markets" })] },
    },
  });
  const { paidByCourse, ownedByCourse } = await loader(get("/courses"));
  assert.deepEqual(paidByCourse, { markets: 9 });
  assert.deepEqual(ownedByCourse, { money: { keys: 6, organizations: 2 } });
});
