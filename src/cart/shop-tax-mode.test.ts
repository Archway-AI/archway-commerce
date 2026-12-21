// shopTaxMode: the shop's own tax mode, taken from the pricing inputs a request already read instead of reading the shop again. It must be the
// stored mode in every case, the tax-exempt signed-in buyer of a Stripe Tax shop included (whose cart's effective mode is "none").
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { testDatabase, seedShop } from "../checkout/test-support.ts";
import { loadPricingInputs } from "../pricing/load.ts";
import { shopTaxMode } from "./cart.ts";

describe("shopTaxMode", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let orgId: string;
  const customerId = randomUUID();
  const sessionId = randomUUID();
  before(async () => {
    t = await testDatabase("shoptax");
    ({ orgId } = await seedShop(t.db));
    await t.pool.query("insert into base.cm__customers (org_id, id, legacy_id, email, tax_exempt) values ($1, $2, 7001, 'exempt@example.com', true)", [orgId, customerId]);
    await t.pool.query(`insert into base.cm__customer_tokens (org_id, id, session_id, customer_id, client_id, access_sha256, refresh_sha256, access_expires_at, refresh_expires_at)
      values ($1, $2, $3, $4, 'test', $5, $6, now() + interval '1 hour', now() + interval '1 day')`, [orgId, randomUUID(), sessionId, customerId, randomUUID(), randomUUID()]);
  });
  after(() => t.drop());

  const cart = (signedIn: boolean) => ({
    buyerEmail: signedIn ? "exempt@example.com" : null, verifiedCustomerId: signedIn ? customerId : null, verifiedSessionId: signedIn ? sessionId : null,
    buyerCountry: "CA", deliveryAddress: null,
  });

  for (const mode of ["none", "stripe_tax"] as const) {
    for (const signedIn of [false, true]) {
      test(`a ${mode} shop, ${signedIn ? "a tax-exempt signed-in buyer" : "an anonymous buyer"}: the stored mode`, async () => {
        await t.pool.query("update base.cm__shops set tax_mode = $2 where org_id = $1", [orgId, mode]);
        const inputs = await loadPricingInputs(t.db, orgId, cart(signedIn));
        assert.equal(shopTaxMode(inputs), mode);
        // The case the rule exists for: the cart's own mode is "none" while the shop's is Stripe Tax.
        if (mode === "stripe_tax" && signedIn) assert.deepEqual([inputs.taxMode, inputs.taxExemptCustomerId], ["none", customerId]);
      });
    }
  }
});
