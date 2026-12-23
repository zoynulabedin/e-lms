import assert from "node:assert/strict";
import test from "node:test";
import { loadModule } from "./load-route.mjs";

test("an email refused by the rate limit is sent again; any other refusal is reported at once", async () => {
  process.env.RESEND_API_KEY = "test";
  const busy = { error: { name: "rate_limit_exceeded", message: "Too many requests" }, headers: { "retry-after": "0.001" } };
  const sent = { data: { id: "1" }, error: null };
  let answers, calls;
  const { sendSeatInvitationEmail } = loadModule("utils/email.server.ts", {}, {
    resend: { Resend: class { emails = { send: async () => { calls++; return answers.shift() ?? busy; } }; } },
  });
  const invite = (...next) => { answers = next; calls = 0; return sendSeatInvitationEmail({ to: "a@example.test", orgName: "School", courseTitle: "Course", licenseKey: "LIC" }); };
  assert.equal((await invite(busy, busy, sent)).ok, true);
  assert.equal(calls, 3);
  assert.deepEqual(await invite({ error: { name: "validation_error", message: "bad address" } }), { ok: false, error: "bad address" });
  assert.equal(calls, 1);
  assert.deepEqual(await invite(), { ok: false, error: "Too many requests" });
  assert.equal(calls, 6);
});

test("the buyer is told where the licenses are when the account manages another record, of another name or the same", async () => {
  process.env.RESEND_API_KEY = "test";
  let html;
  const { sendOrgSeatsEmail } = loadModule("utils/email.server.ts", {}, {
    resend: { Resend: class { emails = { send: async (mail) => { html = mail.html; return { data: { id: "1" }, error: null }; } }; } },
  });
  const send = async (managesOther) => {
    await sendOrgSeatsEmail({
      to: "a@example.test", orgName: "Demo Academy", seats: [{ courseTitle: "Course", count: 1 }],
      keys: [{ key: "LIC-1", courseTitle: "Course" }], setPasswordToken: null, managesOther,
    });
    return html;
  };
  assert.match(await send(null), /href="[^"]*\/org"/);
  assert.match(await send("Old School"), /already manages <strong>Old School<\/strong>.*If both are the same organization/s);
  assert.match(await send("demo academy "), /an organization with this name.*separate record/s);
  assert.doesNotMatch(html, /If both are the same|href="[^"]*\/org"/);
});
