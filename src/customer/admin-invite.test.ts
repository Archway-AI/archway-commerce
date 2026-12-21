// Account invitations and the account state: DISABLED until invited, INVITED after, ENABLED once the customer signs in. The email goes through the
// shop's own email path; with no sender configured the invitation is recorded and nothing is queued. Tests never reach a real mail provider.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { deliverEmails } from "../email/deliver.ts";
import { depthWorld } from "./depth-support.ts";
import type { DepthWorld } from "./depth-support.ts";
import { inviteInput } from "./invite.ts";

describe("invite input (pure)", () => {
  test("only subject and customMessage are taken", () => {
    assert.deepEqual(inviteInput({}), { subject: null, customMessage: null });
    assert.deepEqual(inviteInput({ email: { subject: " Hi ", customMessage: "Welcome" } }), { subject: "Hi", customMessage: "Welcome" });
    for (const k of ["to", "from", "bcc", "body"]) assert.throws(() => inviteInput({ email: { [k]: "x@y.test" } }), /not supported/, k);
    assert.throws(() => inviteInput({ email: { subject: "two\nlines" } }), /one line/);
  });
});

describe("no email sender configured", () => {
  let d: DepthWorld;
  before(async () => { d = await depthWorld("cus5a"); });
  after(async () => { await d.drop(); });

  test("the invitation is recorded, the customer is INVITED, and the answer says nothing was queued", async () => {
    const c = await d.customer();
    assert.equal((await d.api("GET", `/customers/${c.id}`)).body.state, "DISABLED");
    const r = await d.api("POST", `/customers/${c.id}/send-invite`, { email: { subject: "Join us" } });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual([r.body.invite.emailStatus, r.body.invite.emailQueued, r.body.customer.state], ["not_configured", false, "INVITED"]);
    assert.equal((await d.api("GET", `/customers/${c.id}`)).body.state, "INVITED");
    assert.equal((await d.rows("select count(*)::int n from base.cm__outbox where topic = 'customer_invites/create'"))[0].n, 0);
    assert.equal((await d.rows("select count(*)::int n from base.cm__customer_invites where customer_id = $1", [c.id]))[0].n, 1);
    const updates = (await d.outboxTopics(d.orgA, "customers/update")).filter((e) => e.payload.id === c.legacyId);
    assert.equal(updates.at(-1)!.payload.state, "invited");
  });

  test("another shop's customer is a 404", async () => {
    const theirs = await d.customer({}, d.apiB);
    assert.equal((await d.api("POST", `/customers/${theirs.id}/send-invite`, {})).status, 404);
    assert.equal((await d.apiB("GET", `/customers/${theirs.id}`)).body.state, "DISABLED");
  });
});

describe("with a sender", () => {
  let d: DepthWorld;
  before(async () => { d = await depthWorld("cus5b", { withEmail: true }); });
  after(async () => { await d.drop(); });

  test("the invitation is queued, composed from the customer's own address and sent once", async () => {
    const c = await d.customer({ email: "ada@example.com" });
    const r = await d.api("POST", `/customers/${c.id}/send-invite`, { email: { subject: "Your account", customMessage: "We saved your orders." } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.invite.emailQueued, true);
    await (await import("../email/deliver.ts")).settleBackgroundEmails();
    await deliverEmails(d.w.t.db, d.emailDeps!);
    const mails = d.mailbox.sent.filter((m) => m.to === "ada@example.com");
    assert.equal(mails.length, 1);
    assert.equal(mails[0].subject, "Your account");
    assert.match(mails[0].text, /We saved your orders\./);
    assert.match(mails[0].text, /https:\/\/shop\.test\/account/);
    await deliverEmails(d.w.t.db, d.emailDeps!);
    assert.equal(d.mailbox.sent.filter((m) => m.to === "ada@example.com").length, 1, "a second delivery run sends nothing more");
  });

  test("an enabled account cannot be invited again; a redacted customer's queued invitation is cancelled", async () => {
    const enabled = await d.customer();
    await d.rows("update base.cm__customers set email_verified_at = now() where id = $1", [enabled.id]);
    assert.equal((await d.api("GET", `/customers/${enabled.id}`)).body.state, "ENABLED");
    const refused = await d.api("POST", `/customers/${enabled.id}/send-invite`, {});
    assert.equal(refused.status, 409);
    assert.equal(refused.body.userErrors[0].code, "INVALID");

    const c = await d.customer({ email: "gone@example.com" });
    assert.equal((await d.api("POST", `/customers/${c.id}/send-invite`, {})).status, 200);
    assert.equal((await d.api("POST", `/customers/${c.id}/privacy/redact`, { by: "test" })).status, 200);
    const before = d.mailbox.sent.length;
    await deliverEmails(d.w.t.db, d.emailDeps!);
    assert.equal(d.mailbox.sent.length, before, "nothing was mailed to a redacted customer");
    assert.equal((await d.rows("select count(*)::int n from base.cm__customer_invites where customer_id = $1", [c.id]))[0].n, 0);
  });
});
