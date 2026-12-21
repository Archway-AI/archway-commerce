import assert from "node:assert/strict";
import { test } from "node:test";
import { beginCheckout, deliver, FakeStripe, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { createKey } from "../governance/keys.ts";
import { GovernanceError } from "../governance/port.ts";
import { createApp, opsDepsFromEnv } from "../server.ts";

test("a paid order earns points once, and an approved redemption spends them only in its shop", async () => {
  const t = await testDatabase("mod");
  try {
    const shop = await seedShop(t.db);
    const otherShop = await seedShop(t.db);
    const owner = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Owner" });
    const agent = await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Loyalty agent", onBehalfOf: owner.id });
    const otherOwner = await createKey(t.db, { orgId: otherShop.orgId, kind: "person", role: "owner", display: "Other owner" });
    const cronSecret = "mod-cron-local-test-only";
    const stripe = new FakeStripe();
    const checkoutDeps = { ...fakeDeps(stripe), paymentsShop: shop.orgId };
    const ops = opsDepsFromEnv({ CRON_SECRET: cronSecret }, t.db);
    const governance = ops.governance!;
    let unavailable = true;
    let failReportFor: string | undefined;
    ops.governance = { ...governance, submit(input) {
      if (unavailable && input.action === "cm.loyalty.earn") throw new GovernanceError(503, "decider_unavailable", "Test interruption");
      return governance.submit(input);
    }, report(orgId, requestId, outcome) {
      if (requestId === failReportFor) throw new GovernanceError(503, "decider_unavailable", "Test interruption after commit");
      return governance.report(orgId, requestId, outcome);
    } };
    const app = await createApp(t.db, checkoutDeps, ops);
    const admin = (path: string, { key = owner.key, orgId = shop.orgId, body, idempotencyKey }: { key?: string; orgId?: string; body?: unknown; idempotencyKey?: string } = {}) =>
      app.request(`/admin/v1/orgs/${orgId}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const drain = (server = app) => server.request("/internal/cron/deliver-modules", { headers: { authorization: `Bearer ${cronSecret}` } });

    const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
    const paid = stripeEvent("checkout.session.completed", sessionObject({ orgId: shop.orgId, checkoutId: checkout.id, sessionId, amountTotal: Number(checkout.totalMinor) }));
    assert.equal((await deliver(app, shop.orgId, paid)).status, 200);
    const { rows: [sale] } = await t.pool.query<{ customer_id: string }>(`
      select 'gid://shopify/Customer/' || c.legacy_id as customer_id
      from base.cm__orders o join base.cm__customers c on c.org_id = o.org_id and c.id = o.customer_id
      where o.org_id = $1 and o.checkout_id = $2`, [shop.orgId, checkout.id]);
    const customerId = sale.customer_id;
    const balancePath = `/modules/loyalty/balance?customerId=${encodeURIComponent(customerId)}`;
    const balance = async () => {
      const response = await admin(balancePath);
      assert.equal(response.status, 200);
      return (await response.json()).points;
    };
    const unauthorized = await app.request("/internal/cron/deliver-modules");
    assert.equal(unauthorized.status, 401);
    assert.equal(await balance(), 0);
    const baseMode = await createApp(t.db, checkoutDeps, { ...ops, governance: { ...governance, mode: "base", submit: () => assert.fail("Base delivery requires a delegator") } });
    assert.deepEqual(await (await drain(baseMode)).json(), { examined: 0, delivered: 0, refused: 0, failed: 0, skipped: true });
    assert.equal((await (await drain()).json()).failed, 1);
    assert.equal(await balance(), 0);
    assert.equal((await (await drain()).json()).examined, 0);
    unavailable = false;
    await t.pool.query("update base.cm__module_deliveries set next_attempt_at = now() where org_id = $1", [shop.orgId]);
    for (const response of await Promise.all([drain(), drain()])) assert.equal(response.status, 200);
    assert.equal(await balance(), 10);
    assert.equal((await (await drain()).json()).examined, 0);
    assert.equal((await admin(balancePath, { orgId: otherShop.orgId })).status, 401);
    assert.equal((await admin(balancePath, { orgId: otherShop.orgId, key: otherOwner.key })).status, 404);

    const manifest = await admin("/manifest/actions");
    const actions = (await manifest.json()).actions as { name: string; level: number; moves_money: boolean; http: { path: string } }[];
    const redeem = actions.find(action => action.name === "cm.loyalty.redeem");
    assert.equal(redeem?.level, 1);
    assert.equal(redeem.moves_money, false);
    assert.match(redeem.http.path, /\/modules\/loyalty\/redeem$/);
    const invalid = await admin("/modules/loyalty/redeem", { body: { customerId, points: 0 } });
    assert.equal(invalid.status, 400);
    assert.deepEqual((await invalid.json()).userErrors[0].field, ["points"]);

    const request = { key: agent.key, body: { customerId, points: 4 }, idempotencyKey: "redeem-four" };
    const proposed = await admin("/modules/loyalty/redeem", request);
    assert.equal(proposed.status, 202);
    assert.equal(await balance(), 10);
    const { requestId } = await proposed.json();
    failReportFor = requestId;
    const approved = await admin(`/approvals/${requestId}/approve`, { body: {} });
    assert.equal(approved.status, 200);
    assert.equal((await approved.json()).approval.status, "approved");
    assert.equal(await balance(), 6);
    failReportFor = undefined;
    await t.pool.query("update base.cm__gov_requests set claimed_at = now() - interval '1 hour' where org_id = $1 and id = $2", [shop.orgId, requestId]);
    const resumed = await admin(`/approvals/${requestId}/execute`, { body: {} });
    assert.equal(resumed.status, 200);
    assert.equal((await resumed.json()).approval.status, "executed");
    assert.equal((await admin("/modules/loyalty/redeem", request)).status, 200);
    assert.equal(await balance(), 6);
    const { rows } = await t.pool.query("select topic from base.cm__outbox where org_id = $1 and topic like 'loyalty/%' order by topic", [shop.orgId]);
    assert.deepEqual(rows.map(row => row.topic), ["loyalty/earned", "loyalty/redeemed"]);
  } finally {
    await settleBackgroundEmails();
    await t.drop();
  }
});
