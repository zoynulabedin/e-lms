import assert from "node:assert/strict";
import test from "node:test";
import { loadRoute, renderRoute } from "./load-route.mjs";

const catalog = [
  { id: "money", title: "Making Money Make Sense", summary: "Money basics", courseType: "PAID" },
  { id: "markets", title: "Making Markets Make Sense", summary: "Market basics", courseType: "PAID" },
];

/**
 * The learner dashboard for one account. The database stand-in has only the
 * tables this page may read, and answers only for the signed-in account, so a
 * query for licenses, orders or anyone else's rows fails the test.
 */
async function dashboard({ name = "Dana Learner", role = "STUDENT", organization = null, progress = {} } = {}) {
  const mine = ({ where }) => { assert.equal(where.userId, "me"); return true; };
  const rows = Object.entries(progress).map(([courseId, completionPercent]) => ({
    courseId, completionPercent, isCompleted: completionPercent === 100,
    completedAt: completionPercent === 100 ? new Date() : null, lastAccessedAt: new Date(),
    course: catalog.find(c => c.id === courseId),
  }));
  const { loader, default: Page } = loadRoute("student.dashboard", {
    requireUser: () => ({ id: "me", name, email: "dana@example.test", role }),
    getAccessibleCourseIds: (id) => { assert.equal(id, "me"); return Object.keys(progress); },
    SUPPORT_EMAIL_ADDRESS: "support@example.test",
    prisma: {
      progress: { findMany: (q) => mine(q) && rows },
      enrollment: { findMany: (q) => mine(q) && [] },
      lessonProgress: { findMany: (q) => mine(q) && [{ lessonId: "l1" }] },
      module: { findMany: () => [{ title: "Basics", lessons: [{ id: "l1" }, { id: "l2" }] }] },
      user: { findUnique: ({ where }) => { assert.equal(where.id, "me"); return { organization }; } },
      course: { findMany: ({ where }) => {
        assert.equal(where.status, "PUBLISHED");
        return catalog.filter(c => !where.id.notIn.includes(c.id));
      } },
    },
  });
  const data = await loader({ request: new Request("https://lms.test/student") });
  return renderRoute(Page, data, "/student");
}

const menu = (html) => [...html.match(/<nav aria-label="Learner portal".*?<\/nav>/s)[0].matchAll(/<\/svg>([^<]+)</g)].map(m => m[1]);

test("the learner dashboard has the company logo and the short menu of the other dashboards", async () => {
  const html = await dashboard({ progress: { money: 40 } });
  assert.deepEqual(menu(html), ["Dashboard", "Help &amp; Support"]);
  assert.match(html, /Learner portal/);
  // The logo is the only picture: no other brand, illustration or course image.
  const pictures = new Set([...html.matchAll(/<img[^>]*src="([^"]+)"/g)].map(m => m[1]));
  assert.deepEqual([...pictures], ["/ig-logo.jpg"]);
  assert.doesNotMatch(html, /Teach Me Like a Tot|Watch &amp; Learn|youtube|<iframe/i);
});

test("what the menu and the banner led to is still within reach", async () => {
  const html = await dashboard({ progress: { money: 40 } });
  assert.match(html, /You&#x27;re 40% through Making Money Make Sense\. Next: Module 1, Basics\./);
  assert.match(html, /href="\/student\/course\/money\?lesson=l2"[^>]*>Continue learning</);
  assert.match(html, /href="\/student\/resources"[^>]*>.*?Course resources</);
  assert.match(html, /href="\/redeem"[^>]*>Redeem key</);
  assert.match(html, /action="\/auth\/logout"/);

  const done = await dashboard({ progress: { money: 100 } });
  assert.match(done, /You&#x27;ve finished your course\./);
  assert.match(done, /href="\/certificate\/money"/);
  assert.match(done, /href="\/catalog"[^>]*>Browse courses</);

  const none = await dashboard();
  assert.match(none, /Enter the license key from your purchase/);
  assert.doesNotMatch(none, /\/student\/resources|\/student\/course\//);
});

test("a course without a license is offered, not opened", async () => {
  const html = await dashboard({ progress: { money: 40 } });
  assert.match(html, /Making Markets Make Sense.*Not enrolled.*Learn more/s);
  assert.doesNotMatch(html, /\/student\/course\/markets/);
});

test("the dashboard greets by name, or by organization, never by email address", async () => {
  const heading = (html) => html.match(/<h1[^>]*>(.*?)<\/h1>/)[1];
  assert.equal(heading(await dashboard({ progress: { money: 40 } })), "Welcome, Dana");
  // Accounts made from an order carry their address as the name.
  const nameless = await dashboard({ name: "dana@example.test", progress: { money: 40 } });
  assert.equal(heading(nameless), "Welcome");
  assert.doesNotMatch(nameless, />[^<]*dana@example\.test/);
  const manager = await dashboard({ name: "dana@example.test", role: "CORPORATE", organization: { name: "Demo Academy" }, progress: { money: 40 } });
  assert.equal(heading(manager), "Welcome, Demo Academy");
  assert.match(manager, /<p[^>]*>Demo Academy<\/p>/);
});

test("nothing of an organization reaches a learner; its manager gets the way to the portal", async () => {
  const learner = await dashboard({ progress: { money: 40 } });
  assert.doesNotMatch(learner, /href="\/org|Total issued|Revoked|Order history|View Licenses|Request Additional|Manage licenses/i);
  const manager = await dashboard({ role: "CORPORATE", organization: { name: "Demo Academy" }, progress: { money: 40 } });
  assert.match(manager, /href="\/org"[^>]*>.*You manage the course licenses for <strong>Demo Academy<\/strong>/);
  assert.doesNotMatch(manager, /Total issued|Order history|View Licenses/);
  const unlinked = await dashboard({ role: "CORPORATE", progress: { money: 40 } });
  assert.match(unlinked, /isn&#x27;t linked to an organization yet.*mailto:support@example\.test/);
});
