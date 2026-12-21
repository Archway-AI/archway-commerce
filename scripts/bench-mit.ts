import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { seedShop } from "../src/checkout/test-support.ts";
import type { Db } from "../src/db/client.ts";
import { withOrg } from "../src/db/org-scope.ts";
import { checkouts, customers, sellingPlans, sellingPlanGroups, subscriptionCycleCharges } from "../src/db/schema.ts";
import { mailingAddress } from "../src/orders/address.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../src/payments/accounts.ts";
import type { PaymentGatewayPort, Route } from "../src/payments/port.ts";
import { commitDraft, editDraft, openNewDraft } from "../src/subscriptions/drafts.ts";
import { recordPaymentConsent } from "../src/subscriptions/mit-consent.ts";
import { runDueMitCycles } from "../src/subscriptions/mit-scheduler.ts";
import { success } from "../src/subscriptions/p2c-support.ts";
import { saveVaultedPaymentMethod } from "../src/subscriptions/payment-methods.ts";
import { noneTaxProvider, type TaxProviderPort } from "../src/tax/port.ts";

export async function benchMit(db: Db, measure: (name: string, n: number, fn: () => Promise<void>) => Promise<void>, admin: Db) {
  const count = 32;
  const { orgId, A } = await seedShop(admin, { stockA: count });
  const account = await registerPaymentAccount(admin, orgId, { paymentProvider: "adyen", merchantRef: "test", accepting: true, live: false });
  const merchant = await registerMerchantAccount(admin, orgId, { providerAccountId: account.id, externalRef: "test" });
  const route: Route = { orgId, paymentProvider: "adyen", accountId: account.id, merchantAccountId: merchant.id, live: false };
  const groupId = randomUUID(), sellingPlanId = randomUUID();
  const monthly = { billingInterval: "MONTH", billingIntervalCount: 1, deliveryInterval: "MONTH", deliveryIntervalCount: 1 } as const;
  await admin.insert(sellingPlanGroups).values({ orgId, id: groupId, legacyId: 1n, name: "Subscriptions" });
  await admin.insert(sellingPlans).values({ orgId, id: sellingPlanId, groupId, legacyId: 1n, name: "Monthly", trialDays: 14, ...monthly });
  const signup = new Date("2027-03-01T12:00:00Z"), now = new Date("2027-03-15T12:00:00Z");
  for (let i = 1; i <= count; i++) {
    const customerId = randomUUID();
    const draft = await withOrg(orgId, () => db.transaction(async tx => {
      await tx.insert(customers).values({ orgId, id: customerId, legacyId: BigInt(i), email: `mit${i}@example.com` });
      const consent = await recordPaymentConsent(tx, orgId, {
        customerId, version: "v1", scope: "mit", textHash: "a".repeat(64), acceptedAt: signup,
      });
      const method = await saveVaultedPaymentMethod(tx, orgId, route, {
        customerId, consentId: consent.id, verified: true, verifiedAt: signup, providerCustomerId: `shopper${i}`,
        providerPaymentMethodId: `card${i}`, providerMandateRef: `mandate${i}`, brand: "visa", last4: "4242", expMonth: 12, expYear: 2035,
      });
      const draft = await openNewDraft(tx, orgId, {
        customerId, billingEngine: "archway_mit", currency: "CAD", paymentMethodId: method.id, nextBillingAt: now.toISOString(),
        ...monthly, note: null, deliveryPriceMinor: "500", deliveryMethod: { title: "Ground", address: mailingAddress({
          name: "A Customer", address1: "1 Test St", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 2T6",
        })! },
      }, signup);
      await editDraft(tx, orgId, draft.id, { op: "line_add", line: { sellingPlanId, variantId: A.id, quantity: 1, unitMinor: "2000" } }, signup);
      return draft;
    }));
    await commitDraft(db, undefined, orgId, draft.id, randomUUID(), undefined, signup);
  }
  let quotes = 0, charges = 0, sales = 0;
  const tax: TaxProviderPort = {
    ...noneTaxProvider, id: "stripe_tax",
    async calculateTax(request) {
      quotes++;
      await delay(25);
      return { ok: true, value: { calculationId: request.key, taxMinor: 0n, expiresAt: null } };
    },
    async commitSaleTax(request) {
      sales++;
      await delay(25);
      return { ok: true, value: { transactionId: request.key, taxMinor: 0n } };
    },
  };
  const unsupported = (): never => { throw new Error("Unexpected gateway operation"); };
  const gateway: PaymentGatewayPort = {
    route, capabilities: { supportsHostedCheckout: false, supportsEmbeddedElements: false, supportsVaultMit: true, supportsAsyncMethods: false,
      supportsManualCapture: false, supportsDisputeEvidence: false, supportsPayoutSync: false, supportsPartialRefunds: false, supportedCurrencies: ["CAD"] },
    minimum: unsupported, createSession: unsupported, retrieveSessionStatus: unsupported, expireSession: unsupported, confirm: unsupported,
    retrievePayment: unsupported, findOperation: unsupported, capture: unsupported, void: unsupported, refund: unsupported, vault: unsupported, submitEvidence: unsupported,
    async chargeMit(request) {
      charges++;
      await delay(25);
      return { ok: true, value: success(request) };
    },
  };
  await measure("MIT", count, () => runDueMitCycles(db, orgId, new Map([[merchant.id, gateway]]), now, tax));
  assert.deepEqual([quotes, charges, sales], [count, count, count]);
  const claims = await admin.select().from(subscriptionCycleCharges).where(eq(subscriptionCycleCharges.orgId, orgId));
  const receipts = await admin.select().from(checkouts).where(eq(checkouts.orgId, orgId));
  assert.equal(new Set(claims.filter(c => c.claimState === "paid").map(c => c.contractId)).size, count);
  assert.equal(new Set(receipts.map(c => c.taxTransactionId).filter(Boolean)).size, count);
}
