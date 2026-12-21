// REFUNDUI1: a replacement gift card code must never be marked shown without reaching the caller that ended the request.
// Reproduces a CAD 11.00 replacement card whose CAD 3.00 Stripe leg is rejected on retry, across
// POST /approvals/:id/execute, POST /approvals/:id/approve, POST /returns/:returnId/refund, and control refunds.
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { checkInvariants } from "../checkout/invariants.ts";
import { FakeStripe, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { govRequests, orderLines, shops } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { codeHash, disableGiftCard, issueGiftCard, lockCard } from "../giftcards/store.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";

type Json = any;
const CODE_RE = /^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/;
const STOREFRONT_TOKEN = "refundui1-storefront-token";

describe("replacement gift card code delivery on governed refund refusal and retry (REFUNDUI1)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let stripe: FakeStripe;
  let shop: Awaited<ReturnType<typeof seedShop>>;
  let app: Json;
  let owner = "";
  let staff = "";
  let restoreLog: () => void;
  let seq = 0;

  const send = async (
    key: string,
    method: string,
    path: string,
    body?: unknown,
    opts: { idempotencyKey?: string; extraHeaders?: Record<string, string> } = {},
  ) => {
    const res = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "idempotency-key": opts.idempotencyKey ?? randomUUIDv7(),
        ...(opts.extraHeaders ?? {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let parsed: Json = null;
    try { parsed = JSON.parse(text); } catch { /* non-json */ }
    return { status: res.status, text, json: parsed, requestId: res.headers.get("x-governance-request") };
  };

  const storefront = async (query: string, variables: Record<string, unknown> = {}) => {
    const res = await app.request("/api/2026-10/graphql.json", {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-storefront-access-token": STOREFRONT_TOKEN },
      body: JSON.stringify({ query, variables }),
    });
    const body = (await res.json()) as Json;
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };

  /** Places a CAD 15.00 order paid CAD 12.00 by gift card and CAD 3.00 by Stripe. Optionally disables the gift card. */
  async function giftCardOrder(disable: boolean) {
    seq += 1;
    const code = `RF1-CARD-${String(seq).padStart(8, "0")}`;
    const issued = (await withTx(t.db, (tx) => issueGiftCard(tx, shop.orgId, {
      initialMinor: 1200, currency: "CAD", codeSha256: codeHash(code.replace(/-/g, "")), lastCharacters: code.slice(-4), expiresAt: null, note: null,
    }, "test", randomUUIDv7()))).card;
    const { cartCreate } = await storefront(
      `mutation($input: CartInput!) { cartCreate(input: $input) { cart { id } userErrors { message } } }`,
      { input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], giftCardCodes: [code] } },
    );
    assert.deepEqual(cartCreate.userErrors, []);
    const [, tokenPart, keyPart] = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cartCreate.cart.id)!;
    await app.request(`/checkout/${tokenPart}?key=${keyPart}`);
    const session = stripe.last();
    const done = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: session.key, orgId: shop.orgId, sessionId: session.id, amountTotal: 300, paymentIntent: `pi_rf1_${seq}`, paymentStatus: "paid",
    }));
    assert.equal((await deliver(app, shop.orgId, done)).status, 200);
    const [order] = (await t.pool.query("select * from base.cm__orders where org_id = $1 and stripe_payment_intent_id = $2", [shop.orgId, `pi_rf1_${seq}`])).rows;
    if (disable) {
      await withTx(t.db, async (tx) => disableGiftCard(tx, shop.orgId, issued.id, (await lockCard(tx, shop.orgId, issued.id)).version));
    }
    return { order, issued };
  }

  /** Places a CAD 15.00 order paid wholly by Stripe. */
  async function cardOnlyOrder() {
    seq += 1;
    const { cartCreate } = await storefront(
      `mutation($input: CartInput!) { cartCreate(input: $input) { cart { id } userErrors { message } } }`,
      { input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }] } },
    );
    assert.deepEqual(cartCreate.userErrors, []);
    const [, tokenPart, keyPart] = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cartCreate.cart.id)!;
    await app.request(`/checkout/${tokenPart}?key=${keyPart}`);
    const session = stripe.last();
    const done = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: session.key, orgId: shop.orgId, sessionId: session.id, amountTotal: 1500, paymentIntent: `pi_rf1_card_${seq}`, paymentStatus: "paid",
    }));
    assert.equal((await deliver(app, shop.orgId, done)).status, 200);
    const [order] = (await t.pool.query("select * from base.cm__orders where org_id = $1 and stripe_payment_intent_id = $2", [shop.orgId, `pi_rf1_card_${seq}`])).rows;
    return { order };
  }

  async function replacementState(requestId: string, shownCode?: string) {
    const [plan] = (await t.pool.query("select replacement_gift_card_id, code_shown, result from base.cm__refund_plans where org_id = $1 and request_id = $2", [shop.orgId, requestId])).rows;
    const [card] = plan?.replacement_gift_card_id
      ? (await t.pool.query("select code_sha256, last_characters, balance_minor from base.cm__gift_cards where org_id = $1 and id = $2", [shop.orgId, plan.replacement_gift_card_id])).rows
      : [];
    const opens = Boolean(shownCode && card && card.code_sha256 === codeHash(shownCode.replace(/-/g, "")) && card.last_characters === shownCode.slice(-4));
    return { plan, card, opens };
  }

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("refundui1");
    shop = await seedShop(t.db, { stockA: 20 });
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(STOREFRONT_TOKEN).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    stripe = new FakeStripe();
    app = await createApp(t.db, fakeDeps(stripe), {
      admin: adminDepsFromEnv({}),
      outbox: outboxDepsFromEnv({}),
      email: emailDepsFromEnv({}),
      events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, inline: false },
    } as Json);
    owner = (await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive Owner" })).key;
    staff = (await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam Staff" })).key;
  });

  after(async () => {
    try {
      await t?.drop();
    } finally {
      restoreLog();
    }
  });

  test("POST /approvals/:id/execute returns the CAD 11.00 replacement card code once when Stripe rejects the retry (probe T7)", async () => {
    const { order } = await giftCardOrder(true);
    const key = randomUUIDv7();
    stripe.refundFault = "timeout_before";
    const first = await send(owner, "POST", `/orders/${order.id}/refunds`, { amountMinor: 1400, reason: "Return" }, { idempotencyKey: key });
    assert.equal(first.status, 502, first.text);
    const requestId = first.requestId!;
    assert.ok(requestId);
    assert.equal(first.json.giftCardCode, undefined);
    // #63's body for a 5xx refund: the message and the request, and no userErrors.
    assert.deepEqual(Object.keys(first.json).sort(), ["error", "requestId"], first.text);
    const beforeState = await replacementState(requestId);
    assert.equal(beforeState.plan.code_shown, false, "code_shown stays false while outcome is unknown");

    stripe.refundFault = "rejected";
    const finish = await send(staff, "POST", `/approvals/${requestId}/execute`, {});
    assert.equal(finish.status, 200, finish.text);
    assert.equal(finish.json.approval.status, "failed");
    assert.equal(finish.json.result?.status, 409, finish.text);
    const code = finish.json.result?.body?.giftCardCode as string | undefined;
    assert.ok(code && CODE_RE.test(code), `expected replacement gift card code in result.body, got: ${finish.text}`);

    const afterState = await replacementState(requestId, code);
    assert.equal(afterState.plan.code_shown, true);
    assert.equal(afterState.card.balance_minor, "1100");
    assert.equal(afterState.opens, true, "the shown code opens the CAD 11.00 replacement card");
    assert.equal(JSON.stringify(afterState.plan.result).includes(code), false, "stored refund plan never holds the code");

    const [reqRow] = await t.db.select().from(govRequests).where(and(eq(govRequests.orgId, shop.orgId), eq(govRequests.id, requestId)));
    assert.equal(JSON.stringify(reqRow.outcome).includes(code), false, "stored governance outcome never holds the code");

    // Shown once: neither execute nor replay reveals it again.
    const repeatExec = await send(staff, "POST", `/approvals/${requestId}/execute`, {});
    assert.equal(repeatExec.status, 409);
    assert.equal(repeatExec.text.includes(code), false);
    const replay = await send(owner, "POST", `/orders/${order.id}/refunds`, { amountMinor: 1400, reason: "Return" }, { idempotencyKey: key });
    assert.equal(replay.status, 409);
    assert.equal(replay.text.includes(code), false);
    assert.deepEqual(await checkInvariants(t.pool), []);
  });

  for (const retry of ["Finish", "same key"] as const) {
    test(`a funded replacement survives a finalization fault and returns its code on ${retry}`, async () => {
      const { order } = await giftCardOrder(true);
      const key = randomUUIDv7();
      const refund = () => send(owner, "POST", `/orders/${order.id}/refunds`, { amountMinor: 1400, reason: "Return" }, { idempotencyKey: key });
      await t.pool.query(`
        create function fail_code_delivery() returns trigger language plpgsql as $$
        begin raise exception 'simulated serialization failure' using errcode = '40001'; end $$;
        create trigger fail_code_delivery before update of code_shown on base.cm__refund_plans
        for each row when (new.code_shown and not old.code_shown) execute function fail_code_delivery();
      `);
      const first = await refund().finally(() => t.pool.query("drop trigger fail_code_delivery on base.cm__refund_plans; drop function fail_code_delivery()"));
      const [request] = await t.db.select().from(govRequests).where(and(eq(govRequests.orgId, shop.orgId), eq(govRequests.idempotencyKey, key)));
      const before = await replacementState(request.id);
      assert.equal(before.plan.code_shown, false);
      assert.equal(before.card.balance_minor, "1100");
      assert.equal(stripe.refundCalls.filter((call) => call.key === request.id).length, 1);
      assert.equal(request.status, "outcome_unknown");
      assert.equal(first.status, 502);
      assert.equal(first.json.giftCardCode, undefined);

      stripe.failCreateRefund = stripe.failListRefunds = true;
      let code: string;
      try {
        if (retry === "Finish") {
          const done = await send(staff, "POST", `/approvals/${request.id}/execute`, {});
          assert.equal(done.status, 200);
          assert.equal(done.json.approval.status, "executed");
          assert.equal(done.json.result.status, 201);
          code = done.json.result.body.giftCardCode;
        } else {
          const done = await refund();
          assert.equal(done.status, 201);
          code = done.json.giftCardCode;
        }
      } finally {
        stripe.failCreateRefund = stripe.failListRefunds = false;
      }
      const after = await replacementState(request.id, code);
      assert.equal(after.plan.replacement_gift_card_id, before.plan.replacement_gift_card_id);
      assert.equal(after.card.balance_minor, "1100");
      assert.equal(after.opens, true);
      assert.equal(after.plan.code_shown, true);
      assert.equal((await refund()).json.giftCardCode, undefined);
      assert.deepEqual(await checkInvariants(t.pool), []);
    });
  }

  test("Finish stays open when a retry cannot read the order or the funded plan", async () => {
    const { order } = await giftCardOrder(true);
    stripe.refundFault = "timeout_after";
    const first = await send(owner, "POST", `/orders/${order.id}/refunds`, { amountMinor: 1400, reason: "Return" });
    assert.equal(first.status, 502);
    const requestId = first.requestId!;
    const before = await replacementState(requestId);
    assert.equal(before.card.balance_minor, "1100");
    const finish = () => send(staff, "POST", `/approvals/${requestId}/execute`, {});
    const locker = await t.pool.connect();
    try {
      await locker.query("begin");
      await locker.query("select id from base.cm__orders where id = $1 for update", [order.id]);
      const blocked = await finish();
      assert.equal(blocked.status, 200);
      assert.equal(blocked.json.approval.status, "outcome_unknown");
      assert.equal(blocked.json.result, undefined);
    } finally {
      await locker.query("rollback");
      locker.release();
    }
    await t.pool.query("alter table base.cm__refund_plans rename to unavailable_during_retry");
    const unreadable = await finish().finally(() => t.pool.query("alter table base.unavailable_during_retry rename to cm__refund_plans"));
    assert.equal(unreadable.json.approval.status, "outcome_unknown");
    const done = await finish();
    assert.equal(done.json.approval.status, "executed");
    const after = await replacementState(requestId, done.json.result.body.giftCardCode);
    assert.equal(after.plan.replacement_gift_card_id, before.plan.replacement_gift_card_id);
    assert.equal(after.opens, true);
    assert.equal(stripe.refundCalls.filter((call) => call.key === requestId).length, 1);
    assert.deepEqual(await checkInvariants(t.pool), []);
  });

  test("POST /approvals/:id/approve returns the replacement card code once when Stripe rejects during approval execution", async () => {
    const { order } = await giftCardOrder(true);
    const asked = await send(staff, "POST", `/orders/${order.id}/refunds`, { amountMinor: 1400, reason: "Return" }, { extraHeaders: { "x-archway-approval": "required" } });
    assert.equal(asked.status, 202, asked.text);
    const requestId = asked.json.requestId as string;

    stripe.refundFault = "rejected";
    const approved = await send(owner, "POST", `/approvals/${requestId}/approve`, {});
    assert.equal(approved.status, 200, approved.text);
    assert.equal(approved.json.approval.status, "failed");
    assert.equal(approved.json.result?.status, 409, approved.text);
    const code = approved.json.result?.body?.giftCardCode as string | undefined;
    assert.ok(code && CODE_RE.test(code), `expected replacement gift card code in approve result.body, got: ${approved.text}`);

    const afterState = await replacementState(requestId, code);
    assert.equal(afterState.plan.code_shown, true);
    assert.equal(afterState.card.balance_minor, "1100");
    assert.equal(afterState.opens, true);
    assert.deepEqual(await checkInvariants(t.pool), []);
  });

  test("POST /returns/:returnId/refund returns 409 with the replacement card code when Stripe rejects its leg", async () => {
    const { order } = await giftCardOrder(true);
    const [line] = await t.db.select().from(orderLines).where(and(eq(orderLines.orgId, shop.orgId), eq(orderLines.orderId, order.id)));
    const req = await send(owner, "POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: line.id, quantity: 1, returnReason: "OTHER" }] });
    assert.equal(req.status, 201, req.text);
    const returnId = req.json.return.id as string;
    const returnLineItemId = req.json.return.returnLineItems[0].id as string;
    const approve = await send(owner, "POST", `/returns/${returnId}/approve`, {});
    assert.equal(approve.status, 200, approve.text);
    const receive = await send(owner, "POST", `/returns/${returnId}/receive`, { expectedVersion: approve.json.return.version, returnLineItems: [{ returnLineItemId, quantity: 1 }] });
    assert.equal(receive.status, 200, receive.text);

    // Order total is 1500 (1000 item + 500 shipping), paid 1200 disabled gift card + 300 Stripe.
    // Refunding 1000 on the return puts 300 to Stripe and 700 to a replacement gift card.
    stripe.refundFault = "rejected";
    const ref = await send(owner, "POST", `/returns/${returnId}/refund`, { amountMinor: 1000, reason: "Return" });
    assert.equal(ref.status, 409, ref.text);
    const code = ref.json.giftCardCode as string | undefined;
    assert.ok(code && CODE_RE.test(code), `expected giftCardCode on 409 return refund, got: ${ref.text}`);
    const afterState = await replacementState(ref.requestId!, code);
    assert.equal(afterState.plan.code_shown, true);
    assert.equal(afterState.card.balance_minor, "700");
    assert.equal(afterState.opens, true);
    assert.deepEqual(await checkInvariants(t.pool), []);
  });

  test("an owner recovers a lost refund answer by replacing only the funded card's code", async () => {
    const { order, issued } = await giftCardOrder(true);
    const path = `/orders/${order.id}/refunds`;
    const body = { amountMinor: 1400, reason: "Return" };
    const refundKey = { idempotencyKey: randomUUIDv7() };
    const first = await send(owner, "POST", path, body, refundKey);
    assert.equal(first.status, 201);
    const oldCode = first.json.giftCardCode;
    const { cartCreate: { cart } } = await storefront(
      `mutation($input: CartInput!) { cartCreate(input: $input) { cart { id checkoutUrl appliedGiftCards { id } } } }`,
      { input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], giftCardCodes: [oldCode] } },
    );
    assert.equal(cart.appliedGiftCards.length, 1);
    const replay = await send(owner, "POST", path, body, refundKey);
    assert.equal(replay.status, 201);
    assert.equal(typeof replay.json.giftCardCode, "undefined");
    const id = replay.json.allocation.find((leg: { tender: string }) => leg.tender === "replacement_gift_card").giftCardId;
    const detailPath = `/gift-cards/${id}`;
    const before = (await send(owner, "GET", detailPath)).json;
    const version = { expectedVersion: before.giftCard.version };
    const reissue = detailPath + "/reissue-code";
    const recoveryKey = { idempotencyKey: randomUUIDv7() };
    const refunds = () => t.pool.query("select * from base.cm__refunds where org_id = $1 and order_id = $2 order by id", [shop.orgId, order.id]);
    const legs = (await refunds()).rows;
    const stripeCalls = stripe.refundCalls.length;

    const recovered = await send(owner, "POST", reissue, version, recoveryKey);
    assert.equal(recovered.status, 200);
    assert.equal(before.canReissueCode, true);
    assert.equal((await send(staff, "GET", detailPath)).json.canReissueCode, false);
    assert.equal((await send(staff, "POST", reissue, version)).status, 403);
    const code = recovered.json.giftCardCode;
    assert.ok(CODE_RE.test(code));
    assert.ok(code !== oldCode);
    assert.equal(recovered.json.giftCard.lastCharacters, code.slice(-4));
    const balance = (code: string) => send(owner, "POST", "/gift-cards/balance", { code });
    assert.equal((await balance(oldCode)).status, 404);
    const replacement = (await balance(code)).json.giftCard;
    assert.equal(replacement.id, id);
    assert.deepEqual(replacement.balance, { amount: "11.0", currencyCode: "CAD" });

    const { cart: refreshed } = await storefront(`query($id: ID!) { cart(id: $id) { appliedGiftCards { id } } }`, { id: cart.id });
    assert.deepEqual(refreshed.appliedGiftCards, []);
    const sessionCount = stripe.sessionCalls.length;
    const checkout = await app.request(cart.checkoutUrl);
    assert.equal(checkout.status, 409);
    assert.match(await checkout.text(), /gift card was removed because its code changed/i);
    assert.equal(stripe.sessionCalls.length, sessionCount);
    const { cartGiftCardCodesAdd: reapplied } = await storefront(
      `mutation($id: ID!, $codes: [String!]!) { cartGiftCardCodesAdd(cartId: $id, giftCardCodes: $codes) { cart { appliedGiftCards { id } } } }`,
      { id: cart.id, codes: [code] },
    );
    assert.deepEqual(reapplied.cart.appliedGiftCards, cart.appliedGiftCards);
    const repeated = await send(owner, "POST", reissue, version, recoveryKey);
    assert.equal(repeated.status, 200);
    assert.equal(typeof repeated.json.giftCardCode, "undefined");
    assert.equal((await send(owner, "POST", reissue, version)).status, 409);
    assert.equal((await balance(code)).status, 200);
    const after = await send(owner, "GET", detailPath);
    assert.deepEqual(after.json.ledger, before.ledger);
    assert.deepEqual((await refunds()).rows, legs);
    assert.equal(stripe.refundCalls.length, stripeCalls);
    const approval = await send(owner, "GET", `/approvals/${recovered.requestId}`);
    for (const observed of [repeated, after, approval]) {
      assert.equal(observed.text.includes(code), false);
      assert.equal(observed.text.includes(code.replaceAll("-", "")), false);
    }

    const heldKey = { idempotencyKey: randomUUIDv7() };
    const latest = { expectedVersion: replacement.version };
    const held = await send(owner, "POST", reissue, latest, { ...heldKey, extraHeaders: { "x-archway-approval": "required" } });
    assert.equal(held.status, 202);
    const approved = await send(staff, "POST", `/approvals/${held.json.requestId}/approve`, {});
    assert.equal(approved.status, 200);
    assert.equal(approved.json.approval.status, "approved");
    assert.equal(typeof approved.json.result, "undefined");
    assert.match(approved.json.message, /owner/i);
    assert.equal((await balance(code)).status, 200);
    const finished = await send(owner, "POST", reissue, latest, heldKey);
    assert.equal(finished.status, 200);
    assert.ok(CODE_RE.test(finished.json.giftCardCode));
    assert.equal((await balance(finished.json.giftCardCode)).json.giftCard.id, id);
    assert.equal((await balance(code)).status, 404);

    const original = (await send(owner, "GET", `/gift-cards/${issued.id}`)).json;
    assert.equal(original.canReissueCode, false);
    assert.equal((await send(owner, "POST", `/gift-cards/${issued.id}/reissue-code`, { expectedVersion: original.giftCard.version })).status, 409);
    assert.deepEqual(await checkInvariants(t.pool), []);
  });

  test("an owner can recover a replacement from a historical failed plan once it cannot be finished", async () => {
    const { order } = await giftCardOrder(true);
    stripe.refundFault = "timeout_after";
    const first = await send(owner, "POST", `/orders/${order.id}/refunds`, { amountMinor: 1400, reason: "Return" });
    assert.equal(first.status, 502);
    const requestId = first.requestId!;
    const { plan, card } = await replacementState(requestId);
    assert.equal(plan.code_shown, false);
    const path = `/gift-cards/${plan.replacement_gift_card_id}`;
    const detail = (await send(owner, "GET", path)).json;
    const version = { expectedVersion: detail.giftCard.version };
    assert.equal(detail.canReissueCode, false);
    assert.equal((await send(owner, "POST", path + "/reissue-code", version)).status, 409);

    // Rows persisted by releases that marked a request failed after committing its funded plan.
    await t.db.update(govRequests).set({ status: "failed", claimedAt: null, outcome: { ok: false, error: "Internal error" } })
      .where(and(eq(govRequests.orgId, shop.orgId), eq(govRequests.id, requestId)));
    assert.equal((await send(owner, "POST", `/approvals/${requestId}/execute`, {})).status, 409);
    const recovered = await send(owner, "POST", path + "/reissue-code", version);
    assert.equal(recovered.status, 200);
    assert.equal((await send(owner, "GET", path)).json.canReissueCode, true);
    const issued = await replacementState(requestId, recovered.json.giftCardCode);
    assert.equal(issued.opens, true);
    assert.equal(issued.card.balance_minor, card.balance_minor);
    assert.equal(issued.card.code_sha256 === card.code_sha256, false);
    assert.deepEqual(issued.plan, plan);
    assert.equal(stripe.refundCalls.filter(call => call.params.payment_intent === order.stripe_payment_intent_id).length, 1);
  });

  test("control: card-only refund rejected on /execute and live gift card refund finished on /execute stay unchanged", async () => {
    // Card-only: Stripe rejects on retry via /execute -> failed with no result/code, order stays paid.
    const { order: cardOrder } = await cardOnlyOrder();
    stripe.refundFault = "timeout_before";
    const first = await send(owner, "POST", `/orders/${cardOrder.id}/refunds`, { amountMinor: 500, reason: "Return" });
    assert.equal(first.status, 502);
    stripe.refundFault = "rejected";
    const failed = await send(staff, "POST", `/approvals/${first.requestId}/execute`, {});
    assert.equal(failed.status, 200, failed.text);
    assert.equal(failed.json.approval.status, "failed");
    assert.equal(failed.json.result, undefined);
    assert.equal(CODE_RE.test(failed.text), false);

    // Live gift card: timeout then finish via /execute -> executed with no replacement code, original card credited.
    const { order: liveOrder, issued } = await giftCardOrder(false);
    stripe.refundFault = "timeout_after";
    const liveStart = await send(owner, "POST", `/orders/${liveOrder.id}/refunds`, { amountMinor: 1400, reason: "Return" });
    assert.equal(liveStart.status, 502);
    const liveDone = await send(staff, "POST", `/approvals/${liveStart.requestId}/execute`, {});
    assert.equal(liveDone.status, 200, liveDone.text);
    assert.equal(liveDone.json.approval.status, "executed");
    assert.equal(liveDone.json.result?.status, 201);
    assert.equal(liveDone.json.result?.body?.giftCardCode, undefined);
    const [cardRow] = (await t.pool.query("select balance_minor from base.cm__gift_cards where id = $1", [issued.id])).rows;
    assert.equal(cardRow.balance_minor, "1200");
    assert.deepEqual(await checkInvariants(t.pool), []);
  });
});
