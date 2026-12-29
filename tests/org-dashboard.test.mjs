import assert from "node:assert/strict";
import test from "node:test";
import { loadModule, loadRoute, renderRoute } from "./load-route.mjs";

const courses = [{ id: "math", title: "Math" }, { id: "art", title: "Art" }];
const groups = [
  ["a", "first", "math", "ACTIVE", 2, 0],
  ["a", "second", "math", "PENDING", 3, 1],
  ["a", "second", "art", "REVOKED", 1, 1],
  ["a", null, "math", "PENDING", 2, 0],
  ["b", "foreign", "math", "ACTIVE", 99, 0],
  ["c", "sold", "math", "PENDING", 3, 1, "both"],
  ["c", "sold", "art", "REVOKED", 3, 0, "both"],
  ["c", "sold", "math", "ACTIVE", 2, 0, "single"],
  ["c", null, "math", "PENDING", 4, 0],
].map(([organizationId, shopifyOrderId, courseId, status, _all, assignedEmail, shopifyLineItemId = null]) => ({
  organizationId, shopifyOrderId, shopifyLineItemId, courseId, status, _count: { _all, assignedEmail },
}));
const orders = [
  ["a", "first", "#100"], ["a", "second", "#101"], ["a", "empty", "#102"], ["b", "foreign", "#999"],
].map(([organizationId, orderId, orderName]) => ({ organizationId, orderId, orderName, processedAt: new Date() }));
orders.push({
  organizationId: "c", orderId: "sold", orderName: "#200", processedAt: new Date(),
  lineItems: [
    { lineItemId: "both", title: "Course Bundle", productId: "77", quantity: 3, courseIds: ["math", "art"] },
    { lineItemId: "single", title: "Math for schools", productId: "78", quantity: 2, courseIds: ["math"] },
  ],
});

function portal(orgId = "a", { role, ownCourses = false } = {}) {
  const org = orgId ? { id: orgId, name: "Demo Academy" } : null;
  const queries = [];
  const requireUser = () => ({ id: "manager", email: "manager@example.test", role });
  const prisma = {
    user: { findUnique: ({ where }) => { assert.equal(where.id, "manager"); return { organization: org }; } },
    course: { findMany: ({ where }) => {
      assert.deepEqual(where, { licenses: { some: { organizationId: orgId } } });
      return orgId === "b" ? [courses[0]] : courses;
    } },
    shopifyOrder: { findMany: ({ where, select }) => {
      assert.deepEqual(where, { organizationId: orgId });
      assert.deepEqual(Object.keys(select).sort(), ["cancelledAt", "financialStatus", "lineItems", "orderId", "orderName", "processedAt"]);
      return orders.filter(order => order.organizationId === where.organizationId);
    } },
    shopifyDispute: { findMany: ({ where }) => {
      assert.deepEqual(where.orderId.in, orders.filter(order => order.organizationId === orgId).map(order => order.orderId));
      return [{ orderId: "second" }];
    } },
    progress: { findMany: ({ where }) => {
      assert.deepEqual(where.userId.in, ["student"]);
      return [{ userId: "student", courseId: "math", completionPercent: 40, completedAt: null, lastAccessedAt: new Date("2026-12-20") }];
    } },
    license: {
      groupBy: ({ where, _count }) => {
        assert.deepEqual(where, { organizationId: orgId });
        assert.deepEqual(_count, { _all: true, assignedEmail: true });
        return groups.filter(g => g.organizationId === where.organizationId);
      },
      findMany: ({ where }) => {
        assert.equal(where.organizationId, orgId);
        queries.push(where);
        const key = { key: "LIC-ABCD-ABCD-1001", course: courses[0], shopifyOrderId: "second" };
        return [
          { ...key, id: "1", status: "PENDING", assignedEmail: "reserved@example.test" },
          { ...key, id: "2", status: "PENDING", assignedEmail: null },
          { ...key, id: "3", status: "ACTIVE", userId: "student", courseId: "math", user: { name: "Student", email: "student@example.test" } },
        ].map(k => ({ assignedEmail: null, ...k }));
      },
    },
  };
  const { loader, default: Page } = loadRoute("org", { requireUser, prisma, hasOwnCourses: () => ownCourses, SUPPORT_EMAIL_ADDRESS: "support@example.test" });
  async function view(path) {
    const request = new Request("https://lms.test" + path);
    const section = new URL(request.url).pathname.split("/")[2];
    const data = await loader({ request, params: { section } });
    // Without the hints for where a long email address may wrap.
    return { data, html: renderRoute(Page, data, path).replaceAll("<wbr/>", "") };
  }
  async function csv(query) {
    const { loader: exportLoader } = loadRoute("org.export", { requireUser, prisma, SUPPORT_EMAIL_ADDRESS: "" });
    const response = await exportLoader({ request: new Request("https://lms.test/org/export?" + query), params: {} });
    return (await response.text()).split("\n");
  }
  return { view, queries, csv };
}

test("organization inventory includes unnumbered keys, splits pending invitations and keeps fully used orders", async () => {
  const { data, html } = await portal().view("/org?organizationId=b");
  assert.deepEqual(data.total, { issued: 8, available: 4, invited: 1, active: 2, revoked: 1 });
  assert.equal(data.courses[0].issued, 7);
  // The chargeback on #101 is why its licenses can be revoked although it was paid.
  assert.deepEqual(data.history.rows.map(o => [o.number, o.available, o.active, o.status]), [
    ["#100", 0, 2, null], ["#101", 2, 0, "Payment disputed"], ["#102", 0, 0, null],
  ]);
  assert.match(html, /Welcome, Demo Academy/);
  assert.match(html, /href="\/org\/licenses\?courseId=math"/);
  assert.match(html, /href="\/org\/licenses\?orderId=first"/);
  assert.doesNotMatch(html, /#999|manager@example|\/reports|\/student|Watch &amp; Learn/);
  const other = await portal("b").view("/org?organizationId=a");
  assert.equal(other.data.total.issued, 99);
  assert.deepEqual(other.data.history.rows.map(o => o.number), ["#999"]);
});

test("orders honor number, course and availability filters and link to the same inventory", async () => {
  const { view } = portal();
  const { data, html } = await view("/org/orders?number=%23101&courseId=math&availability=available");
  assert.deepEqual(data.history.total, { issued: 3, available: 2, invited: 1, active: 0, revoked: 0 });
  assert.match(html, /href="\/org\/licenses\?orderId=second&amp;courseId=math"/);
  assert.doesNotMatch(html, /#999|#100|#102/);
  const used = await view("/org/orders?availability=none&courseId=math");
  assert.deepEqual(used.data.history.rows.map(o => o.id), ["first"]);
});

test("license filters narrow the list, while the cards count every license of the course and order", async () => {
  const { view, queries } = portal();
  const { html, data } = await view("/org/licenses?orderId=second&courseId=math&status=INVITED");
  assert.deepEqual(queries[0], { organizationId: "a", shopifyOrderId: "second", courseId: "math" });
  assert.deepEqual(data.licenses.map(l => l.email), ["reserved@example.test"]);
  assert.deepEqual(data.counts, { issued: 3, available: 1, invited: 1, active: 1, revoked: 0 });
  assert.equal(data.licenses[0].order, "#101");
  assert.match(html, /License Inventory.*Learner Progress.*Export CSV.*reserved@example.test.*Invited/s);
  assert.ok(html.includes('href="/org/export?report=inventory&amp;courseId=math&amp;orderId=second&amp;status=INVITED"'));
  const learners = await view("/org/licenses?tab=learners&status=INVITED");
  assert.match(learners.html, /reserved@example.test.*Resend.*Cancel invitation.*1 license · 1 learner/s);
  assert.doesNotMatch(JSON.stringify(data), /#999/);
  const available = await view("/org/licenses?status=AVAILABLE");
  assert.equal(available.data.licenses.length, 1);
  assert.doesNotMatch(available.html, /reserved@example.test/);
  const all = await view("/org/licenses?tab=learners");
  assert.match(all.html, /Student.*Active.*40%.*Revoke access/s);
  assert.match(all.html, /<option value="AVAILABLE">Available/);
  assert.doesNotMatch(all.html, /My learning|href="\/student/);
});

test("a manager sees full keys in the license inventory and nowhere else", async () => {
  const { view, csv, queries } = portal();
  const { data, html } = await view("/org/licenses");
  assert.deepEqual(data.licenses.map(l => l.key), Array(3).fill("LIC-ABCD-ABCD-1001"));
  assert.match(html, /LIC-ABCD-ABCD-1001/);
  assert.equal(queries.at(-1).organizationId, "a");
  // Not in the data of the other pages either, which the browser receives as well.
  for (const path of ["/org", "/org/orders", "/org/help", "/org/licenses?tab=learners"]) {
    const page = await view(path);
    assert.doesNotMatch(JSON.stringify(page.data) + page.html, /ABCD/, path);
  }
  for (const report of ["inventory", "learners", "orders"]) {
    assert.doesNotMatch((await csv(`report=${report}`)).join(), /ABCD/, report);
  }
  // Someone without an organization, such as a learner, is refused before any license is read.
  const learner = portal(null, { role: "STUDENT" });
  for (const read of [() => learner.view("/org/licenses"), () => learner.csv("report=inventory")]) {
    await assert.rejects(read(), e => e.init.status === 403 && !/ABCD/.test(JSON.stringify(e.data)));
  }
  assert.equal(learner.queries.length, 0);
  const { headers } = loadRoute("org", {});
  assert.equal(headers()["Cache-Control"], "private, no-store");
});

test("the invitation form takes an uploaded list, and the file itself is never sent", async () => {
  const { html } = await portal().view("/org/licenses");
  const input = html.match(/<input type="file"[^>]*>/)[0];
  assert.match(input, /accept="\.csv,\.txt,/);
  assert.doesNotMatch(input, /name=/);
  assert.match(html, /<label[^>]*>.*Upload a list \(CSV or text file\)/s);
  assert.match(html, /ig-logo-official\.png/);
});

test("a course bundle has its own card, filter and name, and its licenses are not counted twice", async () => {
  const { view, queries, csv } = portal("c");
  const { data, html } = await view("/org");
  assert.deepEqual(data.courses.map((c) => [c.title, c.issued, c.available]), [["Math", 6, 4], ["Course Bundle", 6, 2]]);
  assert.equal(data.total.issued, 12);
  assert.match(html, /6 issued \(one license per course\)/);
  assert.equal(data.history.rows[0].title, "Course Bundle, Math");
  const bundle = await view("/org/orders?courseId=bundle%3A77");
  assert.deepEqual(bundle.data.history.total, { issued: 6, available: 2, invited: 1, active: 0, revoked: 3 });
  const licenses = await view("/org/licenses?courseId=bundle%3A77");
  assert.deepEqual(queries[0], { organizationId: "c", shopifyLineItemId: { in: ["both"] } });
  // The invitation form offers the bundle's courses apart, with the counts the cards show.
  assert.match(licenses.html, /<option value="math">Math \(4 left\).*<optgroup label="Course Bundle">.*<option value="math bundle:77">Math \(2 left\)/);
  assert.doesNotMatch(licenses.html, /bought in a bundle/);
  const math = await view("/org/licenses?courseId=math");
  assert.match(math.html, /<option value="math" selected="">.*4 licenses are available for this selection\..*bought in a bundle are listed under.*courseId=bundle%3A77/s);
  assert.deepEqual(queries[1], {
    organizationId: "c", courseId: "math", OR: [{ shopifyLineItemId: null }, { shopifyLineItemId: { notIn: ["both"] } }],
  });
  assert.match((await csv("report=orders&courseId=bundle%3A77"))[1], /^"#200",.*"Course Bundle"/);
});

test("foreign order and course IDs, unknown sections and missing membership cannot expand access", async () => {
  const { view, queries } = portal();
  for (const path of ["/org/licenses?orderId=foreign", "/org/orders?courseId=other", "/org/reports"]) {
    await assert.rejects(view(path), e => e.init.status === 404);
  }
  await assert.rejects(view("/org/licenses?status=bad"), e => e.init.status === 400);
  assert.equal(queries.length, 0);
  for (const path of ["/org", "/org/orders", "/org/licenses", "/org/help"]) {
    await assert.rejects(portal(null).view(path), e =>
      e.init.status === 403 && e.data.otherAccount && /signed in as manager@example\.test/.test(e.data.message));
  }
});

test("an organization account that is not linked yet gets the portal, not the learner dashboard", async () => {
  const { view, queries } = portal(null, { role: "CORPORATE" });
  for (const path of ["/org", "/org/licenses", "/org/orders?orderId=foreign"]) {
    const { html } = await view(path);
    assert.match(html, /isn&#x27;t linked to an organization yet/);
    assert.match(html, /signed in as <strong>.*?manager@example\.test/);
    assert.match(html, /mailto:support@example\.test\?subject=Link%20my%20account.*Account%3A%20manager%40example\.test/);
    assert.match(html, /ig-logo/);
    assert.doesNotMatch(html, /href="\/org\/(licenses|orders)|\/student|Demo Academy/);
  }
  assert.match((await view("/org/help")).html, /Frequently asked questions/);
  assert.equal(queries.length, 0);
});

test("only a manager with courses of their own gets a way to the learner dashboard", async () => {
  for (const orgId of ["a", null]) {
    assert.match((await portal(orgId, { role: "CORPORATE", ownCourses: true }).view("/org")).html, /href="\/student"[^>]*>Open my courses/);
    assert.doesNotMatch((await portal(orgId, { role: "CORPORATE" }).view("/org")).html, /\/student/);
  }
});

test("the learner dashboard sends organization accounts without courses to the portal", async () => {
  const { landingFor } = loadModule("utils/auth.server.ts", {});
  assert.deepEqual(["ADMIN", "CORPORATE", "STUDENT"].map(landingFor), ["/", "/org", "/student"]);
  const open = async (role, organization, courseIds = []) => {
    const { loader } = loadRoute("student.dashboard", {
      requireUser: () => ({ id: "me", name: "Demo", role }),
      getAccessibleCourseIds: () => courseIds, SUPPORT_EMAIL_ADDRESS: "",
      prisma: {
        progress: { findMany: () => [] }, module: { findMany: () => [] }, lessonProgress: { findMany: () => [] },
        enrollment: { findMany: () => courseIds.map(courseId => ({ courseId, course: { id: courseId, title: courseId }, enrolledAt: new Date() })) },
        user: { findUnique: () => ({ organization }) }, course: { findMany: () => [] },
      },
    });
    const answer = await loader({ request: new Request("https://lms.test/student") });
    return answer instanceof Response ? answer.headers.get("Location") : "learner";
  };
  const org = { name: "Demo Academy" };
  assert.equal(await open("CORPORATE", org), "/org");
  assert.equal(await open("CORPORATE", null), "/org");
  assert.equal(await open("STUDENT", org), "/org");
  assert.equal(await open("CORPORATE", org, ["math"]), "learner");
  // An individual learner stays on the learner dashboard.
  assert.equal(await open("STUDENT", null), "learner");
});

test("organization support keeps the configured address and excludes individual links", async () => {
  const { html } = await portal().view("/org/help");
  assert.match(html, /mailto:support@example.test/);
  assert.match(html, /Open the Learner Progress tab under Manage Licenses/);
  const dashboard = await portal().view("/org");
  assert.match(dashboard.html, /mailto:support@example.test\?subject=.*Organization%3A%20Demo%20Academy/);
  assert.match(html, /<details.*How do I assign licenses to learners/s);
  assert.doesNotMatch(html, /YouTube|Redeem|\/student|\/reports|Watch &amp; Learn/);
});

test("CSV exports follow the page filters and stay inside the manager's organization", async () => {
  const { csv, queries } = portal();
  const licenses = await csv("report=inventory&status=INVITED");
  assert.equal(queries[0].organizationId, "a");
  assert.equal(licenses.length, 2);
  assert.match(licenses[1], /^"LIC-••••-••••-1001","#101",.*"reserved@example.test","Invited"$/);
  const learners = await csv("report=learners");
  assert.deepEqual(learners.slice(1).map((row) => row.split(",")[1]), ['"reserved@example.test"', '"student@example.test"']);
  assert.match(learners[2], /"Active","[^"]*","40","","2026-12-20"$/);
  const orders = await csv("report=orders&availability=none&courseId=math");
  assert.match(orders[1], /^"#100"/);
  assert.equal(orders.length, 2);
  await assert.rejects(portal(null).csv("report=orders"), (e) => e.init.status === 403);
  // A name a learner chose must not run as a formula in Excel.
  const { csvCell } = loadModule("utils/csv.ts", {});
  assert.equal(csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
});

test("the figures have the same names and explanations on every page", async () => {
  for (const path of ["/org", "/org/licenses", "/org/orders"]) {
    const { html } = await portal().view(path);
    assert.match(html, /<dt[^>]*>Total issued<\/dt>/, path);
    assert.match(html, /<dt[^>]*>Available<\/dt><dd[^>]*>\d+<\/dd><dd[^>]*>Unassigned</, path);
    assert.match(html, /<dt[^>]*>Active<\/dt><dd[^>]*>\d+<\/dd><dd[^>]*>Assigned</, path);
    if (path !== "/org/orders") assert.match(html, /<dt[^>]*>Invited<\/dt><dd[^>]*>1<\/dd><dd[^>]*>Reserved, not yet accepted</, path);
    assert.doesNotMatch(html, />Pending</, path);
  }
});

test("records with the same name are told apart, whatever the letter case", () => {
  const { sharedNames, unmatchedRecords, describeRecord } = loadModule("utils/organizations.ts", {});
  const record = (name, shopifyCustomerId, contactEmail, day) => ({ name, shopifyCustomerId, contactEmail, createdAt: `2026-12-${day}T00:00:00Z` });
  const records = [record("Demo Academy", "123", "office@demo.test", "03"), record(" demo academy", null, null, "04"), record("Horizon", null, null, "05")];
  assert.deepEqual(records.map(sharedNames(records)), [true, true, false]);
  assert.deepEqual(unmatchedRecords(records), [records[1]]);
  assert.equal(describeRecord(records[0]), "Demo Academy · office@demo.test · Shopify customer 123 · created 12/3/2026");
  assert.match(describeRecord(records[1]), /no contact email · Not linked to Shopify · created 12\/4\/2026/);
});
