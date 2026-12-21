// The reads m1/v1's subscription and bulk-code work makes on the pool, outside a transaction bound to its shop, see that shop's rows under a
// NOSUPERUSER NOBYPASSRLS role (db/activation/tenant_rls.sql) and none of another shop's. Rows are written on the admin handle.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { getBulkCreation } from "../admin/redeem-codes.ts";
import type { StripeEvent } from "../checkout/stripe.ts";
import { seedShop } from "../checkout/test-support.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { customerPaymentMethods, customers, discountCodes, discountRedeemCodeBulkCreations } from "../db/schema.ts";
import { paymentMethodStranger } from "./payment-methods.ts";

test("a bulk code job is read for its own shop under the restricted role, and not for another shop", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "boundreads_bulk");
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  const [discount] = await admin.db.select({ id: discountCodes.id }).from(discountCodes).where(eq(discountCodes.orgId, a.orgId)).limit(1);
  const id = randomUUID();
  await admin.db.insert(discountRedeemCodeBulkCreations).values({
    orgId: a.orgId, id, discountId: discount.id, codesCount: 0, importedCount: 0, failedCount: 0, done: true, codes: [],
  });

  assert.equal((await getBulkCreation(app.db, a.orgId, id))?.id, id);
  assert.equal(await getBulkCreation(app.db, b.orgId, id), undefined);
});

test("a detached card this shop saved is the shop's under the restricted role", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "boundreads_card");
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  const customerId = randomUUID();
  await admin.db.insert(customers).values({ orgId: a.orgId, id: customerId, legacyId: 9_001n, email: "saved-card@example.com" } as typeof customers.$inferInsert);
  const now = new Date();
  await admin.db.insert(customerPaymentMethods).values({
    orgId: a.orgId, id: randomUUID(), customerId, stripePaymentMethodId: "pm_saved", stripeCustomerId: "cus_saved",
    brand: "Visa", last4: "4242", expMonth: 12, expYear: 2030, createdAt: now, updatedAt: now,
  });
  const detached = {
    id: "evt_detached", type: "payment_method.detached",
    data: { object: { id: "pm_saved", type: "card", customer: null }, previous_attributes: { customer: "cus_saved" } },
  } as unknown as StripeEvent;

  assert.equal(await paymentMethodStranger(app.db, a.orgId, detached), null);
  assert.equal(await paymentMethodStranger(app.db, b.orgId, detached), "its payment method is not a card this shop saved");
});
