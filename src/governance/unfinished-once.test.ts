// CORRECT10: an unfinished request whose action may return a `once` value (a replacement gift card code, a minted key, an app secret, a preview token)
// may not be finished by an agent without customer_pii who did not start it, neither by POST /approvals/:id/execute nor by replaying the requester's
// Idempotency-Key on the action's route. The person who started it (or another person, or an agent holding customer_pii) then finishes it and sees the value once.
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { govRequests, shops } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { codeHash, disableGiftCard, issueGiftCard, lockCard } from "../giftcards/store.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { checkInvariants } from "../checkout/invariants.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { createKey } from "./keys.ts";

type Json = any;
const CODE_RE = /^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/;

let t: Awaited<ReturnType<typeof testDatabase>>;
let stripe: FakeStripe;
let shop: Awaited<ReturnType<typeof seedShop>>;
let app: Json;
let owner = "";
let staff = "";
let agentOfStaff = "";
let agentOfOwner = "";
let scopedAgent = "";
let restoreLog: () => void;

const send = async (key: string, method: string, path: string, body?: unknown, opts: { idempotencyKey?: string; extraHeaders?: Record<string, string> } = {}) => {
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
  return { status: res.status, text: await res.text(), requestId: res.headers.get("x-governance-request") };
};
const json = (r: { text: string }) => JSON.parse(r.text) as Json;

const STOREFRONT_TOKEN = "c10-storefront-token";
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

let seq = 0;

/** Places a CAD 15.00 order paid CAD 12.00 by a gift card and CAD 3.00 by Stripe, then disables the gift card so a CAD 14.00 refund needs a CAD 11.00 replacement card. */
async function disabledCardOrder() {
  seq += 1;
  const code = `C10-CARD-${String(seq).padStart(8, "0")}`;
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
    checkoutId: session.key, orgId: shop.orgId, sessionId: session.id, amountTotal: 300, paymentIntent: `pi_c10_${seq}`, paymentStatus: "paid",
  }));
  assert.equal((await deliver(app, shop.orgId, done)).status, 200);
  const [order] = (await t.pool.query("select * from base.cm__orders where org_id = $1 and stripe_payment_intent_id = $2", [shop.orgId, `pi_c10_${seq}`])).rows;
  await withTx(t.db, async (tx) => disableGiftCard(tx, shop.orgId, issued.id, (await lockCard(tx, shop.orgId, issued.id)).version));
  return { order, issued };
}

/** Starts a replacement-card refund whose Stripe leg times out, leaving the governed request `outcome_unknown`. */
async function startTimedOutRefund(orderId: string, byKey: string, idempotencyKey: string, amountMinor = 1400) {
  stripe.refundFault = "timeout_after";
  const first = await send(byKey, "POST", `/orders/${orderId}/refunds`, { amountMinor, reason: "Return" }, { idempotencyKey });
  assert.equal(first.status, 502, first.text);
  assert.equal(json(first).giftCardCode, undefined);
  assert.ok(first.requestId, "x-governance-request header set on timeout");
  const [req] = await t.db.select().from(govRequests).where(and(eq(govRequests.orgId, shop.orgId), eq(govRequests.id, first.requestId!)));
  assert.equal(req.status, "outcome_unknown");
  return { requestId: first.requestId! };
}

async function opensReplacement(requestId: string, shownCode: string) {
  const [plan] = (await t.pool.query("select replacement_gift_card_id, code_shown from base.cm__refund_plans where org_id = $1 and request_id = $2", [shop.orgId, requestId])).rows;
  assert.ok(plan?.replacement_gift_card_id, "replacement card recorded on plan");
  assert.equal(plan.code_shown, true);
  const [card] = (await t.pool.query("select code_sha256, last_characters, balance_minor from base.cm__gift_cards where org_id = $1 and id = $2", [shop.orgId, plan.replacement_gift_card_id])).rows;
  return {
    balanceMinor: card.balance_minor,
    opens: card.code_sha256 === codeHash(shownCode.replace(/-/g, "")) && card.last_characters === shownCode.slice(-4),
  };
}

async function assertStillUnfinished(requestId: string, stripeCallsBefore: number) {
  const [req] = await t.db.select().from(govRequests).where(and(eq(govRequests.orgId, shop.orgId), eq(govRequests.id, requestId)));
  assert.equal(req.status, "outcome_unknown", "request remains outcome_unknown");
  assert.equal(req.claimedAt, null, "claim was not taken");
  const [plan] = (await t.pool.query("select code_shown from base.cm__refund_plans where org_id = $1 and request_id = $2", [shop.orgId, requestId])).rows;
  assert.equal(plan.code_shown, false, "replacement card code was not revealed");
  assert.equal(stripe.refundCalls.length, stripeCallsBefore, "Stripe was not called again");
}

before(async () => {
  restoreLog = setLogSink(() => {});
  t = await testDatabase("c10once");
  shop = await seedShop(t.db, { stockA: 20 });
  await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(STOREFRONT_TOKEN).digest("hex") }).where(eq(shops.orgId, shop.orgId));
  stripe = new FakeStripe();
  app = await createApp(t.db, fakeDeps(stripe), {
    admin: adminDepsFromEnv({}),
    outbox: outboxDepsFromEnv({}),
    email: emailDepsFromEnv({}),
    events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, inline: false },
  } as Json);
  const ownerRow = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive Owner" });
  const staffRow = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
  owner = ownerRow.key;
  staff = staffRow.key;
  agentOfStaff = (await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Staff Ops Agent", onBehalfOf: staffRow.id })).key;
  agentOfOwner = (await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Owner Ops Agent", onBehalfOf: ownerRow.id })).key;
  const scoped = await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Scoped Support Agent", onBehalfOf: staffRow.id });
  scopedAgent = scoped.key;
  await t.pool.query("update base.cm__gov_keys set scopes = array['customer_pii'] where org_id = $1 and id = $2", [shop.orgId, scoped.id]);
});

after(async () => {
  try {
    await t?.drop();
  } finally {
    restoreLog();
  }
});

describe("cm.payment.refund: unfinished replacement-card refund cannot be finished by an unscoped agent", () => {
  test("Route A (POST /approvals/:id/execute): unscoped agent is refused, nothing moves, and the person's retry returns the code once", async () => {
    const { order } = await disabledCardOrder();
    const key = randomUUIDv7();
    const { requestId } = await startTimedOutRefund(order.id, owner, key);
    const callsBefore = stripe.refundCalls.length;

    const stolen = await send(agentOfStaff, "POST", `/approvals/${requestId}/execute`, {});
    assert.equal(stolen.status, 403, stolen.text);
    assert.doesNotMatch(stolen.text, CODE_RE);
    await assertStillUnfinished(requestId, callsBefore);

    const retry = await send(owner, "POST", `/orders/${order.id}/refunds`, { amountMinor: 1400, reason: "Return" }, { idempotencyKey: key });
    assert.equal(retry.status, 201, retry.text);
    const code = json(retry).giftCardCode as string;
    assert.match(code, CODE_RE, "the person receives the replacement card code");
    const check = await opensReplacement(requestId, code);
    assert.equal(check.opens, true);
    assert.equal(check.balanceMinor, "1100");

    const replay = await send(owner, "POST", `/orders/${order.id}/refunds`, { amountMinor: 1400, reason: "Return" }, { idempotencyKey: key });
    assert.deepEqual([replay.status, json(replay).giftCardCode], [201, undefined], "the code is shown once");
    assert.deepEqual(await checkInvariants(t.pool), []);
  });

  test("Route B (POST /orders/:id/refunds replay with same Idempotency-Key): unscoped agent is refused, nothing moves, and the person's retry returns the code once", async () => {
    const { order } = await disabledCardOrder();
    const key = randomUUIDv7();
    const { requestId } = await startTimedOutRefund(order.id, owner, key);
    const callsBefore = stripe.refundCalls.length;

    const stolen = await send(agentOfStaff, "POST", `/orders/${order.id}/refunds`, { amountMinor: 1400, reason: "Return" }, { idempotencyKey: key });
    assert.equal(stolen.status, 403, stolen.text);
    assert.doesNotMatch(stolen.text, CODE_RE);
    await assertStillUnfinished(requestId, callsBefore);

    const retry = await send(owner, "POST", `/orders/${order.id}/refunds`, { amountMinor: 1400, reason: "Return" }, { idempotencyKey: key });
    assert.equal(retry.status, 201, retry.text);
    const code = json(retry).giftCardCode as string;
    assert.match(code, CODE_RE, "the person receives the replacement card code");
    const check = await opensReplacement(requestId, code);
    assert.equal(check.opens, true);
    assert.equal(check.balanceMinor, "1100");
    assert.deepEqual(await checkInvariants(t.pool), []);
  });

  test("an unscoped agent acting onBehalfOf the same person who started the refund is refused on both routes", async () => {
    const { order } = await disabledCardOrder();
    const key = randomUUIDv7();
    const { requestId } = await startTimedOutRefund(order.id, owner, key);
    const callsBefore = stripe.refundCalls.length;

    const routeA = await send(agentOfOwner, "POST", `/approvals/${requestId}/execute`, {});
    assert.equal(routeA.status, 403, routeA.text);
    assert.doesNotMatch(routeA.text, CODE_RE);
    await assertStillUnfinished(requestId, callsBefore);

    const routeB = await send(agentOfOwner, "POST", `/orders/${order.id}/refunds`, { amountMinor: 1400, reason: "Return" }, { idempotencyKey: key });
    assert.equal(routeB.status, 403, routeB.text);
    assert.doesNotMatch(routeB.text, CODE_RE);
    await assertStillUnfinished(requestId, callsBefore);

    const retry = await send(owner, "POST", `/orders/${order.id}/refunds`, { amountMinor: 1400, reason: "Return" }, { idempotencyKey: key });
    assert.equal(retry.status, 201, retry.text);
    assert.equal((await opensReplacement(requestId, json(retry).giftCardCode)).opens, true);
  });

  test("control: an unscoped agent's own refund with a fresh key is still 403 and moves nothing", async () => {
    const { order } = await disabledCardOrder();
    const callsBefore = stripe.refundCalls.length;
    const res = await send(agentOfStaff, "POST", `/orders/${order.id}/refunds`, { amountMinor: 1400, reason: "Return" });
    assert.equal(res.status, 403, res.text);
    assert.match(res.text, /a person must make this refund/);
    assert.equal(stripe.refundCalls.length, callsBefore);
  });

  test("control: another person finishing an unfinished refund still works on both routes", async () => {
    const first = await disabledCardOrder();
    const keyA = randomUUIDv7();
    const reqA = await startTimedOutRefund(first.order.id, owner, keyA);
    const doneA = await send(staff, "POST", `/approvals/${reqA.requestId}/execute`, {});
    assert.equal(doneA.status, 200, doneA.text);
    const codeA = json(doneA).result?.body?.giftCardCode as string;
    assert.match(codeA, CODE_RE);
    assert.equal((await opensReplacement(reqA.requestId, codeA)).opens, true);

    const second = await disabledCardOrder();
    const keyB = randomUUIDv7();
    const reqB = await startTimedOutRefund(second.order.id, owner, keyB);
    const doneB = await send(staff, "POST", `/orders/${second.order.id}/refunds`, { amountMinor: 1400, reason: "Return" }, { idempotencyKey: keyB });
    assert.equal(doneB.status, 201, doneB.text);
    const codeB = json(doneB).giftCardCode as string;
    assert.match(codeB, CODE_RE);
    assert.equal((await opensReplacement(reqB.requestId, codeB)).opens, true);
  });

  test("control: an agent holding customer_pii finishing a person's unfinished refund still works", async () => {
    const { order } = await disabledCardOrder();
    const key = randomUUIDv7();
    const { requestId } = await startTimedOutRefund(order.id, owner, key);
    const done = await send(scopedAgent, "POST", `/approvals/${requestId}/execute`, {});
    assert.equal(done.status, 200, done.text);
    const code = json(done).result?.body?.giftCardCode as string;
    assert.match(code, CODE_RE);
    assert.equal((await opensReplacement(requestId, code)).opens, true);
  });

  test("control: an unscoped agent retrying its own Stripe-only unfinished refund still works", async () => {
    const { order } = await disabledCardOrder();
    const key = randomUUIDv7();
    await startTimedOutRefund(order.id, agentOfStaff, key, 200);
    const retry = await send(agentOfStaff, "POST", `/orders/${order.id}/refunds`, { amountMinor: 200, reason: "Return" }, { idempotencyKey: key });
    assert.equal(retry.status, 201, retry.text);
    assert.deepEqual(json(retry).allocation.map((a: Json) => a.tender), ["stripe"]);
  });
});

describe("other actions that return a once value follow the same rule", () => {
  const approveInDb = async (requestId: string) => {
    await t.db.update(govRequests)
      .set({ status: "approved", approval: "person", approverId: "external-approver" })
      .where(and(eq(govRequests.orgId, shop.orgId), eq(govRequests.id, requestId)));
  };

  test("cm.gift_card.issue: unscoped agent cannot finish a person's approved issue on either route; the person then finishes it and gets giftCardCode", async () => {
    const key = randomUUIDv7();
    const body = { initialValue: "25.00", note: "Promo" };
    const asked = await send(owner, "POST", "/gift-cards", body, { idempotencyKey: key, extraHeaders: { "x-archway-approval": "required" } });
    assert.equal(asked.status, 202, asked.text);
    const requestId = json(asked).requestId as string;
    await approveInDb(requestId);
    const cardsBefore = Number((await t.pool.query("select count(*)::int as n from base.cm__gift_cards where org_id = $1", [shop.orgId])).rows[0].n);

    const routeA = await send(agentOfStaff, "POST", `/approvals/${requestId}/execute`, {});
    assert.equal(routeA.status, 403, routeA.text);
    const routeB = await send(agentOfStaff, "POST", "/gift-cards", body, { idempotencyKey: key });
    assert.equal(routeB.status, 403, routeB.text);
    assert.equal(Number((await t.pool.query("select count(*)::int as n from base.cm__gift_cards where org_id = $1", [shop.orgId])).rows[0].n), cardsBefore);

    const finished = await send(owner, "POST", `/approvals/${requestId}/execute`, {});
    assert.equal(finished.status, 200, finished.text);
    assert.match(json(finished).result?.body?.giftCardCode, CODE_RE);
  });

  test("the committed result awaiting delivery contains no owner credentials", async () => {
    await t.pool.query(`
      create table cached_credential_check (has_credential boolean not null);
      create function check_cached_credential() returns trigger language plpgsql as $$
        begin
          insert into cached_credential_check values
            ((new.execution_result->'body') ?| array['key','clientSecret','accessToken']);
          return new;
        end $$;
      create trigger check_cache after update of execution_result on base.cm__gov_requests
        for each row when (new.execution_result is not null) execute function check_cached_credential();
    `);
    const minted = await send(owner, "POST", "/keys", { kind: "person", role: "staff", display: "Cache check" });
    assert.equal(minted.status, 201);
    const app = await send(owner, "POST", "/apps", { title: "Cache Check", kind: "custom", scopes: ["read_products"] });
    assert.equal(app.status, 201);
    const rows = (await t.pool.query("select has_credential from cached_credential_check")).rows;
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => !r.has_credential));
  });

  test("cm.key.mint: staff approves without receiving the key and only the owner can finish", async () => {
    const asked = await send(owner, "POST", "/keys", { kind: "person", role: "staff", display: "Minted Staff" }, { extraHeaders: { "x-archway-approval": "required" } });
    assert.equal(asked.status, 202, asked.text);
    const requestId = json(asked).requestId as string;
    const approval = await send(staff, "POST", `/approvals/${requestId}/approve`, {});
    assert.equal(approval.status, 200);
    assert.equal(json(approval).approval.status, "approved");
    assert.match(json(approval).message, /owner/i);
    assert.equal("result" in json(approval), false);
    const denied = await send(staff, "POST", `/approvals/${requestId}/execute`, {});
    assert.equal(denied.status, 403);
    assert.equal(json(denied).code, "owner_only");
    assert.equal("result" in json(denied), false);
    const keysBefore = Number((await t.pool.query("select count(*)::int as n from base.cm__gov_keys where org_id = $1", [shop.orgId])).rows[0].n);

    const stolen = await send(agentOfOwner, "POST", `/approvals/${requestId}/execute`, {});
    assert.equal(stolen.status, 403, stolen.text);
    assert.doesNotMatch(stolen.text, /cmk_/);
    assert.equal(Number((await t.pool.query("select count(*)::int as n from base.cm__gov_keys where org_id = $1", [shop.orgId])).rows[0].n), keysBefore);

    const finished = await send(owner, "POST", `/approvals/${requestId}/execute`, {});
    assert.equal(finished.status, 200);
    assert.deepEqual(json(finished).result.onceFields, ["key"]);
    assert.match(json(finished).result?.body?.key, /^cmk_[A-Za-z0-9_-]{43}$/);
  });

  test("cm.app.create: unscoped agent cannot finish an owner's approved app creation; the owner then finishes it and gets clientSecret", async () => {
    const asked = await send(owner, "POST", "/apps", { title: "Secret App", kind: "custom", scopes: ["read_products"] }, { extraHeaders: { "x-archway-approval": "required" } });
    assert.equal(asked.status, 202, asked.text);
    const requestId = json(asked).requestId as string;
    await approveInDb(requestId);
    const appsBefore = Number((await t.pool.query("select count(*)::int as n from base.cm__apps where org_id = $1", [shop.orgId])).rows[0].n);

    const stolen = await send(agentOfOwner, "POST", `/approvals/${requestId}/execute`, {});
    assert.equal(stolen.status, 403, stolen.text);
    assert.equal(json(stolen).result?.body?.clientSecret, undefined);
    assert.equal(Number((await t.pool.query("select count(*)::int as n from base.cm__apps where org_id = $1", [shop.orgId])).rows[0].n), appsBefore);

    const finished = await send(owner, "POST", `/approvals/${requestId}/execute`, {});
    assert.equal(finished.status, 200, finished.text);
    assert.ok(typeof json(finished).result?.body?.clientSecret === "string" && json(finished).result.body.clientSecret.length > 0);
  });

  test("cm.content.preview: unscoped agent cannot finish a person's approved preview on either route; the person then finishes it and gets the token", async () => {
    const madePage = await send(owner, "POST", "/pages", { title: "Draft Page", handle: "draft-page", bodyHtml: "<p>hi</p>" });
    assert.equal(madePage.status, 201, madePage.text);
    const pageId = (json(madePage).id ?? json(madePage).page?.id) as string;
    const key = randomUUIDv7();
    const body = { kind: "page", id: pageId };
    const asked = await send(owner, "POST", "/content/preview", body, { idempotencyKey: key, extraHeaders: { "x-archway-approval": "required" } });
    assert.equal(asked.status, 202, asked.text);
    const requestId = json(asked).requestId as string;
    await approveInDb(requestId);

    const routeA = await send(agentOfStaff, "POST", `/approvals/${requestId}/execute`, {});
    assert.equal(routeA.status, 403, routeA.text);
    const routeB = await send(agentOfStaff, "POST", "/content/preview", body, { idempotencyKey: key });
    assert.equal(routeB.status, 403, routeB.text);

    const finished = await send(owner, "POST", `/approvals/${requestId}/execute`, {});
    assert.equal(finished.status, 200, finished.text);
    assert.ok(typeof json(finished).result?.body?.token === "string" && json(finished).result.body.token.length >= 32);
  });
});
