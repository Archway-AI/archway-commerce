import assert from "node:assert/strict";
import { randomBytes, randomUUIDv7 } from "node:crypto";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { destroyShopDeks } from "../shop/shop-keys.ts";
import { seedShop } from "../checkout/test-support.ts";
import { redactCustomer } from "../customer/privacy.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { customers, customerPaymentMethods, outbox, paymentConsents, paymentSnapshots, subscriptionContracts, subscriptionCycleCharges } from "../db/schema.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { recordPaymentConsent, requireMitMethod, revokePaymentConsent } from "./mit-consent.ts";
import { revokePaymentMethod, saveVaultedPaymentMethod } from "./payment-methods.ts";

const now = new Date("2027-01-02T00:00:00Z");

async function setup(t: TestContext) {
  const { admin, app: { db } } = await restrictedTestDatabase(t, "mitconsent");
  await admin.pool.query(readFileSync(new URL("../../db/activation/tenant_rls.sql", import.meta.url), "utf8"));
  const { orgId } = await seedShop(admin.db);
  const { orgId: otherOrg } = await seedShop(admin.db);
  const customerId = randomUUIDv7(), otherCustomer = randomUUIDv7();
  await admin.db.insert(customers).values([
    { orgId, id: customerId, legacyId: 101n, email: "mit@example.com" },
    { orgId, id: otherCustomer, legacyId: 102n, email: "other@example.com" },
  ]);
  const account = await registerPaymentAccount(admin.db, orgId, { paymentProvider: "braintree", merchantRef: "store", accepting: true, live: false });
  const merchant = await registerMerchantAccount(admin.db, orgId, { providerAccountId: account.id, externalRef: "counter" });
  const route = { orgId, accountId: account.id, paymentProvider: account.paymentProvider, merchantAccountId: merchant.id, live: false };
  const acceptedAt = new Date("2027-01-01T00:00:00Z");
  const consent = (owner: string, scope = "mit") => withOrg(orgId, () => db.transaction(tx => recordPaymentConsent(tx, orgId, {
    customerId: owner, scope, version: "v1", textHash: "a".repeat(64), acceptedAt,
  })));
  const card = {
    customerId, consentId: (await consent(customerId)).id, providerCustomerId: "shopper", providerPaymentMethodId: "credential",
    providerMandateRef: "mandate", networkTxId: "network", schemeRef: "scheme",
    verified: true as const, verifiedAt: now, brand: "Visa", last4: "4242", expMonth: 1, expYear: 2028,
  };
  const save = (changes: Partial<typeof card> = {}) => withOrg(orgId, () =>
    db.transaction(tx => saveVaultedPaymentMethod(tx, orgId, route, { ...card, ...changes })));
  const binding = { billingEngine: "archway_mit", customerId, providerAccountId: account.id, paymentProvider: account.paymentProvider, merchantAccountId: merchant.id };
  const read = (id: string, at = now) => withOrg(orgId, () => db.transaction(tx => requireMitMethod(tx, orgId, { ...binding, customerPaymentMethodId: id }, at)));
  const old = process.env.ARCHWAY_SECRETS_KEY;
  const key = randomBytes(32).toString("base64");
  process.env.ARCHWAY_SECRETS_KEY = JSON.stringify({ active: "v1", keys: { v1: key } });
  t.after(() => { if (old === undefined) delete process.env.ARCHWAY_SECRETS_KEY; else process.env.ARCHWAY_SECRETS_KEY = old; });
  return { admin, db, orgId, otherOrg, customerId, otherCustomer, binding, card, save, read, consent, key };
}

test("a verified vaulted card stays bound to one customer and active MIT consent across retries and key rotation", async t => {
  const { db, orgId, otherOrg, customerId, otherCustomer, card, save, read, consent, key } = await setup(t);
  const other = await consent(otherCustomer);
  await assert.rejects(save({ consentId: other.id }), /consent/);
  await assert.rejects(save({ consentId: (await consent(customerId, "one_time")).id }), /consent/);
  await assert.rejects(save({ last4: "" }), /verified card/);
  await assert.rejects(save({ verifiedAt: new Date("2026-12-31") }), /consent/);
  const [saved, concurrent] = await Promise.all([save(), save()]);
  assert.equal(saved.id, concurrent.id);
  const v2 = randomBytes(32).toString("base64");
  process.env.ARCHWAY_SECRETS_KEY = JSON.stringify({ active: "v2", keys: { v1: key, v2 } });
  assert.equal((await save()).id, saved.id);
  const method = await read(saved.id);
  for (const field of ["providerPaymentMethodId", "providerMandateRef", "networkTxId", "schemeRef"] as const) {
    assert.notEqual(saved[field], card[field]);
    assert.equal(method[field], card[field]);
  }
  await withOrg(orgId, async () => {
    const rows = await db.select().from(outbox).where(eq(outbox.topic, "customer_payment_methods/create"));
    assert.equal(rows.length, 1);
    assert.ok(!JSON.stringify(rows[0].payload).includes(card.providerPaymentMethodId));
  });
  await withOrg(otherOrg, async () => {
    assert.deepEqual(await db.select().from(paymentConsents), []);
    assert.deepEqual(await db.select().from(customerPaymentMethods), []);
  });
  await assert.rejects(save({ verifiedAt: new Date("2027-01-01") }), /stale/);
  await assert.rejects(save({ customerId: otherCustomer, consentId: other.id }), /Conflicting/);
  await assert.rejects(read(saved.id, new Date("2028-02-01")), /verified card/);
  const second = await save({ providerPaymentMethodId: "newer" });
  process.env.ARCHWAY_SECRETS_KEY = JSON.stringify({ active: "v2", keys: { v2 } });
  assert.equal((await save({ providerPaymentMethodId: "newer" })).id, second.id);
  await withOrg(orgId, () => db.transaction(tx => revokePaymentConsent(tx, orgId, card.consentId, now)));
  await assert.rejects(read(saved.id), /consent/);
  await assert.rejects(save(), /consent/);
});

test("erasure revokes MIT access and scrubs current and superseded cycle snapshots while retaining the claim and money", async t => {
  const { db, orgId, customerId, binding, save, read } = await setup(t);
  const saved = await save();
  const contractId = randomUUIDv7(), snapshotId = randomUUIDv7(), priorId = randomUUIDv7(), unrelatedId = randomUUIDv7();
  const money = { contractId, totalMinor: "2000" };
  await withOrg(orgId, async () => {
    const retired = await save({ providerPaymentMethodId: "older" });
    await db.transaction(tx => revokePaymentMethod(tx, orgId, retired.id, now));
    await assert.rejects(save({ providerPaymentMethodId: "older" }), /revoked/);
    await db.insert(subscriptionContracts).values({
      orgId, id: contractId, ...binding, legacyId: 10n, status: "active", currency: "CAD", customerPaymentMethodId: saved.id,
      providerCustomerId: saved.providerCustomerId, providerPaymentMethodId: saved.providerPaymentMethodId,
      billingInterval: "MONTH", billingIntervalCount: 1, deliveryInterval: "MONTH", deliveryIntervalCount: 1, lines: [],
    });
    await db.insert(paymentSnapshots).values([snapshotId, priorId, unrelatedId].map(id => ({
      orgId, id, currency: "CAD", money: id === unrelatedId ? {} : money, lines: [], tax: {}, customerDetailsCiphertext: randomBytes(32),
    })));
    await db.insert(subscriptionCycleCharges).values({
      ...binding, orgId, id: randomUUIDv7(), contractId, cycleIndex: 0, idempotencyKey: "cycle", snapshotId, claimState: "ready", billingRevision: 1,
    });
    await db.transaction(tx => redactCustomer(tx, orgId, customerId, { by: "test", reason: null }, true, now));
    const [method] = await db.select().from(customerPaymentMethods).where(eq(customerPaymentMethods.id, saved.id));
    assert.equal(method.mitEligible, false);
    assert.ok(method.revokedAt);
    await assert.rejects(read(saved.id), /unavailable/);
    await assert.rejects(save(), /active customer/);
    const snapshots = await db.select().from(paymentSnapshots);
    assert.equal(snapshots.length, 3);
    for (const snapshot of snapshots) {
      if (snapshot.id === unrelatedId) assert.ok(snapshot.customerDetailsCiphertext);
      else {
        assert.equal(snapshot.customerDetailsCiphertext, null);
        assert.deepEqual(snapshot.erasedAt, now);
        assert.deepEqual(snapshot.money, money);
      }
    }
    assert.equal((await db.select().from(subscriptionCycleCharges))[0].idempotencyKey, "cycle");
  });
});

test("shop destruction scrubs vaulted and Stripe references only for its own shop", async t => {
  const { admin: { db, pool }, orgId, otherOrg, customerId, binding, save, read } = await setup(t);
  const saved = await save();
  const contractId = randomUUIDv7();
  await db.insert(subscriptionContracts).values({
    orgId, id: contractId, ...binding, legacyId: 10n, status: "active", currency: "CAD", customerPaymentMethodId: saved.id,
    providerCustomerId: saved.providerCustomerId, providerPaymentMethodId: saved.providerPaymentMethodId, stripePaymentMethodId: "pm_old",
    billingInterval: "MONTH", billingIntervalCount: 1, deliveryInterval: "MONTH", deliveryIntervalCount: 1, lines: [],
  });
  await db.insert(customers).values({ orgId: otherOrg, id: customerId, legacyId: 101n, email: "other@example.com" });
  const stripeId = randomUUIDv7();
  await db.insert(customerPaymentMethods).values([orgId, otherOrg].map(shop => ({
    orgId: shop, id: stripeId, customerId, stripePaymentMethodId: "pm_saved", stripeCustomerId: "cus_saved",
    brand: "Visa", last4: "4242", expMonth: 1, expYear: 2028, createdAt: now, updatedAt: now,
    revokedAt: shop === orgId ? now : null, revokedReason: shop === orgId ? "MANUALLY_REVOKED" as const : null,
  })));
  // Simulate a future reason in this disposable database. Migration 0735 only allows MANUALLY_REVOKED.
  await pool.query("alter table base.cm__customer_payment_methods drop constraint cm__customer_payment_methods_revoked_reason_check");
  await pool.query("update base.cm__customer_payment_methods set revoked_reason = 'PROVIDER_REVOKED' where org_id = $1 and id = $2", [orgId, stripeId]);
  const methods = () => db.select().from(customerPaymentMethods).orderBy(customerPaymentMethods.orgId, customerPaymentMethods.id);
  const destroy = () => db.transaction(tx => destroyShopDeks(tx, orgId));
  await destroy();
  const rows = await methods();
  const method = rows.find(row => row.id === saved.id)!;
  assert.ok(method.revokedAt);
  assert.equal(method.revokedReason, "MANUALLY_REVOKED");
  assert.equal(method.mitEligible, false);
  assert.equal(method.providerPaymentMethodId, `destroyed:${saved.id}`);
  assert.deepEqual([method.providerMandateRef, method.networkTxId, method.schemeRef, method.stripePaymentMethodId], [null, null, null, null]);
  await assert.rejects(read(saved.id), /unavailable/);
  const stripe = rows.find(row => row.orgId === orgId && row.id === stripeId)!;
  assert.equal(stripe.stripePaymentMethodId, `destroyed:${stripeId}`);
  assert.equal(stripe.providerPaymentMethodId, null);
  assert.deepEqual(stripe.revokedAt, now);
  assert.equal(stripe.revokedReason, "PROVIDER_REVOKED");
  const other = rows.find(row => row.orgId === otherOrg)!;
  assert.equal(other.stripePaymentMethodId, "pm_saved");
  assert.equal(other.revokedAt, null);
  const [contract] = await db.select().from(subscriptionContracts);
  assert.equal(contract.providerPaymentMethodId, `destroyed:${contractId}`);
  assert.equal(contract.stripePaymentMethodId, null);
  await destroy();
  assert.deepEqual(await methods(), rows);
});
