// The L4 real-Stripe scenarios, one per item of the stripe-sandbox suite, against Stripe TEST mode only:
//
//   STRIPE_SECRET_KEY=sk_test_... ARCHWAY_VALIDATION=<runid> node scripts/verify/stripe-sandbox-harness.ts --scenario <name>
//   node scripts/verify/stripe-sandbox-harness.ts --simulate [--require-postgres | --in-process-only] [--out <file>]  (offline: every provider, against in-process fakes + Postgres when DATABASE_URL is set)
//
// It refuses to run without a sk_test_ key and an ARCHWAY_VALIDATION run id, refuses any live key in the environment, and tags every Stripe object it makes with
// metadata archway_validation=<runid>. A write that would leave an object untagged is refused before it is sent. The HTTP client is injectable, so the tests
// capture every request offline (scripts/verify/stripe-http-fake.ts); nothing here reads a credential but STRIPE_SECRET_KEY.
import { createHmac } from "node:crypto";
import { parseArgs } from "node:util";
import { Hono } from "hono";
import type Stripe from "stripe";
import { planZeroDueTenders, signZeroDueConfirmToken, verifyZeroDueConfirmToken, zeroDueTermsOf } from "../../src/checkout/free.ts";
import { findSessionByRequest, loadStripe, REQUEST_METADATA, signPayload, stripePort, verifyEvent } from "../../src/checkout/stripe.ts";
import { PROXIED_PATHS, proxyTarget } from "../../src/checkout/shop-domain.ts";
import { NON_TAXABLE_STRIPE_TAX_CODE } from "../../src/tax/product-tax-code.ts";
import type { Registry } from "./provider-matrix-harness.ts";
import { liveKeyVariables, redact, STRIPE_KEY_VARIABLE, stripeTestKeyProblem, type Env } from "./safety.ts";
import { CREATE_PATHS, tagStripePort, UNTAGGABLE_PATHS, VALIDATION_KEY } from "./stripe-tag.ts";

export const SCENARIOS = ["checkout", "apple-pay-domain", "webhooks", "edit-refund", "disputes", "subscriptions", "tax-refund", "recover", "giftcards"] as const;
export type ScenarioName = (typeof SCENARIOS)[number];
export type StepResult = { name: string; ok: boolean; detail: unknown };
export type ScenarioResult = { scenario: ScenarioName; ok: boolean; steps: StepResult[] };
type FetchLike = typeof fetch;
export type HarnessOptions = { env: Env; fetch?: FetchLike; sleep?: (ms: number) => Promise<void>; log?: (line: string) => void; registry?: Registry };

/** Why this environment may not run against Stripe, or undefined. Never quotes a key. */
export function liveRefusal(env: Env): string | undefined {
  const live = liveKeyVariables(env);
  if (live.length) return `refusing to run: ${live.join(", ")} holds a live Stripe key`;
  if (env.ARCHWAY_ALLOW_LIVE_STRIPE) return "refusing to run: ARCHWAY_ALLOW_LIVE_STRIPE is set";
  const key = stripeTestKeyProblem(env);
  if (key) return `refusing to run: ${key}`;
  if (!env.ARCHWAY_VALIDATION?.trim()) return "refusing to run: ARCHWAY_VALIDATION=<runid> is not set, so the Stripe objects could not be tagged";
  return undefined;
}

const isAction = (path: string) => /^(?:payment_intents|checkout\/sessions|test_helpers\/test_clocks|payment_methods|invoices)\/[^/]+\/(?:confirm|capture|cancel|expire|advance|attach|pay)$/.test(path);
const isObject = (path: string) => /^(?:customers|products|prices|coupons|refunds|subscriptions|payment_intents|checkout\/sessions|disputes|tax\/transactions)\/[^/]+$/.test(path);

/** A fetch that refuses, before sending, any write that would make an untagged object or that is not one this harness knows. */
export function guardedFetch(inner: FetchLike, tag: string): FetchLike {
  return async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.hostname !== "api.stripe.com") throw new Error(`refusing a request to ${url.hostname}`);
    if (method === "POST") {
      const path = url.pathname.replace(/^\/v1\//, "");
      const body = typeof init?.body === "string" ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : "";
      if (CREATE_PATHS.includes(path) && !UNTAGGABLE_PATHS.includes(path)) {
        if (new URLSearchParams(body).get(`metadata[${VALIDATION_KEY}]`) !== tag) throw new Error(`refusing POST /v1/${path}: no ${VALIDATION_KEY}=${tag} metadata`);
      } else if (!CREATE_PATHS.includes(path) && !isAction(path) && !isObject(path)) {
        throw new Error(`refusing POST /v1/${path}: not a write this harness makes`);
      }
    }
    return inner(input, init);
  };
}

class Scenario {
  readonly steps: StepResult[] = [];
  readonly stripe: Stripe;
  readonly tag: string;
  readonly env: Env;
  readonly writes: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  constructor(stripe: Stripe, tag: string, env: Env, writes: () => number, sleep: (ms: number) => Promise<void>) {
    this.stripe = stripe;
    this.tag = tag;
    this.env = env;
    this.writes = writes;
    this.sleep = sleep;
  }
  readonly meta = (extra: Record<string, string> = {}) => ({ ...extra, [VALIDATION_KEY]: this.tag });
  readonly key = (label: string) => `${this.tag}:${label}`;
  check(name: string, ok: boolean, detail: unknown = null) {
    this.steps.push({ name, ok, detail });
    return ok;
  }
  /** The error a call throws, as its type and code. */
  async refused(run: () => Promise<unknown>) {
    try {
      await run();
      return null;
    } catch (error) {
      const e = error as { type?: string; code?: string; decline_code?: string };
      return { type: e.type ?? "Error", code: e.code ?? null, decline_code: e.decline_code ?? null };
    }
  }
  async pay(label: string, paymentMethod: string, amount: number, extra: Partial<Stripe.PaymentIntentCreateParams> = {}) {
    return this.stripe.paymentIntents.create({
      amount, currency: "usd", payment_method: paymentMethod, confirm: true, metadata: this.meta({ scenario: label }),
      automatic_payment_methods: { enabled: true, allow_redirects: "never" }, ...extra,
    }, { idempotencyKey: this.key(`pi-${label}`) });
  }
}

const session = (s: Scenario, label: string, amount: number, extra: Partial<Stripe.Checkout.SessionCreateParams> = {}) => s.stripe.checkout.sessions.create({
  mode: "payment", success_url: "https://verify.example.test/ok", metadata: s.meta({ scenario: label }), payment_intent_data: { metadata: s.meta({ scenario: label }) },
  line_items: [{ quantity: 1, price_data: { currency: "cad", unit_amount: amount, product_data: { name: `archway verify ${label}` } } }], ...extra,
}, { idempotencyKey: s.key(`cs-${label}`) });

async function checkout(s: Scenario) {
  for (const ui of ["hosted", "elements"] as const) {
    const made = await session(
      s,
      `checkout-${ui}`,
      1500,
      ui === "elements"
        ? { ui_mode: "elements" as Stripe.Checkout.SessionCreateParams.UiMode, return_url: "https://verify.example.test/ok", success_url: undefined }
        : {},
    );
    const modeOk = ui === "elements" ? made.ui_mode === "elements" && Boolean(made.client_secret) : Boolean(made.url);
    s.check(`${ui} session opens`, made.status === "open" && modeOk, { status: made.status, ui_mode: made.ui_mode });
    s.check(`${ui} session expires`, (await s.stripe.checkout.sessions.expire(made.id)).status === "expired");
  }
  const ok = await s.pay("card-4242", "pm_card_visa", 1500);
  s.check("card 4242 succeeds", ok.status === "succeeded", { status: ok.status });
  const challenge = await s.pay("card-3155", "pm_card_threeDSecure2Required", 1500);
  s.check("3DS card 3155 needs authentication", challenge.status === "requires_action", { status: challenge.status });
  const generic = await s.refused(() => s.pay("card-0002", "pm_card_chargeDeclined", 1500));
  s.check("card 0002 is declined", generic?.type === "StripeCardError" && generic.decline_code === "generic_decline", generic);
  const funds = await s.refused(() => s.pay("card-9995", "pm_card_chargeDeclinedInsufficientFunds", 1500));
  s.check("card 9995 is declined for funds", funds?.type === "StripeCardError" && funds.decline_code === "insufficient_funds", funds);
}

async function applePayDomain(s: Scenario) {
  const file = "/.well-known/apple-developer-merchantid-domain-association";
  s.check("the shop domain proxies the Apple Pay file to the engine", PROXIED_PATHS.some((p) => p.source === file) && proxyTarget(file, "https://api.example.test/") === `https://api.example.test${file}`);
  s.check("another well-known path stays the storefront's", proxyTarget("/.well-known/security.txt", "https://api.example.test") === null);
}

async function webhooks(s: Scenario) {
  const intent = await s.pay("webhook-source", "pm_card_visa", 1500);
  const secret = "whsec_verify_only_not_a_real_secret";
  const processedEvents = new Set<string>();
  const knownIntents = new Set<string>([intent.id]);
  let financialEffects = 0;
  let bookedMinor = 0;

  const receiver = new Hono();
  receiver.post("/webhooks/stripe", async (c) => {
    const raw = await c.req.text();
    const sig = c.req.header("stripe-signature") ?? "";
    let event: Stripe.Event;
    try {
      event = verifyEvent(raw, sig, secret);
    } catch {
      return c.json({ error: "invalid signature" }, 400);
    }
    if (processedEvents.has(event.id)) {
      return c.json({ received: true, receipt: "duplicate" });
    }
    const pi = event.data.object as { id?: string; amount?: number };
    if (!pi.id || !knownIntents.has(pi.id)) {
      processedEvents.add(event.id);
      return c.json({ received: true, receipt: "ignored" });
    }
    processedEvents.add(event.id);
    financialEffects += 1;
    bookedMinor += Number(pi.amount ?? 0);
    return c.json({ received: true, receipt: "processed" });
  });

  const deliverHttp = async (body: string, signature: string) => {
    const res = await receiver.request("http://localhost/webhooks/stripe", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": signature },
      body,
    });
    return { status: res.status, json: await res.json() as { received?: boolean; receipt?: string; error?: string } };
  };

  const payload = JSON.stringify({ id: `evt_${s.tag}`, object: "event", type: "payment_intent.succeeded", data: { object: { id: intent.id, amount: intent.amount, metadata: intent.metadata } } });
  const signed = signPayload(payload, secret);
  const first = await deliverHttp(payload, signed);
  s.check("first signed delivery processes and records one financial effect", first.status === 200 && first.json.receipt === "processed" && financialEffects === 1 && bookedMinor === 1500, { first, financialEffects, bookedMinor });
  const second = await deliverHttp(payload, signed);
  s.check("duplicate signed delivery returns duplicate with exactly one financial effect", second.status === 200 && second.json.receipt === "duplicate" && financialEffects === 1 && bookedMinor === 1500, { second, financialEffects, bookedMinor });

  const tampered = signed.replace(/v1=(.)/, (_match, ch: string) => `v1=${ch === "0" ? "1" : "0"}`);
  const badRes = await deliverHttp(payload, tampered);
  s.check("bad signature is refused with HTTP 400 and zero extra effects", badRes.status === 400 && financialEffects === 1, badRes);

  const old = Math.floor(Date.now() / 1000) - 3600;
  const stale = `t=${old},v1=${createHmac("sha256", secret).update(`${old}.${payload}`).digest("hex")}`;
  const staleRes = await deliverHttp(payload, stale);
  s.check("stale timestamp replay is refused with HTTP 400", staleRes.status === 400 && financialEffects === 1, staleRes);

  const unknownPayload = JSON.stringify({ id: `evt_unknown_${s.tag}`, object: "event", type: "payment_intent.succeeded", data: { object: { id: "pi_unknown", amount: 1500, metadata: intent.metadata } } });
  const unknownRes = await deliverHttp(unknownPayload, signPayload(unknownPayload, secret));
  s.check("unknown order event is ignored with zero financial effect", unknownRes.status === 200 && unknownRes.json.receipt === "ignored" && financialEffects === 1 && bookedMinor === 1500, unknownRes);

  if (s.env.DATABASE_URL) {
    const { eq } = await import("drizzle-orm");
    const { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase } = await import("../../src/checkout/test-support.ts");
    const { orders, paymentTransactions } = await import("../../src/db/schema.ts");
    const t = await testDatabase("sbx_wh");
    try {
      const shop = await seedShop(t.db, { stockA: 3 });
      const fakeStripe = new FakeStripe();
      const app = testApp(t.db, fakeDeps(fakeStripe));
      const co = await beginCheckout(app, shop, fakeStripe, [{ variant: shop.A, quantity: 1 }]);
      const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: co.checkout.id, orgId: shop.orgId, sessionId: co.sessionId, amountTotal: Number(co.checkout.totalMinor) }));
      const r1 = await deliver(app, shop.orgId, event);
      const r2 = await deliver(app, shop.orgId, event);
      const b1 = await r1.json() as { receipt?: string };
      const b2 = await r2.json() as { receipt?: string };
      const orderRows = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
      const txRows = await t.db.select().from(paymentTransactions).where(eq(paymentTransactions.orgId, shop.orgId));
      s.check(
        "production Stripe webhook route processes once and deduplicates duplicate delivery in Postgres",
        r1.status === 200 && b1.receipt === "processed" && r2.status === 200 && b2.receipt === "duplicate" && orderRows.length === 1 && txRows.length === 1,
        { r1: b1.receipt, r2: b2.receipt, orders: orderRows.length, txs: txRows.length },
      );
    } finally {
      await t.drop();
    }
  }
}

async function editRefund(s: Scenario) {
  const paid = await s.pay("edit-refund", "pm_card_visa", 5000);
  const refund = (label: string, amount: number) => s.stripe.refunds.create({ payment_intent: paid.id, amount, metadata: s.meta({ leg: label }) }, { idempotencyKey: s.key(`refund-${label}`) });
  const first = await refund("leg1", 2000);
  s.check("first refund leg", first.amount === 2000 && first.status === "succeeded", { id: first.id });
  s.check("a retry with the same key returns the same refund", (await refund("leg1", 2000)).id === first.id);
  const second = await refund("leg2", 3000);
  s.check("second leg refunds the rest", second.amount === 3000);
  const over = await s.refused(() => refund("leg3", 1));
  s.check("a refund past the charge is refused", over?.type === "StripeInvalidRequestError", over);
}

async function disputes(s: Scenario) {
  for (const [label, method, evidence, want] of [
    ["won", "pm_card_createDispute", "winning_evidence", "won"], ["lost", "pm_card_createDispute", "losing_evidence", "lost"],
    ["inquiry", "pm_card_createDisputeInquiry", null, "warning_needs_response"],
  ] as const) {
    const intent = await s.pay(`dispute-${label}`, method, 2500);
    let found: Stripe.Dispute | undefined;
    for (let attempt = 0; attempt < 10 && !found; attempt++) {
      found = (await s.stripe.disputes.list({ payment_intent: intent.id })).data[0];
      if (!found) await s.sleep(1000);
    }
    s.check(`${label}: the dispute opens`, Boolean(found), { id: found?.id ?? null, status: found?.status ?? null });
    if (!found) continue;
    const settled = evidence ? await s.stripe.disputes.update(found.id, { evidence: { uncategorized_text: evidence }, submit: true, metadata: s.meta({ scenario: label }) }) : found;
    s.check(`${label}: ends ${want}`, settled.status === want, { status: settled.status });
  }
}

async function subscriptions(s: Scenario) {
  const product = await s.stripe.products.create({ name: "archway verify plan", metadata: s.meta() }, { idempotencyKey: s.key("product") });
  const price = await s.stripe.prices.create({ product: product.id, currency: "usd", unit_amount: 1200, recurring: { interval: "month" }, metadata: s.meta() }, { idempotencyKey: s.key("price") });
  const frozenStart = Math.floor(Date.now() / 1000);
  const clock = await s.stripe.testHelpers.testClocks.create({ name: `verify-${s.tag}`, frozen_time: frozenStart }, { idempotencyKey: s.key("clock") });
  try {
    const customer = (label: string, method: string, testClock?: string) => s.stripe.customers.create({
      payment_method: method, invoice_settings: { default_payment_method: method }, ...(testClock ? { test_clock: testClock } : {}), metadata: s.meta({ scenario: label }),
    }, { idempotencyKey: s.key(`customer-${label}`) });

    const good = await customer("renews", "pm_card_visa", clock.id);
    const sub = await s.stripe.subscriptions.create({ customer: good.id, items: [{ price: price.id }], metadata: s.meta(), payment_behavior: "error_if_incomplete" }, { idempotencyKey: s.key("sub") });
    s.check("first invoice is paid and the subscription is active", sub.status === "active", { status: sub.status });

    const badPm = await s.stripe.paymentMethods.attach("pm_card_chargeDeclined", { customer: good.id }, { idempotencyKey: s.key("attach-bad-pm") });
    await s.stripe.customers.update(good.id, { invoice_settings: { default_payment_method: badPm.id }, metadata: s.meta({ scenario: "renewal-fail" }) });
    await s.stripe.testHelpers.testClocks.advance(clock.id, { frozen_time: frozenStart + 32 * 86400 }, { idempotencyKey: s.key("clock-advance-renewal") });
    let clockState = await s.stripe.testHelpers.testClocks.retrieve(clock.id);
    for (let attempt = 0; attempt < 30 && clockState.status !== "ready"; attempt++) {
      await s.sleep(1000);
      clockState = await s.stripe.testHelpers.testClocks.retrieve(clock.id);
    }
    const pastDueSub = await s.stripe.subscriptions.retrieve(sub.id, { expand: ["latest_invoice"] });
    const latestInvoice = typeof pastDueSub.latest_invoice === "object" && pastDueSub.latest_invoice ? pastDueSub.latest_invoice : null;
    s.check(
      "failed renewal moves subscription to past_due with an open cycle invoice",
      pastDueSub.status === "past_due" && latestInvoice?.status === "open" && latestInvoice.billing_reason === "subscription_cycle",
      { status: pastDueSub.status, invoiceStatus: latestInvoice?.status ?? null, billingReason: latestInvoice?.billing_reason ?? null },
    );

    if (latestInvoice?.id) {
      const recoveredPm = await s.stripe.paymentMethods.attach("pm_card_visa", { customer: good.id }, { idempotencyKey: s.key("attach-good-pm") });
      await s.stripe.customers.update(good.id, { invoice_settings: { default_payment_method: recoveredPm.id }, metadata: s.meta({ scenario: "renewal-recover" }) });
      const paidRenewal = await s.stripe.invoices.pay(latestInvoice.id, undefined, { idempotencyKey: s.key("pay-renewal") });
      const recoveredSub = await s.stripe.subscriptions.retrieve(sub.id);
      s.check(
        "paying the past-due renewal invoice restores the subscription to active",
        paidRenewal.status === "paid" && recoveredSub.status === "active",
        { invoiceStatus: paidRenewal.status, subscriptionStatus: recoveredSub.status },
      );
    }

    const failing = await customer("fails", "pm_card_chargeCustomerFail");
    const declined = await s.refused(() => s.stripe.subscriptions.create({ customer: failing.id, items: [{ price: price.id }], metadata: s.meta(), payment_behavior: "error_if_incomplete" }, { idempotencyKey: s.key("sub-fail") }));
    s.check("a failing initial card is refused, no subscription is left active", declined?.type === "StripeCardError", declined);
    const ending = await s.stripe.subscriptions.update(sub.id, { cancel_at_period_end: true, metadata: s.meta() });
    s.check("cancel at period end is recorded", ending.cancel_at_period_end === true);
    s.check("immediate cancel ends it", (await s.stripe.subscriptions.cancel(sub.id)).status === "canceled");
  } finally {
    await s.stripe.testHelpers.testClocks.del(clock.id).catch(() => {});
  }
}

async function taxRefund(s: Scenario) {
  const reference = `verify-${s.tag}`;
  const calculation = await s.stripe.tax.calculations.create({
    expand: ["line_items"],
    currency: "usd",
    line_items: [
      { amount: 10000, reference: "sku-taxable", tax_code: "txcd_99999999", tax_behavior: "exclusive" },
      { amount: 5000, reference: "sku-exempt", tax_code: NON_TAXABLE_STRIPE_TAX_CODE, tax_behavior: "exclusive" },
    ],
    customer_details: { address: { line1: "548 Market St", city: "San Francisco", state: "CA", postal_code: "94104", country: "US" }, address_source: "shipping" },
  }, { idempotencyKey: s.key("calc") });
  const calcLines = calculation.line_items?.data ?? [];
  const calcTaxable = calcLines.find((l) => l.reference === "sku-taxable");
  const calcExempt = calcLines.find((l) => l.reference === "sku-exempt");
  s.check(
    "mixed tax calculation taxes taxable line and charges 0 tax on txcd_00000000 exempt line",
    Boolean(calcTaxable && calcExempt) && calcTaxable!.amount_tax > 0 && calcExempt!.amount_tax === 0 && calculation.tax_amount_exclusive === calcTaxable!.amount_tax,
    { taxableTax: calcTaxable?.amount_tax ?? null, exemptTax: calcExempt?.amount_tax ?? null, totalExclusiveTax: calculation.tax_amount_exclusive },
  );

  const sale = await s.stripe.tax.transactions.createFromCalculation({ calculation: calculation.id!, reference, metadata: s.meta() }, { idempotencyKey: s.key("tax-sale") });
  const saleLines = (await s.stripe.tax.transactions.listLineItems(sale.id, { limit: 100 })).data;
  const saleTaxable = saleLines.find((l) => l.reference === "sku-taxable");
  const saleExempt = saleLines.find((l) => l.reference === "sku-exempt");
  s.check(
    "recorded tax transaction preserves per-line taxable and zero exempt tax",
    sale.type === "transaction" && Boolean(saleTaxable && saleExempt) && saleTaxable!.amount_tax === calcTaxable?.amount_tax && saleExempt!.amount_tax === 0,
    { id: sale.id, taxableTax: saleTaxable?.amount_tax ?? null, exemptTax: saleExempt?.amount_tax ?? null },
  );

  if (saleExempt) {
    const reverseExempt = () => s.stripe.tax.transactions.createReversal({
      original_transaction: sale.id,
      mode: "partial",
      reference: `${reference}-refund-exempt`,
      line_items: [{ original_line_item: saleExempt.id, amount: -5000, amount_tax: 0, reference: "sku-exempt" }],
      metadata: s.meta({ leg: "exempt" }),
    }, { idempotencyKey: s.key("tax-reversal-exempt") });
    const firstExempt = await reverseExempt();
    const exemptLines = (await s.stripe.tax.transactions.listLineItems(firstExempt.id, { limit: 100 })).data;
    const exemptTaxBack = exemptLines.reduce((n, l) => n + l.amount_tax, 0);
    s.check(
      "refunding the exempt line reverses 0 tax and replays idempotently",
      firstExempt.type === "reversal" && firstExempt.reversal?.original_transaction === sale.id && exemptTaxBack === 0 && (await reverseExempt()).id === firstExempt.id,
      { id: firstExempt.id, exemptTaxBack },
    );
  }

  if (saleTaxable) {
    const expectedTaxBack = Math.round(saleTaxable.amount_tax / 2);
    const reverseTaxable = () => s.stripe.tax.transactions.createReversal({
      original_transaction: sale.id,
      mode: "partial",
      reference: `${reference}-refund-taxable`,
      line_items: [{ original_line_item: saleTaxable.id, amount: -5000, amount_tax: -expectedTaxBack, reference: "sku-taxable" }],
      metadata: s.meta({ leg: "taxable" }),
    }, { idempotencyKey: s.key("tax-reversal-taxable") });
    const firstTaxable = await reverseTaxable();
    const taxableLines = (await s.stripe.tax.transactions.listLineItems(firstTaxable.id, { limit: 100 })).data;
    const taxableTaxBack = taxableLines.reduce((n, l) => n + l.amount_tax, 0);
    s.check(
      "refunding half of the taxable line reverses exact proportional taxable tax and replays idempotently",
      firstTaxable.type === "reversal" && firstTaxable.reversal?.original_transaction === sale.id && taxableTaxBack === -expectedTaxBack && taxableTaxBack < 0 && (await reverseTaxable()).id === firstTaxable.id,
      { id: firstTaxable.id, taxableTaxBack, expected: -expectedTaxBack },
    );
  }
}

async function recover(s: Scenario, fetchImpl: FetchLike, key: string) {
  const requestId = `recover-${s.tag}`;
  const port = tagStripePort(stripePort(key, { fetch: fetchImpl }), s.tag);
  const made = await port.createSession({
    mode: "payment", success_url: "https://verify.example.test/ok", metadata: { [REQUEST_METADATA]: requestId },
    line_items: [{ quantity: 1, price_data: { currency: "cad", unit_amount: 1500, product_data: { name: "archway verify recover" } } }],
  }, s.key("recover-session"), { timeoutMs: 10_000, retries: 0 });
  const lost = await findSessionByRequest(port, requestId, new Date(Date.now() - 60_000));
  s.check("the session of a lost response is found by its request id", lost?.id === made.id, { found: lost?.id ?? null });
  const before = s.writes();
  const again = await findSessionByRequest(port, requestId, new Date(Date.now() - 60_000));
  s.check("running recovery again finds the same session and writes nothing", again?.id === made.id && s.writes() === before, { writes: s.writes() - before });
  await s.stripe.checkout.sessions.expire(made.id);
}

async function giftcards(s: Scenario) {
  const coupon = (label: string, off: number) => s.stripe.coupons.create({ amount_off: off, currency: "cad", duration: "once", max_redemptions: 1, name: `verify ${label}`, metadata: s.meta() }, { idempotencyKey: s.key(`coupon-${label}`) });
  const made: { sessions: string[]; coupons: string[] } = { sessions: [], coupons: [] };
  try {
    const partialPlan = planZeroDueTenders({
      totalMinor: 1500n,
      giftCardLinesMinor: 0n,
      giftCards: [{ id: "gc_part", applicationKey: "app_part", lastCharacters: "2026", balanceMinor: 1200n }],
      useStoreCredit: false,
    });
    const part = await coupon("part", Number(partialPlan.giftCardMinor));
    made.coupons.push(part.id);
    const open = await session(s, "giftcard-part", 1500, { discounts: [{ coupon: part.id }] });
    made.sessions.push(open.id);
    s.check(
      "partial gift card leaves exact remaining CAD 3.00 Stripe charge",
      partialPlan.giftCardMinor === 1200n && partialPlan.remainingMinor === 300n && open.amount_subtotal === 1500 && open.amount_total === 300,
      { plannedRemaining: String(partialPlan.remainingMinor), total: open.amount_total },
    );

    const writesBeforeZeroDue = s.writes();
    const fullPlan = planZeroDueTenders({
      totalMinor: 1500n,
      giftCardLinesMinor: 0n,
      giftCards: [{ id: "gc_full", applicationKey: "app_full", lastCharacters: "2026", balanceMinor: 1500n }],
      useStoreCredit: false,
    });
    const zeroDueTerms = zeroDueTermsOf({
      orgId: "org_verify",
      cartId: "cart_verify_full_gc",
      currency: "CAD",
      subtotalMinor: 1500n,
      discountMinor: 0n,
      shippingMinor: 0n,
      taxMinor: 0n,
      tipMinor: 0n,
      totalMinor: 1500n,
      shipping: false,
      buyerEmail: "verify@example.test",
      giftCardTenders: fullPlan.giftCardTenders,
      useStoreCredit: false,
      storeCreditMinor: 0n,
      lines: [{ lineId: "line_1", variantId: "var_1", quantity: 1, unitMinor: "1500", discountMinor: "0", taxMinor: "0", productTitle: "Tee", variantTitle: "M", sku: "TEE-M", requiresShipping: false }],
    } as Parameters<typeof zeroDueTermsOf>[0], "cart_tok_full_gc", 1);
    const confirmSecret = "verify-only-confirm-secret";
    const confirmToken = signZeroDueConfirmToken(confirmSecret, zeroDueTerms);
    const verified = verifyZeroDueConfirmToken(confirmSecret, confirmToken);
    const rejected = verifyZeroDueConfirmToken("wrong-secret", confirmToken);
    s.check(
      "full gift card routes through Archway zero-due review confirmation with zero Stripe calls",
      fullPlan.giftCardMinor === 1500n && fullPlan.remainingMinor === 0n && verified?.cartToken === "cart_tok_full_gc" && rejected === null && s.writes() === writesBeforeZeroDue,
      { giftCardMinor: String(fullPlan.giftCardMinor), remainingMinor: String(fullPlan.remainingMinor), stripeWritesAdded: s.writes() - writesBeforeZeroDue },
    );

    const control = await coupon("control", 1475);
    made.coupons.push(control.id);
    const refused = await s.refused(() => session(s, "giftcard-control", 1500, { discounts: [{ coupon: control.id }] }));
    s.check("control: Stripe refuses a session that leaves CAD 0.25", refused?.type === "StripeInvalidRequestError" && refused.code === "amount_too_small", refused);
  } finally {
    for (const id of made.sessions) await s.stripe.checkout.sessions.expire(id).catch(() => {});
    for (const id of made.coupons) await s.stripe.coupons.del(id).catch(() => {});
  }
}

/** Runs one scenario. `options.fetch` replaces the network (the tests' FakeStripeHttp); without it the real Stripe API is called, in test mode only. */
export async function runScenario(name: ScenarioName, options: HarnessOptions): Promise<ScenarioResult> {
  const refusal = liveRefusal(options.env);
  if (refusal) throw new Error(refusal);
  const tag = options.env.ARCHWAY_VALIDATION!.trim();
  const key = options.env[STRIPE_KEY_VARIABLE]!;
  let posts = 0;
  const counted: FetchLike = (input, init) => {
    if ((init?.method ?? "GET").toUpperCase() !== "GET") posts++;
    return (options.fetch ?? fetch)(input, init);
  };
  const guarded = guardedFetch(counted, tag);
  const StripeCtor = await loadStripe();
  const stripe = new StripeCtor(key, { httpClient: StripeCtor.createFetchHttpClient(guarded), maxNetworkRetries: 0, telemetry: false });
  const s = new Scenario(stripe, tag, options.env, () => posts, options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))));
  try {
    if (name === "checkout") await checkout(s);
    else if (name === "apple-pay-domain") await applePayDomain(s);
    else if (name === "webhooks") await webhooks(s);
    else if (name === "edit-refund") await editRefund(s);
    else if (name === "disputes") await disputes(s);
    else if (name === "subscriptions") await subscriptions(s);
    else if (name === "tax-refund") await taxRefund(s);
    else if (name === "recover") await recover(s, guarded, key);
    else await giftcards(s);
  } catch (error) {
    s.check("the scenario ran to its end", false, { error: redact(String((error as Error).message)).slice(0, 300) });
  }
  return { scenario: name, ok: s.steps.length > 0 && s.steps.every((x) => x.ok), steps: s.steps };
}

/** The CLI. Returns the exit code: 0 pass, 1 a scenario or required provider scenario failed, 2 refused or misused. */
export async function main(argv: string[], options: HarnessOptions): Promise<number> {
  const log = options.log ?? console.log;
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      options: {
        scenario: { type: "string" },
        simulate: { type: "boolean" },
        "require-postgres": { type: "boolean" },
        "in-process-only": { type: "boolean" },
        out: { type: "string" },
        list: { type: "boolean" },
      },
    }));
  } catch (error) {
    log(`usage: stripe-sandbox-harness.ts --scenario <${SCENARIOS.join("|")}> | --simulate [--require-postgres|--in-process-only] [--out <file>]  (${(error as Error).message})`);
    return 2;
  }
  if (values.list) {
    for (const name of SCENARIOS) log(name);
    return 0;
  }
  if (values["require-postgres"] && values["in-process-only"]) {
    log("cannot combine --require-postgres and --in-process-only");
    return 2;
  }
  if ((values["require-postgres"] || values["in-process-only"]) && !values.simulate) {
    log("--require-postgres and --in-process-only require --simulate");
    return 2;
  }
  if (values.simulate) {
    if (values["require-postgres"] && !options.env.DATABASE_URL && !options.registry) {
      log("refusing to run: --require-postgres requires DATABASE_URL");
      return 2;
    }
    const { reportProblems, REQUIRED, REQUIRED_IN_PROCESS_SIMULATION, runProviderMatrix, writeEvidence } = await import("./provider-matrix-harness.ts");
    const requirePostgres = Boolean(values["require-postgres"]) || (!values["in-process-only"] && Boolean(options.env.DATABASE_URL));
    const report = await runProviderMatrix({ env: options.env, registry: options.registry, requirePostgres });
    if (values.out) writeEvidence(values.out, report);
    for (const e of report.entries) log(`${e.status === "pass" ? "PASS" : "FAIL"}  ${e.provider}  ${e.scenario}  provider=${e.terminalProviderState}  local=${e.finalLocalState}`);
    const passedCount = report.entries.filter((e) => e.status === "pass").length;
    const postgresBackedCount = report.entries.filter((e) => e.status === "pass" && e.backing === "postgres").length;
    if (report.status !== "pass") {
      const problems = reportProblems(report, requirePostgres ? REQUIRED : REQUIRED_IN_PROCESS_SIMULATION, { requirePostgres });
      for (const problem of problems) log(`PROBLEM  ${problem}`);
    }
    log(`\n${passedCount}/${report.entries.length} scenarios passed (${report.missing.length} missing, ${postgresBackedCount} postgres-backed, backing ${report.backing})`);
    return report.status === "pass" ? 0 : 1;
  }
  const name = values.scenario as ScenarioName | undefined;
  if (!name || !SCENARIOS.includes(name)) {
    log(`pass --scenario <${SCENARIOS.join("|")}> or --simulate`);
    return 2;
  }
  const refusal = liveRefusal(options.env);
  if (refusal) {
    log(refusal);
    return 2;
  }
  const result = await runScenario(name, options);
  for (const step of result.steps) log(`${step.ok ? "PASS" : "FAIL"}  ${name}: ${step.name}  ${redact(JSON.stringify(step.detail))}`);
  log(`\n${result.steps.filter((x) => x.ok).length}/${result.steps.length} checks passed`);
  return result.ok ? 0 : 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2), { env: process.env }));
