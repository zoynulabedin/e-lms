import assert from "node:assert/strict";
import test from "node:test";
import { loadRoute, renderRoute } from "./load-route.mjs";

test("license table separates the buyer and invitee and preserves other filters when clearing an order", () => {
  const organization = { id: "a", name: "Demo Academy" };
  const course = { id: "c", title: "Markets" };
  const filters = { q: "learner+1", organizationId: "a", orderId: "123", courseId: "c", status: "PENDING" };
  const data = {
    ...filters, statusFilter: filters.status, page: 1, totalPages: 2, totalCount: 21,
    organizations: [organization], courses: [course], attentionOrders: [],
    orders: [{ orderId: "123", orderName: "#100" }],
    orderSummary: { name: "#100", courses: [course.title], issued: 25, pending: 21, active: 3, revoked: 1 },
    licenses: [{
      id: "1", key: "LIC-AAAA-BBBB-CCCC", organization, course, status: "PENDING",
      shopifyOrderId: "123", shopifyOrderName: "#100", createdAt: new Date("2026-12-03"),
      customerEmail: "buyer@example.test", assignedEmail: "learner+1@example.test",
    }],
  };
  const { default: Component } = loadRoute("licenses", {});
  const html = renderRoute(Component, data, `/licenses?${new URLSearchParams(filters)}`);

  const headers = [...html.matchAll(/<th\b[^>]*>(.*?)<\/th>/gs)].map((m) => m[1]);
  const cells = [...html.matchAll(/<td\b[^>]*>(.*?)<\/td>/gs)].map((m) => m[1].replaceAll(/<[^>]+>/g, ""));
  const row = Object.fromEntries(headers.map((h, index) => [h, cells[index]]));
  assert.equal(row.Organization, organization.name);
  assert.match(row.Order, /buyer@example.test/);
  assert.equal(row["Assigned Learner"], "Invited learner+1@example.test");
  assert.match(row.Actions, /Change Email.*Revoke Access.*Delete Key/s);
  const links = [...html.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/gs)];
  const href = (label) => links.find(([, , body]) => body.includes(label))[1].replaceAll("&amp;", "&");
  const params = (label) => Object.fromEntries(new URL(href(label), "https://test.invalid").searchParams);
  const { orderId, ...rest } = filters;
  assert.equal(href("Reset"), "/licenses");
  assert.deepEqual(params("Clear order filter"), rest);
  assert.deepEqual(params("Next"), { ...filters, page: "2" });
  assert.deepEqual(params("#100"), { orderId });
});
