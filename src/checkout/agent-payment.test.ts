// PRE7 D1 HIGH 1, HIGH 3, MEDIUM 2 and MEDIUM 6: one durable payment attempt per checkout, a stable provider key, an order after every charge,
// and stock that is never released while a payment can still succeed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { agentCheckouts, agentPaymentAttempts, checkouts, delegatedPaymentTokens, orders } from "../db/schema.ts";
import { ATTEMPT_ABANDON_MS, ATTEMPT_QUIET_MS, reconcileAgentPayments } from "./agent-payments.ts";
import { agentHarness } from "./agent-harness.ts";
import type { Json } from "./agent-harness.ts";
import { checkInvariants } from "./invariants.ts";
import { sweepExpiredCheckouts } from "./sweep.ts";
import { checkRedaction, redactCustomer } from "../customer/privacy.ts";
import { withTx } from "../db/client.ts";
import { releaseCheckout } from "./release.ts";
import { levelOf } from "./test-support.ts";

describe("agent payments survive a lost answer", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => { h = await agentHarness("agpay"); });
  after(async () => { await h.close(); });
  beforeEach(() => { h.stripe.confirmFault = null; h.stripe.failCancelPaymentIntent = false; });

  const ordersOf = async () => h.t.db.select().from(orders).where(eq(orders.orgId, h.shop.orgId));
  const reserved = async () => (await levelOf(h.t.db, h.shop.orgId, h.shop.A.id)).reserved;
  const later = (ms: number) => new Date(Date.now() + ms);

  test("UCP: a charge whose answer is lost is finished by the retry with the same provider key, and charged once", async () => {
    const created = (await h.ucpCreate()).out;
    const heldBefore = await reserved();
    const orderCount = (await ordersOf()).length;
    h.stripe.confirmFault = "timeout_after";
    const first = (await h.ucpComplete(created.id, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01")).out;
    assert.notEqual(first.status, "completed");
    assert.ok(first.messages.some((m: Json) => m.code === "payment_pending"), JSON.stringify(first.messages));
    assert.equal(await reserved(), heldBefore + 1, "stock stays held while the payment may have been taken");

    const second = (await h.ucpComplete(created.id, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb02")).out; // a fresh request key, as an agent may send
    assert.equal(second.status, "completed", JSON.stringify(second));
    const attempts = h.stripe.confirmAttempts.slice(-2);
    assert.equal(attempts[0].key, attempts[1].key, "the provider key is the same on both tries");
    assert.deepEqual(attempts[0].params, attempts[1].params, "and so are its parameters");
    assert.equal(h.stripe.paymentIntentCalls.filter((c) => c.key === attempts[0].key).length, 1, "one charge");
    assert.equal((await ordersOf()).length, orderCount + 1);
    assert.deepEqual(await checkInvariants(h.t.pool), []);
  });

  test("ACP: re-preparation does not change the payment parameters, so the replay is the same charge", async () => {
    const created = await h.acpCreate();
    h.stripe.confirmFault = "timeout_after";
    const first = await h.acpComplete(created.json.id, "spt_test_acp_lost");
    assert.equal(first.status, 503, JSON.stringify(first.json));
    assert.equal(first.json.code, "payment_pending");
    const orderCount = (await ordersOf()).length;
    const second = await h.acpComplete(created.json.id, "spt_test_acp_lost");
    assert.equal(second.json.status, "completed", JSON.stringify(second.json));
    const [a, b] = h.stripe.confirmAttempts.slice(-2);
    assert.equal(a.key, b.key);
    assert.deepEqual(a.params, b.params);
    assert.equal((await ordersOf()).length, orderCount + 1);
  });

  test("a payment with no answer keeps its stock through the sweeper; the reconciler then makes the order, once", async () => {
    const created = (await h.ucpCreate()).out;
    h.stripe.confirmFault = "timeout_after";
    await h.ucpComplete(created.id, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb03");
    const held = await reserved();
    const orderCount = (await ordersOf()).length;

    const swept = await sweepExpiredCheckouts(h.t.db, { stripe: h.stripe, now: later(24 * 3600_000) });
    assert.equal(swept.released, 0, "the sweeper does not release a checkout whose payment can still succeed");
    assert.equal(await reserved(), held);

    const r1 = await reconcileAgentPayments(h.t.db, { stripe: h.stripe }, { now: later(ATTEMPT_QUIET_MS + 1000) });
    assert.equal(r1.settled, 1);
    assert.equal((await ordersOf()).length, orderCount + 1);
    assert.equal(await reserved(), held - 1, "the hold became a committed sale");
    const r2 = await reconcileAgentPayments(h.t.db, { stripe: h.stripe }, { now: later(ATTEMPT_QUIET_MS + 2000) });
    assert.equal(r2.settled, 0);
    assert.equal((await ordersOf()).length, orderCount + 1);
    assert.deepEqual(await checkInvariants(h.t.pool), []);
    const got = (await h.ucp("get_checkout", { id: created.id })).out;
    assert.equal(got.status, "completed");
  });

  test("a payment the provider never heard of is abandoned after the window, and only then is the stock released", async () => {
    const created = (await h.ucpCreate()).out;
    const held = await reserved();
    h.stripe.confirmFault = "timeout_before";
    await h.ucpComplete(created.id, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb04");
    assert.equal(await reserved(), held + 1);
    const early = await reconcileAgentPayments(h.t.db, { stripe: h.stripe }, { now: later(ATTEMPT_QUIET_MS + 1000) });
    assert.equal(early.released, 0, "inside the search window nothing is released");
    const late = await reconcileAgentPayments(h.t.db, { stripe: h.stripe }, { now: later(ATTEMPT_ABANDON_MS + 1000) });
    assert.equal(late.released, 1);
    assert.equal(await reserved(), held);
    const [attempt] = await h.t.db.select().from(agentPaymentAttempts).orderBy(agentPaymentAttempts.createdAt).limit(1000).then((r) => r.slice(-1));
    assert.equal(attempt.status, "abandoned");
  });

  test("MEDIUM 6: a payment that needs a buyer step is cancelled at the provider before its stock is released", async () => {
    const created = (await h.ucpCreate()).out;
    const held = await reserved();
    h.stripe.failCancelPaymentIntent = true;
    const stuck = (await h.ucpComplete(created.id, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb05", "spt_3ds_challenge")).out;
    assert.notEqual(stuck.status, "completed");
    assert.equal(await reserved(), held + 1, "the provider could not confirm the cancellation, so the stock stays");
    h.stripe.failCancelPaymentIntent = false;
    const attempt = h.stripe.paymentIntentCalls.at(-1)!;
    const r = await reconcileAgentPayments(h.t.db, { stripe: h.stripe }, { now: later(ATTEMPT_QUIET_MS + 1000) });
    assert.equal(r.released, 1);
    assert.ok(h.stripe.canceledIntents.includes(attempt.result.id));
    assert.equal(await reserved(), held);
  });

  test("MEDIUM 6: ACP no longer advertises a 3-D Secure challenge it cannot finish", async () => {
    const created = await h.acpCreate();
    const handler = created.json.capabilities.payment.handlers[0];
    assert.equal(handler.config.supports_3ds, false);
    await h.acp("POST", `/api/acp/checkout_sessions/${created.json.id}/cancel`, {});
  });

  test("HIGH 3: cancelling while a payment is unresolved does not release the stock, and the order wins when it lands", async () => {
    const created = (await h.ucpCreate()).out;
    const held = await reserved();
    const before = (await ordersOf()).length;
    h.stripe.confirmFault = "timeout_after";
    await h.ucpComplete(created.id, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb06");
    const cancel = (await h.ucp("cancel_checkout", { id: created.id }, { idempotencyKey: "cccccccc-cccc-4ccc-8ccc-cccccccccc01" })).out;
    assert.notEqual(cancel.status, "canceled", JSON.stringify(cancel));
    assert.ok(JSON.stringify(cancel).includes("payment_in_progress"));
    assert.equal(await reserved(), held + 1);
    const [row] = await h.t.db.select().from(agentCheckouts).where(eq(agentCheckouts.orgId, h.shop.orgId)).orderBy(agentCheckouts.createdAt).then((r) => r.slice(-1));
    assert.equal(row.status, "active");

    await reconcileAgentPayments(h.t.db, { stripe: h.stripe }, { now: later(ATTEMPT_QUIET_MS + 1000) });
    assert.equal((await ordersOf()).length, before + 1);
    const got = (await h.ucp("get_checkout", { id: created.id })).out;
    assert.equal(got.status, "completed");
  });

  test("HIGH 3: cancel on an ACP session is refused with a conflict while its payment is unresolved", async () => {
    const created = await h.acpCreate();
    h.stripe.confirmFault = "timeout_after";
    await h.acpComplete(created.json.id, "spt_test_acp_cancel_race");
    const cancel = await h.acp("POST", `/api/acp/checkout_sessions/${created.json.id}/cancel`, {});
    assert.equal(cancel.status, 409, JSON.stringify(cancel.json));
    assert.equal(cancel.json.code, "payment_in_progress");
    await reconcileAgentPayments(h.t.db, { stripe: h.stripe }, { now: later(ATTEMPT_QUIET_MS + 1000) });
    const got = await h.acp("GET", `/api/acp/checkout_sessions/${created.json.id}`);
    assert.equal(got.json.status, "completed");
  });

  test("MEDIUM 2: a transient failure does not spend a delegated token", async () => {
    const created = await h.acpCreate();
    const minted = await h.acp("POST", "/api/acp/agentic_commerce/delegate_payment", {
      payment_method: { type: "card", card_number_type: "fpan", number: "4242424242424242", display_card_funding_type: "credit", metadata: {} },
      allowance: { reason: "one_time", max_amount: 5000, currency: "cad", checkout_session_id: created.json.id, merchant_id: h.shop.orgId, expires_at: new Date(Date.now() + 3_600_000).toISOString() },
      risk_signals: [], metadata: {},
    });
    assert.equal(minted.status, 201, JSON.stringify(minted.json));
    h.stripe.confirmFault = "timeout_before";
    const first = await h.acpComplete(created.json.id, minted.json.id);
    assert.equal(first.status, 503);
    const [tok] = await h.t.db.select().from(delegatedPaymentTokens).where(eq(delegatedPaymentTokens.id, createHash("sha256").update(minted.json.id).digest("hex")));
    assert.equal(tok.usedAt, null, "the token is reserved for the attempt, not spent");
    const second = await h.acpComplete(created.json.id, minted.json.id);
    assert.equal(second.json.status, "completed", JSON.stringify(second.json));
    const [spent] = await h.t.db.select().from(delegatedPaymentTokens).where(eq(delegatedPaymentTokens.id, createHash("sha256").update(minted.json.id).digest("hex")));
    assert.ok(spent.usedAt, "spent once the provider answered");
    // The reserved attempt is the only one that may use it.
    const other = await h.acpCreate();
    const reuse = await h.acpComplete(other.json.id, minted.json.id);
    assert.notEqual(reuse.json.status, "completed");
  });
});

// VFD1 HIGH 1: a retry of a payment whose outcome is unknown must never end the attempt on a decision made here. Only the provider's own answer
// (taken, processing, declined) may end it; a refusal that never reached the provider says nothing about the earlier try.
describe("a retried payment is never ended by a decision made here", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => { h = await agentHarness("agresume", { deps: { acpTestVault: true } }); });
  after(async () => { await h.close(); });
  beforeEach(() => { h.stripe.confirmFault = null; });

  const vaultKey = (token: string) => createHash("sha256").update(token).digest("hex");
  const ordersOf = async () => h.t.db.select().from(orders).where(eq(orders.orgId, h.shop.orgId));
  const reserved = async () => (await levelOf(h.t.db, h.shop.orgId, h.shop.A.id)).reserved;
  const taken = () => h.stripe.paymentIntentCalls.filter((c) => c.result.status === "succeeded").length;
  const attemptStatuses = async () => (await h.t.db.select({ status: agentPaymentAttempts.status }).from(agentPaymentAttempts).where(eq(agentPaymentAttempts.orgId, h.shop.orgId))).map((r) => r.status);
  const mint = async (sessionId: string) => {
    const minted = await h.acp("POST", "/api/acp/agentic_commerce/delegate_payment", {
      payment_method: { type: "card", card_number_type: "fpan", number: "4242424242424242", display_card_funding_type: "credit", metadata: {} },
      allowance: { reason: "one_time", max_amount: 50000, currency: "cad", checkout_session_id: sessionId, merchant_id: h.shop.orgId, expires_at: new Date(Date.now() + 3_600_000).toISOString() },
      risk_signals: [], metadata: {},
    });
    assert.equal(minted.status, 201, JSON.stringify(minted.json));
    return minted.json.id as string;
  };

  test("a vault token that expired after the answer was lost is replayed with the fixed key, not declined", async () => {
    const created = await h.acpCreate();
    const vt = await mint(created.json.id);
    const heldBefore = await reserved();
    const orderCount = (await ordersOf()).length;
    h.stripe.confirmFault = "timeout_after"; // the provider takes the money and the answer is lost
    const first = await h.acpComplete(created.json.id, vt);
    assert.equal(first.status, 503, JSON.stringify(first.json));
    const chargesBefore = taken();
    await h.t.pool.query("update base.cm__delegated_payment_tokens set expires_at = now() - interval '1 second' where id = $1", [vaultKey(vt)]);

    const second = await h.acpComplete(created.json.id, vt);
    assert.equal(second.json.status, "completed", JSON.stringify(second.json));
    assert.equal(taken(), chargesBefore, "no second charge");
    assert.equal((await ordersOf()).length, orderCount + 1, "the money taken has its order");
    assert.ok(!(await attemptStatuses()).includes("declined"), "the attempt was not ended as declined");
    assert.equal(await reserved(), heldBefore, "stock is committed, not leaked");
    assert.deepEqual(await checkInvariants(h.t.pool), []);
  });

  test("a vault token already spent when the retry arrives (a crash between spending it and recording the charge) still finishes the order", async () => {
    const created = await h.acpCreate();
    const vt = await mint(created.json.id);
    const orderCount = (await ordersOf()).length;
    h.stripe.confirmFault = "timeout_after";
    assert.equal((await h.acpComplete(created.json.id, vt)).status, 503);
    const chargesBefore = taken();
    await h.t.pool.query("update base.cm__delegated_payment_tokens set used_at = now() where id = $1", [vaultKey(vt)]);

    const second = await h.acpComplete(created.json.id, vt);
    assert.equal(second.json.status, "completed", JSON.stringify(second.json));
    assert.equal(taken(), chargesBefore);
    assert.equal((await ordersOf()).length, orderCount + 1);
    assert.deepEqual(await checkInvariants(h.t.pool), []);
  });

  test("a retry with a token this server cannot read asks the provider: a payment it took gets its order, with no second charge", async () => {
    const created = await h.acpCreate();
    const orderCount = (await ordersOf()).length;
    h.stripe.confirmFault = "timeout_after";
    assert.equal((await h.acpComplete(created.json.id, "spt_test_lost_answer")).status, 503);
    const chargesBefore = taken();

    const second = await h.acpComplete(created.json.id, "xx_unsupported_1");
    assert.equal(second.json.status, "completed", JSON.stringify(second.json));
    assert.equal(taken(), chargesBefore);
    assert.equal((await ordersOf()).length, orderCount + 1);
    assert.ok(!(await attemptStatuses()).includes("declined"));
    assert.deepEqual(await checkInvariants(h.t.pool), []);
  });

  test("a retry with a token this server cannot read, while the provider cannot be asked, keeps the attempt and the stock open; the reconciler then makes the order", async () => {
    const created = await h.acpCreate();
    const heldBefore = await reserved();
    const orderCount = (await ordersOf()).length;
    h.stripe.confirmFault = "timeout_after";
    assert.equal((await h.acpComplete(created.json.id, "spt_test_lost_answer_2")).status, 503);
    const chargesBefore = taken();

    h.stripe.failFindPaymentIntent = true;
    const second = await h.acpComplete(created.json.id, "xx_unsupported_2");
    h.stripe.failFindPaymentIntent = false;
    assert.equal(second.status, 503, JSON.stringify(second.json));
    assert.equal(second.json.code, "payment_pending");
    assert.ok(!(await attemptStatuses()).includes("declined"));
    assert.equal(await reserved(), heldBefore + 1, "stock is still held");
    assert.equal(taken(), chargesBefore);

    const swept = await reconcileAgentPayments(h.t.db, { stripe: h.stripe }, { now: new Date(Date.now() + ATTEMPT_QUIET_MS + 60_000) });
    assert.equal(swept.settled, 1, JSON.stringify(swept));
    assert.equal((await ordersOf()).length, orderCount + 1, "one charge, one order");
    assert.deepEqual(await checkInvariants(h.t.pool), []);
  });

  test("a duplicate completion that arrives while the first is waiting on the provider ends nothing: one charge, one order", async () => {
    const created = await h.acpCreate();
    const vt = await mint(created.json.id);
    const orderCount = (await ordersOf()).length;
    const chargesBefore = taken();
    let second: Awaited<ReturnType<typeof h.acpComplete>> | undefined;
    h.stripe.duringConfirm = async () => { second = await h.acpComplete(created.json.id, vt); };
    const first = await h.acpComplete(created.json.id, vt);
    assert.ok(second, "the duplicate ran while the first was in flight");
    const done = [first, second].filter((r) => r.json.status === "completed");
    assert.ok(done.length >= 1, JSON.stringify([first.json, second.json]));
    for (const r of [first, second]) assert.notEqual(r.json.code, "payment_declined", JSON.stringify(r.json));
    assert.equal(taken(), chargesBefore + 1, "one charge");
    assert.equal((await ordersOf()).length, orderCount + 1, "one order");
    assert.ok(!(await attemptStatuses()).includes("declined"));
    // And a third, after the order exists, is answered from it.
    const third = await h.acpComplete(created.json.id, vt);
    assert.notEqual(third.json.code, "payment_declined", JSON.stringify(third.json));
    assert.equal((await ordersOf()).length, orderCount + 1);
    assert.deepEqual(await checkInvariants(h.t.pool), []);
  });

  test("a provider decline on the first try still ends the attempt and gives the stock back", async () => {
    const created = await h.acpCreate();
    const heldBefore = await reserved();
    const vt = await mint(created.json.id);
    await h.t.pool.query("update base.cm__delegated_payment_tokens set outcome = 'decline' where id = $1", [vaultKey(vt)]);
    const declined = await h.acpComplete(created.json.id, vt);
    assert.equal(declined.status, 400, JSON.stringify(declined.json));
    assert.equal(declined.json.code, "payment_declined");
    assert.ok((await attemptStatuses()).includes("declined"));
    assert.equal(await reserved(), heldBefore, "the stock is back");
  });
});

// VFD1 MED 1: the attempt ends only from the states it can still leave. A decline (or a release) that lost the race to a payment the provider took
// must not overwrite it, or the money has no order and the stock goes back.
describe("an attempt that succeeded is never overwritten by a decline", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => { h = await agentHarness("agrace", { deps: { acpTestVault: true } }); });
  after(async () => { await h.close(); });
  beforeEach(() => { h.stripe.confirmFault = null; h.stripe.duringConfirm = null; });

  const ordersOf = async () => h.t.db.select().from(orders).where(eq(orders.orgId, h.shop.orgId));
  const reserved = async () => (await levelOf(h.t.db, h.shop.orgId, h.shop.A.id)).reserved;
  const attempts = async () => h.t.db.select().from(agentPaymentAttempts).where(eq(agentPaymentAttempts.orgId, h.shop.orgId));

  test("a provider decline that arrives after another request recorded the payment as taken answers pending and changes nothing", async () => {
    const created = await h.acpCreate();
    const heldBefore = await reserved();
    const orderCount = (await ordersOf()).length;
    h.stripe.duringConfirm = async () => {
      // The other request: the provider took its payment, and it recorded that before this request's decline was acted on.
      await h.t.pool.query("update base.cm__agent_payment_attempts set status = 'succeeded', provider_payment_id = 'pi_other_request' where org_id = $1", [h.shop.orgId]);
    };
    const declined = await h.acpComplete(created.json.id, "spt_declined");
    assert.equal(declined.status, 503, JSON.stringify(declined.json));
    assert.equal(declined.json.code, "payment_pending");
    const [attempt] = await attempts();
    assert.equal(attempt.status, "succeeded", "the decline did not overwrite it");
    assert.equal(await reserved(), heldBefore + 1, "the stock stays held");

    // The order follows from what the attempt recorded.
    const swept = await reconcileAgentPayments(h.t.db, { stripe: h.stripe }, { now: new Date(Date.now() + ATTEMPT_QUIET_MS + 60_000) });
    assert.equal(swept.settled, 1, JSON.stringify(swept));
    assert.equal((await ordersOf()).length, orderCount + 1);
    assert.deepEqual(await checkInvariants(h.t.pool), []);
  });

  test("a release by the reconciler or a cancel does not end an attempt that succeeded", async () => {
    const created = await h.acpCreate();
    h.stripe.confirmFault = "timeout_after";
    assert.equal((await h.acpComplete(created.json.id, "spt_test_race")).status, 503);
    const [attempt] = (await attempts()).filter((a) => a.status === "unknown");
    await h.t.pool.query("update base.cm__agent_payment_attempts set status = 'succeeded', provider_payment_id = 'pi_other_request' where org_id = $1 and id = $2", [h.shop.orgId, attempt.id]);
    for (const to of ["declined", "canceled", "abandoned"] as const) {
      const released = await h.t.db.transaction((tx) => releaseCheckout(tx, h.shop.orgId, attempt.checkoutId, undefined, to));
      assert.equal(released, false, `${to}: not released`);
      assert.equal((await attempts()).find((a) => a.id === attempt.id)!.status, "succeeded", `${to}: still succeeded`);
    }
  });
});

// VFD1 MED 2: a redaction must clear the settlement context of the customer's payment attempts, which hold their name, email and address. Only a
// live attempt still holds it (a final one cleared its own), and a live attempt needs it: the order that follows a payment is made from it. So the
// redaction waits for a live attempt to settle (it is refused, 409, and may be asked again), for as long as the reconciler may still settle or
// end it; past that bound the context is cleared, and the order that follows is made without the buyer's details and flagged for a person.
describe("redaction and a payment that is still being confirmed", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => { h = await agentHarness("agredact", { deps: { acpTestVault: true } }); });
  after(async () => { await h.close(); });
  beforeEach(() => { h.stripe.confirmFault = null; });

  let seq = 0;
  const q = async (sql: string, args: unknown[] = []) => (await h.t.pool.query(sql, [h.shop.orgId, ...args])).rows;
  const redact = (customerId: string, force: boolean) => withTx(h.t.db, (tx) => redactCustomer(tx, h.shop.orgId, customerId, { by: "test", reason: null }, force, new Date()));

  async function liveAttempt() {
    const EMAIL = `erase.live${++seq}@example.com`;
    // The customer holds the address before the cart writes it: a cart is theirs by who held the address when it was typed (db/0622).
    await q(`insert into base.cm__customers (org_id, id, legacy_id, email, first_name, created_at, updated_at)
      values ($1, gen_random_uuid(), (select coalesce(max(legacy_id), 0) + 1 from base.cm__customers where org_id = $1), $2, 'Erase', now(), now())`, [EMAIL]);
    const created = await h.acpCreate({ buyer: { email: EMAIL, first_name: "Erase", last_name: "Live" } });
    h.stripe.confirmFault = "timeout_after";
    assert.equal((await h.acpComplete(created.json.id, "spt_test_redact_live")).status, 503);
    const [customer] = await q("select id from base.cm__customers where org_id = $1 and email = $2", [EMAIL]);
    const [attempt] = await q("select id, settlement_context::text s, status from base.cm__agent_payment_attempts where org_id = $1 and status = 'unknown' order by created_at desc limit 1");
    assert.ok(String(attempt.s).includes(EMAIL), "the live attempt holds the buyer's email");
    return { customerId: customer.id as string, attemptId: attempt.id as string, EMAIL };
  }
  const contextOf = async (attemptId: string) => (await q("select settlement_context::text s from base.cm__agent_payment_attempts where org_id = $1 and id = $2", [attemptId]))[0].s as string | null;

  test("a redaction is refused while the payment may still settle, and the context stays for the reconciler", async () => {
    const { customerId, attemptId, EMAIL } = await liveAttempt();
    await assert.rejects(redact(customerId, false), (e: any) => e.status === 409 && /payment/i.test(e.message));
    assert.ok(String(await contextOf(attemptId)).includes(EMAIL), "nothing was cleared");
    assert.equal((await q("select redacted_at from base.cm__customers where org_id = $1 and id = $2", [customerId]))[0].redacted_at, null);
  });

  test("past the bound the redaction clears the context of the live attempt, and the reconciler still makes the order, flagged and without the buyer's details", async () => {
    const { customerId, attemptId, EMAIL } = await liveAttempt();
    await q("update base.cm__agent_payment_attempts set created_at = now() - interval '20 minutes', updated_at = now() - interval '20 minutes' where org_id = $1 and id = $2", [attemptId]);
    const [{ checkout_id: checkoutId }] = await q("select checkout_id from base.cm__agent_payment_attempts where org_id = $1 and id = $2", [attemptId]);
    await redact(customerId, false);
    assert.equal(await contextOf(attemptId), null, "the context of the live attempt is cleared");

    const swept = await reconcileAgentPayments(h.t.db, { stripe: h.stripe }, { now: new Date(Date.now() + ATTEMPT_QUIET_MS + 60_000) });
    assert.ok(swept.settled >= 1, JSON.stringify(swept));
    assert.equal((await q("select status from base.cm__agent_payment_attempts where org_id = $1 and id = $2", [attemptId]))[0].status, "settled");
    const made = await q("select * from base.cm__orders where org_id = $1 and checkout_id = $2", [checkoutId]);
    assert.equal(made.length, 1, "money taken has its order");
    assert.equal(made[0].email, null);
    assert.equal(made[0].customer_id, null);
    assert.ok(made[0].attention_reason, "a person is told");
    assert.equal(JSON.stringify(made).includes(EMAIL), false);
  });

  test("a payment recorded as taken always waits for its order, and force lets the operator decide", async () => {
    const { customerId, attemptId } = await liveAttempt();
    await q("update base.cm__agent_payment_attempts set status = 'succeeded', provider_payment_id = 'pi_taken', created_at = now() - interval '2 hours' where org_id = $1 and id = $2", [attemptId]);
    await assert.rejects(redact(customerId, false), (e: any) => e.status === 409);
    await redact(customerId, true);
    assert.equal(await contextOf(attemptId), null);
  });

  test("the export lists everything a redaction would clear: payment attempts with their kept context, the canceled snapshot, the cached replies, the vault tokens", async () => {
    const { requestData } = await import("../customer/privacy.ts");
    const { customerId, attemptId, EMAIL } = await liveAttempt();
    await q("update base.cm__agent_checkouts set canceled_snapshot = '{\"marker\":\"snapshot-marker-zzz\"}'::jsonb where org_id = $1 and cart_id in (select cart_id from base.cm__checkouts where org_id = $1 and id = (select checkout_id from base.cm__agent_payment_attempts where org_id = $1 and id = $2))", [attemptId]);
    const exported = await withTx(h.t.db, (tx) => requestData(tx, h.shop.orgId, customerId, { by: "test", reason: null }, new Date())) as any;
    const text = JSON.stringify(exported);
    assert.ok(Array.isArray(exported.agentPaymentAttempts) && exported.agentPaymentAttempts.length >= 1, "the attempts are listed");
    assert.ok(JSON.stringify(exported.agentPaymentAttempts).includes(EMAIL), "with the context they keep");
    assert.ok(text.includes("snapshot-marker-zzz"), "the canceled snapshot is listed");
    assert.ok(Array.isArray(exported.agentCachedReplies), "the cached replies are listed");
    assert.ok(exported.agentCachedReplies.length >= 1);
    assert.ok(Array.isArray(exported.agentPaymentTokens), "the vault tokens are listed");
  });

  test("the redaction pre-check the route runs refuses the same way", async () => {
    const { customerId } = await liveAttempt();
    await assert.rejects(checkRedaction(h.t.db, h.shop.orgId, customerId, false), (e: any) => e.status === 409);
    await checkRedaction(h.t.db, h.shop.orgId, customerId, true);
  });
});
