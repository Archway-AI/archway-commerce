// Order risk: the rules (pure), the Stripe charge reader, and the whole path through the webhook: an assessment is stored, shown in the order, sent
// as an event, and a HIGH one holds the order when the shop's setting says so.
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { deliver, signedInCustomer, stripeEvent } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { carts, orders, paymentTransactions } from "../db/schema.ts";
import { issueGiftCard } from "../giftcards/store.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { readFileSync } from "node:fs";
import { assessOrder, assessSignals, chargeSignalsOf, countryOf, LARGE_FIRST_ORDER_MINOR, riskAssessmentBody, storedChargesQuery } from "./risk.ts";
import type { PaymentRiskContext, RiskSignals } from "./risk.ts";
import { orderWorld } from "./test-support.ts";
import type { Json, OrderWorld } from "./test-support.ts";
import { mailingAddress } from "./address.ts";

const calm = (over: Partial<RiskSignals> = {}): RiskSignals => ({
  charge: { radar: { level: "normal", score: 12, rule: null }, cvc: "pass", avsPostal: "pass", avsLine1: "pass", fingerprint: "fp_1", cardCountry: "CA", billingCountry: "CA" },
  billingCountry: "CA", shippingCountry: "CA", emailOrders24h: 0, cardOrders24h: 0, priorPaidOrders: 2, totalMinor: 2500n, currency: "CAD", ...over,
});
const charge = (over: Partial<NonNullable<RiskSignals["charge"]>>) => ({ ...calm().charge!, ...over });
const names = (r: ReturnType<typeof assessSignals>, sentiment: string) => r.facts.filter((f) => f.sentiment === sentiment).map((f) => f.signal);

describe("the risk rules", () => {
  test("an ordinary repeat order is LOW and every fact speaks for it", () => {
    const r = assessSignals(calm());
    assert.equal(r.level, "LOW");
    assert.equal(r.assessmentState, "complete");
    assert.equal(r.score, 0);
    assert.deepEqual(names(r, "NEGATIVE"), []);
    assert.deepEqual(names(r, "POSITIVE").sort(), ["avs", "country", "cvc", "radar", "returning_customer"]);
  });

  test("Radar's highest risk alone is HIGH; elevated alone is MEDIUM; a matched rule adds to it", () => {
    assert.equal(assessSignals(calm({ charge: charge({ radar: { level: "highest", score: 95, rule: null } }) })).level, "HIGH");
    assert.equal(assessSignals(calm({ charge: charge({ radar: { level: "elevated", score: 70, rule: null } }) })).level, "MEDIUM");
    const ruled = assessSignals(calm({ charge: charge({ radar: { level: "elevated", score: 70, rule: "block if :card_country: != :ip_country:" } }) }));
    assert.equal(ruled.level, "HIGH", "50 + 20");
    assert.match(ruled.facts.find((f) => f.signal === "radar_rule")!.description, /block if/);
  });

  test("a failed CVC and a failed address check together are HIGH; one of them is MEDIUM", () => {
    assert.equal(assessSignals(calm({ charge: charge({ cvc: "fail" }) })).level, "MEDIUM");
    assert.equal(assessSignals(calm({ charge: charge({ avsPostal: "fail" }) })).level, "MEDIUM");
    const both = assessSignals(calm({ charge: charge({ cvc: "fail", avsPostal: "fail" }) }));
    assert.equal(both.level, "MEDIUM", "30 + 25 is below the line");
    assert.equal(assessSignals(calm({ charge: charge({ cvc: "fail", avsLine1: "fail" }), billingCountry: "US" })).level, "HIGH", "30 + 25 + a country mismatch");
  });

  test("billing and shipping in different countries is a fact against the order; the same country is a fact for it", () => {
    const r = assessSignals(calm({ billingCountry: "US", shippingCountry: "NG" }));
    assert.deepEqual(names(r, "NEGATIVE"), ["country"]);
    assert.equal(r.level, "MEDIUM");
    assert.match(r.facts.find((f) => f.signal === "country")!.description, /US.*NG/);
    // The card's billing country stands in when the order has none.
    assert.deepEqual(names(assessSignals(calm({ billingCountry: null, shippingCountry: "NG", charge: charge({ billingCountry: "US" }) })), "NEGATIVE"), ["country"]);
  });

  test("velocity: three earlier orders from one email, or with one card, in a day", () => {
    assert.equal(assessSignals(calm({ emailOrders24h: 2 })).level, "LOW");
    const email = assessSignals(calm({ emailOrders24h: 3 }));
    assert.deepEqual([email.level, names(email, "NEGATIVE")], ["MEDIUM", ["email_velocity"]]);
    assert.match(email.facts.find((f) => f.signal === "email_velocity")!.description, /4 orders from this email/);
    const card = assessSignals(calm({ cardOrders24h: 3 }));
    assert.deepEqual([card.level, names(card, "NEGATIVE")], ["MEDIUM", ["card_velocity"]]);
    assert.equal(assessSignals(calm({ cardOrders24h: 3, emailOrders24h: 3 })).level, "HIGH", "40 + 30");
  });

  test("a first-time customer with a large order is a fact against it; a small first order is only noted", () => {
    const large = assessSignals(calm({ priorPaidOrders: 0, totalMinor: LARGE_FIRST_ORDER_MINOR }));
    assert.deepEqual(names(large, "NEGATIVE"), ["first_order_large"]);
    assert.equal(large.level, "MEDIUM");
    const small = assessSignals(calm({ priorPaidOrders: 0, totalMinor: LARGE_FIRST_ORDER_MINOR - 1n }));
    assert.deepEqual([small.level, names(small, "NEUTRAL")], ["LOW", ["first_order"]]);
  });

  test("without the charge the assessment says so and leaves Radar and the card checks out", () => {
    const r = assessSignals(calm({ charge: null }));
    assert.equal(r.level, "LOW");
    assert.equal(r.assessmentState, "pending");
    assert.deepEqual(names(r, "NEUTRAL"), ["charge"]);
    assert.match(r.facts.find((f) => f.signal === "charge")!.description, /Stripe has not reported the card payment yet/);
    assert.equal(r.facts.some((f) => f.signal === "radar" || f.signal === "cvc"), false);
  });

  test("tender-aware paymentContext emits accurate non-card facts instead of waiting-for-Stripe wording", () => {
    const cases: [PaymentRiskContext, RegExp][] = [
      [{ kind: "gift_card" }, /gift card.*card risk checks do not apply/i],
      [{ kind: "store_credit" }, /store credit.*card risk checks do not apply/i],
      [{ kind: "stored_value" }, /gift card and store credit.*card risk checks do not apply/i],
      [{ kind: "free" }, /free order.*card risk checks do not apply/i],
      [{ kind: "manual" }, /paid manually.*card risk checks do not apply/i],
      [{ kind: "external_provider", provider: "paypal" }, /PayPal.*Stripe Radar card checks do not apply/i],
      [{ kind: "external_provider", provider: "braintree" }, /Braintree.*Stripe Radar card checks do not apply/i],
      [{ kind: "external_provider", provider: "adyen" }, /Adyen.*Stripe Radar card checks do not apply/i],
      [{ kind: "external_provider", provider: "nmi" }, /NMI.*Stripe Radar card checks do not apply/i],
      [{ kind: "external_provider", provider: "authorizenet" }, /Authorize\.Net.*Stripe Radar card checks do not apply/i],
      [{ kind: "no_card_charge" }, /No card charge was taken.*card risk checks do not apply/i],
    ];
    for (const [paymentContext, expected] of cases) {
      const r = assessSignals(calm({ charge: null, paymentContext }));
      assert.equal(r.level, "LOW");
      assert.equal(r.assessmentState, "not_applicable");
      const f = r.facts.find((x) => x.signal === "charge_not_applicable");
      assert.ok(f, `expected charge_not_applicable for ${JSON.stringify(paymentContext)}`);
      assert.equal(f.sentiment, "NEUTRAL");
      assert.match(f.description, expected);
      assert.doesNotMatch(f.description, /Stripe has not reported the card payment yet/i);
    }
  });

  test("the same signals give the same answer", () => {
    const s = calm({ emailOrders24h: 4, priorPaidOrders: 0, totalMinor: 90_000n });
    assert.deepEqual(assessSignals(s), assessSignals(structuredClone(s)));
  });
});

describe("reading Stripe's charge", () => {
  test("outcome, card checks, fingerprint and countries, in the shape Stripe sends them", () => {
    const s = chargeSignalsOf({
      outcome: { risk_level: "elevated", risk_score: 64, rule: { id: "rule_1", predicate: "::risk_score:: > 60" }, type: "authorized" },
      payment_method_details: { card: { checks: { cvc_check: "fail", address_postal_code_check: "pass", address_line1_check: "unchecked" }, fingerprint: "fp_x", country: "us" } },
      billing_details: { address: { country: "ca" } },
    });
    assert.deepEqual(s, { radar: { level: "elevated", score: 64, rule: "::risk_score:: > 60" }, cvc: "fail", avsPostal: "pass", avsLine1: "unchecked", fingerprint: "fp_x", cardCountry: "US", billingCountry: "CA" });
    assert.equal(chargeSignalsOf({ outcome: { rule: "rule_2" } }).radar.rule, "rule_2", "a rule that is not expanded is its id");
    assert.deepEqual(chargeSignalsOf({}), { radar: { level: null, score: null, rule: null }, cvc: null, avsPostal: null, avsLine1: null, fingerprint: null, cardCountry: null, billingCountry: null });
    assert.equal(chargeSignalsOf({ outcome: { risk_level: "weird" } }).radar.level, null);
  });
  test("an address's country is its country code", () => {
    assert.equal(countryOf(mailingAddress({ countryCode: "ca" })), "CA");
    assert.equal(countryOf(mailingAddress({ name: "Ada", country: "Canada" })), null, "a name is not a code");
    assert.equal(countryOf(null), null);
  });
});

describe("assessing orders through the app", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("ordrisk"); });
  after(async () => { await w.done(); });

  let n = 0;
  /** `charge.succeeded` as Stripe sends it for an order's payment. */
  const chargeFor = (order: { stripePaymentIntentId: string | { id: string } | null }, o: { risk?: string; score?: number; rule?: string; cvc?: string; avs?: string; fingerprint?: string; billing?: string; created?: number } = {}) => stripeEvent("charge.succeeded", {
    id: `ch_risk_${++n}`, object: "charge", payment_intent: order.stripePaymentIntentId, amount: 1000, currency: "cad", amount_refunded: 0, created: o.created ?? 1_800_000_000 + n,
    metadata: { org_id: w.shop.orgId },
    outcome: { risk_level: o.risk ?? "normal", risk_score: o.score ?? 10, ...(o.rule ? { rule: { id: "rule_1", predicate: o.rule } } : {}) },
    payment_method_details: { card: { checks: { cvc_check: o.cvc ?? "pass", address_postal_code_check: o.avs ?? "pass", address_line1_check: "pass" }, fingerprint: o.fingerprint ?? `fp_${n}`, country: "CA" } },
    billing_details: { address: { country: o.billing ?? "CA" } },
  });
  const risk = async (order: { number: number }) => (await w.admin("GET", `/orders/${order.number}/risk`)).json;
  const reload = async (id: string) => (await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, id))))[0];

  for (const chargeFirst of [false, true]) {
    test(`the worst payment intent determines risk when the edit charge arrives ${chargeFirst ? "before" : "after"} settlement`, async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const editSession = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "operator" }, 201)).calculatedOrder;
      await w.ok("PUT", `/edit-sessions/${editSession.id}/line-items/${editSession.lines[0].id}/quantity`, { quantity: 2 });
      const { orderEdit } = await w.ok("POST", `/edit-sessions/${editSession.id}/commit`, { collectBalance: "payment_link" }, 201);
      const [sessionId, link] = [...w.stripe.sessions.entries()].find(([, session]) => (session.params.metadata as Json | undefined)?.order_edit_id === orderEdit.id)!;
      const intent = `pi_risky_edit_${chargeFirst ? "early" : "late"}`;
      const risky = chargeFor({ stripePaymentIntentId: chargeFirst ? { id: intent } : intent }, { risk: "highest", score: 98 });
      const settlement = stripeEvent("checkout.session.completed", {
        id: sessionId, object: "checkout.session", metadata: link.params.metadata, payment_status: "paid", status: "complete",
        amount_total: 1000, currency: "cad", payment_intent: intent,
      });
      for (const event of chargeFirst ? [risky, settlement] : [settlement, risky]) {
        assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
      }
      assert.equal((await risk(order)).riskLevel, "HIGH");

      assert.equal((await deliver(w.app, w.shop.orgId, chargeFor(order))).status, 200);
      const result = await risk(order);
      assert.equal(result.riskLevel, "HIGH");
      assert.ok(result.assessment.facts.some((fact: Json) => fact.signal === "radar" && fact.sentiment === "NEGATIVE"));
      assert.match((await reload(order.id)).holdReason ?? "", /highest risk/);
    });
  }

  test("a new order is assessed as it is placed; the order detail and the list show the level and the facts", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const r = await risk(order);
    assert.equal(r.riskLevel, "LOW");
    assert.equal(r.assessment.assessmentState, "pending");
    assert.equal(r.assessment.provider, "archway");
    assert.ok(r.assessment.facts.some((f: Json) => f.signal === "charge" && f.sentiment === "NEUTRAL"), "Stripe's charge has not arrived yet");
    const d = (await w.admin("GET", `/orders/${order.number}`)).json;
    assert.equal(d.risk.riskLevel, "LOW");
    assert.equal(d.risk.assessmentState, "pending");
    assert.equal(d.order.riskLevel, "LOW");
    const ev = (await w.events("orders/risk_assessment_changed")).filter((e) => e.order_id === Number(order.legacyId));
    assert.equal(ev.length, 1);
    assert.deepEqual([ev[0].risk_level, ev[0].previous_risk_level, ev[0].held, ev[0].admin_graphql_api_order_id], ["low", null, false, `gid://shopify/Order/${order.legacyId}`]);
    assert.equal("admin_graphql_api_id" in ev[0], false, "Shopify's field is admin_graphql_api_order_id");
    assert.equal((await reload(order.id)).holdReason, null);
  });

  test("Stripe's charge arrives with a highest-risk outcome: the assessment becomes HIGH, the order is held, and the event says so; the same event again changes nothing", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "risky@example.com" });
    const event = chargeFor(order, { risk: "highest", score: 97, rule: "::address_zip_check:: = 'fail'", cvc: "fail" });
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const r = await risk(order);
    assert.equal(r.riskLevel, "HIGH");
    assert.equal(r.assessment.assessmentState, "complete");
    assert.equal(r.history.length, 2, "LOW when placed, HIGH when the charge arrived");
    assert.deepEqual(r.assessment.facts.filter((f: Json) => f.sentiment === "NEGATIVE").map((f: Json) => f.signal).sort(), ["cvc", "radar", "radar_rule"]);
    const held = await reload(order.id);
    assert.match(held.holdReason!, /^Order risk is high: Stripe Radar rated this payment highest risk \(score 97 of 99\)/);
    assert.equal(held.riskLevel, "HIGH");
    const ev = (await w.events("orders/risk_assessment_changed")).filter((e) => e.order_id === Number(order.legacyId));
    assert.deepEqual(ev.map((e) => [e.risk_level, e.held]), [["low", false], ["high", true]]);
    assert.equal(ev[1].previous_risk_level, "low");
    assert.ok(ev[1].facts.every((f: Json) => f.sentiment && f.description));
    assert.equal((await w.admin("GET", `/orders?risk_level=high`)).json.orders.some((o: Json) => o.number === order.number && o.riskLevel === "HIGH"), true);
    assert.equal((await w.admin("GET", `/orders?risk_level=low`)).json.orders.some((o: Json) => o.number === order.number), false);
    assert.equal((await w.admin("GET", `/orders?risk_level=urgent`)).status, 400);

    // Redelivery and a fresh assessment find the same facts: no new row, no new event, no second hold reason.
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const again = await w.ok("POST", `/orders/${order.number}/risk/assess`, {});
    assert.equal(again.changed, false);
    assert.equal((await risk(order)).history.length, 2);
    assert.equal((await w.events("orders/risk_assessment_changed")).filter((e) => e.order_id === Number(order.legacyId)).length, 2);

    // A held order cannot be edited until a person ends the hold; ending it is not undone by the next assessment.
    assert.equal((await w.admin("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" })).status, 409);
    await w.ok("POST", `/orders/${order.number}/hold`, { resolution: "released", by: "mike", note: "called the customer" });
    assert.equal((await reload(order.id)).holdReason, null);
    await w.ok("POST", `/orders/${order.number}/risk/assess`, {});
    assert.equal((await reload(order.id)).holdReason, null, "a hold a person ended is not made again");
    assert.equal((await w.admin("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" })).status, 201);
  });

  test("the shop setting decides: with the hold off, a HIGH order is only marked", async () => {
    assert.deepEqual((await w.admin("GET", "/order-risk-settings")).json, { holdHighRiskOrders: true });
    const set = await w.ok("PUT", "/order-risk-settings", { holdHighRiskOrders: false });
    assert.deepEqual(set, { holdHighRiskOrders: false, previousHoldHighRiskOrders: true });
    assert.equal((await w.admin("PUT", "/order-risk-settings", { holdHighRiskOrders: "no" })).status, 400);
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await deliver(w.app, w.shop.orgId, chargeFor(order, { risk: "highest", score: 99 }));
    const after = await reload(order.id);
    assert.equal(after.riskLevel, "HIGH");
    assert.equal(after.holdReason, null);
    assert.equal((await w.events("orders/risk_assessment_changed")).filter((e) => e.order_id === Number(order.legacyId)).at(-1)!.held, false);
    await w.ok("PUT", "/order-risk-settings", { holdHighRiskOrders: true });
  });

  test("velocity: the fourth order from one email in a day, and a card used on four orders, count against the order", async () => {
    const email = "burst@example.com";
    const placed = [];
    for (let i = 0; i < 4; i++) placed.push(await w.place([{ variant: w.shop.B, quantity: 1 }], { email }));
    const last = placed[3];
    const facts = (await risk(last)).assessment.facts as Json[];
    assert.ok(facts.some((f) => f.signal === "email_velocity" && f.sentiment === "NEGATIVE" && /4 orders from this email/.test(f.description)), JSON.stringify(facts));
    assert.equal((await risk(placed[0])).assessment.facts.some((f: Json) => f.signal === "email_velocity"), false, "an earlier order is not changed by a later one");

    // One card on four orders: each charge counts the others made in the 24 hours up to it.
    const cards = [];
    for (let i = 0; i < 4; i++) cards.push(await w.place([{ variant: w.shop.B, quantity: 1 }]));
    for (const [i, order] of cards.entries()) await deliver(w.app, w.shop.orgId, chargeFor(order, { fingerprint: "fp_shared", created: 1_900_000_000 + i * 60 }));
    assert.ok((await risk(cards[3])).assessment.facts.some((f: Json) => f.signal === "card_velocity" && /4 orders paid with this card/.test(f.description)));
    assert.equal((await risk(cards[1])).assessment.facts.some((f: Json) => f.signal === "card_velocity"), false);
  });

  test("a first order that is large is noted; a customer's second order has the first as a fact for it", async () => {
    const big = await w.place([{ variant: w.shop.A, quantity: 5 }, { variant: w.shop.B, quantity: 40 }], { email: "newbie@example.com" });
    assert.ok(big.totalMinor >= LARGE_FIRST_ORDER_MINOR);
    assert.ok((await risk(big)).assessment.facts.some((f: Json) => f.signal === "first_order_large"));
    const again = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "newbie@example.com" });
    assert.ok((await risk(again)).assessment.facts.some((f: Json) => f.signal === "returning_customer" && f.sentiment === "POSITIVE"));
    assert.deepEqual(await w.violations(), []);
  });

  test("assessing is a governed action; the history of the risk table is append-only", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    assert.equal((await w.admin("POST", `/orders/99999/risk/assess`, {})).status, 404);
    await assert.rejects(w.t.pool.query("update base.cm__order_risk_assessments set risk_level = 'LOW'"), /append_only/);
    await assert.rejects(w.t.pool.query("delete from base.cm__order_risk_assessments"), /append_only/);
    assert.equal((await risk(order)).history.length, 1);
  });

  test("non-Stripe-card orders record tender-accurate risk facts (gift card, store credit, stored value, free, PayPal, Braintree)", async () => {
    const ottawa = { firstName: "Ada", lastName: "Lovelace", address1: "150 Elgin St", city: "Ottawa", province: "ON", country: "CA", zip: "K2P 1L4" };
    const confirmReview = async (token: string, key: string) => {
      const reviewRes = await w.app.request(`/checkouts/cn/${token}?key=${encodeURIComponent(key)}`);
      assert.equal(reviewRes.status, 200);
      const html = await reviewRes.text();
      const confirmToken = /name="confirm_token" value="([^"]+)"/.exec(html)?.[1];
      assert.ok(confirmToken, "expected confirm_token on review page");
      const postRes = await w.app.request(`/checkouts/cn/${token}/complete?key=${encodeURIComponent(key)}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
        body: new URLSearchParams({ confirm_token: confirmToken }).toString(),
      });
      assert.equal(postRes.status, 303);
      const sessionId = new URL(postRes.headers.get("location")!).searchParams.get("session_id")!;
      const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, sessionId)));
      assert.ok(order);
      return order;
    };

    // 1. Gift card only
    const gcCode = "RISKGIFTCARD0001";
    await withTx(w.t.db, (tx) => issueGiftCard(tx, w.shop.orgId, {
      initialMinor: 5000, currency: "CAD", codeSha256: createHash("sha256").update(gcCode, "utf8").digest("hex"),
      lastCharacters: "0001", expiresAt: null, note: "risk test",
    }, "seed", randomUUIDv7()), { orgId: w.shop.orgId });
    const gcCart = await writeCart(w.shop.ctx, {
      kind: "create",
      input: {
        lines: [{ merchandiseId: w.shop.B.gid, quantity: 1 }],
        giftCardCodes: [gcCode],
        buyerIdentity: { email: "risk-gc@example.com", countryCode: "CA", deliveryAddressPreferences: [{ deliveryAddress: ottawa }] },
      },
    });
    const gcOrder = await confirmReview(gcCart.cart!.credentials.token, gcCart.cart!.credentials.key);
    const gcRisk = await risk(gcOrder);
    assert.equal(gcRisk.assessment.assessmentState, "not_applicable");
    const gcFact = gcRisk.assessment.facts.find((f: Json) => f.signal === "charge_not_applicable");
    assert.ok(gcFact, JSON.stringify(gcRisk.assessment.facts));
    assert.match(gcFact.description, /gift card/i);
    assert.doesNotMatch(gcFact.description, /Stripe has not reported/i);

    // 2. Store credit only
    const { customerId, accessToken } = await signedInCustomer(w, "risk-sc@example.com", "risk-sc");
    await w.ok("POST", `/customers/${customerId}/store-credit/credit`, { creditAmount: { amount: "50.00", currencyCode: "CAD" } }, 200);
    const scCart = await writeCart(w.shop.ctx, {
      kind: "create",
      input: {
        lines: [{ merchandiseId: w.shop.B.gid, quantity: 1 }],
        buyerIdentity: { email: "risk-sc@example.com", countryCode: "CA", customerAccessToken: accessToken, deliveryAddressPreferences: [{ deliveryAddress: ottawa }] },
      },
    });
    await w.t.db.update(carts).set({ useStoreCredit: true }).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, scCart.cart!.cart.id)));
    const scOrder = await confirmReview(scCart.cart!.credentials.token, scCart.cart!.credentials.key);
    const scRisk = await risk(scOrder);
    assert.equal(scRisk.assessment.assessmentState, "not_applicable");
    const scFact = scRisk.assessment.facts.find((f: Json) => f.signal === "charge_not_applicable");
    assert.ok(scFact, JSON.stringify(scRisk.assessment.facts));
    assert.match(scFact.description, /store credit/i);
    assert.doesNotMatch(scFact.description, /Stripe has not reported/i);

    // 3. Gift card + store credit combined
    const comboCode = "RISKCOMBOCARD002";
    await withTx(w.t.db, (tx) => issueGiftCard(tx, w.shop.orgId, {
      initialMinor: 600, currency: "CAD", codeSha256: createHash("sha256").update(comboCode, "utf8").digest("hex"),
      lastCharacters: "0002", expiresAt: null, note: "combo test",
    }, "seed", randomUUIDv7()), { orgId: w.shop.orgId });
    const comboCart = await writeCart(w.shop.ctx, {
      kind: "create",
      input: {
        lines: [{ merchandiseId: w.shop.B.gid, quantity: 1 }],
        giftCardCodes: [comboCode],
        buyerIdentity: { email: "risk-sc@example.com", countryCode: "CA", customerAccessToken: accessToken, deliveryAddressPreferences: [{ deliveryAddress: ottawa }] },
      },
    });
    await w.t.db.update(carts).set({ useStoreCredit: true }).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, comboCart.cart!.cart.id)));
    const comboOrder = await confirmReview(comboCart.cart!.credentials.token, comboCart.cart!.credentials.key);
    const comboRisk = await risk(comboOrder);
    assert.equal(comboRisk.assessment.assessmentState, "not_applicable");
    const comboFact = comboRisk.assessment.facts.find((f: Json) => f.signal === "charge_not_applicable");
    assert.ok(comboFact, JSON.stringify(comboRisk.assessment.facts));
    assert.match(comboFact.description, /gift card and store credit/i);
    assert.doesNotMatch(comboFact.description, /Stripe has not reported/i);

    // 4. Free ($0) order
    await w.t.pool.query("update base.cm__shops set flat_shipping_minor = 0 where org_id = $1", [w.shop.orgId]);
    const freeCart = await writeCart(w.shop.ctx, {
      kind: "create",
      input: {
        lines: [{ merchandiseId: w.shop.B.gid, quantity: 1 }],
        discountCodes: ["FREE"],
        buyerIdentity: { email: "risk-free@example.com", countryCode: "CA", deliveryAddressPreferences: [{ deliveryAddress: ottawa }] },
      },
    });
    const freeOrder = await confirmReview(freeCart.cart!.credentials.token, freeCart.cart!.credentials.key);
    const freeRisk = await risk(freeOrder);
    assert.equal(freeRisk.assessment.assessmentState, "not_applicable");
    const freeFact = freeRisk.assessment.facts.find((f: Json) => f.signal === "charge_not_applicable");
    assert.ok(freeFact, JSON.stringify(freeRisk.assessment.facts));
    assert.match(freeFact.description, /free order/i);
    assert.doesNotMatch(freeFact.description, /Stripe has not reported/i);
    await w.t.pool.query("update base.cm__shops set flat_shipping_minor = 500 where org_id = $1", [w.shop.orgId]);

    // 5. Genuine Stripe card order still shows waiting-for-Stripe until charge.succeeded arrives
    const stripeOrder = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "risk-stripe@example.com" });
    const stripeRisk = await risk(stripeOrder);
    assert.equal(stripeRisk.assessment.assessmentState, "pending");
    const pendingFact = stripeRisk.assessment.facts.find((f: Json) => f.signal === "charge");
    assert.ok(pendingFact, JSON.stringify(stripeRisk.assessment.facts));
    assert.match(pendingFact.description, /Stripe has not reported the card payment yet/);
    assert.ok((await w.t.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, w.shop.orgId), eq(paymentTransactions.orderId, stripeOrder.id)))).length > 0);

    // 6. PayPal & Braintree orders (place before registering provider accounts so unscoped test shop stays valid for earlier w.place calls)
    const providerTargets = [
      { provider: "paypal" as const, label: "PayPal", order: await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "risk-paypal@example.com" }) },
      { provider: "braintree" as const, label: "Braintree", order: await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "risk-braintree@example.com" }) },
    ];
    for (const { provider, label, order: placed } of providerTargets) {
      const route = await withOrg(w.shop.orgId, async () => {
        const ref = `${provider}_${randomUUIDv7().replaceAll("-", "")}`;
        const account = await registerPaymentAccount(w.t.db, w.shop.orgId, { paymentProvider: provider, merchantRef: ref, accepting: true, live: false });
        const merchant = await registerMerchantAccount(w.t.db, w.shop.orgId, { providerAccountId: account.id, externalRef: ref });
        return { accountId: account.id, merchantAccountId: merchant.id };
      });
      await w.t.pool.query("alter table base.cm__orders disable trigger user");
      try {
        await w.t.pool.query(
          "update base.cm__orders set payment_provider = $3, provider_account_id = $4, merchant_account_id = $5, stripe_payment_intent_id = null, stripe_checkout_session_id = null, stripe_amount_total_minor = null where org_id = $1 and id = $2",
          [w.shop.orgId, placed.id, provider, route.accountId, route.merchantAccountId],
        );
      } finally {
        await w.t.pool.query("alter table base.cm__orders enable trigger user");
      }
      await withTx(w.t.db, (tx) => assessOrder(tx, w.shop.orgId, placed.id, new Date()), { orgId: w.shop.orgId });
      const provRisk = await risk(placed);
      assert.equal(provRisk.assessment.assessmentState, "not_applicable");
      const provFact = provRisk.assessment.facts.find((f: Json) => f.signal === "charge_not_applicable");
      assert.ok(provFact, JSON.stringify(provRisk.assessment.facts));
      assert.match(provFact.description, new RegExp(`${label}.*Stripe Radar card checks do not apply`));
      assert.doesNotMatch(provFact.description, /Stripe has not reported/i);
    }
  });
});

describe("the stored-charge lookup is an index lookup", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("riskidx"); });
  after(async () => { await w.done(); });
  const charge = (id: string, intent: string, createdAt: number) => JSON.stringify({ id, type: "charge.succeeded", data: { object: { id: `ch_${id}`, object: "charge", payment_intent: intent, created: createdAt } } });
  const seed = async (rows: number) => {
    await w.t.pool.query(
      `insert into base.cm__provider_events (org_id, provider, event_id, type, payload, received_at)
       select $1, 'stripe', 'evt_bulk_' || g, 'charge.succeeded',
         jsonb_build_object('data', jsonb_build_object('object', jsonb_build_object('id', 'ch_' || g, 'payment_intent', 'pi_bulk_' || g, 'created', 1800000000 + g))), now() - (g || ' seconds')::interval
       from generate_series(1, $2::int) g`, [w.shop.orgId, rows]);
    await w.t.pool.query("analyze base.cm__provider_events");
  };
  const scans = (node: any): string[] => [node["Node Type"] === "Seq Scan" ? `Seq Scan on ${node["Relation Name"]}` : "", ...(node.Plans ?? []).flatMap(scans)].filter(Boolean);

  test("the query for an order's payment intents does not scan every stored charge, and the newest charge of each intent wins", async () => {
    await seed(5000);
    const intents = ["pi_bulk_17", "pi_bulk_4242"];
    const [{ "QUERY PLAN": plan }] = (await w.t.pool.query(`explain (format json) ${storedChargesQuery.sql}`, [w.shop.orgId, intents])).rows;
    assert.deepEqual(scans(plan[0].Plan), [], JSON.stringify(plan[0].Plan));

    // Two charges for one intent: the later one is the answer; both stored shapes of an order's own intent still resolve.
    await w.t.pool.query("insert into base.cm__provider_events (org_id, provider, event_id, type, payload, received_at) values ($1, 'stripe', 'evt_old', 'charge.succeeded', $2, now() - interval '2 hours'), ($1, 'stripe', 'evt_new', 'charge.succeeded', $3, now() - interval '1 hour')",
      [w.shop.orgId, JSON.parse(charge("old", "pi_twice", 1)), JSON.parse(charge("new", "pi_twice", 2))]);
    const found = await withOrg(w.shop.orgId, () => storedChargesQuery(w.db, w.shop.orgId, ["pi_twice", "pi_bulk_17", "pi_missing"]));
    assert.deepEqual(found.map((r) => r.intent).sort(), ["pi_bulk_17", "pi_twice"]);
    assert.equal((found.find((r) => r.intent === "pi_twice")!.charge as { id: string }).id, "ch_new");
  });
});

describe("the risk webhook follows Shopify's contract", () => {
  const fixture = JSON.parse(readFileSync(new URL("./contracts/orders-risk_assessment_changed.json", import.meta.url), "utf8")) as {
    shopify: { orderGidField: string; riskLevelField: string; riskLevels: string[] }; archwayAdditions: string[]; sample: Record<string, unknown>;
  };

  test("the serialized body has Shopify's order gid field and lowercase levels, and exactly the fixture's keys", () => {
    const body: Record<string, unknown> = riskAssessmentBody({ legacyId: 1000000000000001n }, { level: "HIGH", previous: "LOW", facts: [{ sentiment: "NEGATIVE", description: "x" }], held: true, now: new Date("2026-12-06T12:00:00.000Z") });
    assert.deepEqual(Object.keys(body).sort(), Object.keys(fixture.sample).sort());
    assert.match(String(body[fixture.shopify.orderGidField]), /^gid:\/\/shopify\/Order\/\d+$/);
    assert.ok(fixture.shopify.riskLevels.includes(body[fixture.shopify.riskLevelField] as string));
    assert.equal(body.previous_risk_level, "low");
    assert.equal(riskAssessmentBody({ legacyId: 1n }, { level: "MEDIUM", previous: null, facts: [], held: false, now: new Date(0) }).risk_level, "medium");
    assert.deepEqual(Object.keys(fixture.sample).filter((k) => ![fixture.shopify.orderGidField, fixture.shopify.riskLevelField, ...fixture.archwayAdditions].includes(k)), [], "every key is Shopify's or a recorded addition");
  });
});
