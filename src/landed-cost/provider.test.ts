import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { orderWorld } from "../orders/test-support.ts";
import { fulfillmentHolds, fulfillmentOrders, landedCostAccounts, shopSecrets, shops } from "../db/schema.ts";
import { applySettings, settingsPatch } from "../shop/admin.ts";
import { sealSecret } from "../shop/secrets.ts";
import { currentShopSettings, expandSettings, settingsFromEnv, withShopSettings } from "../shop/settings.ts";
import { getLandedCostPort } from "./provider.ts";
import { zonosAccountRef } from "./zonos-adapter.ts";

test("landed cost defaults and validated overrides keep the credential out of public settings", () => {
  const defaults = settingsFromEnv({}).landedCost;
  assert.equal(defaults.commitDeadlineHours, 24);
  assert.equal(defaults.refundPolicy, "refund_on_return");
  assert.equal(defaults.failMode, "fail_closed");
  assert.equal(defaults.allowProviderClassification, false);
  const { landedCost } = expandSettings(settingsPatch({ landedCost: {
    provider: "zonos", ddpCountries: "GB, CA", commitDeadlineHours: "48", refundPolicy: "refund_after_drawback",
    allowProviderClassification: "true", failMode: "fallback_dap",
  } }));
  assert.deepEqual(landedCost, { ...defaults, provider: "zonos", ddpCountries: ["GB", "CA"], commitDeadlineHours: 48,
    refundPolicy: "refund_after_drawback", allowProviderClassification: true, failMode: "fallback_dap" });
  for (const invalid of [{ provider: "other" }, { ddpCountries: "GB,USA" }, { commitDeadlineHours: "0" },
    { refundPolicy: "all" }, { allowProviderClassification: "yes" }, { failMode: "open" }]) {
    assert.throws(() => settingsPatch({ landedCost: invalid }), { status: 400 });
  }
  assert.throws(() => settingsPatch({ zonos: { apiToken: "token" } }), { status: 400 });
});

test("an active account binds one sealed credential and explicit environment, including after a routing change", async t => {
  const previous = process.env.ARCHWAY_SECRETS_KEY;
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  t.after(() => {
    if (previous === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
    else process.env.ARCHWAY_SECRETS_KEY = previous;
  });
  const fixture = await testDatabase("zonossettings");
  t.after(() => fixture.drop());
  const { db } = fixture;
  const { orgId } = await seedShop(db);
  const token = randomUUID();
  const { ref: _ref, ...sealed } = sealSecret(orgId, "zonos.apiToken", token, randomUUID());
  await withOrg(orgId, async () => {
    await db.insert(shopSecrets).values({ orgId, ...sealed });
    const experimentalEnv = { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" };
    const patch = (settings: Record<string, unknown>) => db.transaction(tx => applySettings(tx, orgId, settings, experimentalEnv));
    await patch({ zonos: { accountNumber: "123", environment: "sandbox" }, landedCost: { provider: "zonos" } });
    const [account] = await db.select().from(landedCostAccounts).where(eq(landedCostAccounts.orgId, orgId));
    const readShop = async () => (await db.select().from(shops).where(eq(shops.orgId, orgId)))[0];
    assert.equal((await readShop()).landedCostAccountId, account.id);
    assert.equal(account.accountRef, zonosAccountRef(token));
    const resolve = (live: boolean) => getLandedCostPort(db, orgId, live, account.accountRef, experimentalEnv);
    await assert.rejects(getLandedCostPort(db, orgId, false, account.accountRef, {}), /ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS/);
    assert.equal((await resolve(false)).live, false);
    await assert.rejects(resolve(true), /configuration/);
    await assert.rejects(getLandedCostPort(db, orgId, false, "wrong-account", experimentalEnv), /mismatch/);
    const settings = await currentShopSettings(db, orgId);
    for (const environment of [undefined, "production"]) {
      await assert.rejects(withShopSettings(orgId, { ...settings, zonos: { ...settings.zonos, environment } }, () => resolve(false)), /configuration/);
    }
    await assert.rejects(patch({ zonos: { environment: "production" } }), { status: 409 });
    await patch({ landedCost: { provider: "none" } });
    assert.equal((await readShop()).landedCostAccountId, null);
    assert.equal((await resolve(false)).accountRef, account.accountRef);
  });
});

test("enablement refuses legacy merchant holds under either reserved prefix", async t => {
  const world = await orderWorld("zonospreflight");
  t.after(world.done);
  const { shop, db } = world;
  const { orgId } = shop;
  const order = await world.place([{ variant: shop.A, quantity: 1 }]);
  const [fo] = await db.select().from(fulfillmentOrders).where(eq(fulfillmentOrders.orderId, order.id));
  const hold = { orgId, id: randomUUID(), legacyId: 1n, orderId: order.id, fulfillmentOrderId: fo.id, reason: "other" as const, heldBy: "merchant" };
  await db.insert(fulfillmentHolds).values({ ...hold, handle: "  Landed_COST:legacy" });
  const enable = () => db.transaction(tx => applySettings(tx, orgId, { landedCost: { provider: "zonos" } }, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" }));
  await assert.rejects(enable(), { status: 409, code: "GATE_HANDLE_CONFLICT" });
  await db.update(fulfillmentHolds).set({ handle: "\tFraud:legacy" }).where(eq(fulfillmentHolds.id, hold.id));
  await assert.rejects(enable(), { status: 409, code: "GATE_HANDLE_CONFLICT" });
  await db.update(fulfillmentHolds).set({ releasedAt: new Date(), releasedBy: "merchant" }).where(eq(fulfillmentHolds.id, hold.id));
  await enable();
});
