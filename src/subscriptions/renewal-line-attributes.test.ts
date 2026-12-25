// Single-use / checkout-ephemeral line attribute filtering on subscription contracts and renewals:
//   - Signup order lines keep all attributes (so initial fulfillment can redeem single-use bindings/tokens).
//   - Subscription contract lines and renewal orders (both Stripe Billing and Archway MIT) strip ephemeral
//     checkout keys (`_ephemeral_*`, `_once_*`, `*_nonce`, `_checkout/_fulfillment/_order/_session` `_binding`/`_token`)
//     plus any extra keys configured in `subscriptions.nonRecurringLineAttributeKeys` (case-insensitive & trimmed),
//     while preserving durable merchant attributes (including `_book_binding`, `_design_token`, `engraving`, `_template_id`).
//   - Legacy contracts already storing ephemeral keys in DB still strip them defensively on renewal.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { stripeEvent } from "../checkout/test-support.ts";
import { orderLines, orders, sellingPlans, shopSettingsRows, subscriptionContracts } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { setLogSink } from "../ops/log.ts";
import { invalidateShopSettings } from "../shop/settings.ts";
import { isEphemeralLineAttributeKey, recurringLineAttributesOf } from "./custom-attributes.ts";
import { runDueMitCycles } from "./mit-scheduler.ts";
import { fixture } from "./p2c-support.ts";
import { GROUP_BODY, deliver, invoiceObject, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "./test-support.ts";
import type { World } from "./test-support.ts";

describe("ephemeral checkout line attribute rules", () => {
  test("strips built-in ephemeral keys (case- and whitespace-insensitively) and configured keys without false positives on durable merchant attributes", () => {
    for (const key of [
      "_checkout_binding",
      " _Checkout_Binding ",
      "_fulfillment_token",
      "_FULFILLMENT_TOKEN",
      "_order_binding",
      "_session_token",
      "_session_nonce",
      "_Request_Nonce",
      "_ephemeral_preview",
      "_ONCE_PROMO",
    ]) {
      assert.equal(isEphemeralLineAttributeKey(key), true, key);
    }
    // Legitimate durable merchant attributes (even ones ending in _binding or _token) must NOT be falsely stripped.
    for (const key of [
      "engraving",
      "gift_note",
      "_template_id",
      "_book_binding",
      "_ski_binding",
      "_design_token",
      "_style_token",
      "_theme_token",
      "checkout_binding",
      "_edition",
    ]) {
      assert.equal(isEphemeralLineAttributeKey(key), false, key);
    }
    assert.equal(isEphemeralLineAttributeKey("_custom_binding", ["_custom_binding"]), true);
    assert.equal(isEphemeralLineAttributeKey(" _CUSTOM_BINDING ", ["_custom_binding"]), true);
    assert.equal(isEphemeralLineAttributeKey("One Time Promo", ["One Time Promo"]), true);

    assert.deepEqual(
      recurringLineAttributesOf(
        [
          { key: " _Checkout_Binding ", value: "bnd_123" },
          { key: "_FULFILLMENT_TOKEN", value: "tok_456" },
          { key: "_custom_one_shot", value: "drop" },
          { key: "_book_binding", value: "hardcover" },
          { key: "engraving", value: "Alex" },
          { key: "_template_id", value: "tpl_42" },
        ],
        ["_custom_one_shot"],
      ),
      [
        { key: "_book_binding", value: "hardcover" },
        { key: "engraving", value: "Alex" },
        { key: "_template_id", value: "tpl_42" },
      ],
    );
  });
});

describe("Stripe Billing subscription contracts and renewals strip ephemeral line attributes", () => {
  let w: World;
  let restoreLog: () => void;
  let checkoutId: string;
  let originOrderId: string;
  let renewals = 0;

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("renewattrs", { flatShippingMinor: 0n });
    await w.t.db.insert(shopSettingsRows).values({
      orgId: w.shop.orgId,
      settings: { "subscriptions.nonRecurringLineAttributeKeys": "_custom_one_shot,Promo Claim Id" },
    }).onConflictDoUpdate({
      target: shopSettingsRows.orgId,
      set: { settings: { "subscriptions.nonRecurringLineAttributeKeys": "_custom_one_shot,Promo Claim Id" } },
    });
    invalidateShopSettings(w.t.db, w.shop.orgId);
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));

    const made = await writeCart(w.shop.ctx, {
      kind: "create",
      input: {
        lines: [{
          merchandiseId: w.shop.B.gid,
          quantity: 2,
          sellingPlanId: `gid://shopify/SellingPlan/${plan.legacyId}`,
          attributes: [
            { key: "_checkout_binding", value: "bnd_signup_only" },
            { key: "_Fulfillment_Token", value: "tok_signup_only" },
            { key: "_request_nonce", value: "nonce_signup_only" },
            { key: "_ephemeral_preview", value: "prev_signup_only" },
            { key: "_once_claim", value: "once_signup_only" },
            { key: "_CUSTOM_ONE_SHOT", value: "configured_drop" },
            { key: "Promo Claim Id", value: "claim_99" },
            { key: "_book_binding", value: "linen" },
            { key: "engraving", value: "Alex" },
            { key: "_template_id", value: "tpl_edition_1" },
          ],
        }],
        buyerIdentity: { email: "ada@example.com" },
      },
    });
    assert.deepEqual(made.userErrors, []);
    const cart = { token: made.cart!.credentials.token, key: made.cart!.credentials.key, id: made.cart!.cart.id };
    const started = await startCheckout(w, cart);
    checkoutId = started.checkout.id;
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "ada@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", checkoutId))).status, 200);

    const [origin] = await w.t.db.select().from(orders)
      .where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, checkoutId)));
    assert.ok(origin);
    originOrderId = origin.id;
  });

  after(async () => {
    await settleBackgroundEmails();
    restoreLog();
    await w.t.drop();
  });

  const durable = [
    { key: "_book_binding", value: "linen" },
    { key: "engraving", value: "Alex" },
    { key: "_template_id", value: "tpl_edition_1" },
  ];

  async function renew() {
    const id = `in_ephem_${++renewals}`;
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", invoiceObject(w, checkoutId, { id, total: 1800 })))).status, 200);
    const [order] = await w.t.db.select().from(orders)
      .where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeInvoiceId, id)));
    assert.ok(order);
    const [line] = await w.t.db.select().from(orderLines)
      .where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id)));
    assert.ok(line);
    return { order, line };
  }

  test("signup order retains single-use binding, while contract lines and renewals strip ephemeral and configured keys", async () => {
    const [originLine] = await w.t.db.select().from(orderLines)
      .where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, originOrderId)));
    assert.ok(originLine.attributes.some((a) => a.key === "_checkout_binding" && a.value === "bnd_signup_only"));
    assert.ok(originLine.attributes.some((a) => a.key === "engraving" && a.value === "Alex"));

    const [contract] = await w.t.db.select().from(subscriptionContracts)
      .where(eq(subscriptionContracts.orgId, w.shop.orgId));
    assert.deepEqual(contract.lines[0].attributes, durable);

    const { line: renewalLine } = await renew();
    assert.deepEqual(renewalLine.attributes, durable);
  });

  test("legacy contract rows that already hold ephemeral keys still strip them defensively on renewal", async () => {
    const [contract] = await w.t.db.select().from(subscriptionContracts)
      .where(eq(subscriptionContracts.orgId, w.shop.orgId));
    const legacyLines = contract.lines.map((l) => ({
      ...l,
      attributes: [
        { key: "_checkout_binding", value: "bnd_legacy_stale" },
        { key: "_custom_one_shot", value: "legacy_configured" },
        ...durable,
      ],
    }));
    await w.t.db.update(subscriptionContracts).set({ lines: legacyLines })
      .where(and(eq(subscriptionContracts.orgId, w.shop.orgId), eq(subscriptionContracts.id, contract.id)));

    const { line: renewalLine } = await renew();
    assert.deepEqual(renewalLine.attributes, durable);
  });
});

test("Archway MIT renewals defensively strip ephemeral and configured line attributes from legacy contracts", async (t) => {
  const { admin, db, orgId, contract, now, gateway, route } = await fixture(t);
  await admin.insert(shopSettingsRows).values({
    orgId,
    settings: { "subscriptions.nonRecurringLineAttributeKeys": "_shop_ephemeral" },
  }).onConflictDoUpdate({
    target: shopSettingsRows.orgId,
    set: { settings: { "subscriptions.nonRecurringLineAttributeKeys": "_shop_ephemeral" } },
  });
  invalidateShopSettings(admin, orgId);
  invalidateShopSettings(db, orgId);
  const taintedLines = contract.lines.map((l) => ({
    ...l,
    attributes: [
      { key: "_checkout_binding", value: "bnd_mit_stale" },
      { key: "_shop_ephemeral", value: "drop_mit" },
      { key: "engraving", value: "Sam" },
    ],
  }));
  await admin.update(subscriptionContracts).set({ lines: taintedLines })
    .where(and(eq(subscriptionContracts.orgId, orgId), eq(subscriptionContracts.id, contract.id)));

  await runDueMitCycles(db, orgId, new Map([[route.merchantAccountId, gateway]]), now);
  const [renewalOrder] = await admin.select().from(orders).where(eq(orders.orgId, orgId));
  assert.ok(renewalOrder, "expected MIT renewal order");
  const [renewalLine] = await admin.select().from(orderLines)
    .where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, renewalOrder.id)));
  assert.deepEqual(renewalLine.attributes, [{ key: "engraving", value: "Sam" }]);
});
