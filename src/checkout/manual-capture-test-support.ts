import { withOrg } from "../db/org-scope.ts";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { shops } from "../db/schema.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { FakeStripe, fakeDeps, seedShop, sessionObject, testApp, testDatabase } from "./test-support.ts";

export class ManualStripe extends FakeStripe {
  captured: number[] = [];
  loseResponse = false;
  delaySettlement = false;
  status = "requires_capture";
  capturable = 0;
  session?: ReturnType<typeof sessionObject>;
  captureBefore: number | undefined = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 5;

  authorize(session: ReturnType<typeof sessionObject>) {
    assert.equal(this.sessions.get(session.id)?.params.payment_intent_data?.capture_method, "manual");
    this.complete(session.id, "unpaid");
    this.session = session;
    this.listedSessions = [{ ...session, livemode: false }];
    this.capturable = session.amount_total;
  }

  override async retrievePaymentIntent(id: string) {
    assert.equal(this.session?.payment_intent, id);
    const session = this.session!;
    return { ...await super.retrievePaymentIntent(id), status: this.status, livemode: false, metadata: session.metadata,
      amount_received: this.status === "succeeded" ? this.captured.at(-1) : 0,
      amount: session.amount_total, amount_capturable: this.capturable, currency: session.currency,
      capture_before: this.captureBefore, latest_charge: "ch_manual" };
  }

  async capturePaymentIntent(id: string, params: { amount_to_capture?: number } | undefined, key: string) {
    assert.equal(id, this.session?.payment_intent);
    assert.equal(this.status, "requires_capture");
    assert.ok(key);
    const amount = params?.amount_to_capture ?? this.capturable;
    assert.ok(Number.isSafeInteger(amount) && amount > 0 && amount <= this.capturable);
    this.captured.push(amount);
    this.status = this.delaySettlement ? "processing" : "succeeded";
    this.capturable = 0;
    if (this.loseResponse) throw Object.assign(new Error("Timeout"), { type: "StripeConnectionError" });
    const session = this.session!;
    return { id, livemode: false, metadata: session.metadata, status: this.status, amount: session.amount_total,
      amountReceived: amount, currency: session.currency, chargeId: "ch_manual" };
  }
}

export async function setup(t: TestContext, shared?: Awaited<ReturnType<typeof testDatabase>>) {
  const database = shared ?? await testDatabase("manual_checkout");
  if (!shared) t.after(() => database.drop());
  const { db, pool } = database;
  const shop = await seedShop(db);
  const { orgId } = shop;
  const stripe = new ManualStripe();
  const parent = await withOrg(orgId, () => registerPaymentAccount(db, orgId, { paymentProvider: "stripe", merchantRef: `acct_Manual_${orgId.slice(0, 8)}`, live: false, accepting: true }));
  const child = await withOrg(orgId, () => registerMerchantAccount(db, orgId, { providerAccountId: parent.id, externalRef: parent.merchantRef, isDefault: true }));
  await db.update(shops).set({ captureMethod: "manual", defaultPaymentProvider: "stripe", defaultPaymentAccountId: parent.id }).where(eq(shops.orgId, orgId));
  const deps = fakeDeps(stripe, { paymentMethodConfiguration: "pmc_Test" });
  const app = testApp(db, deps);
  return { db, pool, stripe, app, shop, orgId, deps, parent, child };
}
