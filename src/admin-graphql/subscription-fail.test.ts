import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { createApp as registerApp, installApp } from "../apps/store.ts";
import { fakeDeps, FakeStripe, seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { govRequests, outbox, sellingPlans, subscriptionContracts, subscriptionCycleCharges } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { claimMitCycle, dispatchMitClaim, runDueMitCycles } from "../subscriptions/mit-scheduler.ts";
import { fixture, success } from "../subscriptions/p2c-support.ts";
import { ADMIN_TOKEN, deliver, GROUP_BODY, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";

type Failure = {
  contract: { id: string; status: string; revisionId: string } | null;
  userErrors: { field: string[]; message: string; code: string }[];
};

async function fail(app: Awaited<ReturnType<typeof createApp>>, id: string, token: string, options: { key?: string; actor?: string; approval?: boolean } = {}) {
  const res = await app.request("/admin/api/2026-10/graphql.json", {
    method: "POST",
    headers: { "content-type": "application/json", "x-shopify-access-token": token,
      ...(options.key && { "idempotency-key": options.key }), ...(options.approval && { "x-archway-approval": "required" }) },
    body: JSON.stringify({
      query: `mutation subscriptionContractFail($subscriptionContractId: ID!, $actor: SubscriptionActor) {
        subscriptionContractFail(subscriptionContractId: $subscriptionContractId, actor: $actor) {
          contract { id status revisionId }
          userErrors { field message code }
        }
      }`,
      variables: { subscriptionContractId: id, actor: options.actor },
    }),
  });
  assert.equal(res.status, 200);
  const body = await res.json() as { data?: { subscriptionContractFail: Failure }; errors?: { extensions: { code: string } }[] };
  return { request: res.headers.get("x-governance-request"), errors: body.errors, payload: body.data?.subscriptionContractFail };
}

async function billed(t: TestContext) {
  t.after(setLogSink(() => {}));
  const f = await fixture(t);
  const { admin, contract, orgId } = f;
  const owner = await createKey(admin, { orgId, kind: "person", role: "owner", display: "Owner" });
  const app = await createApp(admin, fakeDeps(new FakeStripe()), {
    admin: {}, outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}),
  });
  const gid = `gid://shopify/SubscriptionContract/${contract.legacyId}`;
  const read = async () => (await admin.select().from(subscriptionContracts).where(eq(subscriptionContracts.id, contract.id)))[0];
  return { ...f, owner, app, gid, read };
}

test("failing a merchant-billed contract stops a prepared charge and emits the transition once across retries", async t => {
  const { admin, db, contract, orgId, now, gateway, requests, owner, app, gid, read } = await billed(t);
  const claim = await claimMitCycle(db, orgId, contract.id, now);
  assert.ok(claim?.snapshotId);
  const before = await read();
  const events = () => admin.select().from(outbox).where(eq(outbox.orgId, orgId));
  const seen = new Set((await events()).map(r => r.id));
  const key = "exhausted-attempts";
  const result = await fail(app, gid, owner.key, { key });
  assert.deepEqual(result.payload, { contract: { id: gid, status: "FAILED", revisionId: String(before.version + 1) }, userErrors: [] });
  assert.deepEqual(await fail(app, gid, owner.key, { key }), result);
  assert.deepEqual((await fail(app, gid, owner.key)).payload, result.payload);
  assert.equal((await fail(app, gid, owner.key, { key, actor: "PARTNER" })).payload?.userErrors[0].code, "GOVERNANCE_DENIED");
  const row = await read();
  assert.equal(row.status, "failed");
  assert.equal(row.nextBillingAt, null);
  assert.equal(row.lastPaymentStatus, before.lastPaymentStatus);
  assert.equal(row.cyclesBilled, before.cyclesBilled);
  assert.equal(row.version, before.version + 1);
  assert.deepEqual((await events()).filter(e => !seen.has(e.id)).map(e => e.topic).sort(),
    ["subscription_contracts/fail", "subscription_contracts/update"]);
  await dispatchMitClaim(db, gateway, orgId, claim.id, now);
  await runDueMitCycles(db, orgId, new Map([[gateway.route.merchantAccountId, gateway]]), now);
  assert.deepEqual(requests, []);
});

test("a charge already sent must settle before the merchant can mark a contract failed", async t => {
  const { db, contract, orgId, now, gateway, owner, app, gid, read } = await billed(t);
  const claim = await claimMitCycle(db, orgId, contract.id, now);
  assert.ok(claim?.snapshotId);
  let attempts = 0;
  gateway.chargeMit = async request => {
    attempts++;
    const response = await fail(app, gid, owner.key);
    assert.equal(response.payload?.userErrors[0].code, "INVALID");
    assert.equal((await read()).status, "active");
    return { ok: true, value: success(request) };
  };
  await dispatchMitClaim(db, gateway, orgId, claim.id, now);
  assert.equal(attempts, 1);
  assert.equal((await read()).cyclesBilled, 1);
  assert.equal((await fail(app, gid, owner.key)).payload?.contract?.status, "FAILED");
  assert.equal((await read()).lastPaymentStatus, "succeeded");
});

test("failure stops scheduled retries after a soft decline and preserves the payment error", async t => {
  const { admin, db, contract, orgId, now, gateway, owner, app, gid, read, requests } = await billed(t);
  const claim = await claimMitCycle(db, orgId, contract.id, now);
  assert.ok(claim?.snapshotId);
  gateway.chargeMit = async request => {
    requests.push(request);
    return { ok: false, error: { kind: "decline", code: "funds", final: false } };
  };
  await dispatchMitClaim(db, gateway, orgId, claim.id, now);
  const [retry] = await admin.select().from(subscriptionCycleCharges).where(eq(subscriptionCycleCharges.id, claim.id));
  assert.ok(retry.nextAttemptAt);
  assert.equal(retry.claimState, "retry_due");
  assert.equal((await fail(app, gid, owner.key)).payload?.contract?.status, "FAILED");
  await dispatchMitClaim(db, gateway, orgId, claim.id, retry.nextAttemptAt);
  assert.equal(requests.length, 1);
  assert.equal((await read()).lastBillingError, "funds");
});

test("an app can fail only its own contract and a later pause invalidates a pending failure", async t => {
  const { admin, contract, orgId, owner, app, gid, read, change } = await billed(t);
  const install = (title: string, scopes: string[]) => withTx(admin, async tx => {
    const entry = await registerApp(tx, orgId, { title, kind: "custom", scopes }, "test");
    const { token } = await installApp(tx, orgId, entry.id, scopes, { display: "Installer", keyId: owner.id }, { merge: false });
    return { id: entry.id, key: token!.token };
  });
  const reader = await install("Reader", ["read_own_subscription_contracts"]);
  const writer = await install("Writer", ["read_own_subscription_contracts", "write_own_subscription_contracts"]);
  const other = await seedShop(admin);
  const foreign = await createKey(admin, { orgId: other.orgId, kind: "person", role: "owner", display: "Other owner" });
  assert.equal((await fail(app, gid, reader.key)).errors?.[0].extensions.code, "ACCESS_DENIED");
  assert.equal((await fail(app, gid, foreign.key)).payload?.userErrors[0].code, "INVALID");
  assert.equal((await fail(app, gid, writer.key, { actor: "MERCHANT" })).payload?.userErrors[0].code, "INVALID");
  assert.deepEqual(await admin.select().from(govRequests).where(eq(govRequests.action, "cm.subscription.fail")), []);
  const assign = await app.request(`/admin/v1/orgs/${orgId}/subscription-contracts/${contract.id}/app`, {
    method: "POST", headers: { authorization: `Bearer ${owner.key}`, "content-type": "application/json" }, body: JSON.stringify({ appId: writer.id }),
  });
  assert.equal(assign.status, 200);
  const pending = await fail(app, gid, writer.key, { approval: true, key: "fail-before-pause" });
  assert.equal(pending.payload?.userErrors[0].code, "PENDING_APPROVAL");
  assert.equal((await read()).status, "active");
  await change("pause");
  assert.deepEqual(await fail(app, gid, writer.key, { approval: true, key: "fail-before-pause" }), pending);
  const approval = await app.request(`/admin/v1/orgs/${orgId}/approvals/${pending.request}/approve`, {
    method: "POST", headers: { authorization: `Bearer ${owner.key}`, "content-type": "application/json" }, body: "{}",
  });
  assert.equal(approval.status, 200, await approval.text());
  const [request] = await admin.select().from(govRequests).where(eq(govRequests.id, pending.request!));
  assert.equal(request.status, "failed");
  assert.equal((await read()).status, "paused");
  assert.equal((await fail(app, gid, writer.key)).payload?.contract?.status, "FAILED");
  assert.equal((await read()).pausedAt, null);
});

test("failure leaves a cancelled contract untouched", async t => {
  const { app, gid, owner, change, read } = await billed(t);
  await change("cancel");
  const before = await read();
  const result = await fail(app, gid, owner.key);
  assert.equal(result.payload?.userErrors[0].code, "CONTRACT_TERMINATED");
  assert.deepEqual(await read(), before);
});

test("an externally billed contract cannot be failed locally while Stripe can still collect", async t => {
  t.after(setLogSink(() => {}));
  const w = await world("subfail", { flatShippingMinor: 0n });
  t.after(() => w.t.drop());
  assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
  const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
  const email = "stripe-sub@example.com";
  const checkout = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], email));
  const subscription = "sub_stripe_billing";
  const settled = subscriptionSessionEvent(w, checkout, { email, subscription, invoice: "in_fail" });
  assert.equal((await deliver(w.app, w.shop.orgId, settled)).status, 200);
  assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", checkout.checkout.id, { id: subscription }))).status, 200);
  const read = async () => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, subscription)))[0];
  const before = await read();
  const result = await fail(w.app, `gid://shopify/SubscriptionContract/${before.legacyId}`, ADMIN_TOKEN);
  assert.equal(result.payload?.userErrors[0].code, "INVALID");
  assert.deepEqual(await read(), before);
  assert.deepEqual(w.stripe.subscriptionCalls, []);
});
