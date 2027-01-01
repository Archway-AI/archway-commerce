import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { bundleCreateInput, bundleUpdateInput } from "../bundles/input.ts";
import { policyInput } from "../content/blog.ts";
import { articleInput, blogInput } from "../content/editorial.ts";
import { customerInput, mediaInput, orderImportInput } from "../importer/input.ts";
import { adjustInput, transferCreateInput, transferReceiveInput, transferUpdateInput } from "../inventory/input.ts";
import { cancelInput } from "../orders/cancel.ts";
import { HoldError, parseHoldBody } from "../orders/holds.ts";
import { groupInput } from "../subscriptions/plans.ts";
import { collectionInput, pageInput, productInput, stockInput, variantInput, WriteError } from "./input.ts";
import { discountInput, rateInput, scheduledPriceInput, taxModeInput, zoneInput } from "./pricing-input.ts";

const UUID = "01950000-0000-7000-8000-000000000001";
const UUID2 = "01950000-0000-7000-8000-000000000002";

function expectUnknownField(fn: () => unknown, expectedField: string[]) {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof WriteError || err instanceof HoldError, `expected WriteError/HoldError, got ${String(err)}`);
    assert.equal(err.status, 400);
    assert.ok(err.userErrors?.length);
    assert.equal(err.userErrors[0].code, "UNKNOWN_FIELD");
    assert.deepEqual(err.userErrors[0].field, expectedField);
    return true;
  });
}

describe("strict input validation", () => {
  test("admin catalog and pricing parsers reject unknown top-level and nested fields with UNKNOWN_FIELD", () => {
    expectUnknownField(() => productInput({ title: "Tee", bogus: 1 }), ["bogus"]);
    expectUnknownField(() => productInput({ title: "Tee", seo: { title: "S", extra: true } }), ["seo", "extra"]);
    expectUnknownField(() => variantInput({ priceMinor: 100, options: [{ name: "Size", value: "M", extra: 1 }] }), ["options", "0", "extra"]);
    expectUnknownField(() => collectionInput({ title: "Summer", unknown: "x" }), ["unknown"]);
    expectUnknownField(() => pageInput({ title: "About", seo: { nope: 1 } }), ["seo", "nope"]);
    expectUnknownField(() => stockInput({ onHand: 5, reason: "correction", typo: 1 }), ["typo"]);
    expectUnknownField(() => discountInput({ title: "Sale", combinesWith: { product: true, unknown: false } }), ["combinesWith", "unknown"]);
    expectUnknownField(() => zoneInput({ name: "US", extra: true }), ["extra"]);
    expectUnknownField(() => rateInput({ name: "Ground", extra: true }), ["extra"]);
    expectUnknownField(() => scheduledPriceInput({ priceMinor: 100, bogus: 1 }), ["bogus"]);
    expectUnknownField(() => taxModeInput({ mode: "none", extra: 1 }), ["extra"]);
  });

  test("update parsers allow expectedVersion while still rejecting unknown fields", () => {
    assert.equal(productInput({ title: "Tee", expectedVersion: 2 }, { allow: ["expectedVersion"] }).title, "Tee");
    assert.equal(variantInput({ priceMinor: 100, expectedVersion: 2 }, { allow: ["expectedVersion"] }).priceMinor, 100n);
    assert.equal(discountInput({ title: "Sale", expectedVersion: 1 }, { allow: ["expectedVersion"] }).title, "Sale");
    assert.equal(stockInput({ onHand: 5, reason: "correction", expectedVersion: 3 }).onHand, 5);
    assert.equal(customerInput({ firstName: "Ada", expectedVersion: 1 }, { allow: ["expectedVersion"] }).firstName, "Ada");
    assert.equal(transferUpdateInput({ note: "ok", expectedVersion: 1 }).note, "ok");
    assert.equal(transferReceiveInput({ expectedVersion: 1 }).lineItems, undefined);
    assert.equal(groupInput({ name: "Monthly", expectedVersion: 1 }, false).name, "Monthly");
    expectUnknownField(() => productInput({ title: "Tee", expectedVersion: 2 }), ["expectedVersion"]);
    expectUnknownField(() => groupInput({ name: "Monthly", expectedVersion: 1 }, true), ["expectedVersion"]);
  });

  test("bundles, importer, inventory, subscriptions, blogs, holds and cancels reject unknown keys", () => {
    expectUnknownField(() => bundleCreateInput({ title: "Pack", components: [{ productId: UUID, quantity: 1, extra: 2 }] }), ["components", "0", "extra"]);
    expectUnknownField(() => bundleUpdateInput({ title: "Pack", expectedVersion: 1, extra: 1 }), ["extra"]);
    expectUnknownField(() => customerInput({ email: "a@b.com", emailMarketingConsent: { marketingState: "SUBSCRIBED", extra: 1 } }), ["emailMarketingConsent", "extra"]);
    expectUnknownField(() => orderImportInput({
      sourceIdentifier: "s1", email: "a@b.com", currency: "USD", processedAt: "2026-01-01T00:00:00Z", financialStatus: "PAID",
      lineItems: [{ title: "Item", quantity: 1, priceMinor: 100, bogus: 1 }], totalMinor: 100,
    }), ["lineItems", "0", "bogus"]);
    expectUnknownField(() => mediaInput({ media: [], extra: 1 }), ["extra"]);
    expectUnknownField(() => adjustInput({ reason: "correction", name: "on_hand", changes: [{ delta: 1, inventoryItemId: UUID, locationId: UUID2, bogus: 1 }] }), ["changes", "0", "bogus"]);
    expectUnknownField(() => transferCreateInput({ originLocationId: UUID, destinationLocationId: UUID2, lineItems: [{ inventoryItemId: UUID, quantity: 1 }], extra: 1 }), ["extra"]);
    expectUnknownField(() => groupInput({ name: "Sub", plans: [{ name: "P", billing: { interval: "MONTH", intervalCount: 1 }, trialDayz: 7 }] }, true), ["plans", "0", "trialDayz"]);
    expectUnknownField(() => blogInput({ title: "News", extra: 1 }), ["extra"]);
    expectUnknownField(() => articleInput({ blogId: UUID, title: "Post", vendor: "x" }), ["vendor"]);
    expectUnknownField(() => policyInput({ type: "REFUND_POLICY", body: "No refunds", extra: 1 }), ["extra"]);
    expectUnknownField(() => parseHoldBody({ resolution: "released", note: "ok", extra: 1 }), ["extra"]);
    expectUnknownField(() => cancelInput({ reason: "other", restock: true, extra: 1 }), ["extra"]);
  });

  test("assertKnownKeys ignores explicit null and undefined on unknown keys while rejecting non-null unknown values", () => {
    assert.equal(productInput({ title: "Tee", unusedNull: null, unusedUndef: undefined }).title, "Tee");
    assert.equal(collectionInput({ title: "Summer", ruleSet: null, redirectNewHandle: undefined }).title, "Summer");
    assert.equal(customerInput({ email: "a@b.com", bogusNull: null, bogusUndef: undefined }).email, "a@b.com");
    expectUnknownField(() => collectionInput({ title: "Summer", ruleSet: { appliedDisjunctively: false } }), ["ruleSet"]);
    expectUnknownField(() => customerInput({ email: "a@b.com", bogusValue: 123 }), ["bogusValue"]);
  });
});
