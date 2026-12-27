// Split shipping (db/0893): a cart whose shipped lines sit in two shipping profiles has one delivery group per profile, each priced with all of
// its own rates, and the shopper picks one rate per group. The engine charges the picked rates as one combined rate. A cart in one profile
// keeps its flat list of rates, however many there are (SHIP-14).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { priceCart } from "../cart/pricing.ts";
import type { PriceContext, PriceLine } from "../cart/pricing.ts";
import type { EngineZone } from "../pricing/engine.ts";
import type { ShippingOffer } from "../db/schema.ts";
import { shippingLinesOf } from "../orders/shipping-lines.ts";
import { sessionParams } from "../checkout/start.ts";
import type { Created } from "../checkout/start.ts";
import { GENERAL_GROUP } from "./multi-profile.ts";
import { cartDeliveryGroups, ONE_GROUP, pickedShippingMinor } from "../cart/delivery-groups.ts";

const FRAGILE = "0190f000-0000-7000-8000-00000000f001";
const rate = (id: string, name: string, amountMinor: bigint, position: number) => ({ id, name, kind: "flat" as const, amountMinor, position });
const zones: EngineZone[] = [
  { id: "z-general", name: "US", countries: ["US"], rates: [rate("r-std", "Standard", 1000n, 0), rate("r-exp", "Express", 2500n, 1)] },
  { id: "z-fragile", name: "US fragile", countries: ["US"], profileId: FRAGILE, rates: [rate("r-fstd", "Standard", 700n, 0), rate("r-night", "Overnight", 4000n, 1)] },
];
const tee: PriceLine = { id: "line-tee", quantity: 1, unitMinor: 2000n, productId: "p-tee", requiresShipping: true };
const mug: PriceLine = { id: "line-mug", quantity: 2, unitMinor: 1500n, productId: "p-mug", requiresShipping: true };
const card: PriceLine = { id: "line-card", quantity: 1, unitMinor: 500n, productId: "p-card", requiresShipping: false };
const context = (extra: Partial<PriceContext> = {}): PriceContext => ({
  destination: { country: "US", region: "NY" },
  shipping: { zones, pickup: [], productProfiles: { "p-mug": FRAGILE } },
  now: new Date("2026-12-01T00:00:00Z"),
  ...extra,
});
const offered = (p: ReturnType<typeof priceCart>) => p.engine.shipping.options.map((o) => [o.title, o.amountMinor]);

describe("delivery groups across shipping profiles", () => {
  test("a mixed cart has one group per profile, each with all of its own rates, and charges each group's cheapest by default", () => {
    const priced = priceCart([tee, mug, card], [], "USD", context());
    assert.deepEqual(priced.deliveryGroups?.map((g) => [g.key, g.profileId, g.lineIds, g.options.map((o) => [o.title, o.amountMinor]), g.selectedId]), [
      [GENERAL_GROUP, null, ["line-tee"], [["Standard", 1000n], ["Express", 2500n]], "r-std"],
      [FRAGILE, FRAGILE, ["line-mug"], [["Standard", 700n], ["Overnight", 4000n]], "r-fstd"],
    ]);
    assert.deepEqual(offered(priced), [["Standard", 1700n]], "one rate the engine charges: the picks added up, named by the name they share");
  });

  test("a pick per group is charged as one rate named by both picks; a pick no group offers falls back to that group's cheapest", () => {
    const priced = priceCart([tee, mug], [], "USD", context({ deliverySelection: { [GENERAL_GROUP]: "r-exp", [FRAGILE]: "r-night" } }));
    assert.deepEqual(priced.deliveryGroups?.map((g) => g.selectedId), ["r-exp", "r-night"]);
    assert.deepEqual(offered(priced), [["Express + Overnight", 6500n]]);
    const stale = priceCart([tee, mug], [], "USD", context({ deliverySelection: { [GENERAL_GROUP]: "r-gone", [FRAGILE]: "r-night" } }));
    assert.deepEqual(stale.deliveryGroups?.map((g) => g.selectedId), ["r-std", "r-night"]);
    assert.deepEqual(offered(stale), [["Standard + Overnight", 5000n]]);
    assert.notEqual(priced.engine.shipping.options[0].id, stale.engine.shipping.options[0].id, "the combined rate's id names the picks");
  });

  test("every rate of a group is kept: more than five are not cut", () => {
    const many: EngineZone = { id: "z-many", countries: ["US"], profileId: FRAGILE, rates: Array.from({ length: 7 }, (_, i) => rate(`r-${i}`, `Rate ${i}`, BigInt(900 - i * 10), i)) };
    const priced = priceCart([tee, mug], [], "USD", context({ shipping: { zones: [zones[0], many], pickup: [], productProfiles: { "p-mug": FRAGILE } } }));
    assert.equal(priced.deliveryGroups?.[1].options.length, 7);
    assert.equal(priced.deliveryGroups?.[1].selectedId, "r-6");
  });

  test("a free-shipping discount takes the combined rate off", () => {
    const free = { id: "d-free", method: "code" as const, code: "SHIPFREE", class: "shipping" as const, kind: "free_shipping" as const, combinesWith: { product: true, order: true, shipping: true } };
    const priced = priceCart([tee, mug], [{ code: "SHIPFREE", definition: free }], "USD", context());
    assert.deepEqual(priced.engine.shipping.options.map((o) => [o.amountMinor, o.discountedMinor]), [[1700n, 0n]]);
  });

  test("a profile that does not reach the destination leaves the cart uncovered, with no groups", () => {
    const priced = priceCart([tee, mug], [], "USD", context({ destination: { country: "CA" } }));
    assert.equal(priced.engine.shipping.covered, false);
    assert.equal(priced.deliveryGroups, undefined);
  });

  test("a cart in one profile has no delivery groups and keeps its flat list of rates", () => {
    const priced = priceCart([tee, card], [], "USD", context());
    assert.equal(priced.deliveryGroups, undefined);
    assert.deepEqual(offered(priced), [["Standard", 1000n], ["Express", 2500n]]);
  });
});

describe("an order's shipping lines", () => {
  const offer = (shipments?: ShippingOffer["shipments"]): ShippingOffer => ({ destination: { country: "US", region: null }, countries: [], regions: [], options: [], discounts: [], ...(shipments ? { shipments } : {}) });
  const split = offer([
    { groupKey: GENERAL_GROUP, title: "Shipment 1 of 2", profileId: null, lineIds: ["a"], options: [{ id: "r-std", title: "Standard", kind: "flat", amountMinor: "1000" }, { id: "r-exp", title: "Express", kind: "flat", amountMinor: "2500" }], selectedRateId: "r-exp" },
    { groupKey: FRAGILE, title: "Shipment 2 of 2", profileId: FRAGILE, lineIds: ["b"], options: [{ id: "r-night", title: "Overnight", kind: "flat", amountMinor: "4000" }], selectedRateId: "r-night" },
  ]);
  const combined = { id: "profiles:r-exp+r-night", kind: "flat" };
  const rows = (lines: ReturnType<typeof shippingLinesOf>) => lines.map((l) => [l.groupKey, l.title, l.rateId, l.priceMinor, l.taxMinor, l.profileId]);

  test("a split order has a row per shipment with its picked rate, and the rows add up to the order's shipping and its tax", () => {
    assert.deepEqual(rows(shippingLinesOf(split, combined, "Express + Overnight", 6500n, 650n)), [
      [GENERAL_GROUP, "Express", "r-exp", 2500n, 250n, null],
      [FRAGILE, "Overnight", "r-night", 4000n, 400n, FRAGILE],
    ]);
    // A free-shipping discount took 1000 off: the rows share what was charged, and still add up to it, the odd cent included.
    const discounted = shippingLinesOf(split, combined, "Express + Overnight", 5501n, null);
    assert.deepEqual(discounted.map((l) => l.priceMinor), [2116n, 3385n]);
    assert.equal(discounted[0].priceMinor + discounted[1].priceMinor, 5501n);
  });

  test("an order in one shipment has one row with the order's shipping; an order with no shipping has none", () => {
    assert.deepEqual(rows(shippingLinesOf(offer(), { id: "r-std", kind: "flat" }, "Standard", 1000n, null)), [["shipping", "Standard", "r-std", 1000n, 0n, null]]);
    assert.deepEqual(shippingLinesOf(split, { id: "pickup-1", kind: "pickup" }, "Pick up", 0n, null).map((l) => [l.groupKey, l.kind]), [["shipping", "pickup"]], "a split cart picked up in store is one pickup");
    assert.deepEqual(shippingLinesOf(offer(), null, null, 0n, null), []);
  });

  test("the rows add up to the order's shipping and tax at the edges: free shipping, free rates, a free shipment beside a paid one, any number of decimals", () => {
    const sum = (lines: ReturnType<typeof shippingLinesOf>) => [lines.reduce((s, l) => s + l.priceMinor, 0n), lines.reduce((s, l) => s + l.taxMinor, 0n)];
    // A 100% free-shipping code: the picks list 6500, nothing is charged, every row is 0.
    assert.deepEqual(shippingLinesOf(split, combined, "Express + Overnight", 0n, 0n).map((l) => l.priceMinor), [0n, 0n]);
    // Every picked rate is free: no weight to share by, and nothing to share.
    const free = offer(split.shipments!.map((m) => ({ ...m, options: m.options.map((o) => ({ ...o, amountMinor: "0" })) })));
    assert.deepEqual(sum(shippingLinesOf(free, combined, "Free", 0n, 0n)), [0n, 0n]);
    // Free rates but shipping charged (a rate repriced between the page and the order): shared evenly, still adding up.
    assert.deepEqual(shippingLinesOf(free, combined, "Free", 3n, 1n).map((l) => [l.priceMinor, l.taxMinor]), [[2n, 1n], [1n, 0n]]);
    // A free shipment beside a paid one takes none of the shipping or its tax.
    const mixed = offer([{ ...split.shipments![0], options: [{ id: "r-free", title: "Free", kind: "flat", amountMinor: "0" }], selectedRateId: "r-free" }, split.shipments![1]]);
    assert.deepEqual(shippingLinesOf(mixed, combined, "Free + Overnight", 4000n, 333n).map((l) => [l.priceMinor, l.taxMinor]), [[0n, 0n], [4000n, 333n]]);
    // Minor units are whole numbers whatever the currency's decimals (JPY 0, KWD 3): an odd unit lands on one row, never lost or split.
    for (const [charged, tax] of [[1n, 1n], [999n, 7n], [6501n, 651n], [123_457n, 12_346n]] as const) {
      assert.deepEqual(sum(shippingLinesOf(split, combined, "Express + Overnight", charged, tax)), [charged, tax], `${charged}/${tax}`);
    }
    // A negative shipping tax (a rounding remainder) is stored as none.
    assert.deepEqual(sum(shippingLinesOf(split, combined, "Express + Overnight", 6500n, -1n)), [6500n, 0n]);
  });
});

describe("cart delivery groups and shopper picks", () => {
  test("single-group and multi-profile carts leave selectedId null until explicitly picked, while preserving chargedId for default pricing", () => {
    const single = priceCart([tee], [], "USD", context());
    const singleDefault = cartDeliveryGroups("tok-1", single, null);
    assert.equal(singleDefault.length, 1);
    assert.equal(singleDefault[0].selectedId, null);
    assert.equal(singleDefault[0].chargedId, "r-std");
    assert.equal(pickedShippingMinor(single, null), null);

    const singleStale = cartDeliveryGroups("tok-1", single, { [ONE_GROUP]: "r-gone" });
    assert.equal(singleStale[0].selectedId, null);
    assert.equal(singleStale[0].chargedId, "r-std");
    assert.equal(pickedShippingMinor(single, { [ONE_GROUP]: "r-gone" }), null);

    const singleWithPick = priceCart([tee], [], "USD", context({ deliverySelection: { [ONE_GROUP]: "r-exp" } }));
    const singlePicked = cartDeliveryGroups("tok-1", singleWithPick, { [ONE_GROUP]: "r-exp" });
    assert.equal(singlePicked[0].selectedId, "r-exp");
    assert.equal(singlePicked[0].chargedId, "r-exp");
    assert.equal(pickedShippingMinor(singleWithPick, { [ONE_GROUP]: "r-exp" }), 2500n);

    const multi = priceCart([tee, mug], [], "USD", context());
    const multiDefault = cartDeliveryGroups("tok-2", multi, null);
    assert.deepEqual(multiDefault.map((g) => [g.selectedId, g.chargedId]), [[null, "r-std"], [null, "r-fstd"]]);
    assert.equal(pickedShippingMinor(multi, null), null);

    const multiStale = cartDeliveryGroups("tok-2", multi, { [GENERAL_GROUP]: "r-gone", [FRAGILE]: "r-gone" });
    assert.deepEqual(multiStale.map((g) => [g.selectedId, g.chargedId]), [[null, "r-std"], [null, "r-fstd"]]);
    assert.equal(pickedShippingMinor(multi, { [GENERAL_GROUP]: "r-gone", [FRAGILE]: "r-gone" }), null);

    const multiPartial = priceCart([tee, mug], [], "USD", context({ deliverySelection: { [GENERAL_GROUP]: "r-exp" } }));
    const multiPartialGroups = cartDeliveryGroups("tok-2", multiPartial, { [GENERAL_GROUP]: "r-exp" });
    assert.deepEqual(multiPartialGroups.map((g) => [g.selectedId, g.chargedId]), [["r-exp", "r-exp"], [null, "r-fstd"]]);
    assert.equal(pickedShippingMinor(multiPartial, { [GENERAL_GROUP]: "r-exp" }), 3200n);
  });
});

describe("Stripe shipping display_name length cap", () => {
  const checkoutWith = (titles: string[]): Created => ({
    kind: "created", orgId: "org-1", cartId: "cart-1", checkoutId: "chk-1", currency: "USD", buyerEmail: "ada@example.com",
    subtotalMinor: 2000n, discountMinor: 0n, shippingMinor: 1500n, totalMinor: 3500n, discountCodes: [], shipping: true,
    offer: {
      destination: { country: "US", region: null }, countries: ["US"], regions: [], discounts: [],
      options: titles.map((title, i) => ({ id: `profiles:r${i}`, title, kind: "flat", amountMinor: "1500", listMinor: "1500" })),
    },
    shipTo: ["US"], taxMode: "none", shippingPhone: "DONT_INCLUDE", mode: "payment", shopCountry: "US",
    lines: [{ lineId: "l1", variantId: "v1", productId: "p1", productTitle: "Tee", variantTitle: "M", sku: "T-M", quantity: 1, unitMinor: "2000", discountMinor: "0", requiresShipping: true, attributes: [], allocations: [] }],
    expiresAt: new Date("2026-12-01T01:00:00Z"),
  });
  const deps = { checkoutOrigin: "https://pay.example", storefrontUrl: "https://shop.example", checkoutUi: "elements" as const, tag: { env: "test" as const, ref: "test", host: "test" } };

  test("caps Stripe shipping_rate_data.display_name at 100 UTF-16 code units without splitting surrogate pairs", () => {
    const exact100 = "A".repeat(100);
    const longCombined = `${"Express Temperature Controlled Freight Delivery".repeat(2)} + White Glove Fragile Handling`;
    const emojiBoundary = `${"a".repeat(98)}🚚 extra`;
    const params = sessionParams(checkoutWith([exact100, longCombined, emojiBoundary, "   "]), deps, undefined);
    const names = (params.shipping_options ?? []).map((o) => o.shipping_rate_data?.display_name ?? "");
    assert.equal(names[0], exact100, "titles up to 100 characters are unchanged");
    assert.ok(names[1].length <= 100, `expected <= 100 chars, got ${names[1].length}`);
    assert.ok(names[1].endsWith("…"));
    assert.ok(names[2].length <= 100, `expected <= 100 chars, got ${names[2].length}`);
    assert.ok(names[2].endsWith("…"));
    assert.equal(names[2].isWellFormed(), true, "must not leave a lone UTF-16 surrogate");
    assert.equal(names[3], "Shipping", "blank title falls back to Shipping");
  });
});
