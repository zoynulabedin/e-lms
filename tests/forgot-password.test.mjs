import assert from "node:assert/strict";
import test from "node:test";
import { loadModule, loadRoute } from "./load-route.mjs";

test("an organization's contact without an account is told so by email; the page answers every address alike", async () => {
  const mails = [], links = [];
  const { action } = loadRoute("auth.forgot-password", {
    rateLimitResponse: () => null, recordAttempt: () => {}, hashToken: () => "hash",
    sendPasswordResetEmail: async ({ to }) => { mails.push(["reset", to]); return { ok: true }; },
    sendNoAccountEmail: async ({ to, orgName }) => { mails.push(["no account", to, orgName]); return { ok: true }; },
    prisma: {
      user: { findUnique: async ({ where }) => where.email === "known@example.test" ? { id: "1" } : null },
      passwordReset: { deleteMany: () => {}, create: ({ data }) => links.push(data.userId) },
      organization: { findFirst: async ({ where }) => {
        const [{ contactEmail }, { additionalContacts }] = where.OR;
        assert.equal(contactEmail, additionalContacts.has);
        return contactEmail === "contact@example.test" ? { id: "org", name: "School" } : null;
      } },
      $transaction: async () => {},
    },
  });
  const ask = async (email) => {
    const answer = await action({ request: new Request("https://lms.test/auth/forgot-password", { method: "POST", body: new URLSearchParams({ email }) }) });
    await new Promise((resolve) => setTimeout(resolve));
    return answer.data;
  };
  const answers = [await ask("Known@Example.test"), await ask("Contact@Example.test "), await ask("stranger@example.test")];
  assert.deepEqual(answers, Array(3).fill({ success: true }));
  assert.deepEqual(mails, [["reset", "known@example.test"], ["no account", "contact@example.test", "School"]]);
  // The contact gets an explanation, not access: only an admin gives that.
  assert.deepEqual(links, ["1"]);
});

test("the email about a missing account holds no link to a password page", async () => {
  process.env.RESEND_API_KEY = "test";
  let mail;
  const { sendNoAccountEmail } = loadModule("utils/email.server.ts", {}, {
    resend: { Resend: class { emails = { send: async (sent) => { mail = sent; return { data: { id: "1" }, error: null }; } }; } },
  });
  await sendNoAccountEmail({ to: "contact@example.test", orgName: "Tom & Co" });
  assert.match(mail.html, /no account with this email address.*Tom &amp; Co.*reply to this email/s);
  assert.doesNotMatch(mail.html, /reset-password|\/auth\//);
  assert.ok(mail.replyTo);
});
