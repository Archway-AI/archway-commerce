// REV-05: erasing a customer also erases the copies of their data kept as the parameters of the governed requests that imported them.
// The audit digest and the decision record stay; the personal fields do not. Real app, real Postgres.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";

const PII = /ada@example\.com|Ada|Lovelace|\+1 555 0100|12 Analytical St/;

describe("erasure and the approval history", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("erasehist"); });
  after(async () => { await s.dropAll(); });

  test("after a customer is redacted no request keeps their imported contact data, and the audit digest and the receipts stay (REV-05)", async () => {
    const made = await s.ok("POST", "/customers", { email: "ada@example.com", firstName: "Ada", lastName: "Lovelace", phone: "+1 555 0100" }, 201);
    const customerId = String(made.customer?.id ?? made.id);
    await s.ok("PATCH", `/customers/${customerId}`, { expectedVersion: 1, email: "ada@example.com", firstName: "Ada", lastName: "Lovelace" });
    await s.ok("POST", "/orders/import", {
      sourceIdentifier: "eh-1", email: "ada@example.com", phone: "+1 555 0100", currency: "CAD", processedAt: "2026-01-02T03:04:05Z", financialStatus: "PAID",
      shippingAddress: { firstName: "Ada", lastName: "Lovelace", address1: "12 Analytical St", city: "London", countryCode: "GB", zip: "N1 1AA" },
      lineItems: [{ title: "Mug", quantity: 1, priceMinor: 1000 }], totalMinor: 1000,
    }, 201);
    const before = await s.t_pool_rows("select id, params::text as p, params_sha256 from base.cm__gov_requests where action in ('cm.customer.create','cm.customer.update','cm.order.import')");
    assert.ok(before.length >= 3 && before.some((r) => PII.test(r.p)), "the requests hold the contact data before erasure");

    await s.ok("POST", `/customers/${customerId}/privacy/redact`, { by: "mike", force: true });

    const after = await s.t_pool_rows("select id, params::text as p, params_sha256, status from base.cm__gov_requests where action in ('cm.customer.create','cm.customer.update','cm.order.import')");
    assert.equal(after.length, before.length);
    for (const r of after) assert.equal(PII.test(r.p), false, `request ${r.id} still holds personal data: ${r.p.slice(0, 200)}`);
    assert.deepEqual(after.map((r) => r.params_sha256).sort(), before.map((r) => r.params_sha256).sort(), "the audit digest stays");
    for (const r of after) assert.equal(PII.test(JSON.stringify((await s.admin("GET", `/approvals/${r.id}`)).json)), false, "the approval history view shows none of it");
    assert.ok((await s.t_pool_rows("select 1 from base.cm__gov_receipts where request_id = $1", [after[0].id])).length >= 1, "the receipts stay");
  });
});
