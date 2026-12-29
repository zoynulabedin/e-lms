// The client's license rules of 29 December 2026, on licenses kept in memory:
// assign, resend, cancel and activate, one after the other and at the same time.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { loadModule, loadRoute, renderRoute } from "./load-route.mjs";

/** Prisma's `where`, as far as the portal uses it. */
const matches = (row, where) => Object.entries(where).every(([field, want]) => {
  if (field === "OR") return want.some((w) => matches(row, w));
  if (field === "organization") return row.managers.includes(want.managers.some.id);
  if (want === null || typeof want !== "object") return (row[field] ?? null) === want;
  if (want.in) return want.in.includes(row[field]);
  if (want.notIn) return row[field] != null && !want.notIn.includes(row[field]);
  return !!row[field] && matches(row[field], want);
});

/** Two organizations; "ours" has two licenses on order "old" and two on order "new". */
function lms() {
  const managers = { ours: ["ann", "bob"], other: ["eve"] };
  let n = 0;
  const license = (organizationId, shopifyOrderId) => ({
    id: `${shopifyOrderId}-${++n}`, key: `LIC-TEST-KEYS-${1000 + n}`, status: "PENDING", organizationId, shopifyOrderId,
    courseId: "math", course: { title: "Math" }, assignedEmail: null, invitedAt: null, userId: null, createdAt: n,
    get managers() { return managers[organizationId]; },
  });
  const licenses = [["ours", "old"], ["ours", "old"], ["ours", "new"], ["ours", "new"], ["other", "theirs"]].map((l) => license(...l));
  const outbox = [], log = [];
  let beforeWrite; // what someone else does just before the next write
  const db = {
    license: {
      findFirst: async ({ where }) => { const row = licenses.find((l) => matches(l, where)); return row ? { ...row } : null; },
      findUnique: async ({ where }) => { const row = licenses.find((l) => matches(l, where)); return row ? { ...row } : null; },
      updateMany: async ({ where, data }) => {
        const other = beforeWrite;
        beforeWrite = undefined;
        await other?.();
        const rows = licenses.filter((l) => matches(l, where));
        rows.forEach((row) => Object.assign(row, data));
        return { count: rows.length };
      },
      findMany: async ({ where }) => licenses.filter((l) => matches(l, where)).map((row) => ({ ...row })),
      groupBy: async ({ where, by }) => licenses.filter((l) => matches(l, where)).map((l) => ({
        ...Object.fromEntries(by.map((field) => [field, l[field] ?? null])), _count: { _all: 1, assignedEmail: l.assignedEmail ? 1 : 0 },
      })),
    },
    course: { findMany: async () => [{ id: "math", title: "Math" }] },
    shopifyDispute: { findMany: async () => [] },
    shopifyOrder: { findMany: async ({ where }) => ["old", "new", "theirs"].filter((id) => licenses.some((l) => l.shopifyOrderId === id && matches(l, where))).map((orderId) => ({ orderId, orderName: orderId, processedAt: new Date(), lineItems: null })) },
    user: { findUnique: async ({ where }) => {
      const id = Object.keys(managers).find((org) => managers[org].includes(where.id));
      return { organization: id ? { id, name: id } : null };
    } },
    $transaction: (work) => work(db),
  };
  let who;
  const { revokedFields } = loadModule("utils/license.server.ts", {});
  const services = {
    prisma: db, revokedFields, requireUser: () => ({ id: who, email: `${who}@example.test` }),
    lockSeat: () => {}, rateLimitResponse: () => null, recordAttempt: () => {}, recordFailure: () => {}, emailFormatError: () => null,
    generateLicenseKey: () => `LIC-TEST-KEYS-${2000 + ++n}`,
    sendSeatInvitationEmail: async (mail) => { outbox.push(mail); return { ok: true }; },
    // For the page where a learner accepts.
    getSessionUser: () => ({ id: who, email: `${who}@school.test`, role: "STUDENT" }),
    resolveLicenseKey: (key) => licenses.find((l) => l.key === key)?.key ?? null,
    lockUserAndFindActiveLicense: (tx, userId, courseId, id) => licenses.find((l) => l.userId === userId && l.courseId === courseId && l.status === "ACTIVE" && l.id !== id) ?? null,
    ensureEnrollment: () => {},
  };
  const org = loadRoute("org", services), redeem = loadRoute("redeem", services);
  const post = async (action, as, path, fields) => {
    who = as;
    const answer = await action({ params: { section: "licenses" }, request: new Request("https://lms.test" + path, { method: "POST", body: new URLSearchParams(fields) }) });
    return answer instanceof Response ? { status: answer.status } : { status: answer.init?.status ?? 200, ...answer.data };
  };
  for (const level of ["log", "warn", "error"]) mock.method(console, level, (...words) => log.push(words.map(String).join(" ")));
  return {
    licenses, outbox, log, managers,
    manager: (as, intent, fields) => post(org.action, as, "/org/licenses", { intent, ...fields }),
    invite: (as, orderId, ...names) => post(org.action, as, "/org/licenses", { intent: "invite", offer: "math", orderId, emails: names.map((name) => `${name}@school.test`).join() }),
    page: async (as, path) => {
      who = as;
      const data = await org.loader({ params: { section: "licenses" }, request: new Request("https://lms.test" + path) });
      return { data, html: renderRoute(org.default, data, path) };
    },
    accept: (learner, key) => post(redeem.action, learner, "/redeem", { intent: "redeem_existing", key }),
    meanwhile: (work) => { beforeWrite = work; },
    of: (name) => licenses.find((l) => l.assignedEmail === `${name}@school.test` && l.status !== "REVOKED"),
    available: (order) => licenses.filter((l) => l.shopifyOrderId === order && l.status === "PENDING" && !l.assignedEmail).length,
  };
}

test("a cancelled invitation returns the license to the order it came from, with a new key", async () => {
  const { invite, manager, accept, of, available, outbox } = lms();
  await invite("ann", "new", "lee");
  const { id, key } = of("lee");
  assert.deepEqual([available("old"), available("new")], [2, 1]);
  assert.match((await manager("ann", "resend", { id })).ok, /sent again to lee@school\.test/);
  assert.deepEqual(outbox.map((m) => [m.to, m.licenseKey]), [["lee@school.test", key], ["lee@school.test", key]]);

  assert.match((await manager("bob", "cancel", { id })).ok, /available again/);
  assert.deepEqual([available("old"), available("new")], [2, 2]);
  assert.equal((await accept("lee", key)).status, 404);
  // The same license, still on its own order, for someone else.
  await invite("ann", "new", "kim", "max");
  assert.deepEqual([available("old"), available("new"), of("kim").id], [2, 0, id]);
  assert.equal((await accept("lee", of("kim").key)).status, 403);
  assert.match((await invite("ann", "new", "zoe")).error, /no license is available for this selection: zoe@school\.test/);
  assert.equal(available("old"), 2);
});

test("an activated license stays with its learner: no resend, cancel or assignment to someone else", async () => {
  const { invite, manager, accept, of, available, licenses, outbox } = lms();
  await invite("ann", "new", "lee", "kim");
  const { id, key } = of("lee");
  assert.equal((await accept("lee", key)).status, 302);
  const active = { ...of("lee") };
  assert.deepEqual([active.status, active.userId], ["ACTIVE", "lee"]);
  const sent = outbox.length;
  for (const intent of ["resend", "cancel", "release", "invite", "assign"]) {
    assert.ok((await manager("ann", intent, { id, emails: "zoe@school.test", assignedEmail: "zoe@school.test" })).status >= 400, intent);
  }
  assert.match((await invite("ann", "new", "zoe")).error, /no license is available/);
  assert.equal((await accept("zoe", key)).status, 409);
  assert.deepEqual({ ...of("lee") }, active);
  assert.equal(outbox.length, sent);

  // Withdrawing access uses the license up. It is never available again, for anyone.
  assert.match((await manager("ann", "revoke", { id })).ok, /now revoked/);
  const revoked = licenses.find((l) => l.id === id);
  assert.deepEqual([revoked.status, revoked.revokedReason, revoked.userId, revoked.key], ["REVOKED", "ORG_MANAGER", "lee", key]);
  assert.equal(available("new"), 0);
  for (const intent of ["resend", "cancel", "revoke"]) assert.ok((await manager("ann", intent, { id })).status >= 400, intent);
  assert.match((await invite("ann", "new", "zoe")).error, /no license is available/);
  assert.equal((await accept("zoe", key)).status, 403);
  assert.equal(licenses.find((l) => l.id === id).status, "REVOKED");
});

test("when two people act at the same moment, the license goes to one of them", async () => {
  const { invite, manager, accept, of, meanwhile, available, licenses } = lms();
  await invite("ann", "new", "lee", "kim");
  // The learner accepts while the manager cancels.
  const lee = of("lee");
  meanwhile(() => accept("lee", lee.key));
  assert.equal((await manager("ann", "cancel", { id: lee.id })).status, 409);
  assert.deepEqual([of("lee").status, of("lee").key, available("new")], ["ACTIVE", lee.key, 0]);
  // The manager cancels while the learner accepts.
  const kim = { ...of("kim") };
  meanwhile(() => manager("ann", "cancel", { id: kim.id }));
  assert.equal((await accept("kim", kim.key)).status, 409);
  assert.deepEqual([of("kim"), available("new")], [undefined, 1]);
  // Two managers give away the last license of the order.
  meanwhile(() => invite("bob", "new", "zoe"));
  assert.match((await invite("ann", "new", "max")).error, /no license is available for this selection: max/);
  assert.deepEqual([of("zoe").id, of("max"), available("old")], [kim.id, undefined, 2]);
  assert.equal(licenses.length, 5);
});

test("only a current manager of the organization can act, and no key reaches the log", async () => {
  const { invite, manager, of, managers, meanwhile, licenses, log } = lms();
  await invite("ann", "new", "lee");
  const { id } = of("lee");
  const state = () => licenses.map(({ managers, ...license }) => license);
  const before = state();
  for (const intent of ["resend", "cancel", "revoke"]) {
    assert.equal((await manager("eve", intent, { id })).status, 404, "another organization");
    assert.equal((await manager("lee", intent, { id })).status, 403, "the learner");
  }
  assert.equal((await invite("eve", "new", "zoe")).status, 404);
  assert.equal((await invite("lee", "new", "zoe")).status, 403);
  // Removed as a manager while the page was open.
  meanwhile(() => { managers.ours = ["bob"]; });
  assert.equal((await manager("ann", "cancel", { id })).status, 409);
  assert.deepEqual(state(), before);

  await manager("bob", "cancel", { id });
  assert.match(log.join("\n"), /cancelled the "Math" invitation for lee@school\.test/);
  assert.doesNotMatch(log.join("\n"), /LIC-/);
});

test("each manager sees every full key of the own organization and none of the other's", async () => {
  const { page, licenses } = lms();
  const keysOf = (id) => licenses.filter((l) => l.organizationId === id).map((l) => l.key);
  const keys = { ours: keysOf("ours"), other: keysOf("other") };
  assert.deepEqual([keys.ours.length, keys.other.length], [4, 1]);
  assert.ok(!keys.ours.some((key) => keys.other.includes(key)));
  for (const [manager, own, foreign] of [["ann", keys.ours, keys.other], ["eve", keys.other, keys.ours]]) {
    const { data, html } = await page(manager, "/org/licenses?organizationId=ours");
    assert.deepEqual(data.licenses.map((l) => l.key).sort(), own, manager);
    for (const key of own) assert.ok(html.includes(key), `${manager} sees ${key}`);
    for (const key of foreign) assert.ok(!(JSON.stringify(data) + html).includes(key), `${manager} does not see ${key}`);
  }
  await assert.rejects(page("eve", "/org/licenses?orderId=new"), (e) => e.init.status === 404);
  await assert.rejects(page("lee", "/org/licenses"), (e) => e.init.status === 403 && !/LIC-/.test(JSON.stringify(e.data)));
});

test("50 learners at a time, from a typed or an uploaded list", async () => {
  const { invite, licenses, outbox, available } = lms();
  const names = Array.from({ length: 51 }, (_, i) => `learner${i}`);
  const refused = await invite("ann", "new", ...names);
  assert.deepEqual([refused.status, refused.error], [400, "At most 50 invitations at a time."]);
  assert.deepEqual([outbox.length, available("new")], [0, 2]);
  licenses.push(...names.map((name, i) => ({ ...licenses[2], id: name, key: `LIC-MORE-KEYS-${1000 + i}`, managers: ["ann"], createdAt: 100 + i })));
  assert.match((await invite("ann", "new", ...names.slice(1))).ok, /^Invited 50: /);
  assert.equal(new Set(outbox.map((m) => m.licenseKey)).size, 50);
});

test("an uploaded list adds its addresses to the ones entered and names the rows without one", () => {
  const { addFromFile } = loadModule("utils/addresses.ts", {});
  const file = '\ufeffFirst,Last,Email,Website\r\nJane,"Doe, Jr.",Jane@School.test,www.school.test\r\nBob,Roy,,\r\n\r\nCat;Lee;cat@school.test\r\nDee,Fox,deeschool.test\r\n';
  assert.deepEqual(addFromFile("ann@school.test, jane@school.test", file), {
    emails: ["ann@school.test", "jane@school.test", "cat@school.test", "deeschool.test"], added: 2, rows: [3],
  });
  // One address per row without a header, and the line ends of an old Mac.
  assert.deepEqual(addFromFile("", "ann@school.test\rbob@school.test"), { emails: ["ann@school.test", "bob@school.test"], added: 2, rows: [] });
  assert.deepEqual(addFromFile("", "Email\n"), { emails: [], added: 0, rows: [] });
  assert.equal(addFromFile("", "PK\u0003\u0004\0\0xl/workbook.xml"), null);
});
