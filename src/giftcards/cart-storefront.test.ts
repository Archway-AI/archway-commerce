import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { beforeEach, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { and, eq, inArray, sql } from "drizzle-orm";
import { withTx } from "../db/client.ts";
import { carts, giftCards, shippingRates, shippingZones } from "../db/schema.ts";
import { createApp } from "../server.ts";
import { deliver, FakeStripe, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { checkInvariants } from "../checkout/invariants.ts";
import { codeHash, disableGiftCard, generateCode, issueGiftCard, normalizeCode, redeemGiftCard, rekeyGiftCard, validCode } from "./store.ts";
import { applyGiftCards, RELAY_LIMIT } from "./cart.ts";
import { GIFT_CARD_IN_TEXT, responseWithoutUuids, cartFixture } from "./cart-test-support.ts";

test("gift card leak checks ignore request and order UUIDs but still catch embedded codes", () => {
  const requestId = "abc12345-7248-4612-9318-4641abcdef12";
  const orderId = "019abcde-7248-7612-9318-4641abcdef12";
  assert.match(orderId, GIFT_CARD_IN_TEXT);
  assert.doesNotMatch(responseWithoutUuids({ orderId }), GIFT_CARD_IN_TEXT);
  assert.match(requestId, GIFT_CARD_IN_TEXT);
  assert.doesNotMatch(responseWithoutUuids({ requestId }), GIFT_CARD_IN_TEXT);
  assert.match(responseWithoutUuids({ requestId, code: "7248-4612-9318-4641" }), GIFT_CARD_IN_TEXT);
  assert.match(responseWithoutUuids({ message: "gift-ABCD-1234-EFGH-5678." }), GIFT_CARD_IN_TEXT);
});

describe("gift cards on a cart", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;
  let stripe: FakeStripe;
  let token = "";
  let clientIp = "192.0.2.1";
  /** Set, the call is a storefront server's: the private token, and the shopper's address in Shopify's buyer header (null: no header). */
  let server: { buyerIp: string | null } | null = null;
  const { setup, MONEY, CART, PAYLOAD, call, create, card, line } = cartFixture(() => ({ clientIp, server }));
  beforeEach(async () => {
    server = null;
    ({ t, shop, app, stripe, token } = await setup());
  });

  const update = async (cartId: string, giftCardCodes: string[]) => (await call(`mutation($cartId: ID!, $giftCardCodes: [String!]!) { cartGiftCardCodesUpdate(cartId: $cartId, giftCardCodes: $giftCardCodes) { ${PAYLOAD} } }`, { cartId, giftCardCodes })).cartGiftCardCodesUpdate;
  const add = async (cartId: string, giftCardCodes: string[]) => (await call(`mutation($cartId: ID!, $giftCardCodes: [String!]!) { cartGiftCardCodesAdd(cartId: $cartId, giftCardCodes: $giftCardCodes) { ${PAYLOAD} } }`, { cartId, giftCardCodes })).cartGiftCardCodesAdd;
  const remove = async (cartId: string, appliedGiftCardIds: string[]) => (await call(`mutation($cartId: ID!, $appliedGiftCardIds: [ID!]!) { cartGiftCardCodesRemove(cartId: $cartId, appliedGiftCardIds: $appliedGiftCardIds) { ${PAYLOAD} } }`, { cartId, appliedGiftCardIds })).cartGiftCardCodesRemove;
  const read = async (id: string) => (await call(`query($id: ID!) { cart(id: $id) { ${CART} } }`, { id })).cart;

  const cad = (minor: number) => ({ amount: (minor / 100).toFixed(1), currencyCode: "CAD" });

  const cartRow = async (gid: string) => {
    const token = new URL(gid).pathname.split("/").at(-1)!;
    const [row] = await t.db.select().from(carts).where(and(eq(carts.orgId, shop.orgId), eq(carts.token, token)));
    assert.ok(row);
    return row;
  };

  // 2f03d700 src/giftcards/cart.ts looks up the code. src/cart/store.ts saveCart emits this SQL for an unchanged buyer.
  const previousBuildApply = async (gid: string, raw: string) => {
    const row = await cartRow(gid);
    const orgId = shop.orgId;
    const code = normalizeCode(raw);
    const [card] = validCode(code) ? await t.db.select().from(giftCards).where(and(eq(giftCards.orgId, orgId), eq(giftCards.codeSha256, codeHash(code)))) : [];
    assert.ok(card);
    const saved = await t.pool.query(`
      update "base"."cm__carts" set "currency" = $1, "buyer_email" = $2, "buyer_phone" = $3, "buyer_country" = $4,
        "verified_customer_id" = $5, "verified_session_id" = $6, "note" = $7, "attributes" = $8, "discount_codes" = $9,
        "gift_card_ids" = $10, "delivery_address" = $11, "updated_at" = clock_timestamp(), "version" = "base"."cm__carts"."version" + 1,
        "market_id" = $12 where ("base"."cm__carts"."org_id" = $13 and "base"."cm__carts"."id" = $14)
      returning "org_id", "id", "token", "key_sha256", "currency", "buyer_email", "email_holder_id", "email_written_at",
        "buyer_phone", "buyer_country", "verified_customer_id", "verified_session_id", "note", "attributes", "discount_codes",
        "gift_card_ids", "delivery_address", "status", "created_at", "updated_at", "version", "market_id"`,
    [row.currency, row.buyerEmail, row.buyerPhone, row.buyerCountry, row.verifiedCustomerId, row.verifiedSessionId, row.note,
      JSON.stringify(row.attributes), row.discountCodes, [card.id], row.deliveryAddress, row.marketId, row.orgId, row.id]);
    assert.equal(saved.rowCount, 1);
  };

  // SQL emitted by rekeyGiftCard in 2f03d700, including its original RETURNING columns.
  const previousBuildReissue = async (id: string) => {
    const generated = generateCode();
    const saved = await t.pool.query(`
      update "base"."cm__gift_cards" set "code_sha256" = $1, "last_characters" = $2, "updated_at" = $3,
        "version" = "base"."cm__gift_cards"."version" + 1 where ("base"."cm__gift_cards"."org_id" = $4 and "base"."cm__gift_cards"."id" = $5)
      returning "org_id", "id", "legacy_id", "code_sha256", "last_characters", "currency", "initial_minor", "balance_minor",
        "status", "note", "expires_at", "disabled_at", "issued_by", "created_at", "updated_at", "version"`,
    [codeHash(generated.normalized), generated.normalized.slice(-4), new Date(), shop.orgId, id]);
    assert.equal(saved.rowCount, 1);
    return generated.display;
  };

  test("a cart with no gift card has an empty list, never null", async () => {
    const { cart, userErrors } = await create({ lines: [line(shop.A)] });
    assert.deepEqual([userErrors, cart.appliedGiftCards], [[], []]);
  });

  test("the previous build and current build both honor an ordinary card applied by the other", async () => {
    await card(450, "MIXED-CARD-0001");
    const { cart: newCart } = await create({ lines: [line(shop.B)], giftCardCodes: ["MIXED-CARD-0001"] });
    const { cart: oldCart } = await create({ lines: [line(shop.B)] });
    await previousBuildApply(oldCart.id, "MIXED-CARD-0001");

    // 2f03d700 src/pricing/load.ts loadPricingInputs, using the IDs stored by the current build.
    const cart = { giftCardIds: (await cartRow(newCart.id)).giftCardKeys };
    const { db } = t;
    const orgId = shop.orgId;
    const cardRows = cart.giftCardIds?.length ? await db.select().from(giftCards).where(and(eq(giftCards.orgId, orgId), inArray(giftCards.id, cart.giftCardIds))) : [];
    const currentQuote = await read(oldCart.id);
    assert.deepEqual([cardRows.map(c => Number(c.balanceMinor)), currentQuote.appliedGiftCards.map((c: any) => c.amountUsed)],
      [[450], [cad(450)]]);
    assert.deepEqual(currentQuote.cost.totalAmount, cad(550));

    const started = await app.request(oldCart.checkoutUrl);
    assert.ok([200, 303].includes(started.status));
    const { params } = stripe.last();
    const items = params.line_items!.reduce((sum, item) => sum + item.quantity! * item.price_data!.unit_amount!, 0);
    const shipping = params.shipping_options?.[0].shipping_rate_data?.fixed_amount?.amount ?? 0;
    const couponId = params.discounts?.[0]?.coupon;
    assert.ok(couponId);
    const coupon = stripe.coupons.find(coupon => coupon.id === couponId);
    assert.ok(coupon);
    assert.equal(items + shipping - Number(coupon.amount_off), 1050);
  });

  test("a reissue by the previous build removes the cart application before checkout", async () => {
    const issued = await card(450, "MIXED-CARD-0002");
    const { cart } = await create({ lines: [line(shop.B)], giftCardCodes: ["MIXED-CARD-0002"] });
    assert.equal(cart.appliedGiftCards.length, 1);
    const replacement = await previousBuildReissue(issued.id);

    const quote = await read(cart.id);
    assert.equal(quote.appliedGiftCards.length, 0);
    assert.deepEqual(quote.cost.totalAmount, cad(1000));
    assert.equal((await app.request(cart.checkoutUrl)).status, 409);
    assert.equal(stripe.sessionCalls.length, 0);

    const reapplied = await update(cart.id, [replacement]);
    assert.deepEqual(reapplied.userErrors, []);
    assert.deepEqual(reapplied.cart.appliedGiftCards[0].amountUsed, cad(450));
  });

  test("the storefront removes a gift card after its code is replaced", async () => {
    const issued = await card(1100, "REISSUE-CARD-0001");
    const { cart } = await create({ lines: [line(shop.B)], giftCardCodes: ["REISSUE-CARD-0001"] });
    assert.equal(cart.appliedGiftCards.length, 1);

    await withTx(t.db, (tx) => rekeyGiftCard(tx, shop.orgId, issued.id));

    const current = await read(cart.id);
    assert.equal(current.appliedGiftCards.length, 0);
    assert.deepEqual(current.cost.totalAmount, cad(1000));

    const result = await call(`mutation($id: ID!) { cartNoteUpdate(cartId: $id, note: "A note") { ${PAYLOAD} } }`, { id: cart.id });
    assert.deepEqual(result.cartNoteUpdate.cart.appliedGiftCards, []);
    assert.equal(result.cartNoteUpdate.warnings[0]?.code, "PAYMENTS_GIFT_CARDS_UNAVAILABLE");
    assert.match(result.cartNoteUpdate.warnings[0].message, /enter the new code/i);
  });

  test("a revoked card frees its slot when the new code is added to a full cart", async () => {
    const codes = Array.from({ length: 10 }, (_, index) => `FULL-CART-CARD-${index}`);
    const [first, ...rest] = codes;
    const issued = await card(50, first);
    for (const code of rest) await card(50, code);
    const { cart } = await create({ lines: [line(shop.B)], giftCardCodes: codes });
    assert.equal(cart.appliedGiftCards.length, 10);
    const { code } = await withTx(t.db, tx => rekeyGiftCard(tx, shop.orgId, issued.id));

    const reapplied = await add(cart.id, [code]);
    assert.deepEqual(reapplied.userErrors, []);
    assert.equal(reapplied.cart.appliedGiftCards.length, 10);
    assert.equal(reapplied.warnings[0]?.code, "PAYMENTS_GIFT_CARDS_UNAVAILABLE");
  });

  test("checkout rolls back its reservations when code replacement wins the card lock", async () => {
    const unaffected = await card(250, "UNCHANGED-CARD-0001");
    const replaced = await card(1100, "REISSUE-CARD-0002");
    const { cart } = await create({ lines: [line(shop.B)], giftCardCodes: ["UNCHANGED-CARD-0001", "REISSUE-CARD-0002"] });
    const locked = Promise.withResolvers<number>();
    const commit = Promise.withResolvers<void>();
    const rotation = withTx(t.db, async tx => {
      const next = await rekeyGiftCard(tx, shop.orgId, replaced.id);
      const { rows: [backend] } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      locked.resolve(backend.pid);
      await commit.promise;
      return next;
    });
    void rotation.catch(locked.reject);
    const blocker = await locked.promise;
    const checkout = app.request(cart.checkoutUrl);
    let sawLock = false;
    let newCode: string;
    try {
      const deadline = Date.now() + 4_000;
      while (!sawLock && Date.now() < deadline) {
        const { rows: [result] } = await t.pool.query<{ waiting: boolean }>(
          `select exists(select from pg_stat_activity where datname = current_database() and $1::int = any(pg_blocking_pids(pid))) as waiting`, [blocker],
        );
        sawLock = result.waiting;
        if (!sawLock) await delay(10);
      }
    } finally {
      commit.resolve();
      newCode = (await rotation).code;
    }
    const refused = await checkout;
    assert.equal(sawLock, true);
    assert.equal(refused.status, 409);
    assert.match(await refused.text(), /gift card was removed because its code changed/i);
    assert.equal(stripe.sessionCalls.length, 0);
    const balances = (await t.pool.query("select balance_minor from base.cm__gift_cards where org_id=$1 and id=any($2::uuid[]) order by balance_minor", [shop.orgId, [unaffected.id, replaced.id]])).rows;
    assert.deepEqual(balances.map(row => row.balance_minor), ["250", "1100"]);
    const held = (await t.pool.query("select count(*)::int as n from base.cm__inventory_reservations where org_id=$1 and status='active'", [shop.orgId])).rows[0];
    assert.equal(held.n, 0);

    const { cart: ready, userErrors } = await add(cart.id, [newCode]);
    assert.deepEqual(userErrors, []);
    assert.equal(ready.appliedGiftCards.length, 2);
    const started = await app.request(ready.checkoutUrl);
    assert.ok([200, 303].includes(started.status));
    assert.equal(stripe.coupons[0].amount_off, 1350);
    assert.deepEqual(await checkInvariants(t.pool), []);
  });

  for (const outcome of ["completed", "expired"] as const) {
    test(`a checkout ${outcome} after code replacement closes its prior gift card hold once`, async () => {
      const issued = await card(1100, "REISSUE-CARD-0003");
      const { cart } = await create({ lines: [line(shop.B)], giftCardCodes: ["REISSUE-CARD-0003"] });
      const started = await app.request(cart.checkoutUrl);
      assert.ok([200, 303].includes(started.status));
      const session = stripe.last();
      const { card: reissued } = await withTx(t.db, tx => rekeyGiftCard(tx, shop.orgId, issued.id));
      assert.equal(reissued.balanceMinor, 0n);
      assert.deepEqual((await read(cart.id)).appliedGiftCards, []);

      if (outcome === "expired") await stripe.expireSession(session.id);
      const object = sessionObject({ checkoutId: session.key, sessionId: session.id, orgId: shop.orgId, amountTotal: 400,
        paymentIntent: outcome === "completed" ? "pi_reissued_hold" : null, paymentStatus: outcome === "completed" ? "paid" : "unpaid" });
      const event = stripeEvent(`checkout.session.${outcome}`, { ...object, status: outcome === "completed" ? "complete" : "expired" });
      assert.equal((await deliver(app, shop.orgId, event)).status, 200);
      assert.equal((await deliver(app, shop.orgId, event)).status, 200);

      const ledger = (await t.pool.query("select kind, amount_minor, balance_after_minor from base.cm__gift_card_ledger where org_id=$1 and gift_card_id=$2 order by id", [shop.orgId, issued.id])).rows;
      const end = outcome === "completed" ? ["commit", "0", "0"] : ["release", "1100", "1100"];
      assert.deepEqual(ledger.map(row => [row.kind, row.amount_minor, row.balance_after_minor]), [["issue", "1100", "1100"], ["pending", "-1100", "0"], end]);
      const sales = (await t.pool.query("select amount_minor from base.cm__payment_transactions where org_id=$1 and provider='gift_card' and kind='sale'", [shop.orgId])).rows;
      assert.deepEqual(sales.map(sale => sale.amount_minor), outcome === "completed" ? ["1100"] : []);
      assert.deepEqual(await checkInvariants(t.pool), []);
    });
  }

  test("cartGiftCardCodesUpdate applies a card in Shopify's shape; the total stays and the card pays what it can", async () => {
    await card(1500, "PARTIAL-CARD-0001");
    const { cart } = await create({ lines: [line(shop.A)] });
    const done = await update(cart.id, ["partial card 0001"]);
    assert.deepEqual([done.userErrors, done.warnings], [[], []]);
    const [applied] = done.cart.appliedGiftCards;
    assert.match(applied.id, /^gid:\/\/shopify\/AppliedGiftCard\/\d+$/);
    assert.deepEqual(
      [applied.lastCharacters, applied.amountUsed, applied.amountUsedV2, applied.presentmentAmountUsed, applied.balance, applied.balanceV2],
      ["0001", cad(1500), cad(1500), cad(1500), cad(0), cad(0)],
    );
    assert.deepEqual(done.cart.cost.totalAmount, cad(500), "as in Shopify's answer (fixture 098): the cart total is what the cards leave of the items, 20.00 less the 15.00 paid");
    assert.deepEqual((await read(cart.id)).appliedGiftCards, done.cart.appliedGiftCards, "a later read shows the same card");
  });

  test("a card worth more than the cart pays only the total; the rest stays on the card", async () => {
    await card(10_000, "BIG-CARD-00000002");
    const { cart } = await create({ lines: [line(shop.B)], giftCardCodes: ["BIG-CARD-00000002"] });
    const [applied] = cart.appliedGiftCards;
    // The storefront quotes the card up to the displayed item total (checkout adds shipping), and the cart's total is what the card leaves of the items: nothing.
    assert.deepEqual([applied.amountUsed, applied.balance], [cad(1000), cad(9000)]);
    assert.deepEqual(cart.cost.totalAmount, cad(0));
    assert.equal((await t.pool.query("select balance_minor::text as b from base.cm__gift_cards where org_id = $1", [shop.orgId])).rows[0].b, "10000", "only checkout would spend it");
  });

  test("two cards pay in the order entered, the total is not passed, and a delivery address moves shipping into what they pay", async () => {
    await card(1200, "FIRST-CARD-0000003");
    await card(5000, "SECOND-CARD-000004");
    const zone = randomUUIDv7();
    await t.db.insert(shippingZones).values({ orgId: shop.orgId, id: zone, name: "CA", countries: ["CA"] });
    await t.db.insert(shippingRates).values({ orgId: shop.orgId, id: randomUUIDv7(), zoneId: zone, name: "Standard", kind: "flat", amountMinor: 600n });
    const { cart } = await create({
      lines: [line(shop.A)], buyerIdentity: { deliveryAddressPreferences: [{ deliveryAddress: { country: "Canada", province: "ON", zip: "K1A 0B1" } }] },
    });
    const done = await update(cart.id, ["SECOND-CARD-000004", "FIRST-CARD-0000003"]);
    const used = done.cart.appliedGiftCards.map((c: any) => [c.lastCharacters, c.amountUsed.amount, c.balance.amount]);
    // The first card covers the displayed item total.
    assert.deepEqual(used, [["0004", "20.0", "30.0"], ["0003", "0.0", "12.0"]]);

    const swapped = await update(cart.id, ["FIRST-CARD-0000003", "SECOND-CARD-000004"]);
    assert.deepEqual(swapped.cart.appliedGiftCards.map((c: any) => [c.lastCharacters, c.amountUsed.amount]), [["0003", "12.0"], ["0004", "8.0"]]);
  });

  test("with shipping charged and a gift card covering part of the total, cart quotes up to items and checkout applies the card across items and shipping", async () => {
    const issued = await card(2400, "SHIP-PART-00000098");
    const zone = randomUUIDv7();
    await t.db.insert(shippingZones).values({ orgId: shop.orgId, id: zone, name: "CA", countries: ["CA"] });
    await t.db.insert(shippingRates).values({ orgId: shop.orgId, id: randomUUIDv7(), zoneId: zone, name: "Standard", kind: "flat", amountMinor: 600n });
    const res = await call(`mutation($input: CartInput!) { cartCreate(input: $input) { cart { ${CART}
      deliveryGroups(first: 5) { nodes { selectedDeliveryOption { handle } deliveryOptions { title estimatedCost ${MONEY} } } } } userErrors { code field message } } }`, {
      input: {
        lines: [line(shop.A)],
        buyerIdentity: { deliveryAddressPreferences: [{ deliveryAddress: { address1: "150 Elgin St", city: "Ottawa", province: "ON", country: "CA", zip: "K2P 1L4" } }] },
        giftCardCodes: ["SHIP-PART-00000098"],
      },
    });
    const { cart, userErrors } = res.cartCreate;
    assert.deepEqual(userErrors, []);
    // Items 20.00, shipping 6.00 (unselected on the cart), card 24.00 (covers part of the 26.00 checkout total).
    assert.equal(cart.deliveryGroups.nodes[0].selectedDeliveryOption, null);
    assert.deepEqual(cart.deliveryGroups.nodes[0].deliveryOptions, [{ title: "Standard", estimatedCost: cad(600) }]);
    assert.deepEqual([cart.cost.subtotalAmount, cart.cost.totalAmount], [cad(2000), cad(0)]);
    assert.deepEqual([cart.appliedGiftCards[0].amountUsed, cart.appliedGiftCards[0].balance], [cad(2000), cad(400)]);

    // At checkout, shipping 6.00 is charged: the 24.00 card pays 20.00 items + 4.00 shipping, leaving 2.00 for Stripe.
    const [, tokenPart, keyPart] = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cart.id)!;
    const started = await app.request(`/checkout/${tokenPart}?key=${keyPart}`);
    assert.ok([200, 303].includes(started.status), String(started.status));
    const [checkout] = (await t.pool.query("select subtotal_minor::text as sub, shipping_minor::text as ship, total_minor::text as total, gift_card_minor::text as gift from base.cm__checkouts where org_id = $1", [shop.orgId])).rows;
    assert.deepEqual(checkout, { sub: "2000", ship: "600", total: "2600", gift: "2400" });
    assert.equal(stripe.coupons[0].amount_off, 2400);
    assert.equal((await t.pool.query("select balance_minor::text as b from base.cm__gift_cards where id = $1", [issued.id])).rows[0].b, "0");
    assert.deepEqual(await checkInvariants(t.pool), []);
  });

  test("add keeps the cards already there and ignores a repeat; remove takes one off by its AppliedGiftCard id; update with none clears them", async () => {
    await card(500, "ONE-CARD-000000005");
    await card(700, "TWO-CARD-000000006");
    const { cart } = await create({ lines: [line(shop.A)] });
    const first = await add(cart.id, ["ONE-CARD-000000005"]);
    assert.deepEqual(first.cart.appliedGiftCards.map((c: any) => c.lastCharacters), ["0005"]);
    const both = await add(cart.id, ["TWO-CARD-000000006", "one card 000000005"]);
    assert.deepEqual(both.cart.appliedGiftCards.map((c: any) => c.lastCharacters), ["0005", "0006"]);

    const appliedId = both.cart.appliedGiftCards[0].id;
    for (const bad of ["evil", "Archway", "archway/..", "archway/gid://shopify"]) {
      const rejected = await remove(cart.id, [appliedId.replace("shopify", bad)]);
      assert.equal(rejected.userErrors[0].code, "INVALID");
    }
    const removed = await remove(cart.id, [appliedId.replace("shopify", "archway")]);
    assert.deepEqual([removed.userErrors, removed.cart.appliedGiftCards.map((c: any) => c.lastCharacters)], [[], ["0006"]]);
    const gone = await remove(cart.id, [both.cart.appliedGiftCards[0].id]);
    assert.deepEqual([gone.cart, gone.userErrors], [null, [{ code: "INVALID", field: ["appliedGiftCardIds", "0"], message: "This gift card is not on the cart." }]]);
    assert.deepEqual((await update(cart.id, [])).cart.appliedGiftCards, []);
  });

  test("a code that is not a card the shop honours is left out with no error, and nothing is saved", async () => {
    const off = await card(900, "OFF-CARD-0000000007");
    await withTx(t.db, (tx) => disableGiftCard(tx, shop.orgId, off.id, 1));
    const spent = await card(900, "SPENT-CARD-000000008");
    await withTx(t.db, tx => redeemGiftCard(tx, shop.orgId, spent.id, 900n, { type: "test", id: randomUUIDv7() }));
    const old = await card(900, "OLD-CARD-0000000009");
    await t.pool.query("update base.cm__gift_cards set expires_at = now() - interval '1 day' where id = $1", [old.id]);
    const live = await card(900, "LIVE-CARD-000000010");

    const { cart } = await create({ lines: [line(shop.A)], giftCardCodes: ["LIVE-CARD-000000010"] });
    // Shopify's answer to a code it cannot honour (fixture 099): the cart as it was, no error. Every kind of bad code gets the same answer.
    for (const code of ["NO-SUCH-CARD-0000", "OFF-CARD-0000000007", "SPENT-CARD-000000008", "OLD-CARD-0000000009", "short"]) {
      const refused = await add(cart.id, [code]);
      assert.deepEqual(refused.userErrors, [], code);
      assert.deepEqual(refused.cart.appliedGiftCards.map((c: any) => c.lastCharacters), ["0010"], `${code}: the cart is as it was`);
    }
    const mixed = await add(cart.id, ["LIVE-CARD-000000010", "NO-SUCH-CARD-0000"]);
    assert.deepEqual([mixed.userErrors, mixed.cart.appliedGiftCards.map((c: any) => c.lastCharacters)], [[], ["0010"]]);
    const replaced = await update(cart.id, ["NO-SUCH-CARD-0000"]);
    assert.deepEqual([replaced.userErrors, replaced.cart.appliedGiftCards], [[], []], "an update to only bad codes leaves no card");
    assert.ok(live);
    const bad = await create({ lines: [line(shop.A)], giftCardCodes: ["NO-SUCH-CARD-0000"] });
    assert.deepEqual([bad.userErrors, bad.cart.appliedGiftCards], [[], []]);
  });

  test("a cart holds at most ten cards (MAXIMUM_EXCEEDED); a card in another currency is left out", async () => {
    const { cart } = await create({ lines: [line(shop.A)] });
    const refused = await update(cart.id, Array.from({ length: 11 }, (_, i) => `CARD-NUMBER-${String(i).padStart(6, "0")}`));
    assert.deepEqual([refused.cart, refused.userErrors.map((e: any) => e.code)], [null, ["MAXIMUM_EXCEEDED"]]);
    await withTx(t.db, (tx) => issueGiftCard(tx, shop.orgId, { initialMinor: 1000, currency: "USD", codeSha256: codeHash("USDCARD00000000011"), lastCharacters: "0011", expiresAt: null, note: null }, "test", randomUUIDv7()));
    const foreign = await update(cart.id, ["USDCARD00000000011"]);
    assert.deepEqual([foreign.userErrors, foreign.cart.appliedGiftCards], [[], []]);
  });

  test("a card switched off after it was applied stops paying and drops out of the list", async () => {
    const c = await card(800, "LATE-CARD-000000012");
    const { cart } = await create({ lines: [line(shop.A)], giftCardCodes: ["LATE-CARD-000000012"] });
    assert.equal(cart.appliedGiftCards.length, 1);
    await withTx(t.db, (tx) => disableGiftCard(tx, shop.orgId, c.id, 1));
    assert.deepEqual((await read(cart.id)).appliedGiftCards, []);
  });

  test("invalid codes are limited per cart across addresses and per address across new carts", async () => {
    const { cart } = await create({});
    for (let i = 0; i < 10; i++) {
      clientIp = `192.0.2.${i + 1}`;
      assert.deepEqual((await add(cart.id, ["INVALIDCARD0000"])).userErrors, []);
    }
    clientIp = "198.51.100.1";
    assert.equal((await update(cart.id, ["INVALIDCARD0000"])).userErrors[0].code, "MAXIMUM_EXCEEDED");
    for (let i = 0; i < 30; i++) {
      assert.deepEqual((await create({giftCardCodes: ["INVALIDCARD0000"]})).userErrors, []);
    }
    assert.equal((await create({giftCardCodes: ["INVALIDCARD0000"]})).userErrors[0].code, "MAXIMUM_EXCEEDED");
    clientIp = "198.51.100.2";
    assert.deepEqual((await create({giftCardCodes: ["INVALIDCARD0000"]})).userErrors, []);
  });

  test("each bad code in one call spends a guess, so one call cannot test more codes than the bucket has left", async () => {
    await card(700, "LAST-CARD-0000000019");
    const { cart } = await create({});
    clientIp = "192.0.2.200";
    for (let i = 0; i < 7; i++) assert.deepEqual((await add(cart.id, ["INVALIDCARD0000"])).userErrors, []);
    const many = Array.from({ length: 9 }, (_, i) => `GUESS-CARD-${String(i).padStart(7, "0")}`);
    assert.equal((await add(cart.id, [...many, "LAST-CARD-0000000019"])).userErrors[0].code, "MAXIMUM_EXCEEDED", "three guesses were left: the fourth code is not looked up");
    assert.deepEqual((await read(cart.id)).appliedGiftCards, [], "the refused call saved nothing");
    assert.equal((await add(cart.id, ["LAST-CARD-0000000019"])).userErrors[0].code, "MAXIMUM_EXCEEDED", "the cart's bucket is spent");
  });

  describe("a storefront server calling with the private token", () => {
    const bad = (codes = ["INVALIDCARD0000"]) => create({ giftCardCodes: codes });
    beforeEach(() => { clientIp = "203.0.113.50"; });

    test("many bad guesses with no buyer address never refuse another shopper's valid card", async () => {
      await card(1000, "SERVER-CARD-000015");
      server = { buyerIp: null };
      for (let i = 0; i < 35; i++) assert.deepEqual((await bad()).userErrors, []);
      assert.deepEqual((await create({ giftCardCodes: ["SERVER-CARD-000015"] })).userErrors, []);
      server = { buyerIp: "198.51.100.9" };
      assert.deepEqual((await create({ giftCardCodes: ["SERVER-CARD-000015"] })).userErrors, []);
    });

    test("each buyer address has its own bucket, and the server's own address only has the high relay ceiling", async () => {
      await card(1000, "SERVER-CARD-000016");
      server = { buyerIp: "198.51.100.1" };
      for (let i = 0; i < 30; i++) assert.deepEqual((await bad()).userErrors, []);
      assert.equal((await bad()).userErrors[0].code, "MAXIMUM_EXCEEDED");
      server = { buyerIp: "198.51.100.2" };
      assert.deepEqual((await create({ giftCardCodes: ["SERVER-CARD-000016"] })).userErrors, []);
      server = { buyerIp: "not an address" };
      assert.deepEqual((await bad()).userErrors, [], "an unusable header is an unknown address, not a shared bucket");
    });

    test("a caller that names a new buyer address for every guess is stopped by the address it calls from, and no one else is", async () => {
      await card(1000, "SERVER-CARD-000017");
      clientIp = "203.0.113.66";
      // The first guesses go through HTTP, so the relay address is the one the request came from; the rest straight to the limiter, which is faster.
      for (let i = 0; i < 3; i++) {
        server = { buyerIp: `10.0.${i}.1` };
        assert.deepEqual((await bad()).userErrors, []);
      }
      for (let i = 3; i < RELAY_LIMIT; i++) {
        const decided = await withTx(t.db, (tx) => applyGiftCards(tx, shop.orgId, { id: randomUUIDv7(), currency: "CAD", giftCardKeys: [] }, { kind: "set", codes: ["INVALIDCARD0000"] },
          ["giftCardCodes"], { client: `10.${(i >> 8) & 255}.${i & 255}.1`, relay: clientIp }, true));
        assert.deepEqual(decided, { keys: [] }, `guess ${i + 1}`);
      }
      server = { buyerIp: "10.255.255.1" };
      assert.equal((await bad()).userErrors[0].code, "MAXIMUM_EXCEEDED");
      server = null;
      assert.deepEqual((await bad()).userErrors, [], "the same address with the public token has its own small bucket, not yet used");
      clientIp = "203.0.113.50";
      server = { buyerIp: "198.51.100.9" };
      assert.deepEqual((await create({ giftCardCodes: ["SERVER-CARD-000017"] })).userErrors, [], "the shop's real storefront server is not locked out");
    });

    test("the public token cannot choose its own address", async () => {
      clientIp = "198.51.100.77";
      for (let i = 0; i < 30; i++) assert.deepEqual((await bad()).userErrors, []);
      // A browser that adds the header on top of the public token is still counted by the address it connects from.
      const res = await app.request("/api/2026-10/graphql.json", { method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": token, "shopify-storefront-buyer-ip": "198.51.100.78" },
        body: JSON.stringify({ query: `mutation($input: CartInput!) { cartCreate(input: $input) { userErrors { code } } }`, variables: { input: { giftCardCodes: ["INVALIDCARD0000"] } } }) },
      { incoming: { socket: { remoteAddress: clientIp } } });
      assert.equal(((await res.json()) as any).data.cartCreate.userErrors[0].code, "MAXIMUM_EXCEEDED");
    });
  });
});
