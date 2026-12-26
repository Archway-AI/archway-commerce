import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { asc, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { govPolicy, govRequests, outbox, sellingPlans, subscriptionContracts } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { World } from "../subscriptions/test-support.ts";

describe("Admin GraphQL subscription status changes", () => {
  let w: World;
  let restore: () => void;
  let plan: string;

  before(async () => {
    restore = setLogSink(() => {});
    w = await world("agqlstatus", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [weekly] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    plan = `gid://shopify/SellingPlan/${weekly.legacyId}`;
  });
  after(async () => {
    restore();
    await w.t.drop();
  });

  const subscribe = async (subscription: string) => {
    const email = `${subscription}@example.com`;
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan }], email));
    const settled = subscriptionSessionEvent(w, started, { email, subscription, invoice: `in_${subscription}` });
    assert.equal((await deliver(w.app, w.shop.orgId, settled)).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id, { id: subscription }))).status, 200);
    const row = async () => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, subscription)))[0];
    const { id, legacyId, version } = await row();
    const calls = () => w.stripe.subscriptionCalls.filter((c) => c.id === subscription);
    return { id, gid: `gid://shopify/SubscriptionContract/${legacyId}`, version, row, calls };
  };

  const change = async (op: "Pause" | "Activate" | "Cancel", id: string, opts: { key?: string; actor?: string; token?: string } = {}) => {
    const query = `mutation($id: ID!, $actor: SubscriptionActor) {
      change: subscriptionContract${op}(subscriptionContractId: $id, actor: $actor) {
        contract { id status revisionId }
        userErrors { field message code }
      }
    }`;
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-access-token": opts.token ?? ADMIN_TOKEN, ...(opts.key ? { "idempotency-key": opts.key } : {}) },
      body: JSON.stringify({ query, variables: { id, actor: opts.actor } }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as { data?: { change: { contract: unknown; userErrors: { field: string[]; message: string; code: string }[] } }; errors?: { extensions: { code: string } }[] };
    return { request: res.headers.get("x-governance-request"), errors: body.errors, payload: body.data?.change };
  };

  test("the three transitions each change Stripe, contract revision and events once, including after retries", async () => {
    const s = await subscribe("sub_status");
    const events = async () => (await w.t.db.select().from(outbox).where(eq(outbox.orgId, w.shop.orgId)))
      .filter((r) => r.topic.startsWith("subscription_contracts/"));
    const before = new Set((await events()).map((r) => r.id));
    const expected = (status: string, n: number) => ({ contract: { id: s.gid, status, revisionId: String(s.version + n) }, userErrors: [] });
    assert.deepEqual((await change("Activate", s.gid)).payload, expected("ACTIVE", 0));
    const pause = await change("Pause", s.gid, { key: "pause-once", actor: "CUSTOMER" });
    assert.deepEqual(pause.payload, expected("PAUSED", 1));
    assert.deepEqual(await change("Pause", s.gid, { key: "pause-once", actor: "CUSTOMER" }), pause);
    assert.deepEqual((await change("Pause", s.gid)).payload, expected("PAUSED", 1));
    const [request] = await w.t.db.select().from(govRequests).where(eq(govRequests.id, pause.request!));
    assert.equal((request.params as { by: string }).by, "CUSTOMER");
    const conflict = await change("Pause", s.gid, { key: "pause-once", actor: "MERCHANT" });
    assert.equal(conflict.payload?.userErrors[0].code, "GOVERNANCE_DENIED");
    const activate = await change("Activate", s.gid, { actor: "MERCHANT" });
    assert.deepEqual(activate.payload, expected("ACTIVE", 2));
    const cancel = await change("Cancel", s.gid, { key: "cancel-once" });
    assert.deepEqual(cancel.payload, expected("CANCELLED", 3));
    assert.deepEqual(await change("Cancel", s.gid, { key: "cancel-once" }), cancel);
    for (const op of ["Pause", "Activate", "Cancel"] as const) {
      const refused = await change(op, s.gid);
      assert.equal(refused.payload?.contract, null);
      assert.equal(refused.payload.userErrors[0].code, "CONTRACT_TERMINATED");
      assert.deepEqual(refused.payload.userErrors[0].field, ["subscriptionContractId"]);
    }
    assert.deepEqual(s.calls().map((c) => c.key), [`sub-pause-${pause.request}`, `sub-resume-${activate.request}`, `sub-cancel-${cancel.request}`]);
    const emitted = (await events()).filter((r) => !before.has(r.id)).map((r) => r.topic);
    assert.deepEqual(emitted.sort(), ["update", "pause", "update", "activate", "update", "cancel"].map((topic) => `subscription_contracts/${topic}`).sort());
    assert.equal((await s.row()).nextBillingAt, null);
  });

  test("scopes and ownership apply before submission and reassignment stops an approved app cancellation", async () => {
    const s = await subscribe("sub_status_app");
    const orgId = w.shop.orgId;
    const owner = await createKey(w.t.db, { orgId, kind: "person", role: "owner", display: "Installer" });
    const install = (title: string, scopes: string[]) => withTx(w.t.db, async (tx) => {
      const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
      const { token } = await installApp(tx, orgId, app.id, scopes, { display: "Installer", keyId: owner.id }, { merge: false });
      return { id: app.id, token: token!.token };
    });
    const writer = await install("Writer", ["read_own_subscription_contracts", "write_own_subscription_contracts"]);
    const reader = await install("Reader", ["read_own_subscription_contracts"]);
    const otherShop = await seedShop(w.t.db);
    const otherOwner = await createKey(w.t.db, { orgId: otherShop.orgId, kind: "person", role: "owner", display: "Other owner" });
    const ledger = () => w.t.db.select({ id: govRequests.id }).from(govRequests).orderBy(asc(govRequests.id));
    const before = await ledger();
    for (const op of ["Pause", "Activate", "Cancel"] as const) {
      assert.equal((await change(op, s.gid, reader)).errors?.[0].extensions.code, "ACCESS_DENIED");
      const refused = await change(op, s.gid, { token: writer.token, actor: "MERCHANT" });
      assert.equal(refused.payload?.contract, null);
      assert.match(refused.payload.userErrors[0].message, /does not own/);
      const missing = await change(op, "gid://shopify/SubscriptionContract/999999");
      assert.equal(missing.payload?.userErrors[0].code, "INVALID");
      assert.deepEqual(await change(op, s.gid, { token: otherOwner.key }), missing);
    }
    assert.deepEqual(await ledger(), before);
    assert.deepEqual(s.calls(), []);
    const assign = (appId: string | null) => w.admin(`/subscription-contracts/${s.id}/app`, { appId });
    assert.equal((await assign(writer.id)).status, 200);
    assert.deepEqual((await change("Pause", s.gid, writer)).payload?.userErrors, []);
    assert.deepEqual((await change("Activate", s.gid, writer)).payload?.userErrors, []);
    await w.t.db.insert(govPolicy).values({ orgId, rules: { "cm.subscription.cancel": { level: 1, twoPeople: true } } });
    const pending = await change("Cancel", s.gid, { token: writer.token, actor: "PARTNER" });
    assert.equal(pending.payload?.contract, null);
    assert.equal(pending.payload.userErrors[0].code, "PENDING_APPROVAL");
    assert.match(pending.payload.userErrors[0].message, /^PENDING_APPROVAL/);
    assert.equal((await s.row()).status, "active");
    assert.equal((await assign(null)).status, 200);
    const approver = await createKey(w.t.db, { orgId, kind: "person", role: "staff", display: "Approver" });
    const approved = await w.admin(`/approvals/${pending.request}/approve`, {}, "POST", approver.key);
    assert.equal(approved.status, 200);
    const [request] = await w.t.db.select().from(govRequests).where(eq(govRequests.id, pending.request!));
    assert.equal(request.status, "failed");
    assert.deepEqual(request.outcome, { ok: false, code: "INVALID", error: "The action was not allowed." });
    assert.equal((await s.row()).status, "active");
    assert.equal(s.calls().length, 2);
  });
});
