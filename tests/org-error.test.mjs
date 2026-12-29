import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { loadModule, loadRoute, renderRoute } from "./load-route.mjs";

let me; // who is signed in
const { loader } = loadRoute("org", {
  requireUser: () => ({ id: "me", email: "me@example.test", role: me.role }), hasOwnCourses: () => false, SUPPORT_EMAIL_ADDRESS: "support@example.test",
  prisma: {
    user: { findUnique: () => ({ organization: me.organization }) }, course: { findMany: () => [] },
    license: { groupBy: () => [], findMany: () => assert.fail("no license is read for a wrong address") },
    shopifyOrder: { findMany: ({ where }) => { assert.deepEqual(where, { organizationId: "a" }); return []; } }, shopifyDispute: { findMany: () => [] },
  },
});

/** The portal's answer to a wrong address, as React Router hands it to the error page. */
async function refusal(path, as = { role: "CORPORATE", organization: { id: "a", name: "Demo Academy" } }) {
  me = as;
  const request = new Request("https://lms.test" + path);
  const e = await loader({ request, params: { section: new URL(request.url).pathname.split("/")[2] } }).then(() => assert.fail(`${path} was not refused`), e => e);
  return { status: e.init.status, statusText: "", internal: false, data: e.data };
}

const { ErrorBoundary } = loadModule("root.tsx", {});
const errorPage = (error, path) => renderRoute(() => createElement(ErrorBoundary, { error }), null, path).replaceAll("&#x27;", "'");

test("a wrong address keeps a manager in the organization portal", async () => {
  for (const [path, status, message] of [
    ["/org/licenses?orderId=foreign", 404, "This order is not among your organization's orders."],
    ["/org/licenses?courseId=foreign", 404, "This course is not among your organization's licenses."],
    ["/org/orders?courseId=foreign", 404, "This course is not among your organization's licenses."],
    ["/org/licenses?status=bad", 400, "Unknown license status."],
    ["/org/reports", 404, "There is no such page in the organization portal."],
  ]) {
    const error = await refusal(path);
    assert.equal(error.status, status, path);
    // Nothing but the manager's own organization and the reason; not the ID that was asked for.
    assert.deepEqual(error.data, { message, organization: "Demo Academy" });
    const html = errorPage(error, path);
    assert.match(html, /ig-logo-official\.png/);
    assert.match(html, />Organization portal</);
    assert.match(html, />Demo Academy</);
    assert.deepEqual([...html.matchAll(/<\/svg> ([^<]+)<\/a>/g)].map(m => m[1]), ["Dashboard", "Manage Licenses", "Orders", "Help &amp; Support"]);
    assert.ok(html.includes(message), path);
    assert.doesNotMatch(html, /Teach Me|login\/logo|foreign/i);
  }
});

test("everyone else keeps the shared error page", async () => {
  const learner = await refusal("/org", { role: "STUDENT", organization: null });
  assert.equal(learner.status, 403);
  assert.equal(learner.data.organization, undefined);
  for (const [error, path, text] of [
    [learner, "/org", /Access denied[\s\S]*Sign out and use another account/],
    [{ status: 404, statusText: "Not Found", internal: false, data: { message: "Course not found." } }, "/student/course/x", /Page not found[\s\S]*Course not found\./],
    [{ status: 404, statusText: "Not Found", internal: true, data: "No route matches" }, "/nowhere", /Page not found/],
  ]) {
    const html = errorPage(error, path);
    assert.match(html, text);
    assert.match(html, /login\/logo\.png/);
    assert.doesNotMatch(html, /ig-logo|Organization portal/);
  }
});
