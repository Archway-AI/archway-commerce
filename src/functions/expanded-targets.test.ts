// Shopify Function targets beyond cart line discounts (db/0886_functions_expanded_targets.sql), run as real WASI preview1 Wasm guests:
// delivery option discounts (cart.delivery-options.discounts.generate.run), delivery customizations (purchase.delivery-customization.run),
// payment customizations (purchase.payment-customization.run), and the startsAt/endsAt schedule. Guests are assembled below: each reads
// its JSON input from stdin, looks for a needle in it (optionally reading the number after it), and writes one of two outputs to stdout.
import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { cartGid, readCart } from "../cart/cart.ts";
import { priceCart } from "../cart/pricing.ts";
import { adyenClient } from "../checkout/adyen.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { customizedMethods } from "../checkout/payment-methods.ts";
import { prepareCheckout } from "../checkout/start.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, newCart, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { isPolicyViolation, restrictedTestDatabase } from "../db/rls-test-support.ts";
import { checkouts, discountCodes, functionRuns, orderDiscounts, orders, shippingRates, shippingZones, shopFunctions } from "../db/schema.ts";
import type { FunctionTarget } from "../db/schema.ts";
import { loadPricingInputs } from "../pricing/load.ts";
import { installFunctionInput } from "./admin-input.ts";
import { applyDiscountFunctions, applyPaymentCustomizations, recordFunctionRuns } from "./apply.ts";
import type { EnabledDiscountFunction } from "./apply.ts";
import { shutdownFunctionHost } from "./host.ts";
import { installFunction, listFunctionRuns, setFunctionEnabled } from "./store.ts";
import { DELIVERY_CUSTOMIZATION_TARGET, DELIVERY_DISCOUNT_TARGET, PAYMENT_CUSTOMIZATION_TARGET } from "./targets.ts";

// ---- a tiny Wasm assembler ----------------------------------------------------------------------------------------------------------

const uleb = (n: number): number[] => {
  const out: number[] = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
};
const sleb = (n: number): number[] => {
  const out: number[] = [];
  let v = n | 0;
  for (;;) {
    const b = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
      out.push(b);
      return out;
    }
    out.push(b | 0x80);
  }
};
const name = (s: string) => [...uleb(Buffer.byteLength(s)), ...Buffer.from(s)];
const sec = (id: number, body: number[]) => [id, ...uleb(body.length), ...body];
const module = (sections: number[][]) => Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...sections.flat()]);

// Opcodes.
const I32 = (n: number) => [0x41, ...sleb(n)];
const GET = (i: number) => [0x20, i];
const SET = (i: number) => [0x21, i];
const TEE = (i: number) => [0x22, i];
const STORE = [0x36, 0x02, 0x00];
const LOAD = [0x28, 0x02, 0x00];
const LOAD8 = [0x2d, 0x00, 0x00];
const ADD = [0x6a], SUB = [0x6b], MUL = [0x6c], EQ = [0x46], NE = [0x47], GT_U = [0x4b], GE_U = [0x4f], LT_U = [0x49];
const BLOCK = [0x02, 0x40], LOOP = [0x03, 0x40], IF = [0x04, 0x40], IF_I32 = [0x04, 0x7f], ELSE = [0x05], END = [0x0b];
const BR = (d: number) => [0x0c, d], BR_IF = (d: number) => [0x0d, d];
const CALL = (f: number) => [0x10, f], DROP = [0x1a];

const IN = 65_536;
const IN_CAP = 131_072;
const NEEDLE = 1_024;
const OUT = 4_096;

/**
 * A WASI guest that reads all of stdin, then writes `then` to stdout when stdin holds `needle` (and, with `atLeast`, the whole number
 * written right after the needle is at least `atLeast`), else `otherwise`. Locals: 0 total, 1 n, 2 i, 3 j, 4 found, 5 value.
 */
function branchWasm(opts: { needle: string; atLeast?: number; then: unknown; otherwise: unknown }): Buffer {
  const needle = [...Buffer.from(opts.needle)];
  const a = [...Buffer.from(JSON.stringify(opts.then))];
  const b = [...Buffer.from(JSON.stringify(opts.otherwise))];
  const bAt = OUT + a.length + 16;
  const L = needle.length;
  const read = [
    ...LOOP,
    ...I32(8), ...I32(0), ...STORE, // nread = 0
    ...I32(0), ...I32(IN), ...GET(0), ...ADD, ...STORE, // iov.buf
    ...I32(4), ...I32(IN_CAP), ...GET(0), ...SUB, ...STORE, // iov.len
    ...I32(0), ...I32(0), ...I32(1), ...I32(8), ...CALL(0), ...DROP, // fd_read(0, iov, 1, &nread)
    ...I32(8), ...LOAD, ...TEE(1), ...GET(0), ...ADD, ...SET(0),
    ...GET(1), ...BR_IF(0),
    ...END,
  ];
  const search = [
    ...BLOCK, // done
    ...LOOP, // outer
    ...GET(2), ...I32(L), ...ADD, ...GET(0), ...GT_U, ...BR_IF(1),
    ...I32(0), ...SET(3),
    ...BLOCK, // mismatch
    ...LOOP, // inner
    ...GET(3), ...I32(L), ...EQ, ...IF, ...I32(1), ...SET(4), ...BR(4), ...END,
    ...I32(IN), ...GET(2), ...ADD, ...GET(3), ...ADD, ...LOAD8,
    ...I32(NEEDLE), ...GET(3), ...ADD, ...LOAD8,
    ...NE, ...BR_IF(1),
    ...GET(3), ...I32(1), ...ADD, ...SET(3),
    ...BR(0),
    ...END, ...END,
    ...GET(2), ...I32(1), ...ADD, ...SET(2),
    ...BR(0),
    ...END, ...END,
  ];
  // value = the digits after the needle, read as a whole number; found = value >= atLeast.
  const threshold = opts.atLeast === undefined ? [] : [
    ...GET(4), ...IF,
    ...GET(2), ...I32(L), ...ADD, ...SET(2),
    ...BLOCK, ...LOOP,
    ...GET(2), ...GET(0), ...GE_U, ...BR_IF(1),
    ...I32(IN), ...GET(2), ...ADD, ...LOAD8, ...I32(48), ...SUB, ...TEE(3),
    ...I32(10), ...LT_U, ...I32(0), ...EQ, ...BR_IF(1),
    ...GET(5), ...I32(10), ...MUL, ...GET(3), ...ADD, ...SET(5),
    ...GET(2), ...I32(1), ...ADD, ...SET(2),
    ...BR(0),
    ...END, ...END,
    ...GET(5), ...I32(opts.atLeast), ...GE_U, ...SET(4),
    ...END,
  ];
  const write = [
    ...I32(0), ...GET(4), ...IF_I32, ...I32(OUT), ...ELSE, ...I32(bAt), ...END, ...STORE,
    ...I32(4), ...GET(4), ...IF_I32, ...I32(a.length), ...ELSE, ...I32(b.length), ...END, ...STORE,
    ...I32(1), ...I32(0), ...I32(1), ...I32(8), ...CALL(1), ...DROP,
  ];
  const body = [1, 6, 0x7f, ...read, ...search, ...threshold, ...write, ...END];
  const data = [
    [0x00, ...I32(NEEDLE), ...END, ...uleb(needle.length), ...needle],
    [0x00, ...I32(OUT), ...END, ...uleb(a.length), ...a],
    [0x00, ...I32(bAt), ...END, ...uleb(b.length), ...b],
  ];
  return module([
    sec(1, [2, 0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 0, 0]),
    sec(2, [2, ...name("wasi_snapshot_preview1"), ...name("fd_read"), 0x00, 0, ...name("wasi_snapshot_preview1"), ...name("fd_write"), 0x00, 0]),
    sec(3, [1, 1]),
    sec(5, [1, 0x00, 4]),
    sec(7, [2, ...name("memory"), 0x02, 0, ...name("_start"), 0x00, 2]),
    sec(10, [1, ...uleb(body.length), ...body]),
    sec(11, [data.length, ...data.flat()]),
  ]);
}

/** Writes `stdout` whatever the input (an empty needle is always found). */
const staticWasm = (stdout: unknown) => branchWasm({ needle: "", then: stdout, otherwise: stdout });
/** A guest whose stdout is not JSON. */
const garbageWasm = () => module([
  sec(1, [1, 0x60, 0, 0]), sec(3, [1, 0]), sec(5, [1, 0x00, 1]),
  sec(7, [2, ...name("memory"), 0x02, 0, ...name("_start"), 0x00, 0]), sec(10, [1, 2, 0, 0x0b]),
]);
/** A guest that traps on its first instruction. */
const trapWasm = () => module([
  sec(1, [1, 0x60, 0, 0]), sec(3, [1, 0]), sec(5, [1, 0x00, 1]),
  sec(7, [2, ...name("memory"), 0x02, 0, ...name("_start"), 0x00, 0]), sec(10, [1, 3, 0, 0x00, 0x0b]),
]);
/** A guest that never ends: given more fuel than its wall-clock allows, it times out. */
const spinWasm = () => module([
  sec(1, [1, 0x60, 0, 0]), sec(3, [1, 0]), sec(5, [1, 0x00, 1]),
  sec(7, [2, ...name("memory"), 0x02, 0, ...name("_start"), 0x00, 0]), sec(10, [1, 7, 0, 0x03, 0x40, 0x0c, 0x00, 0x0b, 0x0b]),
]);

// ---- input queries --------------------------------------------------------------------------------------------------------------------

const DELIVERY_DISCOUNT_QUERY = "query { cart { deliveryGroups { id deliveryOptions { handle title cost { amount } } } cost { subtotalAmount { amount } } } discount { discountClasses } }";
const DELIVERY_CUSTOMIZATION_QUERY = "query { cart { deliveryGroups { deliveryAddress { address1 countryCode } deliveryOptions { handle title } } buyerIdentity { email } } deliveryCustomization { metafield(key: \"config\") { value } } }";
const PAYMENT_CUSTOMIZATION_QUERY = "query { cart { cost { totalAmount { amount } } buyerIdentity { email } } paymentMethods { id name } paymentCustomization { metafield(key: \"config\") { value } } }";

const methodId = (key: string) => `gid://shopify/PaymentCustomizationPaymentMethod/${key}`;

describe("Shopify Function targets: delivery discounts, delivery and payment customizations, and schedules", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;
  let economy = "";
  let standard = "";
  let express = "";

  const install = async (target: FunctionTarget, wasm: Buffer, inputQuery: string, extra: Record<string, unknown> = {}, orgId = shop.orgId, enable = true) => {
    const input = installFunctionInput({
      handle: `fn-${randomUUIDv7().slice(-10)}`, title: `Function ${target}`, target, inputQuery, wasmBase64: wasm.toString("base64"), ...extra,
    });
    const installed = await withTx(t.db, (tx) => installFunction(tx, orgId, input), { orgId });
    return enable ? withTx(t.db, (tx) => setFunctionEnabled(tx, orgId, installed.id, installed.version, true), { orgId }) : installed;
  };
  const runsOf = (functionId: string) =>
    t.db.select().from(functionRuns).where(and(eq(functionRuns.orgId, shop.orgId), eq(functionRuns.functionId, functionId))).orderBy(asc(functionRuns.createdAt));
  const completed = (c: Awaited<ReturnType<typeof beginCheckout>>) =>
    stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) }));
  const invariantsHold = async () => {
    const found = await checkInvariants(t.pool);
    assert.deepEqual(found, [], formatViolations(found));
  };

  before(async () => { t = await testDatabase("fnx"); });
  after(async () => {
    await shutdownFunctionHost();
    await t.drop();
  });
  beforeEach(async () => {
    shop = await seedShop(t.db, { stockA: 10 });
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe));
    const zoneId = randomUUIDv7();
    await t.db.insert(shippingZones).values({ orgId: shop.orgId, id: zoneId, name: "Canada", countries: ["CA"], regions: [] });
    [economy, standard, express] = [randomUUIDv7(), randomUUIDv7(), randomUUIDv7()];
    await t.db.insert(shippingRates).values([
      { orgId: shop.orgId, id: economy, zoneId, name: "Economy", kind: "flat", amountMinor: 400n, position: 0 },
      { orgId: shop.orgId, id: standard, zoneId, name: "Standard", kind: "flat", amountMinor: 600n, position: 1 },
      { orgId: shop.orgId, id: express, zoneId, name: "Express", kind: "flat", amountMinor: 1500n, position: 2 },
    ]);
  });

  describe("install contract", () => {
    test("each target takes its own api type, discount classes and input query, and a schedule must end after it starts", async () => {
      const wasm = staticWasm({ operations: [] }).toString("base64");
      const refused = (body: Record<string, unknown>) => {
        try {
          installFunctionInput({ handle: "h", title: "T", wasmBase64: wasm, inputQuery: "query { cart { lines { id } } }", ...body });
        } catch (error) {
          return (error as { userErrors: { field: string[]; code: string }[] }).userErrors.map((e) => e.field.join("."));
        }
        return [];
      };
      assert.deepEqual(refused({ target: DELIVERY_DISCOUNT_TARGET }), []);
      assert.deepEqual(installFunctionInput({ handle: "h", title: "T", wasmBase64: wasm, target: DELIVERY_DISCOUNT_TARGET, inputQuery: DELIVERY_DISCOUNT_QUERY }).discountClasses, ["SHIPPING"]);
      assert.deepEqual(refused({ target: DELIVERY_DISCOUNT_TARGET, discountClasses: ["PRODUCT"] }), ["discountClasses.0"]);
      assert.deepEqual(refused({ target: DELIVERY_CUSTOMIZATION_TARGET, apiType: "discounts" }), ["apiType"]);
      assert.deepEqual(refused({ target: DELIVERY_CUSTOMIZATION_TARGET, discountClasses: ["SHIPPING"] }), ["discountClasses"]);
      assert.deepEqual(refused({ target: "purchase.cart-transform.run" }), ["target"]);
      // paymentMethods is a root field of the payment customization schema only.
      assert.deepEqual(refused({ target: DELIVERY_CUSTOMIZATION_TARGET, inputQuery: PAYMENT_CUSTOMIZATION_QUERY }), ["inputQuery", "inputQuery"]);
      assert.deepEqual(refused({ target: PAYMENT_CUSTOMIZATION_TARGET, inputQuery: PAYMENT_CUSTOMIZATION_QUERY }), []);
      assert.deepEqual(refused({ startsAt: "2026-12-02T00:00:00Z", endsAt: "2026-12-01T00:00:00Z" }), ["endsAt"]);
      assert.deepEqual(refused({ startsAt: "tomorrow" }), ["startsAt"]);

      // The database holds the same pairing (cm__functions_target_ck) and window (cm__functions_schedule_ck).
      const fn = await install(DELIVERY_CUSTOMIZATION_TARGET, staticWasm({ operations: [] }), DELIVERY_CUSTOMIZATION_QUERY, {}, shop.orgId, false);
      const violates = (constraint: string) => (error: Error) => {
        assert.deepEqual(pick(error.cause ?? error), { code: "23514", constraint });
        return true;
      };
      const pick = (e: unknown) => ({ code: (e as { code?: string }).code, constraint: (e as { constraint?: string }).constraint });
      await assert.rejects(t.db.update(shopFunctions).set({ discountClasses: ["SHIPPING"] }).where(eq(shopFunctions.id, fn.id)), violates("cm__functions_target_ck"));
      await assert.rejects(t.db.update(shopFunctions).set({ startsAt: new Date("2027-01-02"), endsAt: new Date("2027-01-01") }).where(eq(shopFunctions.id, fn.id)), violates("cm__functions_schedule_ck"));
    });
  });

  describe("delivery option discounts", () => {
    const halfOffStandard = (extra: Record<string, unknown> = {}) => [
      DELIVERY_DISCOUNT_TARGET,
      staticWasm({ operations: [{ deliveryDiscountsAdd: { selectionStrategy: "ALL", candidates: [
        { message: "HALF OFF STANDARD", targets: [{ deliveryOption: { handle: standard } }], value: { percentage: { value: 50 } } },
      ] } }] }),
      DELIVERY_DISCOUNT_QUERY,
      extra,
    ] as const;

    test("halves the Standard rate at checkout and records the discount on the paid order and the run", async () => {
      const fn = await install(DELIVERY_DISCOUNT_TARGET, staticWasm({ operations: [{ deliveryDiscountsAdd: { selectionStrategy: "ALL", candidates: [
        { message: "HALF OFF ECONOMY", targets: [{ deliveryOption: { handle: economy } }], value: { percentage: { value: 50 } } },
        { message: "EXPRESS 5 OFF", targets: [{ deliveryOption: { handle: express } }, { deliveryOption: { handle: "not-offered" } }], value: { fixedAmount: { amount: "5.00" } } },
      ] } }] }), DELIVERY_DISCOUNT_QUERY);
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      assert.equal(c.checkout.shippingMinor, 200n, "Economy 4.00 at half price");
      assert.equal(c.checkout.totalMinor, 1200n);
      const offer = c.checkout.shippingOptions!;
      assert.deepEqual(offer.options.map((o) => [o.title, o.amountMinor, o.listMinor]), [["Economy", "200", "400"], ["Standard", "600", "600"], ["Express", "1000", "1500"]]);
      assert.deepEqual(offer.discounts.map((d) => [d.discountCodeId, d.code, d.amountMinor, d.functionId, d.kind, d.percentOff]),
        [[null, "HALF OFF ECONOMY", "200", fn.id, "percentage", "50.00"]]);
      assert.deepEqual(c.session.params.shipping_options?.map((o) => o.shipping_rate_data?.fixed_amount?.amount), [200, 600, 1000]);

      await deliver(app, shop.orgId, completed(c));
      const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.checkoutId, c.checkout.id)));
      assert.ok(order, "the paid order exists");
      const recorded = await t.db.select().from(orderDiscounts).where(and(eq(orderDiscounts.orgId, shop.orgId), eq(orderDiscounts.orderId, order.id)));
      assert.deepEqual(recorded.map((d) => [d.discountCodeId, d.code, d.kind, d.percentOff, d.amountMinor]), [[null, "HALF OFF ECONOMY", "percentage", "50.00", 0n]]);

      const runs = await runsOf(fn.id);
      assert.ok(runs.length > 0 && runs.every((r) => r.status === "success" && r.target === DELIVERY_DISCOUNT_TARGET), JSON.stringify(runs.map((r) => r.errorMessage)));
      const input = runs[0].inputJson as { cart: { deliveryGroups: { id: string; deliveryOptions: { handle: string; cost: { amount: string } }[] }[] } };
      assert.match(input.cart.deliveryGroups[0].id, /^gid:\/\/shopify\/CartDeliveryGroup\//);
      assert.deepEqual(input.cart.deliveryGroups[0].deliveryOptions.map((o) => [o.handle, o.cost.amount]), [[economy, "4.00"], [standard, "6.00"], [express, "15.00"]]);
      await invariantsHold();
    });

    test("a delivery group target discounts every option, and a fixed amount never takes a rate below zero", async () => {
      await install(DELIVERY_DISCOUNT_TARGET, branchWasm({
        needle: "CartDeliveryGroup",
        then: { operations: [{ deliveryDiscountsAdd: { selectionStrategy: "FIRST", candidates: [
          { message: "SHIP 10 OFF", targets: [{ deliveryGroup: { id: "gid://shopify/CartDeliveryGroup/other" } }], value: { fixedAmount: { amount: "10.00" } } },
        ] } }] },
        otherwise: { operations: [] },
      }), DELIVERY_DISCOUNT_QUERY);
      // The group named is not the cart's: nothing is discounted.
      let c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      assert.equal(c.checkout.shippingMinor, 400n);

      await t.db.delete(shopFunctions).where(eq(shopFunctions.orgId, shop.orgId));
      const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
      const group = `gid://shopify/CartDeliveryGroup/${cart.token}`;
      await install(DELIVERY_DISCOUNT_TARGET, staticWasm({ operations: [{ deliveryDiscountsAdd: { selectionStrategy: "FIRST", candidates: [
        { message: "SHIP 10 OFF", targets: [{ deliveryGroup: { id: group } }], value: { fixedAmount: { amount: "10.00" } } },
      ] } }] }), DELIVERY_DISCOUNT_QUERY);
      const snapshot = await readCart(shop.ctx, cartGid(cart));
      const ship = snapshot!.pricing.engine.shipping;
      assert.deepEqual(ship.options.map((o) => [o.title, o.amountMinor, o.discountedMinor]), [["Economy", 400n, 0n], ["Standard", 600n, 0n], ["Express", 1500n, 500n]]);
      assert.equal(snapshot!.pricing.engine.shippingDiscountMinor, 400n);
      assert.equal(snapshot!.pricing.engine.shippingMinor, 0n);
      const res = await app.request(`/checkout/${cart.token}?key=${cart.key}`);
      assert.equal(res.status, 200);
      const [started] = await t.db.select().from(checkouts).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.cartId, cart.id), eq(checkouts.status, "open")));
      assert.deepEqual([started.shippingMinor, started.totalMinor], [0n, 1000n]);
      assert.deepEqual(stripe.last().params.shipping_options?.map((o) => o.shipping_rate_data?.fixed_amount?.amount), [0, 0, 500]);
    });

    test("combinesWith decides whether a delivery discount stacks with an order discount, and the larger saving wins a conflict", async () => {
      const shipFn = (orderDiscounts: boolean) => install(DELIVERY_DISCOUNT_TARGET, staticWasm({ operations: [{ deliveryDiscountsAdd: { selectionStrategy: "MAXIMUM", candidates: [
        { message: "ECONOMY 1 OFF", targets: [{ deliveryOption: { handle: economy } }], value: { fixedAmount: { amount: "1.00" } } },
        { message: "HALF OFF SHIPPING", targets: [{ deliveryOption: { handle: economy } }, { deliveryOption: { handle: standard } }], value: { percentage: { value: 50 } } },
      ] } }] }), DELIVERY_DISCOUNT_QUERY, { combinesWith: { orderDiscounts, productDiscounts: false, shippingDiscounts: false } });
      await t.db.insert(discountCodes).values({
        orgId: shop.orgId, id: randomUUIDv7(), method: "automatic", code: null, title: "Order 5%", kind: "percentage", percentOff: "5.00", class: "order", combinesWithShipping: true,
      });

      // The function does not combine with order discounts: half off Economy (2.00) beats 5% of 10.00 (0.50).
      const fn = await shipFn(false);
      let c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      assert.deepEqual([c.checkout.discountMinor, c.checkout.shippingMinor, c.checkout.totalMinor], [0n, 200n, 1200n]);
      assert.deepEqual(c.checkout.shippingOptions!.discounts.map((d) => d.code), ["HALF OFF SHIPPING"]);

      // Both allow each other: both apply.
      await t.db.update(shopFunctions).set({ combinesWithOrder: true }).where(eq(shopFunctions.id, fn.id));
      c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      assert.deepEqual([c.checkout.discountMinor, c.checkout.shippingMinor, c.checkout.totalMinor], [50n, 200n, 1150n]);
    });

    test("an enabled function runs only inside its startsAt/endsAt window", async () => {
      const day = 86_400_000;
      const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
      const [future, past, open] = await Promise.all([
        install(DELIVERY_DISCOUNT_TARGET, staticWasm({ operations: [] }), DELIVERY_DISCOUNT_QUERY, { startsAt: iso(day) }),
        install(DELIVERY_DISCOUNT_TARGET, staticWasm({ operations: [] }), DELIVERY_DISCOUNT_QUERY, { startsAt: iso(-2 * day), endsAt: iso(-day) }),
        install(...halfOffStandard({ startsAt: iso(-day), endsAt: iso(day) })),
      ]);
      const cart = { buyerEmail: null, buyerCountry: "CA", deliveryAddress: null };
      const live = async (at: Date) => (await loadPricingInputs(t.db, shop.orgId, cart, at)).functions.map((f) => f.id).sort();
      assert.deepEqual(await live(new Date()), [open.id]);
      assert.deepEqual(await live(new Date(Date.now() + 1.5 * day)), [future.id]);
      assert.deepEqual(await live(new Date(Date.now() - 1.5 * day)), [past.id]);

      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      // Standard at half price (3.00) is now cheaper than Economy (4.00), so it is the default.
      assert.equal(c.checkout.shippingMinor, 300n);
      assert.deepEqual(c.checkout.shippingOptions!.options.map((o) => [o.title, o.amountMinor]), [["Standard", "300"], ["Economy", "400"], ["Express", "1500"]]);
      assert.equal((await runsOf(future.id)).length, 0);
      assert.equal((await runsOf(past.id)).length, 0);
      assert.ok((await runsOf(open.id)).length > 0);
    });
  });

  describe("delivery customizations", () => {
    test("hides Express for a PO box, renames Standard and moves it first, in the cart and the checkout quote", async () => {
      const ops = {
        operations: [
          { hide: { deliveryOptionHandle: express } },
          { rename: { deliveryOptionHandle: standard, title: "Standard (PO box)" } },
          { move: { deliveryOptionHandle: standard, index: 0 } },
          { hide: { deliveryOptionHandle: "not-offered" } },
        ],
      };
      const fn = await install(DELIVERY_CUSTOMIZATION_TARGET, branchWasm({ needle: "PO Box", then: ops, otherwise: { operations: [] } }), DELIVERY_CUSTOMIZATION_QUERY);

      const poBox = { country: "Canada", province: "ON", city: "Toronto", zip: "M5V 1A1", address1: "PO Box 42" };
      const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], undefined, poBox);
      const shown = (await readCart(shop.ctx, cartGid(cart)))!.pricing.engine.shipping;
      assert.deepEqual(shown.options.map((o) => [o.title, o.amountMinor]), [["Standard (PO box)", 600n], ["Economy", 400n]]);
      assert.equal(shown.selectedId, economy);

      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], [], undefined);
      // A cart with no PO box keeps every option.
      assert.deepEqual(c.checkout.shippingOptions!.options.map((o) => o.title), ["Economy", "Standard", "Express"]);

      const res = await app.request(`/checkout/${cart.token}?key=${cart.key}`);
      assert.equal(res.status, 200);
      const session = stripe.last();
      assert.deepEqual(session.params.shipping_options?.map((o) => o.shipping_rate_data?.display_name), ["Economy", "Standard (PO box)"]);
      assert.deepEqual(session.params.shipping_options?.map((o) => o.shipping_rate_data?.fixed_amount?.amount), [400, 600]);

      const runs = await runsOf(fn.id);
      assert.ok(runs.every((r) => r.status === "success"));
      const input = runs.at(-1)!.inputJson as { cart: { deliveryGroups: { deliveryAddress: { address1: string } }[] } };
      assert.equal(input.cart.deliveryGroups[0].deliveryAddress.address1, "PO Box 42");
    });

    test("a customization that hides every option is ignored, so checkout still has a rate", async () => {
      await install(DELIVERY_CUSTOMIZATION_TARGET, staticWasm({ operations: [economy, standard, express].map((h) => ({ hide: { deliveryOptionHandle: h } })) }), DELIVERY_CUSTOMIZATION_QUERY);
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      assert.deepEqual(c.checkout.shippingOptions!.options.map((o) => o.title), ["Economy", "Standard", "Express"]);
      assert.equal(c.checkout.shippingMinor, 400n);
    });
  });

  describe("payment customizations", () => {
    test("hides PayPal and Venmo above 100.00, moves Google Pay first, and the provider pages follow", async () => {
      const ops = (hide: boolean) => ({
        operations: [
          ...(hide ? [{ hide: { paymentMethodId: methodId("paypal") } }, { hide: { paymentMethodId: methodId("venmo"), placements: ["PAYMENT_METHOD"] } }] : []),
          { move: { paymentMethodId: methodId("google_pay"), index: 0 } },
          { rename: { paymentMethodId: methodId("card"), name: "Card" } },
        ],
      });
      const fn = await install(PAYMENT_CUSTOMIZATION_TARGET, branchWasm({
        needle: "\"totalAmount\":{\"amount\":\"", atLeast: 100, then: ops(true), otherwise: ops(false),
      }), PAYMENT_CUSTOMIZATION_QUERY);
      const prepared = async (lines: Parameters<typeof newCart>[1]) => {
        const cart = await newCart(shop, lines);
        const out = await prepareCheckout(t.db, fakeDeps(stripe), cart.token, cart.key);
        assert.equal(out.kind, "created");
        return out.kind === "created" ? out.checkout : assert.fail();
      };

      const small = await prepared([{ variant: shop.B, quantity: 1 }]);
      assert.equal(small.totalMinor, 1400n);
      assert.deepEqual(small.paymentMethods?.map((m) => [m.key, m.name]), [["google_pay", "Google Pay"], ["card", "Card"], ["paypal", "PayPal"], ["venmo", "Venmo"], ["apple_pay", "Apple Pay"]]);
      assert.deepEqual(customizedMethods(["card", "paypal", "venmo"], small.paymentMethods), ["card", "paypal", "venmo"]);

      const large = await prepared([{ variant: shop.A, quantity: 5 }]);
      assert.equal(large.totalMinor, 10_400n);
      assert.deepEqual(large.paymentMethods?.map((m) => m.key), ["google_pay", "card", "apple_pay"]);
      // Braintree's page offers card, PayPal and Venmo: only the card is left. Adyen's wallets follow the function's order.
      assert.deepEqual(customizedMethods(["card", "paypal", "venmo", "fastlane"], large.paymentMethods), ["card", "fastlane"]);
      const route = { orgId: shop.orgId, accountId: randomUUID(), merchantAccountId: randomUUID(), live: false, paymentProvider: "adyen" } as Parameters<typeof adyenClient>[1];
      const adyen = adyenClient("tok", route, null, { clientKey: "test_key" }, "automatic", { expressButtonsEnabled: true } as Parameters<typeof adyenClient>[5], large.paymentMethods);
      assert.deepEqual(adyen.expressWallets, ["google_pay", "apple_pay"]);

      const runs = await runsOf(fn.id);
      assert.equal(runs.length, 2);
      assert.ok(runs.every((r) => r.status === "success" && r.target === PAYMENT_CUSTOMIZATION_TARGET));
      assert.deepEqual((runs[1].inputJson as { paymentMethods: { id: string }[] }).paymentMethods.map((m) => m.id).slice(0, 2), [methodId("card"), methodId("paypal")]);
    });

    test("hiding every method is ignored, so the buyer can still pay", async () => {
      await install(PAYMENT_CUSTOMIZATION_TARGET, staticWasm({ operations: ["card", "paypal", "venmo", "apple_pay", "google_pay"].map((k) => ({ hide: { paymentMethodId: methodId(k) } })) }), PAYMENT_CUSTOMIZATION_QUERY);
      const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
      const out = await prepareCheckout(t.db, fakeDeps(stripe), cart.token, cart.key);
      assert.equal(out.kind === "created" && out.checkout.paymentMethods?.length, 5);
    });

    test("hiding every method a Braintree page offers is ignored: non-US shop (card, PayPal)", async () => {
      await install(PAYMENT_CUSTOMIZATION_TARGET, staticWasm({ operations: ["card", "paypal"].map((k) => ({ hide: { paymentMethodId: methodId(k) } })) }), PAYMENT_CUSTOMIZATION_QUERY);
      const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
      const out = await prepareCheckout(t.db, fakeDeps(stripe), cart.token, cart.key);
      assert.equal(out.kind, "created");
      const methods = out.kind === "created" ? out.checkout.paymentMethods : undefined;
      assert.deepEqual(methods?.map((m) => m.key), ["venmo", "apple_pay", "google_pay"]);
      assert.deepEqual(customizedMethods(["card", "paypal"], methods), ["card", "paypal"]);
    });

    test("hiding every method a Braintree page offers is ignored: card-blocked US shop (PayPal, Venmo)", async () => {
      await install(PAYMENT_CUSTOMIZATION_TARGET, staticWasm({ operations: ["paypal", "venmo"].map((k) => ({ hide: { paymentMethodId: methodId(k) } })) }), PAYMENT_CUSTOMIZATION_QUERY);
      const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
      const out = await prepareCheckout(t.db, fakeDeps(stripe), cart.token, cart.key);
      assert.equal(out.kind, "created");
      const methods = out.kind === "created" ? out.checkout.paymentMethods : undefined;
      assert.deepEqual(customizedMethods(["paypal", "venmo"], methods), ["paypal", "venmo"]);
    });
  });

  describe("fault isolation", () => {
    test("a trap or a malformed output in any new target fails open: checkout succeeds and the run is recorded as a failure", async () => {
      const broken = await Promise.all([
        install(DELIVERY_DISCOUNT_TARGET, trapWasm(), DELIVERY_DISCOUNT_QUERY),
        install(DELIVERY_CUSTOMIZATION_TARGET, garbageWasm(), DELIVERY_CUSTOMIZATION_QUERY),
        install(DELIVERY_CUSTOMIZATION_TARGET, staticWasm({ operations: [{ hide: { deliveryOptionHandle: economy }, rename: { deliveryOptionHandle: standard, title: "x" } }] }), DELIVERY_CUSTOMIZATION_QUERY),
        install(PAYMENT_CUSTOMIZATION_TARGET, staticWasm({ operations: [{ move: { paymentMethodId: methodId("card"), index: -1 } }] }), PAYMENT_CUSTOMIZATION_QUERY),
        install(DELIVERY_DISCOUNT_TARGET, staticWasm({ operations: [{ deliveryDiscountsAdd: { selectionStrategy: "ALL", candidates: [
          { targets: [{ deliveryOption: { handle: economy } }], value: { percentage: { value: 150 } } },
        ] } }] }), DELIVERY_DISCOUNT_QUERY),
      ]);
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      assert.deepEqual([c.checkout.shippingMinor, c.checkout.totalMinor], [400n, 1400n]);
      assert.deepEqual(c.checkout.shippingOptions!.options.map((o) => o.title), ["Economy", "Standard", "Express"]);
      const codes = await Promise.all(broken.map(async (fn) => (await runsOf(fn.id)).map((r) => [r.status, r.errorCode])));
      assert.equal(codes[0][0][0], "failure");
      assert.ok(codes[0][0][1], "a trap is recorded with its error code");
      assert.deepEqual(codes.slice(1).map((runs) => runs[0]), [["failure", "INVALID_OUTPUT"], ["failure", "INVALID_OUTPUT"], ["failure", "INVALID_OUTPUT"], ["failure", "INVALID_OUTPUT"]]);
      await deliver(app, shop.orgId, completed(c));
      await invariantsHold();
    });

    test("a guest that runs past its wall clock times out in every new target and changes nothing", async () => {
      const spin = spinWasm();
      const fns = await Promise.all(([DELIVERY_DISCOUNT_TARGET, DELIVERY_CUSTOMIZATION_TARGET, PAYMENT_CUSTOMIZATION_TARGET] as const).map((target) =>
        install(target, spin, target === DELIVERY_DISCOUNT_TARGET ? DELIVERY_DISCOUNT_QUERY : target === DELIVERY_CUSTOMIZATION_TARGET ? DELIVERY_CUSTOMIZATION_QUERY : PAYMENT_CUSTOMIZATION_QUERY)));
      const functions = (await loadPricingInputs(t.db, shop.orgId, { buyerEmail: null, buyerCountry: "CA", deliveryAddress: null })).functions as EnabledDiscountFunction[];
      assert.equal(functions.length, 3);
      const priceLines = [{ id: randomUUID(), quantity: 1, unitMinor: 1000n, requiresShipping: true }];
      const priceContext = { now: new Date(), destination: { country: "CA" }, shipping: { fallbackFlatMinor: 500n } };
      const basePricing = priceCart(priceLines, [], "CAD", priceContext);
      const cart = { id: randomUUID(), token: "c1-timeout", currency: "CAD", buyerEmail: null, attributes: [], discountCodes: [], deliveryAddress: null };
      const exec = { timeoutMs: 25, instructionLimit: 10_000_000_000 };
      const common = { orgId: shop.orgId, cart, entries: [], priceContext, presentmentCurrencyRate: "1.0", functions, exec };
      const priced = await applyDiscountFunctions({ ...common, priceLines, basePricing, discounts: [] });
      assert.equal(priced.pricing.engine.shippingMinor, 500n);
      assert.deepEqual(priced.pricing.engine.shipping.options.map((o) => [o.id, o.title]), [["standard", "Standard shipping"]]);
      const paid = await applyPaymentCustomizations({ ...common, pricing: priced.pricing });
      assert.equal(paid.methods?.length, 5);
      const runs = [...priced.runs, ...paid.runs];
      assert.deepEqual(runs.map((r) => [r.target, r.status, r.errorCode]).sort(), [
        [DELIVERY_DISCOUNT_TARGET, "failure", "TIMEOUT"], [DELIVERY_CUSTOMIZATION_TARGET, "failure", "TIMEOUT"], [PAYMENT_CUSTOMIZATION_TARGET, "failure", "TIMEOUT"],
      ].sort());
      await recordFunctionRuns(t.db, runs);
      for (const fn of fns) assert.deepEqual((await runsOf(fn.id)).map((r) => r.errorCode), ["TIMEOUT"]);
    });
  });
});

test("under the restricted role one shop never reads, runs or writes another shop's functions of the new targets", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "fnx_rls");
  t.after(() => shutdownFunctionHost());
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  const input = installFunctionInput({
    handle: "hide-express", title: "Hide express", target: DELIVERY_CUSTOMIZATION_TARGET, inputQuery: DELIVERY_CUSTOMIZATION_QUERY,
    wasmBase64: staticWasm({ operations: [] }).toString("base64"), startsAt: "2026-01-01T00:00:00Z",
  });
  const installed = await withTx(app.db, (tx) => installFunction(tx, a.orgId, input), { orgId: a.orgId });
  await withTx(app.db, (tx) => setFunctionEnabled(tx, a.orgId, installed.id, installed.version, true), { orgId: a.orgId });

  const cart = { buyerEmail: null, buyerCountry: "CA", deliveryAddress: null };
  const loaded = (orgId: string) => withTx(app.db, async (tx) => (await loadPricingInputs(tx, orgId, cart)).functions.map((f) => f.id), { orgId });
  assert.deepEqual(await loaded(a.orgId), [installed.id]);
  assert.deepEqual(await loaded(b.orgId), []);
  await assert.rejects(withTx(app.db, (tx) => listFunctionRuns(tx, b.orgId, installed.id), { orgId: b.orgId }), { status: 404 });
  // Bound to shop B, the row of shop A is invisible to an update and a write naming shop A is refused.
  const updated = await withTx(app.db, (tx) => tx.update(shopFunctions).set({ enabled: false }).where(eq(shopFunctions.id, installed.id)).returning(), { orgId: b.orgId });
  assert.deepEqual(updated, []);
  await assert.rejects(withTx(app.db, (tx) => installFunction(tx, a.orgId, { ...input, handle: "other" }), { orgId: b.orgId }), (error: Error) => isPolicyViolation(error.cause ?? error));
  const [row] = await admin.db.select({ enabled: shopFunctions.enabled, startsAt: shopFunctions.startsAt }).from(shopFunctions).where(eq(shopFunctions.id, installed.id));
  assert.deepEqual(row, { enabled: true, startsAt: new Date("2026-01-01T00:00:00Z") });
});
