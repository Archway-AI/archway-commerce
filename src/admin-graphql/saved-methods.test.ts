import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { customerPaymentMethods, outbox, paymentConsents } from "../db/schema.ts";
import { deliverEmails, settleBackgroundEmails } from "../email/deliver.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { adminGid } from "./gids.ts";

async function call(w: OrderWorld, query: string, variables: Json, key = randomUUID()) {
  const response = await w.app.request("/admin/api/2026-10/graphql.json", {
    method: "POST", headers: { "x-shopify-access-token": ADMIN_TOKEN, "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ query, variables }),
  });
  assert.equal(response.status, 200);
  const body = await response.json() as Json;
  assert.equal(body.errors, undefined, JSON.stringify(body.errors));
  return body.data;
}

const read = `query($id: ID!, $revoked: Boolean) {
  customerPaymentMethod(id: $id, showRevoked: $revoked) {
    id revokedAt customer { id }
    mandates(first: 3) { nodes { id createdAt resourceId resourceType } }
    instrument { ... on CustomerCreditCard { lastDigits expiryYear } }
  }
  node(id: $id) { ... on CustomerPaymentMethod { id } }
}`;
const send = `mutation($id: ID!, $email: EmailInput) {
  request: customerPaymentMethodSendUpdateEmail(customerPaymentMethodId: $id, email: $email) {
    customer { id } userErrors { field message }
  }
}`;

test("a payment method request uses the selected card once, even when the customer saved another later", async t => {
  const w = await orderWorld("selectedmethod");
  t.after(async () => { await settleBackgroundEmails(); await w.done(); });
  const email = "subscriber@example.com";
  const result = await w.ok("POST", "/customers", { email }, 201);
  const customerId = (result.customer ?? result).id;
  const orgId = w.shop.orgId;
  const consentId = randomUUID();
  await w.db.insert(paymentConsents).values({
    orgId, id: consentId, customerId, scope: "mit", version: "v1", textHash: "a".repeat(64), acceptedAt: new Date("2026-01-01T00:00:00Z"),
  });
  const methods = ["1234", "5678"].map((last4, i) => ({
    orgId, id: randomUUID(), customerId, brand: "Visa", last4, stripePaymentMethodId: "pm_saved_" + i,
    consentId: i ? null : consentId, mitEligible: i === 0,
    stripeCustomerId: "cus_saved", expMonth: 3, expYear: 2032, createdAt: new Date(2026, 0, i + 1), updatedAt: new Date(),
  }));
  await w.db.insert(customerPaymentMethods).values(methods);
  const [id, other] = methods.map(m => adminGid("CustomerPaymentMethod", m.id));
  const first = await call(w, read, { id });
  assert.deepEqual(first.node, { id });
  assert.deepEqual(first.customerPaymentMethod.instrument, { lastDigits: "1234", expiryYear: 2032 });
  assert.deepEqual(first.customerPaymentMethod.mandates.nodes, [{ id, createdAt: "2026-01-01T00:00:00Z", resourceType: "CREDENTIAL_ON_FILE", resourceId: null }]);
  assert.deepEqual((await call(w, read, { id: other })).customerPaymentMethod.mandates.nodes, []);
  await w.db.update(paymentConsents).set({ revokedAt: new Date() }).where(and(eq(paymentConsents.orgId, orgId), eq(paymentConsents.id, consentId)));
  assert.deepEqual((await call(w, read, { id })).customerPaymentMethod.mandates.nodes, []);
  const customer = first.customerPaymentMethod.customer;
  const key = randomUUID();
  const notices = () => w.db.select().from(outbox).where(and(eq(outbox.orgId, orgId), eq(outbox.topic, "customer_payment_methods/update_requested")));
  const rejected = await call(w, send, { id, email: { to: "other@example.com" } });
  assert.deepEqual(rejected.request.userErrors[0].field, ["email", "to"]);
  assert.equal((await notices()).length, 0);
  for (let i = 0; i < 2; i++) assert.deepEqual((await call(w, send, { id }, key)).request, { customer, userErrors: [] });
  assert.equal((await call(w, send, { id: other }, key)).request.userErrors.length, 1);
  await settleBackgroundEmails();
  await deliverEmails(w.db, w.email);
  assert.deepEqual((await notices()).map(n => (n.payload as Json).payment_method_id), [methods[0].id]);
  const sent = w.mailbox.sent.filter(m => m.to === email && /update your payment method/i.test(m.subject));
  assert.equal(sent.length, 1);
  assert.match(sent[0].html, /1234/);
  assert.doesNotMatch(sent[0].html, /5678/);
  await w.db.update(customerPaymentMethods).set({ revokedAt: new Date(), revokedReason: "MANUALLY_REVOKED" })
    .where(and(eq(customerPaymentMethods.orgId, orgId), eq(customerPaymentMethods.id, methods[0].id)));
  assert.deepEqual(await call(w, read, { id }), { customerPaymentMethod: null, node: null });
  assert.ok((await call(w, read, { id, revoked: true })).customerPaymentMethod.revokedAt);
  assert.equal((await call(w, send, { id })).request.userErrors.length, 1);
  assert.equal((await notices()).length, 1);
});
