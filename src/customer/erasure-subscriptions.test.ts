// An erased person's subscriptions lose the words they or staff typed on them. A line's attributes are what each renewal prints, so they go only
// once a contract can bill no more (cancelled or expired); a paused or failed one can start again. The contract's own attributes (db/0789, its
// orders' note_attributes) go from every contract and draft, as an order's attributes do.
import { registerBillingRoute } from "../subscriptions/test-support.ts";
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { subscriptionContracts, subscriptionDrafts } from "../db/schema.ts";
import { mailingAddress } from "../orders/address.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { erase, mk } from "./erasure-test-support.ts";

const line = (words: string) => ({
  lineId: randomUUIDv7(), variantId: randomUUIDv7(), productId: randomUUIDv7(), productTitle: "Book", variantTitle: "Default Title", sku: null, quantity: 2, unitMinor: "1500",
  requiresShipping: true, attributes: [{ key: "childName", value: words }], sellingPlanId: randomUUIDv7(), sellingPlanName: "Monthly",
});
type Status = "active" | "paused" | "failed" | "cancelled" | "expired";
let seq = 0;
async function contract(w: OrderWorld, route: Awaited<ReturnType<typeof registerBillingRoute>>, customerId: string, status: Status, words: string) {
  const id = randomUUIDv7();
  seq += 1;
  await w.db.insert(subscriptionContracts).values({
    ...route, orgId: w.shop.orgId, id, legacyId: BigInt(9000 + seq), customerId, status, currency: "CAD", stripeSubscriptionId: `sub_words_${seq}`,
    billingInterval: "MONTH", billingIntervalCount: 1, deliveryInterval: "MONTH", deliveryIntervalCount: 1, lines: [line(`line-${words}`)], note: `note-${words}`,
    customAttributes: [{ key: "gift_message", value: `attr-${words}` }],
  });
  return id;
}
async function draft(w: OrderWorld, contractId: string | null, words: string, extra: { status?: "open" | "committed"; customerId?: string } = {}) {
  const id = randomUUIDv7();
  await w.db.insert(subscriptionDrafts).values({
    orgId: w.shop.orgId, id, contractId, baseVersion: 1, status: extra.status ?? "open", committedAt: extra.status === "committed" ? new Date() : null, note: `dnote-${words}`, deliveryPriceMinor: 0n,
    lines: [line(`dline-${words}`)], removedLines: [line(`dremoved-${words}`)], customAttributes: [{ key: "gift_message", value: `dattr-${words}` }],
    deliveryMethod: contractId ? { address: mailingAddress({ address1: words })!, title: "Standard" } : null,
    proposal: extra.customerId ? { customerId: extra.customerId, currency: "CAD", nextBillingAt: "2027-01-01T00:00:00Z", paymentMethodId: randomUUIDv7(), billingInterval: "MONTH", billingIntervalCount: 1, deliveryInterval: "MONTH", deliveryIntervalCount: 1, deliveryMethod: null } : null,
  });
  return id;
}
const attributesOf = (lines: { attributes: unknown[] }[]) => lines.flatMap((l) => (l.attributes as { value: string }[]).map((a) => a.value));
const contractOf = async (w: OrderWorld, id: string) => (await w.t.pool.query("select note, lines, version, custom_attributes from base.cm__subscription_contracts where org_id = $1 and id = $2", [w.shop.orgId, id])).rows[0];
const draftOf = async (w: OrderWorld, id: string) => (await w.t.pool.query("select note, delivery_method, lines, removed_lines, custom_attributes from base.cm__subscription_drafts where org_id = $1 and id = $2", [w.shop.orgId, id])).rows[0];
/** A line without its words: the variant, quantity and price a renewal bills. */
const billed = (lines: Record<string, unknown>[]) => lines.map(({ attributes: _, ...rest }) => rest);

test("erasure removes subscription notes, and line attributes once nothing more will be made from them", async () => {
  const w = await orderWorld("erasuresubs");
  try {
    const me = await mk(w, "subs@zqr-subs.test", "Subs");
    const other = await mk(w, "other@zqr-subs.test", "Other");
    const route = await registerBillingRoute(w.db, w.shop.orgId);
    const made = {} as Record<Status, string>;
    for (const status of ["active", "paused", "failed", "cancelled", "expired"] as const) made[status] = await contract(w, route, me, status, status);
    const bystander = await contract(w, route, other, "cancelled", "bystander");
    const openOnActive = await draft(w, made.active, "open-active");
    const committedOnActive = await draft(w, made.active, "committed-active", { status: "committed" });
    const openOnCancelled = await draft(w, made.cancelled, "open-cancelled");
    const proposed = await draft(w, null, "proposed", { customerId: me });
    const otherDraft = await draft(w, bystander, "other-draft");
    const before = await contractOf(w, made.cancelled);
    const others = [await contractOf(w, bystander), await draftOf(w, otherDraft)];

    await erase(w, me);

    for (const status of ["active", "paused", "failed"] as const) {
      const c = await contractOf(w, made[status]);
      assert.equal(c.note, null, status);
      assert.deepEqual(attributesOf(c.lines), [`line-${status}`], `${status}: what a renewal prints stays`);
      assert.deepEqual(c.custom_attributes, [], `${status}: the contract's own attributes go, as an order's do`);
    }
    for (const status of ["cancelled", "expired"] as const) {
      const c = await contractOf(w, made[status]);
      assert.equal(c.note, null, status);
      assert.deepEqual(attributesOf(c.lines), [], status);
      assert.deepEqual(c.custom_attributes, [], status);
    }
    const after = await contractOf(w, made.cancelled);
    assert.deepEqual(billed(after.lines), billed(before.lines));
    assert.equal(after.version, before.version);
    assert.deepEqual(before.custom_attributes, [{ key: "gift_message", value: "attr-cancelled" }], "the setup gave the contract attributes");
    // Committing an open draft writes its lines over the contract's: it keeps what the contract keeps.
    const open = await draftOf(w, openOnActive);
    assert.equal(open.note, null);
    assert.equal(open.delivery_method, null);
    assert.deepEqual(open.custom_attributes, []);
    assert.deepEqual([...attributesOf(open.lines), ...attributesOf(open.removed_lines)], ["dline-open-active", "dremoved-open-active"]);
    for (const id of [committedOnActive, openOnCancelled, proposed]) {
      const d = await draftOf(w, id);
      assert.equal(d.note, null);
      assert.equal(d.delivery_method, null);
      assert.deepEqual(d.custom_attributes, []);
      assert.deepEqual([...attributesOf(d.lines), ...attributesOf(d.removed_lines)], []);
      assert.equal(d.lines[0].unitMinor, "1500");
      assert.equal(d.removed_lines[0].quantity, 2);
    }
    assert.deepEqual([await contractOf(w, bystander), await draftOf(w, otherDraft)], others);
  } finally { await w.done(); }
});
