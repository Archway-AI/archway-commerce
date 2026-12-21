import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { checkoutDepsFromEnv } from "../checkout/config.ts";
import { withOrg } from "../db/org-scope.ts";
import { customerPaymentMethods, providerEvents } from "../db/schema.ts";
import { MAX_WEBHOOK_BODY_BYTES } from "../http/query-budget.ts";
import { settingsFromEnv, withShopSettings } from "../shop/settings.ts";
import { fixture } from "../subscriptions/p2c-support.ts";
import { webhookRoutes } from "../webhooks/stripe.ts";
import { registerMerchantAccount, registerPaymentAccount } from "./accounts.ts";
import { FakeBraintree } from "./fake-braintree.ts";

const credentials = { merchantId: "test", merchantAccountId: "test", publicKey: "fake_public", privateKey: "fake_private", environment: "sandbox" };
const fake = new FakeBraintree("test", "CAD");
const settings = { ...settingsFromEnv({}), braintree: credentials };
const dispute = `<dispute><id>claim</id><amount-disputed>123.45</amount-disputed><currency-iso-code>CAD</currency-iso-code>
  <merchant-account-id>test</merchant-account-id><transaction><id>sale</id></transaction></dispute>`;
const revocation = "<paypal-account><token>original</token><customer-id>shopper</customer-id></paypal-account>";
function body(kind: string, subject: string, offset = 0) {
  const timestamp = new Date(Date.now() + offset).toISOString();
  const xml = `<notification><timestamp type="datetime">${timestamp}</timestamp><kind>${kind}</kind><subject>${subject}</subject></notification>`;
  return new URLSearchParams(fake.signWebhook(xml)).toString();
}

test("Braintree SDK authenticates exact form fields, rejects duplicate or foreign input, and isolates expired notifications", async t => {
  const { db, orgId, route } = await fixture(t, "braintree");
  const app = webhookRoutes(db, checkoutDepsFromEnv({}, settings));
  const post = (form: string, contentType = "application/x-www-form-urlencoded") => withOrg(orgId, () =>
    withShopSettings(orgId, settings, () => app.request(`/webhooks/payments/braintree/${orgId}`, {
      method: "POST", body: form, headers: { "content-type": contentType },
    })));
  const receipts = () => withOrg(orgId, () => db.select().from(providerEvents));
  const methods = () => withOrg(orgId, () => db.select().from(customerPaymentMethods));
  const valid = body("dispute_opened", dispute);
  for (const input of ["", "bt_payload=x", "bt_signature=x", valid + "&bt_signature=x", valid + "&bt_payload=x"]) {
    assert.equal((await post(input)).status, 400);
  }
  assert.equal((await post(valid, "application/json")).status, 400);
  assert.equal((await post(body("dispute_opened", dispute.replace("123.45", "123.456")))).status, 400);
  assert.equal((await post(body("dispute_opened", dispute.replace("<id>sale</id>", "")))).status, 400);
  assert.equal((await post("x".repeat(MAX_WEBHOOK_BODY_BYTES + 1))).status, 413);
  assert.equal((await post(valid.replace("fake_public", "wrong"))).status, 401);
  assert.equal((await post(valid.replace("bt_payload=", "bt_payload=x"))).status, 401);
  assert.equal((await post(body("dispute_opened", dispute.replace("test", "foreign")))).status, 401);
  assert.equal((await post(body("dispute_opened", dispute, 301_000))).status, 401);
  assert.deepEqual(await receipts(), []);
  for (const response of await Promise.all([post(valid), post(valid)])) {
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "");
  }
  const rows = await receipts();
  assert.equal(rows.length, 1);
  const [first] = rows;
  assert.match(first.eventId, /^[a-f0-9]{64}$/);
  assert.equal(first.provider, "braintree");
  assert.equal(first.providerAccountId, route.accountId);
  assert.equal(first.merchantAccountId, route.merchantAccountId);
  assert.equal(first.providerPaymentId, "sale");
  assert.equal(first.providerDisputeId, "claim");
  assert.partialDeepStrictEqual(first.payload, { kind: "dispute", state: "open", amount: { minor: "12345", currency: "CAD" } });
  const kind = "payment_method_revoked_by_customer";
  assert.equal((await post(body(kind, revocation, -90_001_000))).status, 200);
  const old = (await receipts()).find(row => row.type === kind)!;
  assert.equal(old.terminalDisposition, "quarantined");
  assert.equal(old.processedAt, null);
  assert.equal((await methods())[0].mitEligible, true);
  const current = body(kind, revocation);
  assert.equal((await post(current)).status, 200);
  assert.equal((await post(current)).status, 200);
  const [method] = await methods();
  assert.equal(method.mitEligible, false);
  assert.equal(method.version, 2);
  const fresh = (await receipts()).find(row => row.type === kind && row.processedAt)!;
  assert.partialDeepStrictEqual(fresh.payload, { kind: "method", state: "revoked" });
  assert.doesNotMatch(JSON.stringify(await receipts()), /original|fake_private|bt_payload/);
  assert.deepEqual(await withOrg(randomUUID(), () => db.select().from(providerEvents)), []);
});

test("signed Braintree lifecycle notifications normalize only their supported facts", async t => {
  const { db, orgId } = await fixture(t, "braintree");
  const app = webhookRoutes(db, checkoutDepsFromEnv({}, settings));
  const transaction = `<transaction><id>sale</id><currency-iso-code>USD</currency-iso-code><amount>35.89</amount><type>sale</type></transaction>`;
  for (const [kind, subject, expected] of [
    ["dispute_under_review", dispute, { kind: "dispute", state: "open" }],
    ["dispute_won", dispute, { kind: "dispute", state: "won" }],
    ["dispute_lost", dispute, { kind: "dispute", state: "lost" }],
    ["dispute_expired", dispute, { kind: "dispute", state: "closed" }],
    ["transaction_settled", transaction, { kind: "payment", payment: { state: "paid", amount: { minor: "3589" } } }],
    ["transaction_settlement_declined", transaction, { kind: "payment", payment: { state: "declined" } }],
    ["transaction_settled", transaction.replace("<type>sale</type>", "<type>credit</type><refunded-transaction-id>prior</refunded-transaction-id>"),
      { kind: "refund", refund: { paymentId: "prior", status: "succeeded" } }],
    ["check", "<check>true</check>", { kind: "ignored" }],
  ] as const) {
    const response = await withOrg(orgId, () => withShopSettings(orgId, settings, () =>
      app.request(`/webhooks/payments/braintree/${orgId}`, {
        method: "POST", body: body(kind, subject), headers: { "content-type": "application/x-www-form-urlencoded; charset=UTF-8" },
      })));
    assert.equal(response.status, 200, kind);
    const receipt = (await withOrg(orgId, () => db.select().from(providerEvents))).find(row => row.type === kind && (row.payload as { kind: string }).kind === expected.kind)!;
    assert.partialDeepStrictEqual(receipt.payload, expected);
  }
});

test("Braintree verifies production receipts locally with dispatch disabled and binds them only to the production account", async t => {
  const { db, orgId, admin } = await fixture(t, "braintree");
  const production = { ...settings, braintree: { ...credentials, environment: "production" } };
  const old = process.env.ARCHWAY_ALLOW_LIVE_PAYMENTS;
  process.env.ARCHWAY_ALLOW_LIVE_PAYMENTS = "0";
  t.after(() => {
    if (old === undefined) delete process.env.ARCHWAY_ALLOW_LIVE_PAYMENTS;
    else process.env.ARCHWAY_ALLOW_LIVE_PAYMENTS = old;
  });
  const deps = checkoutDepsFromEnv({}, production);
  assert.equal(deps.braintreeLive, undefined);
  const app = webhookRoutes(db, deps);
  const send = () => withOrg(orgId, () => withShopSettings(orgId, production, () =>
    app.request(`/webhooks/payments/braintree/${orgId}`, {
      method: "POST", body: body("dispute_won", dispute), headers: { "content-type": "application/x-www-form-urlencoded" },
    })));
  assert.equal((await send()).status, 503);
  assert.deepEqual(await admin.select().from(providerEvents), []);
  const account = await registerPaymentAccount(admin, orgId, { paymentProvider: "braintree", merchantRef: "test", live: true });
  const merchant = await registerMerchantAccount(admin, orgId, { providerAccountId: account.id, externalRef: "test" });
  assert.equal((await send()).status, 200);
  const [receipt] = await admin.select().from(providerEvents);
  assert.equal(receipt.providerAccountId, account.id);
  assert.equal(receipt.merchantAccountId, merchant.id);
});
