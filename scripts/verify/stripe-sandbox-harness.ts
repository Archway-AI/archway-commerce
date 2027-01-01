// The L4 real-Stripe scenarios, one per item of the stripe-sandbox suite, against Stripe TEST mode only:
//
//   STRIPE_SECRET_KEY=sk_test_... ARCHWAY_VALIDATION=<runid> node scripts/verify/stripe-sandbox-harness.ts --scenario <name>
//   node scripts/verify/stripe-sandbox-harness.ts --simulate [--out <file>]     (offline: every provider, against the repo's in-process fakes)
//
// It refuses to run without a sk_test_ key and an ARCHWAY_VALIDATION run id, refuses any live key in the environment, and tags every Stripe object it makes with
// metadata archway_validation=<runid>. A write that would leave an object untagged is refused before it is sent. The HTTP client is injectable, so the tests
// capture every request offline (scripts/verify/stripe-http-fake.ts); nothing here reads a credential but STRIPE_SECRET_KEY.
import { createHmac } from "node:crypto";
import { parseArgs } from "node:util";
import type Stripe from "stripe";
import { findSessionByRequest, loadStripe, REQUEST_METADATA, signPayload, stripePort, verifyEvent } from "../../src/checkout/stripe.ts";
import { PROXIED_PATHS, proxyTarget } from "../../src/checkout/shop-domain.ts";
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

const isAction = (path: string) => /^(?:payment_intents|checkout\/sessions|test_helpers\/test_clocks)\/[^/]+\/(?:confirm|capture|cancel|expire|advance)$/.test(path);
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
  readonly writes: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  constructor(stripe: Stripe, tag: string, writes: () => number, sleep: (ms: number) => Promise<void>) {
    this.stripe = stripe;
    this.tag = tag;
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
    const made = await session(s, `checkout-${ui}`, 1500, ui === "elements" ? { ui_mode: "custom", return_url: "https://verify.example.test/ok", success_url: undefined } : {});
    s.check(`${ui} session opens`, made.status === "open", { status: made.status });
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
  const payload = JSON.stringify({ id: `evt_${s.tag}`, object: "event", type: "payment_intent.succeeded", data: { object: { id: intent.id, metadata: intent.metadata } } });
  const secret = "whsec_verify_only_not_a_real_secret";
  const signed = signPayload(payload, secret);
  s.check("a signed order event verifies", verifyEvent(payload, signed, secret).type === "payment_intent.succeeded");
  s.check("a duplicate delivery verifies the same (the handler's event-id idempotency is in the money suite)", verifyEvent(payload, signed, secret).id === `evt_${s.tag}`);
  const tampered = signed.replace(/v1=(.)/, (_match, ch: string) => `v1=${ch === "0" ? "1" : "0"}`);
  s.check("a bad signature is refused", (await s.refused(async () => verifyEvent(payload, tampered, secret)))?.type === "StripeSignatureVerificationError");
  const old = Math.floor(Date.now() / 1000) - 3600;
  const stale = `t=${old},v1=${createHmac("sha256", secret).update(`${old}.${payload}`).digest("hex")}`;
  s.check("an old timestamp is refused (replay)", (await s.refused(async () => verifyEvent(payload, stale, secret)))?.type === "StripeSignatureVerificationError");
  s.check("an event for an unknown order still verifies: the order lookup is the handler's", verifyEvent(payload.replace(intent.id, "pi_unknown"), signPayload(payload.replace(intent.id, "pi_unknown"), secret), secret).id === `evt_${s.tag}`);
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
  const customer = (label: string, method: string) => s.stripe.customers.create({
    payment_method: method, invoice_settings: { default_payment_method: method }, metadata: s.meta({ scenario: label }),
  }, { idempotencyKey: s.key(`customer-${label}`) });
  const good = await customer("renews", "pm_card_visa");
  const sub = await s.stripe.subscriptions.create({ customer: good.id, items: [{ price: price.id }], metadata: s.meta(), payment_behavior: "error_if_incomplete" }, { idempotencyKey: s.key("sub") });
  s.check("first invoice is paid and the subscription is active", sub.status === "active", { status: sub.status });
  const failing = await customer("fails", "pm_card_chargeCustomerFail");
  const declined = await s.refused(() => s.stripe.subscriptions.create({ customer: failing.id, items: [{ price: price.id }], metadata: s.meta(), payment_behavior: "error_if_incomplete" }, { idempotencyKey: s.key("sub-fail") }));
  s.check("a failing card is refused, no subscription is left active", declined?.type === "StripeCardError", declined);
  const ending = await s.stripe.subscriptions.update(sub.id, { cancel_at_period_end: true, metadata: s.meta() });
  s.check("cancel at period end is recorded", ending.cancel_at_period_end === true);
  s.check("immediate cancel ends it", (await s.stripe.subscriptions.cancel(sub.id)).status === "canceled");
}

async function taxRefund(s: Scenario) {
  const reference = `verify-${s.tag}`;
  const calculation = await s.stripe.tax.calculations.create({
    currency: "usd", line_items: [{ amount: 10000, reference: "verify-sku", tax_behavior: "exclusive" }],
    customer_details: { address: { line1: "548 Market St", city: "San Francisco", state: "CA", postal_code: "94104", country: "US" }, address_source: "shipping" },
  }, { idempotencyKey: s.key("calc") });
  s.check("Stripe Tax calculates tax on the sale (calculations take no metadata)", (calculation.tax_amount_exclusive ?? 0) > 0, { tax: calculation.tax_amount_exclusive });
  const sale = await s.stripe.tax.transactions.createFromCalculation({ calculation: calculation.id!, reference, metadata: s.meta() }, { idempotencyKey: s.key("tax-sale") });
  s.check("the sale is recorded as a tax transaction", sale.type === "transaction", { id: sale.id });
  const reverse = () => s.stripe.tax.transactions.createReversal({ original_transaction: sale.id, mode: "partial", flat_amount: -5000, reference: `${reference}-refund`, metadata: s.meta() }, { idempotencyKey: s.key("tax-reversal") });
  const first = await reverse();
  s.check("a partial reversal references the sale", first.type === "reversal" && first.reversal?.original_transaction === sale.id, { id: first.id });
  s.check("the same idempotency key returns the same reversal", (await reverse()).id === first.id);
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
    const part = await coupon("part", 1200);
    made.coupons.push(part.id);
    const open = await session(s, "giftcard-part", 1500, { discounts: [{ coupon: part.id }] });
    made.sessions.push(open.id);
    s.check("a part gift card leaves CAD 3.00 due", open.amount_subtotal === 1500 && open.amount_total === 300, { total: open.amount_total });
    const full = await coupon("full", 1500);
    made.coupons.push(full.id);
    const free = await s.refused(async () => { const z = await session(s, "giftcard-full", 1500, { discounts: [{ coupon: full.id }] }); made.sessions.push(z.id); return z; });
    s.check("a full gift card makes a no-cost session or Stripe refuses it", free === null || free.type === "StripeInvalidRequestError", free);
    const control = await coupon("control", 1475);
    made.coupons.push(control.id);
    const refused = await s.refused(() => session(s, "giftcard-control", 1500, { discounts: [{ coupon: control.id }] }));
    s.check("control: Stripe refuses a session that leaves CAD 0.25", refused?.type === "StripeInvalidRequestError", refused);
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
  const s = new Scenario(stripe, tag, () => posts, options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))));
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
    ({ values } = parseArgs({ args: argv, strict: true, options: { scenario: { type: "string" }, simulate: { type: "boolean" }, out: { type: "string" }, list: { type: "boolean" } } }));
  } catch (error) {
    log(`usage: stripe-sandbox-harness.ts --scenario <${SCENARIOS.join("|")}> | --simulate [--out <file>]  (${(error as Error).message})`);
    return 2;
  }
  if (values.list) {
    for (const name of SCENARIOS) log(name);
    return 0;
  }
  if (values.simulate) {
    const { runProviderMatrix, writeEvidence } = await import("./provider-matrix-harness.ts");
    const report = await runProviderMatrix({ env: options.env, registry: options.registry });
    if (values.out) writeEvidence(values.out, report);
    for (const e of report.entries) log(`${e.status === "pass" ? "PASS" : "FAIL"}  ${e.provider}  ${e.scenario}  provider=${e.terminalProviderState}  local=${e.finalLocalState}`);
    log(`\n${report.entries.filter((e) => e.status === "pass").length}/${report.entries.length} scenarios passed (${report.missing.length} missing, backing ${report.backing})`);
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
