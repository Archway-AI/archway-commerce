import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { TestContext } from "node:test";
import { and, eq } from "drizzle-orm";
import { createApp as registerApp, installApp } from "../apps/store.ts";
import { withTx } from "../db/client.ts";
import { carts, checkouts, functionRuns, orders, shops } from "../db/schema.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import type { Json } from "../orders/test-support.ts";
import { createApp } from "../server.ts";
import { fakeDeps, FakeStripe, levelOf, seedShop, testApp, testDatabase, usedCount } from "./test-support.ts";

export async function checkoutFunctionFixture(t: TestContext, apiType: "validation" | "delivery_customization") {
  const { db, pool, drop } = await testDatabase(`checkout_${apiType}`);
  t.after(drop);
  const shop = await seedShop(db);
  const { orgId } = shop;
  const stripe = new FakeStripe();
  const deps = fakeDeps(stripe, { paymentsShop: orgId });
  const api = await createApp(db, deps);
  const checkout = testApp(db, deps);
  const buyer = `buyer-${apiType}`;
  await db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(buyer).digest("hex") }).where(eq(shops.orgId, orgId));
  const owner = testKey(`deployer-${apiType}`);
  await seedKey(db, orgId, owner);
  const { appId, token } = await withTx(db, async tx => {
    const scopes = [`write_${apiType}s`];
    const app = await registerApp(tx, orgId, { title: "Order checks", kind: "custom", scopes }, "owner");
    const grant = await installApp(tx, orgId, app.id, scopes, { display: "owner", keyId: null }, { merge: false });
    return { appId: app.id, token: grant.token!.token };
  });

  async function request(query: string, variables = {}, admin = false) {
    const auth: Record<string, string> = admin ? { "x-shopify-access-token": token } : { "x-shopify-storefront-access-token": buyer };
    const res = await api.request((admin ? "/admin" : "") + "/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", ...auth }, body: JSON.stringify({ query, variables }),
    });
    const body = await res.json() as Json;
    assert.equal(body.errors, undefined, JSON.stringify(body));
    if (admin) assert.deepEqual(body.data.result.userErrors, []);
    return body.data.result;
  }

  async function upload(handle: string, wasm: Uint8Array, inputQuery: string) {
    const target = apiType === "validation" ? "cart.validations.generate.run" : "cart.delivery-options.transform.run";
    const res = await api.request(`/admin/v1/orgs/${orgId}/functions`, {
      method: "POST", headers: { authorization: `Bearer ${owner}`, "content-type": "application/json" },
      body: JSON.stringify({
        appId, handle, apiType, target, title: handle,
        inputQuery,
        wasmBase64: Buffer.from(wasm).toString("base64"),
      }),
    });
    assert.equal(res.status, 201, await res.text());
  }
  const runs = () => db.select().from(functionRuns).where(eq(functionRuns.orgId, orgId));
  const saved = async (id: string) => (await db.select().from(carts).where(and(eq(carts.orgId, orgId), eq(carts.id, id))))[0];
  const assertNoCheckout = async () => {
    assert.equal(stripe.sessions.size, 0);
    assert.deepEqual(await db.select().from(checkouts).where(eq(checkouts.orgId, orgId)), []);
    assert.deepEqual(await db.select().from(orders).where(eq(orders.orgId, orgId)), []);
    assert.equal((await levelOf(db, orgId, shop.B.id)).reserved, 0);
    assert.equal(await usedCount(db, orgId, "FREE"), 0);
  };
  return { db, pool, stripe, shop, checkout, request, upload, runs, saved, assertNoCheckout };
}
