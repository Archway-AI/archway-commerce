// Every code point whose upper or lower case is not a round trip (String#toUpperCase, #toLowerCase; astral planes included), paired with each
// other spelling that shares its upper case or its lower case. For a single code the cart, the use counted and the order recorded must be what
// m1/v1 does. m1/v1's rule, written out as `base` below: the cart keeps the first code of each lower case, and a kept code is the stored code S
// only when code.toUpperCase() is S and code.toLowerCase() is S in lower case (the shop looks codes up in upper case, the engine matches them in
// lower case). The file runs unchanged on m1/v1 8d4eeeae, where it passes. Through the shipped routes: Storefront cartCreate, the checkout route,
// Stripe's webhook (FakeStripe). Two Large Tees are 20.00 CAD, the discount is 25% off, so a code that applies takes 5.00.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { carts, checkouts, discountCodes, orderDiscounts, orders } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { deliver, world } from "../subscriptions/test-support.ts";
import type { World } from "../subscriptions/test-support.ts";

/** The pairs: [a code point that is not a round trip, another spelling with its upper or its lower case]. */
function collidingPairs() {
  const byUpper = new Map<string, string[]>();
  const byLower = new Map<string, string[]>();
  const odd: string[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const s = String.fromCodePoint(cp);
    const upper = s.toUpperCase();
    const lower = s.toLowerCase();
    if (upper === s && lower === s) continue;
    (byUpper.get(upper) ?? byUpper.set(upper, []).get(upper)!).push(s);
    (byLower.get(lower) ?? byLower.set(lower, []).get(lower)!).push(s);
    if (upper.toLowerCase() !== lower || lower.toUpperCase() !== upper) odd.push(s);
  }
  const pairs = new Map<string, [string, string]>();
  for (const s of odd) {
    const upper = s.toUpperCase();
    const lower = s.toLowerCase();
    for (const other of new Set([...(byUpper.get(upper) ?? []), ...(byLower.get(lower) ?? []), upper, lower])) {
      if (other === s) continue;
      const pair = [s, other].sort() as [string, string];
      pairs.set(pair.join("\u0000"), pair);
    }
  }
  return { odd, pairs: [...pairs.values()] };
}

/** discountCodeBasicCreate's rule (src/admin/pricing-input.ts): what a code is stored as, if it can be. */
const storable = (code: string) => /^[A-Z0-9][A-Z0-9_-]{0,63}$/.test(code.trim().toUpperCase());

/** What m1/v1 does with `typed` when the shop stores `stored`: each kept code and whether it applies. */
function base(typed: readonly string[], stored: ReadonlySet<string>) {
  const kept = new Map<string, string>();
  for (const code of typed) if (!kept.has(code.toLowerCase())) kept.set(code.toLowerCase(), code);
  return [...kept.values()].map((code) => ({ code, applicable: stored.has(code.toUpperCase()) && code.toLowerCase() === code.toUpperCase().toLowerCase() }));
}

describe("every case fold that is not a round trip: a single code does what m1/v1 does", () => {
  const { odd, pairs } = collidingPairs();
  let w: World;
  let restoreLog: () => void;
  let paid = 0;

  const cartCreate = async (codes: string[], email: string) => {
    const { json } = await w.storefront(`mutation($input: CartInput!) { cartCreate(input: $input) {
      cart { checkoutUrl cost { totalAmount { amount } } discountCodes { code applicable } } userErrors { message } } }`,
    { input: { lines: [{ merchandiseId: w.shop.B.gid, quantity: 2 }], discountCodes: codes, buyerIdentity: { email, countryCode: "CA" } } });
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    const cart = json.data.cartCreate.cart;
    return { url: cart.checkoutUrl as string, total: cart.cost.totalAmount.amount as string, codes: cart.discountCodes as { code: string; applicable: boolean }[] };
  };
  const usedCount = async (code: string) =>
    (await w.t.db.select({ n: discountCodes.usedCount }).from(discountCodes).where(and(eq(discountCodes.orgId, w.shop.orgId), eq(discountCodes.code, code))))[0].n;
  /** Checks the cart out and pays it: what the checkout carried and what the order recorded. */
  const buy = async (url: string, email: string) => {
    const res = await w.app.request(url);
    assert.equal(res.status, 200, (await res.text()).slice(0, 300));
    const token = new URL(url, "http://shop").pathname.split("/").at(-1)!;
    const [checkout] = await w.t.db.select({ c: checkouts }).from(checkouts)
      .innerJoin(carts, and(eq(carts.orgId, checkouts.orgId), eq(carts.id, checkouts.cartId)))
      .where(and(eq(checkouts.orgId, w.shop.orgId), eq(carts.token, token), eq(checkouts.status, "open"))).then((rows) => rows.map((r) => r.c));
    const sent = await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: checkout.id, orgId: w.shop.orgId, sessionId: checkout.stripeSessionId!, amountTotal: Number(checkout.totalMinor), email, paymentIntent: `pi_fold_${++paid}`,
    })));
    assert.equal(sent.status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, checkout.id)));
    const recorded = await w.t.db.select().from(orderDiscounts).where(and(eq(orderDiscounts.orgId, w.shop.orgId), eq(orderDiscounts.orderId, order.id)));
    return { checkout: [checkout.discountMinor, checkout.discountCodes], order: [order.discountMinor, order.totalMinor], recorded: recorded.map((d) => [d.code, d.amountMinor]) };
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("folds", { flatShippingMinor: 0n });
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  test("the sweep covers every code point, astral planes included, and finds the known pairs", () => {
    // Counted on Node 26 (ICU 78): 131 code points, none astral, make 190 pairs; 16 of them have a spelling a shop can store as a first code.
    // U+0130 is one: its lower case is i + U+0307, and that spelling's upper case is I + U+0307, not U+0130.
    assert.ok(odd.length >= 100, `${odd.length} code points`);
    for (const [a, b] of [["K", "k"], ["ẞ", "ß"], ["Å", "å"], ["Ω", "ω"], ["ϴ", "θ"], ["ß", "SS"], ["ﬀ", "FF"], ["ı", "I"], ["ſ", "S"], ["\u0130", "i\u0307"]]) {
      assert.ok(pairs.some((p) => p.includes(a) && p.includes(b)), `${JSON.stringify([a, b])} is a pair`);
    }
    console.log(`case-fold sweep: ${odd.length} code points (${odd.filter((s) => s.codePointAt(0)! > 0xffff).length} astral), ${pairs.length} pairs, ${pairs.filter(([a, b]) => storable(a) || storable(b)).length} storable`);
  });

  test("a pair the shop can store a code for: alone, together and in either order, the cart, the use and the order are m1/v1's", async () => {
    const storablePairs = pairs.map(([x, y], i) => [`Z${i}-${x}`, `Z${i}-${y}`] as const).filter(([a, b]) => storable(a) || storable(b));
    assert.ok(storablePairs.length > 0);
    await Promise.all(storablePairs.map(async ([a, b], i) => {
      const stored = new Set([a, b].filter(storable).map((code) => code.toUpperCase()));
      for (const code of stored) {
        const res = await w.admin("/discounts", { code, kind: "percentage", percentOff: "25.00" });
        assert.equal(res.status, 201, await res.text());
      }
      for (const [k, typed] of [[a], [b], [a, b], [b, a]].entries()) {
        const label = `${JSON.stringify(typed)} with ${JSON.stringify([...stored])}`;
        const expected = base(typed, stored);
        const applied = expected.find((c) => c.applicable);
        const before = await Promise.all([...stored].map(usedCount));
        const cart = await cartCreate(typed, `fold-${i}-${k}@example.com`);
        assert.deepEqual(cart.codes, expected, label);
        assert.equal(cart.total, applied ? "15.0" : "20.0", label);
        const got = await buy(cart.url, `fold-${i}-${k}@example.com`);
        const code = applied?.code.toUpperCase();
        assert.deepEqual(got, {
          checkout: applied ? [500n, [code]] : [0n, []],
          order: applied ? [500n, 1500n] : [0n, 2000n],
          recorded: applied ? [[code, 500n]] : [],
        }, label);
        const counted = (await Promise.all([...stored].map(usedCount))).map((n, j) => n - before[j]);
        assert.deepEqual(counted, [...stored].map((s) => (s === code ? 1 : 0)), label);
      }
    }));
  });

  test("a pair no shop can store a code for: in either order, nothing applies and the cart keeps what m1/v1 keeps", async () => {
    const unstorable = pairs.map(([x, y], i) => [`Z${i}-${x}`, `Z${i}-${y}`] as const).filter(([a, b]) => !storable(a) && !storable(b));
    assert.ok(unstorable.length > 0);
    for (let at = 0; at < unstorable.length; at += 16) {
      await Promise.all(unstorable.slice(at, at + 16).flatMap(([a, b], i) => [[a, b], [b, a]].map(async (typed, k) => {
        const cart = await cartCreate(typed, `none-${at + i}-${k}@example.com`);
        assert.deepEqual(cart.codes, base(typed, new Set()), JSON.stringify(typed));
        assert.equal(cart.total, "20.0", JSON.stringify(typed));
      })));
    }
  });
});
