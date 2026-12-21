import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import { seedShop } from "../checkout/test-support.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { customers, sellingPlans, sellingPlanGroups } from "../db/schema.ts";
import { mailingAddress } from "../orders/address.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import type { PaymentGatewayPort, Payment, Route } from "../payments/port.ts";
import { changeContract } from "./contracts.ts";
import { commitDraft, editDraft, openNewDraft } from "./drafts.ts";
import { recordPaymentConsent } from "./mit-consent.ts";
import { saveVaultedPaymentMethod } from "./payment-methods.ts";

type Request = Parameters<PaymentGatewayPort["chargeMit"]>[0];
export function success(request: Request): Payment {
  return { state: "paid", checkoutId: request.checkoutId, amount: request.amount, sessionId: null, chargeId: null, paymentId: "pay_" + request.key };
}

export async function fixture(t: TestContext, paymentProvider: "adyen" | "braintree" | "nmi" | "authorizenet" = "adyen") {
  const old = process.env.ARCHWAY_SECRETS_KEY;
  t.after(() => { if (old === undefined) delete process.env.ARCHWAY_SECRETS_KEY; else process.env.ARCHWAY_SECRETS_KEY = old; });
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  const { admin, app: { db } } = await restrictedTestDatabase(t, "p2c", { max: 8 });
  const shop = await seedShop(admin.db, { stockA: 10 });
  const { orgId } = shop;
  const customerId = randomUUID();
  await admin.db.insert(customers).values({ orgId, id: customerId, legacyId: 11n, email: "mit@example.com" });
  const account = await registerPaymentAccount(admin.db, orgId, { paymentProvider, merchantRef: "test", accepting: true, live: false });
  const merchant = await registerMerchantAccount(admin.db, orgId, { providerAccountId: account.id, externalRef: "test" });
  const route: Route = { orgId, paymentProvider, accountId: account.id, merchantAccountId: merchant.id, live: false };
  await admin.pool.query(readFileSync(new URL("../../db/activation/tenant_rls.sql", import.meta.url), "utf8"));
  const now = new Date("2027-03-15T12:00:00Z");
  const signup = new Date("2027-03-01T12:00:00Z");
  const consent = await withOrg(orgId, () => db.transaction(tx => recordPaymentConsent(tx, orgId, {
    customerId, version: "v1", scope: "mit", textHash: "a".repeat(64), acceptedAt: signup,
  })));
  const save = (providerPaymentMethodId: string, verifiedAt = signup) => withOrg(orgId, () => db.transaction(tx =>
    saveVaultedPaymentMethod(tx, orgId, route, { customerId, consentId: consent.id, verified: true, verifiedAt,
      providerCustomerId: "shopper", providerPaymentMethodId, providerMandateRef: "mandate", networkTxId: "network",
      schemeRef: "scheme", brand: "visa", last4: "4242", expMonth: 12, expYear: 2035 })));
  const method = await save("original");
  const draft = await withOrg(orgId, () => db.transaction(async tx => {
    const groupId = randomUUID(), sellingPlanId = randomUUID();
    await tx.insert(sellingPlanGroups).values({ orgId, id: groupId, legacyId: 1n, name: "Subscriptions" });
    await tx.insert(sellingPlans).values({ orgId, id: sellingPlanId, groupId, legacyId: 1n, name: "Monthly", trialDays: 14,
      billingInterval: "MONTH", billingIntervalCount: 1, deliveryInterval: "MONTH", deliveryIntervalCount: 1 });
    const d = await openNewDraft(tx, orgId, {
      customerId, billingEngine: "archway_mit", currency: "CAD", paymentMethodId: method.id, nextBillingAt: now.toISOString(),
      billingInterval: "MONTH", billingIntervalCount: 1, deliveryInterval: "MONTH", deliveryIntervalCount: 1,
      note: null, deliveryPriceMinor: "500", deliveryMethod: { title: "Ground", address: mailingAddress({
        name: "A Customer", address1: "1 Test St", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 2T6",
      })! },
    }, signup);
    await editDraft(tx, orgId, d.id, { op: "line_add", line: { sellingPlanId, variantId: shop.A.id, quantity: 1, unitMinor: "2000" } }, signup);
    return d;
  }));
  const contract = await commitDraft(db, undefined, orgId, draft.id, randomUUID(), undefined, signup);
  const change = (action: Parameters<typeof changeContract>[3], at = signup) => changeContract(db, undefined, orgId, action,
    { customerId, contractId: contract.id, by: "admin", requestId: randomUUID() }, at);
  const requests: Request[] = [];
  const unsupported = (): never => { throw new Error("Unexpected gateway operation"); };
  const gateway: PaymentGatewayPort = {
    route, capabilities: { supportsHostedCheckout: false, supportsEmbeddedElements: false, supportsVaultMit: true, supportsAsyncMethods: false,
      supportsManualCapture: false, supportsDisputeEvidence: false, supportsPayoutSync: false, supportsPartialRefunds: false, supportedCurrencies: ["CAD"] },
    minimum: unsupported, createSession: unsupported, retrieveSessionStatus: unsupported, expireSession: unsupported, confirm: unsupported,
    retrievePayment: unsupported, findOperation: unsupported, capture: unsupported, void: unsupported, refund: unsupported, vault: unsupported, submitEvidence: unsupported,
    async chargeMit(request) { requests.push(request); return { ok: true, value: success(request) }; },
  };
  return { db, admin: admin.db, orgId, customerId, contract, consent, shop, route, now, signup, gateway, change, save, requests };
}
