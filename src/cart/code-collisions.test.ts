// BULKREV1G P1-1 and P2-2: two codes in one cart that are the same code once upper-cased (U+FB00 "ﬀ" and "ff", "ß" and "SS") are one code and
// one use, and one discount enters the engine once, whichever of its codes the shopper typed. Through the shipped routes: Storefront cartCreate,
// the checkout route and Stripe's webhook (FakeStripe). Expected values by hand: the seeded Large Tee is 10.00 CAD, two of them 20.00, free shipping.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import pg from "pg";
import { sessionObject, stripeEvent, usedCount as discountUsedCount } from "../checkout/test-support.ts";
import { carts, checkouts, discountCodes, discountRedeemCodes, orderDiscounts, orders } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { deliver, world } from "../subscriptions/test-support.ts";
import type { World } from "../subscriptions/test-support.ts";

const ALL = { product: true, order: true, shipping: true };

describe("two spellings of one code, and two codes of one discount, in one cart", () => {
  let w: World;
  let restoreLog: () => void;
  let paid = 0;

  const createDiscount = async (code: string, percentOff: string, extra: Record<string, unknown> = {}) => {
    const res = await w.admin("/discounts", { code, kind: "percentage", percentOff, combinesWith: ALL, ...extra });
    assert.equal(res.status, 201, await res.clone().text());
    return ((await res.json()) as { id: string }).id;
  };
  const addCodes = async (discountId: string, codes: string[]) => {
    const res = await w.admin(`/discounts/${discountId}/redeem-codes`, { codes });
    assert.equal(res.status, 201, await res.clone().text());
  };
  /** Storefront cartCreate with two Large Tees and `codes`. */
  const cartCreate = async (codes: string[], email: string) => {
    const { json } = await w.storefront(`mutation($input: CartInput!) { cartCreate(input: $input) {
      cart { id checkoutUrl cost { totalAmount { amount } } discountCodes { code applicable } } userErrors { message } } }`,
    { input: { lines: [{ merchandiseId: w.shop.B.gid, quantity: 2 }], discountCodes: codes, buyerIdentity: { email, countryCode: "CA" } } });
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    const cart = json.data.cartCreate.cart;
    return { url: cart.checkoutUrl as string, total: cart.cost.totalAmount.amount as string, codes: cart.discountCodes as { code: string; applicable: boolean }[] };
  };
  const openCheckout = async (url: string) => ({ res: await w.app.request(url) });
  const latestOpen = async () => (await w.t.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.status, "open"))))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  const pay = async (checkout: typeof checkouts.$inferSelect, email: string) => {
    paid++;
    const res = await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: checkout.id, orgId: w.shop.orgId, sessionId: checkout.stripeSessionId!, amountTotal: Number(checkout.totalMinor), email, paymentIntent: `pi_collide_${paid}`,
    })));
    assert.equal(res.status, 200);
    return (await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, checkout.id))))[0];
  };
  const send = async (type: string, checkout: typeof checkouts.$inferSelect) => assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent(type,
    sessionObject({ checkoutId: checkout.id, orgId: w.shop.orgId, sessionId: checkout.stripeSessionId!, amountTotal: Number(checkout.totalMinor) })))).status, 200);
  const usedCount = async (code: string) => {
    const [first] = await w.t.db.select({ id: discountCodes.id }).from(discountCodes).where(and(eq(discountCodes.orgId, w.shop.orgId), eq(discountCodes.code, code)));
    if (first) return discountUsedCount(w.t.db, w.shop.orgId, code);
    return (await w.t.db.select({ n: discountRedeemCodes.usedCount }).from(discountRedeemCodes).where(and(eq(discountRedeemCodes.orgId, w.shop.orgId), eq(discountRedeemCodes.code, code))))[0]?.n;
  };
  const brokenInvariants = async () => {
    const sqlText = readFileSync(new URL("../../scripts/check-invariants.sql", import.meta.url), "utf8");
    return (await w.t.pool.query(sqlText)).rows.filter((r: Record<string, string>) => Object.values(r)[0]?.startsWith("discount_"));
  };
  const applicable = (codes: { applicable: boolean }[]) => codes.filter((c) => c.applicable).length;
  /** A shopper types `codes`, checks out and pays: what the cart said, what the checkout carried, and what the order recorded. */
  const buy = async (codes: string[], email: string) => {
    const cart = await cartCreate(codes, email);
    const { res } = await openCheckout(cart.url);
    assert.equal(res.status, 200, (await res.text()).slice(0, 300));
    const checkout = await latestOpen();
    const order = await pay(checkout, email);
    const recorded = await w.t.db.select().from(orderDiscounts).where(and(eq(orderDiscounts.orgId, w.shop.orgId), eq(orderDiscounts.orderId, order.id)));
    return { cart, checkout, order, recorded: recorded.map((d) => [d.code, d.amountMinor]) };
  };
  /** The uses counted on all of a discount's codes: its first code (base + sharded, db/0878) and those added in bulk. */
  const usesOf = async (discountId: string) => {
    const { rows: [first] } = await w.t.db.execute<{ n: number }>(sql`
      select (d.used_count + coalesce((select sum(s.used_count)::int from base.cm__discount_code_use_shards s where s.org_id = d.org_id and s.discount_id = d.id), 0))::int as n
      from base.cm__discount_codes d where d.org_id = ${w.shop.orgId} and d.id = ${discountId}`);
    const bulk = await w.t.db.select({ n: discountRedeemCodes.usedCount }).from(discountRedeemCodes).where(and(eq(discountRedeemCodes.orgId, w.shop.orgId), eq(discountRedeemCodes.discountId, discountId)));
    return first.n + bulk.reduce((sum, r) => sum + r.n, 0);
  };
  /** Codes as the shop accepted them in a bulk add (as sent), in the order sent. */
  const addCodesAccepted = async (discountId: string, codes: string[]) => {
    const res = await w.admin(`/discounts/${discountId}/redeem-codes`, { codes });
    assert.equal(res.status, 201, await res.clone().text());
    const creation = (await res.json()) as { codes: { code: string; redeemCodeId: string | null }[] };
    return creation.codes.filter((c) => c.redeemCodeId).map((c) => c.code);
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("collide", { flatShippingMinor: 0n });
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  test("OFF50 typed as o\\uFB0050 and OFF50 takes 50% once: the order is not free, and the shopper pays 10.00 at Stripe", async () => {
    await createDiscount("OFF50", "50.00");
    const cart = await cartCreate(["oﬀ50", "OFF50"], "ada@example.com");
    assert.equal(cart.total, "10.0");
    assert.equal(applicable(cart.codes), 1);
    const { res } = await openCheckout(cart.url);
    assert.equal(res.status, 200, `a ${res.status} to ${res.headers.get("location")} is a free order`);
    const checkout = await latestOpen();
    assert.deepEqual([checkout.subtotalMinor, checkout.discountMinor, checkout.totalMinor, checkout.discountCodes], [2000n, 1000n, 1000n, ["OFF50"]]);
    assert.equal(await usedCount("OFF50"), 1);
  });

  test("PASS25 typed as paß25 and PASS25 takes 25% once, records 5.00, and is one use", async () => {
    await createDiscount("PASS25", "25.00");
    const cart = await cartCreate(["paß25", "PASS25"], "bea@example.com");
    assert.equal(cart.total, "15.0");
    // As on base: the two spellings have two lower cases, so the cart keeps both; paß25 is not the stored code in lower case and is not found.
    assert.deepEqual(cart.codes, [{ code: "paß25", applicable: false }, { code: "PASS25", applicable: true }]);
    assert.equal((await openCheckout(cart.url)).res.status, 200);
    const checkout = await latestOpen();
    assert.deepEqual([checkout.discountMinor, checkout.totalMinor, checkout.discountCodes], [500n, 1500n, ["PASS25"]]);
    const order = await pay(checkout, "bea@example.com");
    assert.deepEqual([order.discountMinor, order.totalMinor], [500n, 1500n]);
    const recorded = await w.t.db.select().from(orderDiscounts).where(and(eq(orderDiscounts.orgId, w.shop.orgId), eq(orderDiscounts.orderId, order.id)));
    assert.deepEqual(recorded.map((d) => [d.code, d.amountMinor]), [["PASS25", 500n]]);
    assert.equal(await usedCount("PASS25"), 1);
    assert.deepEqual(await brokenInvariants(), []);
  });

  test("a limit-1 PASSLIM typed as paßlim and PASSLIM checks out once and is paid, not refused as used up", async () => {
    await createDiscount("PASSLIM", "25.00", { usageLimit: 1 });
    const cart = await cartCreate(["paßlim", "PASSLIM"], "cy@example.com");
    assert.equal(cart.total, "15.0");
    const { res } = await openCheckout(cart.url);
    assert.equal(res.status, 200, (await res.text()).slice(0, 300));
    const order = await pay(await latestOpen(), "cy@example.com");
    assert.equal(order.totalMinor, 1500n);
    assert.equal(await usedCount("PASSLIM"), 1);
    assert.deepEqual(await brokenInvariants(), []);
  });

  test("a bulk code typed as maße and MASSE takes 25% once and is one use of that code", async () => {
    const id = await createDiscount("MBULK", "25.00");
    await addCodes(id, ["MASSE"]);
    const cart = await cartCreate(["maße", "MASSE"], "dee@example.com");
    assert.equal(cart.total, "15.0");
    assert.equal((await openCheckout(cart.url)).res.status, 200);
    const checkout = await latestOpen();
    assert.deepEqual([checkout.discountMinor, checkout.discountCodes], [500n, ["MASSE"]]);
    await pay(checkout, "dee@example.com");
    assert.deepEqual([await usedCount("MASSE"), await usedCount("MBULK")], [1, 0]);
    assert.deepEqual(await brokenInvariants(), []);
  });

  test("a used-up code does not block an unused code of the same discount: BPCT-020 applies and is the one counted", async () => {
    const id = await createDiscount("BPCT", "25.00", { usageLimit: 1 });
    await addCodes(id, ["BPCT-001", "BPCT-020"]);
    const first = await cartCreate(["BPCT-001"], "eve@example.com");
    assert.equal((await openCheckout(first.url)).res.status, 200);
    await pay(await latestOpen(), "eve@example.com");
    assert.equal(await usedCount("BPCT-001"), 1);

    const cart = await cartCreate(["BPCT-001", "BPCT-020"], "fay@example.com");
    assert.deepEqual(cart.codes, [{ code: "BPCT-001", applicable: false }, { code: "BPCT-020", applicable: true }]);
    assert.equal(cart.total, "15.0");
    assert.equal((await openCheckout(cart.url)).res.status, 200);
    const checkout = await latestOpen();
    assert.deepEqual([checkout.discountMinor, checkout.discountCodes], [500n, ["BPCT-020"]]);
    assert.deepEqual([await usedCount("BPCT-001"), await usedCount("BPCT-020")], [1, 1]);
    assert.deepEqual(await brokenInvariants(), []);
  });

  test("two unused codes of one discount: the first entered applies, the second does not, and the discount is taken once", async () => {
    const id = await createDiscount("DUO", "25.00", { usageLimit: 1 });
    await addCodes(id, ["DUO-1", "DUO-2"]);
    const cart = await cartCreate(["DUO-2", "DUO-1"], "gil@example.com");
    assert.deepEqual(cart.codes.map((c) => [c.code, c.applicable]), [["DUO-2", true], ["DUO-1", false]]);
    assert.equal(cart.total, "15.0");
  });

  test("a cart saved with both spellings (base kept codes apart by lower case) still takes the discount once at checkout", async () => {
    await createDiscount("PASS50", "50.00");
    const cart = await cartCreate(["PASS50"], "hal@example.com");
    const token = new URL(cart.url).pathname.split("/").at(-1)!;
    const saved = await w.t.db.update(carts).set({ discountCodes: ["paß50", "PASS50"] }).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.token, token))).returning({ id: carts.id });
    assert.equal(saved.length, 1);
    assert.equal((await openCheckout(cart.url)).res.status, 200);
    const checkout = await latestOpen();
    assert.deepEqual([checkout.discountMinor, checkout.totalMinor, checkout.discountCodes], [1000n, 1000n, ["PASS50"]]);
    assert.equal(await usedCount("PASS50"), 1);
  });

  test("a cart, checkout and expiry with a discount's own code never ask the bulk-code table: base's statements, none added", async () => {
    await createDiscount("PCT20", "20.00");
    const sent: string[] = [];
    const real = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      const q = args[0] as string | { text?: string };
      sent.push(typeof q === "string" ? q : q?.text ?? "");
      return (real as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof real;
    try {
      const cart = await cartCreate(["pct20"], "ivy@example.com");
      assert.equal(cart.total, "16.0");
      assert.equal((await openCheckout(cart.url)).res.status, 200);
      const checkout = await latestOpen();
      assert.equal(await usedCount("PCT20"), 1);
      await w.stripe.expireSession(checkout.stripeSessionId!);
      await send("checkout.session.expired", checkout);
      assert.equal(await usedCount("PCT20"), 0);
    } finally {
      pg.Client.prototype.query = real;
    }
    assert.ok(sent.some((q) => q.includes("cm__discount_codes")), "the probe saw the first-code table");
    assert.deepEqual(sent.filter((q) => q.includes("cm__discount_redeem_codes")), []);
  });

  // BULKREV2G P1-1. Five pairs of spellings share a lower case but not an upper case: U+212A KELVIN SIGN and K, U+1E9E and U+00DF (upper SS),
  // U+212B ANGSTROM SIGN and U+00C5, U+2126 OHM SIGN and U+03A9, U+03F4 and U+0398. Base keeps one of the two (the cart drops a second code with
  // the same lower case) and applies a code only when it is the stored code in both folds, so the spelling the shop never stored is not found.
  test("a limit-1 K50 and BLACK50 typed with U+212A KELVIN SIGN first are not found, as on base: no discount, no use, no record", async () => {
    for (const [code, typed] of [["K50", "\u212A50"], ["BLACK50", "BLAC\u212A50"]] as const) {
      await createDiscount(code, "50.00", { usageLimit: 1 });
      for (const email of [`k1-${code}@example.com`, `k2-${code}@example.com`]) {
        const got = await buy([typed, code], email);
        assert.deepEqual(got.cart.codes, [{ code: typed, applicable: false }], code);
        assert.equal(got.cart.total, "20.0");
        assert.deepEqual([got.checkout.discountMinor, got.checkout.discountCodes, got.order.totalMinor, got.recorded], [0n, [], 2000n, []]);
      }
      assert.equal(await usedCount(code), 0);
    }
    assert.deepEqual(await brokenInvariants(), []);
  });

  test("a limit-1 PASS1 typed as pa\u1E9E1 and pa\u00DF1 is not found, as on base: two shoppers pay full price and no use is counted", async () => {
    await createDiscount("PASS1", "25.00", { usageLimit: 1 });
    for (const email of ["ss1@example.com", "ss2@example.com"]) {
      const got = await buy(["pa\u1E9E1", "pa\u00DF1"], email);
      assert.deepEqual(got.cart.codes, [{ code: "pa\u1E9E1", applicable: false }]);
      assert.deepEqual([got.checkout.discountMinor, got.order.totalMinor, got.recorded], [0n, 2000n, []]);
    }
    assert.equal(await usedCount("PASS1"), 0);
    assert.deepEqual(await brokenInvariants(), []);
  });

  test("limit-1 bulk codes in all five families: a discount is never taken more often than its uses counted, and never past its limit", async () => {
    const pairs = [["BK50", "B\u212A50", "BK50"], ["BYP-SS50", "byp-\u1E9E50", "byp-\u00DF50"], ["BYP-A50", "BYP-\u212B50", "BYP-\u00C550"],
      ["BYP-O50", "BYP-\u212650", "BYP-\u03A950"], ["BYP-T50", "BYP-\u03F450", "BYP-\u039850"]] as const;
    for (const [first, typed, sent] of pairs) {
      const id = await createDiscount(`F-${first}`, "50.00", { usageLimit: 1 });
      const accepted = await addCodesAccepted(id, [sent]);
      const taken: bigint[] = [];
      for (const email of [`b1-${first}@example.com`, `b2-${first}@example.com`]) {
        const got = await buy([typed, sent], email);
        if (got.order.discountMinor > 0n) taken.push(got.order.discountMinor);
      }
      assert.ok(taken.length <= 1, `${first}: ${taken.length} discounted orders on a limit-1 code (accepted ${JSON.stringify(accepted)})`);
      assert.equal(await usesOf(id), taken.length, `${first}: uses counted`);
    }
    assert.deepEqual(await brokenInvariants(), []);
  });

  // BULKREV2G P2-1: a code the shop accepted is not dropped because the shopper also typed another code with the same lower case.
  test("a spelling the shop never stored does not block a stored code of the same discount: pa\u00DFd is not found and PASSD-2 applies", async () => {
    const id = await createDiscount("PASSD", "25.00");
    await addCodes(id, ["PASSD-2"]);
    const got = await buy(["pa\u00DFd", "PASSD-2"], "jo@example.com");
    assert.deepEqual(got.cart.codes, [{ code: "pa\u00DFd", applicable: false }, { code: "PASSD-2", applicable: true }]);
    assert.equal(got.cart.total, "15.0");
    assert.deepEqual([got.checkout.discountCodes, got.recorded], [["PASSD-2"], [["PASSD-2", 500n]]]);
    assert.deepEqual([await usedCount("PASSD-2"), await usedCount("PASSD")], [1, 0]);
  });

  test("two discounts' bulk codes in all five families: every code the shop accepted applies when typed as it was sent", async () => {
    const pairs = [["\u212A10", "K10"], ["\u212B10", "\u00C510"], ["\u212610", "\u03A910"], ["\u03F410", "\u039810"], ["ma\u1E9Ee", "ma\u00DFe"]] as const;
    for (const [i, [x, y]] of pairs.entries()) {
      const ten = await createDiscount(`TEN-${i}`, "10.00");
      const twenty = await createDiscount(`TWENTY-${i}`, "20.00");
      const accepted = [...(await addCodesAccepted(ten, [`P${i}-${x}`])), ...(await addCodesAccepted(twenty, [`P${i}-${y}`]))];
      const cart = await cartCreate(accepted, `two-${i}@example.com`);
      assert.deepEqual(cart.codes, accepted.map((code) => ({ code, applicable: true })), `pair ${i}`);
      const off = (accepted.includes(`P${i}-${x}`) ? 200 : 0) + (accepted.includes(`P${i}-${y}`) ? 400 : 0);
      assert.equal(cart.total, ((2000 - off) / 100).toFixed(1), `pair ${i}`);
    }
  });

  test("a discount's used code and unused code with one lower case: the unused code the shop accepted applies", async () => {
    const id = await createDiscount("BKUF", "25.00", { usageLimit: 1 });
    const accepted = await addCodesAccepted(id, ["B\u212AU", "BKU"]);
    if (accepted.length > 1) await w.t.db.update(discountRedeemCodes).set({ usedCount: 1 })
      .where(and(eq(discountRedeemCodes.orgId, w.shop.orgId), eq(discountRedeemCodes.code, accepted[0].toUpperCase())));
    const cart = await cartCreate(accepted, "kim@example.com");
    assert.deepEqual(cart.codes.filter((c) => c.applicable).map((c) => c.code), [accepted.at(-1)]);
    assert.equal(cart.total, "15.0");
  });

  // The cart's discountCodes show each code as the shopper typed it, as on m1/v1; the checkout and the order carry it as stored.
  test("a code typed in lower case is listed as typed: pct7 applies and is listed as pct7", async () => {
    await createDiscount("PCT7", "25.00");
    const got = await buy(["pct7"], "lee@example.com");
    assert.deepEqual(got.cart.codes, [{ code: "pct7", applicable: true }]);
    assert.deepEqual([got.checkout.discountCodes, got.recorded], [["PCT7"], [["PCT7", 500n]]]);
  });

  test("a bulk code typed in mixed case is listed as typed: Bulk-7b applies and is listed as Bulk-7b", async () => {
    const id = await createDiscount("BULK7", "25.00");
    await addCodes(id, ["BULK-7B"]);
    const got = await buy(["Bulk-7b"], "mo@example.com");
    assert.deepEqual(got.cart.codes, [{ code: "Bulk-7b", applicable: true }]);
    assert.deepEqual([got.checkout.discountCodes, got.recorded], [["BULK-7B"], [["BULK-7B", 500n]]]);
  });

  // KODE7, limit 1, typed U+212A-ode7 then kode7, once gave three paid discounted orders with used_count 0 and clean
  // invariants. So the paid totals and the count are asserted here, not only the invariants.
  test("a limit-1 KODE7 typed \u212Aode7 then kode7: three shoppers pay full price and no use is counted; kode7 first: one discounted order", async () => {
    await createDiscount("KODE7", "25.00", { usageLimit: 1 });
    const kelvinFirst: bigint[] = [];
    for (const n of [1, 2, 3]) kelvinFirst.push((await buy(["\u212Aode7", "kode7"], `kode-k${n}@example.com`)).order.totalMinor);
    assert.deepEqual(kelvinFirst, [2000n, 2000n, 2000n]);
    assert.equal(await usedCount("KODE7"), 0);
    const plainFirst: bigint[] = [];
    for (const n of [1, 2, 3]) plainFirst.push((await buy(["kode7", "\u212Aode7"], `kode-p${n}@example.com`)).order.totalMinor);
    assert.deepEqual(plainFirst, [1500n, 2000n, 2000n]);
    assert.equal(await usedCount("KODE7"), 1);
    assert.deepEqual(await brokenInvariants(), []);
  });
});
