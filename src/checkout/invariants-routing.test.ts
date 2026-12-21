import assert from "node:assert/strict";
import { test } from "node:test";
import { orderWorld } from "../orders/test-support.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { placeOrder } from "./invariants-cross-row-test-support.ts";
import { checkInvariants } from "./invariants.ts";

test("order_single_settled_sale detects a second gateway settlement across MIDs", async t => {
  const w = await orderWorld("inv_routing");
  t.after(() => w.done());
  const { orgId } = w.shop;
  const order = await placeOrder(w, [{ variant: w.shop.B, quantity: 1 }]);
  const violations = async () => (await checkInvariants(w.t.pool)).filter(v => v.invariant === "order_single_settled_sale");
  assert.deepEqual(await violations(), []);
  const account = await registerPaymentAccount(w.t.db, orgId, { paymentProvider: "braintree", merchantRef: "second", live: false, accepting: true });
  const merchant = await registerMerchantAccount(w.t.db, orgId, { providerAccountId: account.id, externalRef: "second" });
  const insert = `insert into base.cm__payment_transactions (org_id, id, order_id, provider, provider_account_id, merchant_account_id,
    kind, status, amount_minor, currency, provider_event_id, provider_object_id, provider_payment_id)
    values ($1, gen_random_uuid(), $2, 'braintree', $3, $4, 'sale', $5, 100, 'CAD', $6, $6, $6)`;
  const route = [orgId, order.id, account.id, merchant.id];
  await w.t.pool.query(insert, [...route, "failed", "attempt"]);
  assert.deepEqual(await violations(), []);
  await w.t.pool.query(insert, [...route, "succeeded", "exchange:1"]);
  assert.deepEqual(await violations(), []);
  await w.t.pool.query(insert, [...route, "succeeded", "settlement"]);
  assert.deepEqual((await violations()).map(v => v.ref), [orgId + "/" + order.id]);
});
