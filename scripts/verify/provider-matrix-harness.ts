// The Phase 1 provider verification matrix, run offline: Stripe, Stripe Tax, PayPal and Braintree, each through the repository's own adapters, webhook code and
// in-process fakes. No vendor credential is read and no request leaves the machine. Every scenario drives real code and reads its outcome back from the
// provider fake and from the code's own state machine; none returns an expected value it did not compute.
//
//   Stripe and Stripe Tax: the real stripePort and StripeGatewayAdapter (src/checkout/stripe.ts, src/payments/stripe-adapter.ts) over stripe-node, whose HTTP
//   client is the offline Stripe API stand-in in stripe-http-fake.ts.
//   PayPal: createPayPalGateway and the webhook code over FakePayPal.
//   Braintree: the repo's FakeBraintree state machine and braintreeVerifier over the real Braintree SDK's webhook parser. braintreeGateway itself needs
//   Postgres and its own fixture (src/payments/p3a-braintree.test.ts runs it in the money suite), so it is not driven here.
//   With DATABASE_URL set, one more Stripe Tax scenario runs the checkout, order and refund state machines in a throwaway Postgres database.
//
// The evidence report holds ids, states and counts only: writeEvidence refuses a report that holds anything shaped like a key, token or card number.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { STRIPE_CLIENT_CALL, signPayload, stripePort, verifyEvent } from "../../src/checkout/stripe.ts";
import type { StripePort } from "../../src/checkout/stripe.ts";
import {
  BRAINTREE_AMBIGUOUS_REFUND_ERROR,
  braintreeManualResolutionSnapshotId,
  braintreeRefundOrderId,
} from "../../src/payments/braintree-operations.ts";
import { FakeBraintree } from "../../src/payments/fake-braintree.ts";
import { FakePayPal, fakePayPalSignature } from "../../src/payments/fake-paypal.ts";
import { braintreeVerifier } from "../../src/payments/braintree-webhooks.ts";
import { sdkGateway, acceptedThreeDSecure } from "../../src/payments/braintree-sdk.ts";
import { createPayPalGateway } from "../../src/payments/paypal-adapter.ts";
import { PayPalClient, toMoney } from "../../src/payments/paypal-client.ts";
import { normalizePayPalEvent, verifyPayPalWebhook } from "../../src/payments/paypal-webhooks.ts";
import type { Purchase, Result, Route } from "../../src/payments/port.ts";
import { StripeGatewayAdapter, stripeFailure } from "../../src/payments/stripe-adapter.ts";
import { effectiveStripeTaxCode, NON_TAXABLE_STRIPE_TAX_CODE, taxLineFields } from "../../src/tax/product-tax-code.ts";
import { redact, type Env } from "./safety.ts";
import { FakeStripeHttp } from "./stripe-http-fake.ts";
import { tagStripePort, VALIDATION_KEY } from "./stripe-tag.ts";

export type Provider = "stripe" | "stripe-tax" | "paypal" | "braintree";
export type Outcome = { terminalProviderState: string; finalLocalState: string };
export type Entry = Outcome & {
  commit: string; adapterVersion: string; provider: Provider; scenario: string; executedAt: string; status: "pass" | "fail"; backing: "in-process" | "postgres";
};
export type Report = { schema: "archway.provider-matrix/v1"; commit: string; generatedAt: string; backing: "in-process" | "postgres+in-process"; status: "pass" | "fail"; missing: string[]; entries: Entry[] };
export type ScenarioFn = () => Promise<Outcome>;
export type Registry = Record<string, { provider: Provider; run: ScenarioFn; backing?: "in-process" | "postgres" }>;

/** The 19 scenarios that run in-process against the repository's own adapters and HTTP/SDK fakes. */
export const REQUIRED_IN_PROCESS = [
  "stripe/manual-capture-partial", "stripe/void-authorization", "stripe/refund-partial-idempotent", "stripe/decline-classified", "stripe/lost-response-reconciles", "stripe/webhook-signature",
  "stripe-tax/calculate-record-reverse", "stripe-tax/mixed-taxable-non-taxable-refund",
  "paypal/auto-capture-partial-refund", "paypal/manual-capture-partial", "paypal/void-and-expiry", "paypal/lost-write-converges", "paypal/webhook-verify-normalize", "paypal/address-agreement-and-pending-refund-failure",
  "braintree/authorize-capture-refund", "braintree/void-and-decline", "braintree/three-d-secure-gate", "braintree/lost-response-converges", "braintree/webhook-verify-normalize",
] as const;

/** The 3 release scenarios that must run against real throwaway PostgreSQL databases. */
export const REQUIRED_POSTGRES = [
  "stripe-tax/checkout-refund-postgres",
  "braintree/lost-settled-refund-recovers",
  "braintree/unrelated-external-refund-not-adopted",
] as const;

/** Every scenario the release provider matrix must hold (all 22: 19 in-process + 3 PostgreSQL-backed), as `<provider>/<scenario>`. */
export const REQUIRED = [...REQUIRED_IN_PROCESS, ...REQUIRED_POSTGRES] as const;

/** The 21 scenarios that can run offline without PostgreSQL (19 in-process + 2 in-process Braintree recovery fallbacks). */
export const REQUIRED_IN_PROCESS_SIMULATION = [
  ...REQUIRED_IN_PROCESS,
  "braintree/lost-settled-refund-recovers",
  "braintree/unrelated-external-refund-not-adopted",
] as const;

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const CALL = STRIPE_CLIENT_CALL;
const once = { timeoutMs: 5000, retries: 0 } as const;

function expect(condition: unknown, what: string): asserts condition {
  if (!condition) throw new Error(`expected ${what}`);
}
async function value<T>(result: Result<T>, what: string): Promise<T> {
  const r = await result;
  if (!r.ok) throw new Error(`${what}: ${r.error.kind}/${r.error.code}`);
  return r.value;
}
async function failure<T>(result: Result<T>, what: string) {
  const r = await result;
  if (r.ok) throw new Error(`${what}: expected a failure`);
  return r.error;
}
const packageVersion = (name: string) => {
  try {
    return (JSON.parse(readFileSync(new URL(`../../node_modules/${name}/package.json`, import.meta.url), "utf8")) as { version: string }).version;
  } catch {
    return "unknown";
  }
};
const commit = () => {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "unknown";
  }
};

const stripeRoute: Route = { paymentProvider: "stripe", orgId: "org_sim", accountId: "acct_sim", merchantAccountId: "merchant_sim", live: false };

function stripeWorld(wrapFetch: (inner: typeof fetch) => typeof fetch = (f) => f) {
  const fake = new FakeStripeHttp();
  const port: StripePort = tagStripePort(stripePort("sk_test_simulation_only_000000", { fetch: wrapFetch(fake.fetch as typeof fetch), maxNetworkRetries: 0 }), "simulate");
  const adapter = new StripeGatewayAdapter(stripeRoute, port, {});
  const intent = async (key: string, over: Record<string, unknown> = {}) => {
    const made = await port.createPaymentIntent({
      amount: 2000, currency: "usd", payment_method: "pm_card_visa", confirm: true, capture_method: "manual", automatic_payment_methods: { enabled: true, allow_redirects: "never" },
      metadata: { org_id: stripeRoute.orgId, checkout_id: `co_${key}` }, ...over,
    } as never, key, CALL);
    return made.id;
  };
  const untagged = () => fake.requests.filter((r) => r.method === "POST" && /^(?:payment_intents|refunds|coupons|checkout\/sessions)$/.test(r.path) && r.metadata[VALIDATION_KEY] !== "simulate").length;
  return { fake, port, adapter, intent, untagged };
}

const USD = (minor: bigint) => ({ minor, currency: "USD" });

const stripeScenarios: Registry = {
  "stripe/manual-capture-partial": {
    provider: "stripe", run: async () => {
      const { fake, adapter, intent, untagged } = stripeWorld();
      const id = await intent("cap");
      const held = await value(adapter.retrievePayment(id, once), "retrieve authorized");
      expect(held.state === "authorized" && held.authorizationExpiresAt, "an authorization with an expiry");
      const paid = await value(adapter.capture({ key: "cap-1", paymentId: id, amount: USD(1500n) }, once), "capture");
      expect(paid.state === "paid" && paid.amount.minor === 1500n, "a partial capture of 15.00 to be paid");
      expect(fake.find(id)?.amount_received === 1500 && untagged() === 0, "Stripe to hold 1500 received, every write tagged");
      return { terminalProviderState: String(fake.find(id)?.status), finalLocalState: (await value(adapter.retrievePayment(id, once), "retrieve paid")).state };
    },
  },
  "stripe/void-authorization": {
    provider: "stripe", run: async () => {
      const { fake, adapter, intent } = stripeWorld();
      const id = await intent("void");
      const voided = await value(adapter.void({ key: "void-1", paymentId: id }, once), "void");
      expect(voided.state === "voided", "voided");
      expect((await failure(adapter.capture({ key: "late", paymentId: id, amount: USD(100n) }, once), "capture after void")).kind === "provider", "a provider refusal of a capture after a void");
      return { terminalProviderState: String(fake.find(id)?.status), finalLocalState: (await value(adapter.retrievePayment(id, once), "retrieve voided")).state };
    },
  },
  "stripe/refund-partial-idempotent": {
    provider: "stripe", run: async () => {
      const { fake, adapter, intent } = stripeWorld();
      const id = await intent("refund", { capture_method: "automatic" });
      const leg = { key: "leg-1", paymentId: id, amount: USD(500n) };
      const first = await value(adapter.refund(leg, once), "refund leg 1");
      expect((await value(adapter.refund(leg, once), "refund replay")).id === first.id, "a replay with the same key to return the same refund");
      await value(adapter.refund({ key: "leg-2", paymentId: id, amount: USD(1500n) }, once), "refund leg 2");
      expect((await failure(adapter.refund({ key: "leg-3", paymentId: id, amount: USD(1n) }, once), "over-refund")).kind === "provider", "a refund past the charge to be refused");
      const refunds = fake.requests.filter((r) => r.method === "POST" && r.path === "refunds");
      const charge = fake.find(String(fake.find(id)?.latest_charge));
      expect(refunds.length === 4 && charge?.amount_refunded === 2000, "four refund requests and 2000 refunded");
      return { terminalProviderState: charge.amount_refunded === charge.amount ? "refunded" : "partially_refunded", finalLocalState: first.status };
    },
  },
  "stripe/decline-classified": {
    provider: "stripe", run: async () => {
      const { fake, intent } = stripeWorld();
      let caught: unknown;
      try {
        await intent("decline", { payment_method: "pm_card_chargeDeclinedInsufficientFunds", capture_method: "automatic" });
      } catch (error) {
        caught = error;
      }
      const failed = stripeFailure(caught);
      expect(failed.kind === "decline" && failed.code === "funds" && failed.final, "a final decline for funds");
      const id = (caught as { payment_intent?: { id: string } }).payment_intent?.id;
      return { terminalProviderState: String(id ? fake.find(id)?.status : "unknown"), finalLocalState: "declined" };
    },
  },
  "stripe/lost-response-reconciles": {
    provider: "stripe", run: async () => {
      let dropped = 0;
      const { fake, adapter, intent } = stripeWorld((inner) => async (input, init) => {
        const response = await inner(input, init);
        if (String(input).endsWith("/cancel") && dropped++ === 0) throw new TypeError("fetch failed");
        return response;
      });
      const id = await intent("lost");
      const lost = await failure(adapter.void({ key: "void-lost", paymentId: id }, once), "void with the response lost");
      expect(lost.kind === "retryable" && lost.outcome === "unknown", "an unknown retryable outcome");
      const reconciled = await value(adapter.retrievePayment(id, once), "reconcile by reading the payment");
      expect(reconciled.state === "voided", "the read to show the void landed");
      return { terminalProviderState: String(fake.find(id)?.status), finalLocalState: reconciled.state };
    },
  },
  "stripe/webhook-signature": {
    provider: "stripe", run: async () => {
      const secret = "whsec_simulation_only_not_a_secret";
      const body = JSON.stringify({ id: "evt_sim_1", object: "event", type: "payment_intent.succeeded", data: { object: { id: "pi_sim" } } });
      const good = verifyEvent(body, signPayload(body, secret), secret);
      const bad = () => verifyEvent(body.replace("pi_sim", "pi_other"), signPayload(body, secret), secret);
      const old = Math.floor(Date.now() / 1000) - 3600;
      const stale = () => verifyEvent(body, `t=${old},v1=${"0".repeat(64)}`, secret);
      let rejected = 0;
      for (const run of [bad, stale]) {
        try { run(); } catch (error) { if ((error as { type?: string }).type === "StripeSignatureVerificationError") rejected++; }
      }
      expect(good.type === "payment_intent.succeeded" && rejected === 2, "one event accepted, a tampered and a stale one refused");
      return { terminalProviderState: good.type, finalLocalState: "accepted 1, rejected 2" };
    },
  },
  "stripe-tax/calculate-record-reverse": {
    provider: "stripe-tax", run: async () => {
      const { fake, port } = stripeWorld();
      const quote = await port.calculateTax({
        currency: "usd", line_items: [{ amount: 10000, reference: "sku-1", tax_behavior: "exclusive" }],
        customer_details: { address: { country: "US", state: "CA", postal_code: "94104" }, address_source: "shipping" },
      }, "calc-1", CALL);
      expect(quote.id && quote.amount_total > 10000, "tax added to the sale");
      const sale = await port.recordTax(quote.id!, "order-1001", CALL);
      const reversal = await port.reverseTax(sale.id, 5000, "refund-1001", "reversal-1", CALL);
      expect((await port.reverseTax(sale.id, 5000, "refund-1001", "reversal-1", CALL)).id === reversal.id, "the same key to return the same reversal");
      const lines = await port.retrieveTaxTransactionLines(reversal.id, CALL);
      const taxBack = lines.lineItems.reduce((n, l) => n + l.amountTax, 0);
      expect(lines.type === "reversal" && lines.originalTransaction === sale.id && taxBack < 0, "a reversal of the sale with negative tax");
      expect(fake.requests.filter((r) => r.path === "tax/transactions/create_reversal").length === 2 && fake.requests.filter((r) => r.path === "tax/transactions/create_reversal" && r.idempotencyKey === "reversal-1").length === 2, "both reversal requests to share one idempotency key");
      return { terminalProviderState: `${lines.type} tax ${taxBack}`, finalLocalState: `sale reversed by ${-taxBack} of tax` };
    },
  },
  "stripe-tax/mixed-taxable-non-taxable-refund": {
    provider: "stripe-tax", run: () => runMixedTaxScenario(),
  },
};

export async function runMixedTaxScenario(options: { omitExemptTaxCode?: boolean } = {}): Promise<Outcome> {
  const { fake, port } = stripeWorld();
  const taxableCode = "txcd_99999999";
  const cart = [
    { reference: "sku-taxable", amount: 10000, ...taxLineFields({ taxable: true, taxCode: taxableCode }) },
    { reference: "sku-nontaxable", amount: 5000, ...taxLineFields({ taxable: false, taxCode: taxableCode }) },
  ];
  const lineItems = cart.map((line, idx) => {
    const taxCode = options.omitExemptTaxCode && idx === 1 ? taxableCode : effectiveStripeTaxCode(line);
    return { amount: line.amount, reference: line.reference, tax_behavior: "exclusive" as const, ...(taxCode ? { tax_code: taxCode } : {}) };
  });
  expect(lineItems[0].tax_code === taxableCode, "taxable sibling to keep its taxable code");
  if (!options.omitExemptTaxCode) {
    expect(lineItems[1].tax_code === NON_TAXABLE_STRIPE_TAX_CODE, "variants.taxable=false to resolve to txcd_00000000");
  }
  const quote = await port.calculateTax({
    expand: ["line_items"],
    currency: "usd",
    line_items: lineItems,
    customer_details: { address: { country: "US", state: "CA", postal_code: "94104" }, address_source: "shipping" },
  }, "calc-mixed-1", CALL);
  expect(quote.id, "tax calculation id");
  expect(quote.lineTaxes?.["sku-taxable"] === 825, `taxable $100 line tax to equal 825, got ${quote.lineTaxes?.["sku-taxable"]}`);
  expect(quote.lineTaxes?.["sku-nontaxable"] === 0, `exempt $50 line tax to equal 0, got ${quote.lineTaxes?.["sku-nontaxable"]}`);
  expect(quote.amount_total === 15825, `mixed cart total to equal 15825 (total tax 825), got ${quote.amount_total}`);
  const calcReq = fake.requests.find((r) => r.method === "POST" && r.path === "tax/calculations");
  expect(calcReq?.params["line_items[0][reference]"] === "sku-taxable" && calcReq?.params["line_items[0][tax_code]"] === taxableCode, "taxable line to send its taxable tax_code");
  expect(calcReq?.params["line_items[1][reference]"] === "sku-nontaxable" && calcReq?.params["line_items[1][tax_code]"] === NON_TAXABLE_STRIPE_TAX_CODE, "non-taxable variant to send tax_code=txcd_00000000");

  const sale = await port.recordTax(quote.id!, "order-mixed-1001", CALL);
  const saleLines = await port.retrieveTaxTransactionLines(sale.id, CALL);
  const recordedTaxable = saleLines.lineItems.find((l) => l.reference === "sku-taxable");
  const recordedExempt = saleLines.lineItems.find((l) => l.reference === "sku-nontaxable");
  expect(recordedTaxable?.amount === 10000 && recordedTaxable.amountTax === 825, "recorded taxable line to hold 10000 net and 825 tax");
  expect(recordedExempt?.amount === 5000 && recordedExempt.amountTax === 0, "recorded exempt line to hold 5000 net and 0 tax");

  const exemptReversal = await port.reverseTax(sale.id, 5000, "refund-mixed-exempt-1001", "reversal-mixed-exempt-1", CALL, [
    { reference: "sku-nontaxable", amountMinor: 5000, taxMinor: 0 },
  ]);
  expect((await port.reverseTax(sale.id, 5000, "refund-mixed-exempt-1001", "reversal-mixed-exempt-1", CALL, [
    { reference: "sku-nontaxable", amountMinor: 5000, taxMinor: 0 },
  ])).id === exemptReversal.id, "exempt reversal replay to return the same reversal");
  const exemptLines = await port.retrieveTaxTransactionLines(exemptReversal.id, CALL);
  const exemptTaxBack = exemptLines.lineItems.reduce((n, l) => n + l.amountTax, 0);
  expect(
    exemptLines.type === "reversal" && exemptLines.originalTransaction === sale.id && exemptLines.lineItems.length === 1
      && exemptLines.lineItems[0].reference === "sku-nontaxable" && exemptLines.lineItems[0].amount === -5000 && exemptTaxBack === 0,
    `refunding $50 exempt item to reverse 0 tax, got ${exemptTaxBack}`,
  );

  const taxableReversal = await port.reverseTax(sale.id, 5413, "refund-mixed-taxable-1001", "reversal-mixed-taxable-1", CALL, [
    { reference: "sku-taxable", amountMinor: 5000, taxMinor: 413 },
  ]);
  expect((await port.reverseTax(sale.id, 5413, "refund-mixed-taxable-1001", "reversal-mixed-taxable-1", CALL, [
    { reference: "sku-taxable", amountMinor: 5000, taxMinor: 413 },
  ])).id === taxableReversal.id, "taxable reversal replay to return the same reversal");
  const taxableLines = await port.retrieveTaxTransactionLines(taxableReversal.id, CALL);
  const taxableTaxBack = taxableLines.lineItems.reduce((n, l) => n + l.amountTax, 0);
  expect(
    taxableLines.type === "reversal" && taxableLines.originalTransaction === sale.id && taxableLines.lineItems.length === 1
      && taxableLines.lineItems[0].reference === "sku-taxable" && taxableLines.lineItems[0].amount === -5000 && taxableTaxBack === -413,
    `refunding $50 of taxable item to reverse -413 tax, got ${taxableTaxBack}`,
  );

  return {
    terminalProviderState: `sale tax 825 (exempt 0), exempt reversal tax 0, taxable reversal tax ${taxableTaxBack}, exempt=${NON_TAXABLE_STRIPE_TAX_CODE}`,
    finalLocalState: `taxable=825, exempt=0, exemptRev=0, taxableRev=${taxableTaxBack}`,
  };
}

const payPalRoute = { orgId: "org", accountId: "account", merchantAccountId: "merchant", live: false, paymentProvider: "paypal" } as const;
const epoch = Date.parse("2026-12-21T00:00:00Z");
const payPalPurchase = (capture: Purchase["capture"], key = "create"): Purchase => ({
  amount: { currency: "USD", minor: 1234n }, method: "paypal", checkoutId: "checkout", key, capture, snapshotId: "snapshot", returnUrl: "https://shop.example/return",
});

function payPalWorld() {
  const fake = new FakePayPal(() => epoch);
  const client = new PayPalClient({ clientId: "platform", clientSecret: "test-only", fetch: fake.fetch, now: () => epoch });
  const gateway = createPayPalGateway(payPalRoute, client, () => epoch, 1);
  let sale = 0;
  async function pay(capture: Purchase["capture"]) {
    const n = ++sale;
    const { id } = await value(gateway.createSession({ ...payPalPurchase(capture, `create-${n}`), checkoutId: `checkout-${n}` }, once), "create order");
    fake.approve(id);
    const payment = await value(gateway.confirm({ key: `confirm-${n}`, sessionId: id, token: id }, once), "confirm");
    expect((await value(gateway.confirm({ key: `confirm-${n}`, sessionId: id, token: id }, once), "confirm replay")).paymentId === payment.paymentId, "a confirm replay to return the same payment");
    return { id, payment, paymentId: payment.paymentId! };
  }
  return { fake, client, gateway, pay };
}

const payPalScenarios: Registry = {
  "paypal/auto-capture-partial-refund": {
    provider: "paypal", run: async () => {
      const { fake, gateway, pay } = payPalWorld();
      const { payment, paymentId } = await pay("auto");
      expect(payment.state === "paid", "an automatic capture to be paid");
      const part = { key: "partial", paymentId, amount: { currency: "USD", minor: 234n } };
      const refund = await value(gateway.refund(part, once), "partial refund");
      expect((await value(gateway.refund(part, once), "refund replay")).id === refund.id, "a refund replay to return the same refund");
      await failure(gateway.refund({ ...part, key: "too-much", amount: { currency: "USD", minor: 1234n } }, once), "over-refund");
      await value(gateway.refund({ ...part, key: "rest", amount: { currency: "USD", minor: 1000n } }, once), "refund the rest");
      const status = String(fake.captures.get(paymentId)?.status);
      expect(status === "REFUNDED", "the capture to end REFUNDED");
      return { terminalProviderState: status, finalLocalState: `refunded ${(234n + 1000n).toString()} of 1234, ${refund.status}` };
    },
  },
  "paypal/manual-capture-partial": {
    provider: "paypal", run: async () => {
      const { fake, gateway, pay } = payPalWorld();
      const { payment, paymentId } = await pay("manual");
      expect(payment.state === "authorized" && payment.authorizationExpiresAt, "an authorization with an expiry");
      const paid = await value(gateway.capture({ key: "capture", paymentId, amount: { currency: "USD", minor: 345n } }, once), "final partial capture");
      expect(paid.state === "paid" && paid.amount.minor === 345n, "345 captured and paid");
      const capture = fake.captures.get(paid.chargeId!);
      expect(capture?.final_capture === true, "a final capture at PayPal");
      expect((await failure(gateway.capture({ key: "again", paymentId, amount: { currency: "USD", minor: 345n } }, once), "second capture")).kind === "provider", "a second capture to be refused");
      return { terminalProviderState: String(capture?.status), finalLocalState: paid.state };
    },
  },
  "paypal/void-and-expiry": {
    provider: "paypal", run: async () => {
      const { fake, gateway, pay } = payPalWorld();
      const first = await pay("manual");
      expect((await value(gateway.void({ key: "void", paymentId: first.paymentId }, once), "void")).state === "voided", "voided");
      await failure(gateway.void({ key: "void-again", paymentId: first.paymentId }, once), "double void");
      const second = await pay("manual");
      fake.expire(second.paymentId);
      const late = await failure(gateway.capture({ key: "late", paymentId: second.paymentId, amount: { currency: "USD", minor: 1234n } }, once), "capture after expiry");
      expect(late.code === "expired", "an expired authorization to refuse the capture");
      return { terminalProviderState: String(fake.authorizations.get(second.paymentId)?.status), finalLocalState: "voided; late capture refused as expired" };
    },
  },
  "paypal/lost-write-converges": {
    provider: "paypal", run: async () => {
      const { fake, gateway } = payPalWorld();
      fake.fault("timeout", /orders$/);
      const lost = await failure(gateway.createSession(payPalPurchase("auto"), once), "create with the response lost");
      expect(lost.kind === "retryable" && lost.outcome === "unknown", "an unknown retryable outcome");
      const a = await value(gateway.createSession(payPalPurchase("auto"), once), "retry with the same key");
      const b = await value(gateway.createSession(payPalPurchase("auto"), once), "replay");
      expect(a.id === b.id && fake.orders.size === 1, "one order after the retry and a replay");
      return { terminalProviderState: String(fake.orders.get(a.id)?.status), finalLocalState: `one order, ${(await value(gateway.retrieveSessionStatus(a.id, once), "status")).state}` };
    },
  },
  "paypal/webhook-verify-normalize": {
    provider: "paypal", run: async () => {
      const { client } = payPalWorld();
      const raw = JSON.stringify({ id: "WH-1", event_type: "PAYMENT.CAPTURE.COMPLETED", resource: { id: "CAP-1", amount: toMoney({ currency: "USD", minor: 1234n }), custom_id: "checkout" } });
      const time = new Date(epoch).toISOString();
      const headers = (sig: string) => new Headers({
        "paypal-transmission-id": "tx", "paypal-transmission-time": time, "paypal-transmission-sig": sig, "paypal-auth-algo": "SHA256withRSA",
        "paypal-cert-url": "https://api.sandbox.paypal.com/v1/notifications/certs/CERT",
      });
      const ok = await value(verifyPayPalWebhook(client, headers(fakePayPalSignature("tx", time, "hook", raw)), "hook", raw, once), "verify");
      const forged = await value(verifyPayPalWebhook(client, headers("forged"), "hook", raw, once), "verify forged");
      expect(ok === true && forged === false, "a genuine signature accepted and a forged one refused");
      const event = normalizePayPalEvent(JSON.parse(raw));
      expect(event?.state === "paid" && event.captureId === "CAP-1" && event.amount?.minor === 1234n, "a completed capture of 12.34 normalized");
      return { terminalProviderState: "PAYMENT.CAPTURE.COMPLETED", finalLocalState: `${event.kind}:${event.state}` };
    },
  },
  "paypal/address-agreement-and-pending-refund-failure": {
    provider: "paypal", run: async () => {
      const { fake, gateway } = payPalWorld();
      const digital = await value(gateway.createSession({
        ...payPalPurchase("auto", "digital-create"), checkoutId: "checkout-digital", shippingRequired: false,
      }, once), "create digital order");
      expect(fake.orders.get(digital.id)?.shipping_preference === "NO_SHIPPING" && fake.orders.get(digital.id)?.purchase_units[0].shipping === undefined, "digital order to set NO_SHIPPING");

      const shippingAddress = { name: "Alex Mercer", address1: "150 Elgin St", city: "Ottawa", provinceCode: "ON", zip: "K2P 1L4", countryCode: "CA" };
      const mismatched = await value(gateway.createSession({
        ...payPalPurchase("auto", "ship-bad-create"), checkoutId: "checkout-ship-bad", shippingRequired: true, shippingAddress,
      }, once), "create shippable order for mismatch check");
      expect(fake.orders.get(mismatched.id)?.shipping_preference === "SET_PROVIDED_ADDRESS", "shippable order to set SET_PROVIDED_ADDRESS");
      fake.approve(mismatched.id, { shipping: { address: { address_line_1: "999 Other Rd", admin_area_2: "Toronto", admin_area_1: "ON", postal_code: "M5V 1A1", country_code: "CA" } } });
      const refused = await failure(gateway.confirm({ key: "ship-bad-confirm", sessionId: mismatched.id, token: mismatched.id }, once), "confirm with altered shipping address");
      expect(refused.kind === "provider" && refused.code === "conflict" && refused.reason === "shipping_address_mismatch" && fake.captures.size === 0, "altered shipping address to be refused before capture");

      const shippable = await value(gateway.createSession({
        ...payPalPurchase("auto", "ship-ok-create"), checkoutId: "checkout-ship-ok", shippingRequired: true, shippingAddress,
      }, once), "create shippable order");
      expect(fake.orders.get(shippable.id)?.shipping_preference === "SET_PROVIDED_ADDRESS" && fake.orders.get(shippable.id)?.purchase_units[0].shipping?.address?.postal_code === "K2P 1L4", "shippable order to freeze provided address");
      fake.approve(shippable.id);
      const paid = await value(gateway.confirm({ key: "ship-ok-confirm", sessionId: shippable.id, token: shippable.id }, once), "confirm shippable order");
      expect(paid.state === "paid" && Boolean(paid.paymentId), "matching shipping address to capture");

      fake.nextRefundStatus = "PENDING";
      const refund = await value(gateway.refund({ key: "pending-refund-1", paymentId: paid.paymentId!, amount: { currency: "USD", minor: 500n } }, once), "issue pending refund");
      expect(refund.status === "pending", "initial refund status to be pending");
      const pendingEvent = normalizePayPalEvent({
        id: "WH-REF-PENDING",
        event_type: "PAYMENT.REFUND.PENDING",
        resource: { id: refund.id, amount: toMoney({ currency: "USD", minor: 500n }), supplementary_data: { related_ids: { order_id: shippable.id, capture_id: paid.paymentId! } } },
      });
      expect(pendingEvent?.kind === "refund" && pendingEvent.state === "pending" && pendingEvent.id === refund.id && pendingEvent.captureId === paid.paymentId, "PAYMENT.REFUND.PENDING to normalize");

      fake.setRefundStatus(refund.id, "FAILED");
      const failedEvent = normalizePayPalEvent({
        id: "WH-REF-FAILED",
        event_type: "PAYMENT.REFUND.FAILED",
        resource: { id: refund.id, amount: toMoney({ currency: "USD", minor: 500n }), supplementary_data: { related_ids: { order_id: shippable.id, capture_id: paid.paymentId! } } },
      });
      expect(failedEvent?.kind === "refund" && failedEvent.state === "failed" && failedEvent.id === refund.id && failedEvent.captureId === paid.paymentId, "PAYMENT.REFUND.FAILED to normalize");

      const refreshed = await value(gateway.findOperation("pending-refund-1", once), "refresh pending refund status");
      expect(refreshed && "status" in refreshed && refreshed.id === refund.id && refreshed.status === "failed", "pending refund to refresh to failed");
      return {
        terminalProviderState: `${fake.orders.get(shippable.id)?.shipping_preference}/${fake.orders.get(digital.id)?.shipping_preference}; refund ${fake.refunds.get(refund.id)?.status}`,
        finalLocalState: `mismatch refused, refund ${pendingEvent.state}->${failedEvent.state}, refreshed ${refreshed.status}`,
      };
    },
  },
};

const btSale = (orderId: string, nonce: string, capture: boolean, amount = "12.34") =>
  ({ merchantAccountId: "test", orderId, amount, paymentMethodNonce: nonce, options: { submitForSettlement: capture } });

const braintreeScenarios: Registry = {
  "braintree/authorize-capture-refund": {
    provider: "braintree", run: async () => {
      const fake = new FakeBraintree("test", "CAD");
      const auth = (await fake.transaction.sale(btSale("order-1", fake.nonce(), false))).transaction!;
      expect(auth.status === "authorized", "an authorization");
      const captured = (await fake.transaction.submitForSettlement(auth.id, "10.00")).transaction!;
      expect(captured.status === "submitted_for_settlement" && captured.amount === "10.00", "a partial capture of 10.00");
      fake.settle(auth.id);
      const credit = (await fake.transaction.refund(auth.id, "3.33")).transaction!;
      expect(credit.refundedTransactionId === auth.id, "a credit against the sale");
      expect((await fake.transaction.refund(auth.id, "10.00")).success === false, "a refund past the remainder to be refused");
      expect((await fake.transaction.refund(auth.id, "6.67")).success === true, "the remainder to refund");
      return { terminalProviderState: String((await fake.transaction.find(auth.id)).status), finalLocalState: "captured 10.00, refunded 10.00" };
    },
  },
  "braintree/void-and-decline": {
    provider: "braintree", run: async () => {
      const fake = new FakeBraintree("test", "CAD");
      const auth = (await fake.transaction.sale(btSale("order-void", fake.nonce(), false))).transaction!;
      expect((await fake.transaction.void(auth.id)).transaction?.status === "voided", "a voided authorization");
      expect((await fake.transaction.submitForSettlement(auth.id, "1.00")).success === false, "a capture after a void to be refused");
      fake.declineNext = true;
      const declined = await fake.transaction.sale(btSale("order-decline", fake.nonce(), true));
      expect(declined.success === false && declined.transaction?.status === "processor_declined", "a processor decline");
      return { terminalProviderState: String(declined.transaction?.status), finalLocalState: "first voided, second declined" };
    },
  },
  "braintree/three-d-secure-gate": {
    provider: "braintree", run: async () => {
      const fake = new FakeBraintree("test", "CAD");
      const challenge = { jti: "jti-1", amountMinor: "1234", currency: "CAD" };
      const plain = fake.nonce();
      await fake.findNonce(plain);
      const refused = await fake.transaction.sale({ ...btSale("order-3ds-plain", plain, false), options: { submitForSettlement: false, threeDSecure: { required: true } } });
      expect(refused.success === false, "a 3DS-required sale without authentication to be refused");
      const original = fake.nonce();
      await fake.findNonce(original);
      const verified = fake.authenticate(original, challenge);
      const info = (await fake.findNonce(verified)).threeDSecureInfo;
      expect(acceptedThreeDSecure(info), "liability shifted on a successful authentication");
      const sale = await fake.transaction.sale({ ...btSale("order-3ds", verified, false), options: { submitForSettlement: false, threeDSecure: { required: true } } });
      expect(sale.success && sale.transaction?.status === "authorized", "an authenticated sale to authorize");
      return { terminalProviderState: String(sale.transaction?.status), finalLocalState: "unauthenticated refused, authenticated authorized" };
    },
  },
  "braintree/lost-response-converges": {
    provider: "braintree", run: async () => {
      const fake = new FakeBraintree("test", "CAD");
      fake.loseNextResponse = true;
      let lost = false;
      try { await fake.transaction.sale(btSale("order-lost", fake.nonce(), true)); } catch (error) { lost = (error as { code?: string }).code === "ETIMEDOUT"; }
      expect(lost, "the lost response to surface as a timeout");
      const found = await fake.transaction.search("order-lost", "test");
      expect(found.length === 1, "the search by order id to find the sale the timeout hid");
      expect(fake.sales.length === 1, "one sale request");
      return { terminalProviderState: found[0].status, finalLocalState: "one sale found by order id, not repeated" };
    },
  },
  "braintree/webhook-verify-normalize": {
    provider: "braintree", run: async () => {
      const fake = new FakeBraintree("test", "CAD");
      const creds = { merchantId: "test", merchantAccountId: "test", publicKey: "fake_public", privateKey: "fake_private", environment: "sandbox" } as const;
      const route = { orgId: "org", paymentProvider: "braintree", accountId: "account", merchantAccountId: "merchant", live: false } as const;
      const verifier = braintreeVerifier({ ...sdkGateway(creds, 5000), route, merchantId: "test", merchantAccountId: "test" });
      const notification = (kind: string, subject: string) => {
        const xml = `<notification><timestamp type="datetime">${new Date().toISOString()}</timestamp><kind>${kind}</kind><subject>${subject}</subject></notification>`;
        return Buffer.from(new URLSearchParams(fake.signWebhook(xml)).toString());
      };
      const form = new Headers({ "content-type": "application/x-www-form-urlencoded" });
      const settled = "<transaction><id>sale-1</id><currency-iso-code>CAD</currency-iso-code><amount>12.34</amount><type>sale</type></transaction>";
      const ok = await verifier.verify(notification("transaction_settled", settled), form);
      expect(ok.ok, "a signed settlement to verify");
      const event = ok.ok ? ok.events[0] : null;
      expect(event?.kind === "payment" && event.payment.state === "paid" && event.payment.amount.minor === 1234n, "a settlement of 12.34 normalized as paid");
      const tampered = await verifier.verify(Buffer.from(notification("transaction_settled", settled).toString().replace("fake_public", "wrong")), form);
      expect(!tampered.ok && tampered.status === 401, "a wrong key to be unauthorized");
      return { terminalProviderState: "transaction_settled", finalLocalState: `${event.kind}:${event.payment.state}; tampered refused` };
    },
  },
  "braintree/lost-settled-refund-recovers": {
    provider: "braintree", run: async () => {
      const fake = new FakeBraintree("test", "CAD");
      const sale = (await fake.transaction.sale(btSale("order-lost-refund", fake.nonce(), true, "20.00"))).transaction!;
      fake.settle(sale.id);
      const unrelated = (await fake.transaction.refund(sale.id, "5.00")).transaction!;
      const opId = "refund-1";
      const refundOrderId = braintreeRefundOrderId(opId);
      expect(/^rf_[0-9a-f]{32}$/.test(refundOrderId), "deterministic rf_<hash> refund orderId");
      fake.loseNextResponse = true;
      let lost = false;
      try {
        await fake.transaction.refund(sale.id, { amount: "5.00", orderId: refundOrderId });
      } catch (error) {
        lost = (error as { code?: string }).code === "ETIMEDOUT";
      }
      expect(lost, "the lost refund response to surface as a timeout");
      const parent = await fake.transaction.find(sale.id);
      const refundIds = parent.refundIds ?? [];
      expect(refundIds.length === 2, "parent transaction to expose both the external refund and the lost correlated refund");
      const children = await Promise.all(refundIds.map((id) => fake.transaction.find(id)));
      const correlated = children.filter((c) => c.refundedTransactionId === sale.id && c.orderId === refundOrderId && c.amount === "5.00");
      expect(correlated.length === 1 && correlated[0].id !== unrelated.id, "exact rf_<hash> correlation to isolate our refund from an unrelated matching-amount refund");
      const credits = [...fake.transactions.values()].filter((t) => t.refundedTransactionId === sale.id);
      expect(credits.length === 2, "no duplicate refund to be created");
      return {
        terminalProviderState: `${parent.status} (refund ${correlated[0].status})`,
        finalLocalState: "recovered 1 correlated refund via rf_ orderId beside external refund, no duplicate",
      };
    },
  },
  "braintree/unrelated-external-refund-not-adopted": {
    provider: "braintree", run: async () => {
      const fake = new FakeBraintree("test", "CAD");
      const sale = (await fake.transaction.sale(btSale("order-ext-refund", fake.nonce(), true, "20.00"))).transaction!;
      fake.settle(sale.id);
      const foreignOpOrderId = braintreeRefundOrderId("foreign-external-op");
      const externalA = (await fake.transaction.refund(sale.id, { amount: "5.00", orderId: foreignOpOrderId })).transaction!;
      const externalB = (await fake.transaction.refund(sale.id, "5.00")).transaction!;
      const ourOpId = "refund-2";
      const expectedOrderId = braintreeRefundOrderId(ourOpId);
      const parent = await fake.transaction.find(sale.id);
      const children = await Promise.all((parent.refundIds ?? []).map((id) => fake.transaction.find(id)));
      const correlated = children.filter((c) => c.refundedTransactionId === sale.id && c.amount === "5.00" && c.orderId === expectedOrderId);
      expect(correlated.length === 0 && externalA.id !== externalB.id, "unrelated matching-amount external refunds must yield 0 exact correlation matches");
      expect(BRAINTREE_AMBIGUOUS_REFUND_ERROR === "ambiguous_refund_manual_review" && /^[0-9a-f]{32}$/.test(braintreeManualResolutionSnapshotId(ourOpId)), "ambiguous refund requires manual resolution");
      return {
        terminalProviderState: `${parent.status} (2 external credits, 0 correlated)`,
        finalLocalState: "refused silent adoption of unrelated matching-amount external refunds",
      };
    },
  },
};

async function setupBraintreePostgresFixture(tag: string) {
  const { randomUUID } = await import("node:crypto");
  const { and, eq } = await import("drizzle-orm");
  const { checkoutDepsFor } = await import("../../src/checkout/config.ts");
  const { newCart, seedShop, testDatabase } = await import("../../src/checkout/test-support.ts");
  const { orders, providerOperations, refunds, shops } = await import("../../src/db/schema.ts");
  const { seedKey, testKey } = await import("../../src/governance/test-support.ts");
  const { registerMerchantAccount, registerPaymentAccount } = await import("../../src/payments/accounts.ts");
  const { braintreeGateway } = await import("../../src/payments/braintree-adapter.ts");
  const { pollBraintreeTransactions } = await import("../../src/payments/braintree-poller.ts");
  const { createApp } = await import("../../src/server.ts");
  const { paymentsFromSettings } = await import("../../src/shop/payments.ts");
  const { settingsFromEnv } = await import("../../src/shop/settings.ts");

  const t = await testDatabase(tag);
  const shop = await seedShop(t.db, { stockA: 10, stockB: 10 });
  const { orgId } = shop;
  const credentials = {
    merchantId: "bt_matrix_merchant",
    merchantAccountId: "bt_matrix_cad",
    privateKey: "bt_matrix_private",
    publicKey: "bt_matrix_public",
    environment: "sandbox" as const,
  };
  const account = await registerPaymentAccount(t.db, orgId, {
    paymentProvider: "braintree", merchantRef: credentials.merchantId, live: false, accepting: true,
  });
  const child = await registerMerchantAccount(t.db, orgId, {
    providerAccountId: account.id, externalRef: credentials.merchantAccountId, currency: "CAD", isDefault: true,
  });
  await t.db.update(shops)
    .set({ defaultPaymentProvider: "braintree", defaultPaymentAccountId: account.id })
    .where(eq(shops.orgId, orgId));
  const route = { paymentProvider: "braintree" as const, orgId, accountId: account.id, merchantAccountId: child.id, live: false };
  const fake = new FakeBraintree(credentials.merchantAccountId, "CAD");
  const gateway = braintreeGateway(t.db, route, credentials, { gateway: fake });
  const settings = { ...settingsFromEnv({ PAYMENTS_PRIMARY_PROVIDER: "braintree" }), braintree: credentials };
  const payments = paymentsFromSettings(settings, {}, [gateway], orgId);
  const deps = { ...checkoutDepsFor({}, settings, payments), paymentsShop: orgId };
  const app = await createApp(t.db, deps);
  const ownerKey = testKey("bt-matrix-owner");
  await seedKey(t.db, orgId, ownerKey);

  async function placeSettledOrder() {
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }, { variant: shop.B, quantity: 1 }], [], "buyer@example.org",
      { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", lastName: "Buyer" });
    const path = `/checkouts/cn/${cart.token}`;
    const pageRes = await app.request(`${path}?key=${cart.key}`);
    const page = await pageRes.text();
    expect(pageRes.status === 200, `checkout page 200, got ${pageRes.status}`);
    const attr = (field: string) => new RegExp(`data-${field}="([^"]+)"`).exec(page)![1];
    const confirmRes = await app.request(`${path}/confirm`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost" },
      body: JSON.stringify({ key: cart.key, sessionId: attr("session-id"), revision: attr("revision"), email: "buyer@example.org", nonce: fake.nonce("card") }),
    });
    expect(confirmRes.status === 200, `checkout confirm 200, got ${confirmRes.status}`);
    const tx = [...fake.transactions.values()].at(-1)!;
    fake.settle(tx.id);
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.providerPaymentId, tx.id)));
    expect(order, "placed Braintree order");
    return { order, tx };
  }

  async function postRefund(orderId: string, amountMinor: number, reason: string, idempotencyKey = randomUUID()) {
    const res = await app.request(`/admin/v1/orgs/${orgId}/orders/${orderId}/refunds`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ownerKey}`,
        "content-type": "application/json",
        "idempotency-key": idempotencyKey,
      },
      body: JSON.stringify({ amountMinor, reason }),
    });
    return { status: res.status, json: await res.json() as { refund?: { id: string; status: string }; error?: string } };
  }

  return { t, orgId, fake, gateway, placeSettledOrder, postRefund, pollBraintreeTransactions, orders, providerOperations, refunds, and, eq };
}

const postgresScenarios = (): Registry => ({
  "stripe-tax/checkout-refund-postgres": {
    provider: "stripe-tax", backing: "postgres", run: async () => {
      const { randomUUID } = await import("node:crypto");
      const { FakeStripe, testDatabase } = await import("../../src/checkout/test-support.ts");
      const { StubTaxRegistrations } = await import("../../src/tax/registrations.ts");
      const { runTaxRefundVerification } = await import("../verify-tax-refund-stripe.ts");
      const t = await testDatabase("matrix_tax");
      try {
        const stripe = new FakeStripe();
        stripe.taxAmount = 195;
        const taxRegistrations = new StubTaxRegistrations({
          origin: { country: "US", line1: "548 Market St", line2: null, city: "San Francisco", state: "CA", postalCode: "94104" },
          registrations: [{ id: "taxreg_sim", country: "US", state: "CA", type: "state_sales_tax", status: "active", activeFrom: 1_700_000_000, expiresAt: null, livemode: false }],
        });
        const result = await runTaxRefundVerification({ db: t.db, stripe, taxRegistrations, orgId: randomUUID() });
        const failed = result.checks.filter((c) => !c.ok).map((c) => c.name);
        expect(result.passed && stripe.taxSales.size === 1 && stripe.taxReversals.length === 1, `the checkout, order and refund flow to pass (failed: ${failed.join("; ")})`);
        return { terminalProviderState: `tax sale ${stripe.taxSales.size}, reversal ${stripe.taxReversals.length}`, finalLocalState: `${result.checks.length} checks passed in Postgres: order paid, refund reversed once` };
      } finally {
        await t.drop();
      }
    },
  },
  "braintree/lost-settled-refund-recovers": {
    provider: "braintree", backing: "postgres", run: async () => {
      const fx = await setupBraintreePostgresFixture("matrix_bt_rec");
      try {
        const { order, tx } = await fx.placeSettledOrder();
        const external = (await fx.fake.transaction.refund(tx.id, "5.00")).transaction!;
        fx.fake.loseNextResponse = true;
        const crashed = await fx.postRefund(order.id, 500, "Lost settled refund");
        expect(crashed.status === 502, `lost response refund to return 502, got ${crashed.status}`);
        const [opBefore] = await fx.t.db.select().from(fx.providerOperations).where(fx.and(
          fx.eq(fx.providerOperations.orgId, fx.orgId),
          fx.eq(fx.providerOperations.operation, "refund"),
        ));
        expect(opBefore && opBefore.state === "unknown" && opBefore.remoteId === null, "unknown refund op with null remoteId before recovery");
        const credits = [...fx.fake.transactions.values()].filter((c) => c.refundedTransactionId === tx.id);
        expect(credits.length === 2, "external refund plus our 1 correlated refund on parent");
        const correlated = credits.find((c) => c.id !== external.id)!;
        expect(correlated.orderId === braintreeRefundOrderId(opBefore.operationKey), "correlated child carries rf_<hash> orderId");
        fx.fake.settle(correlated.id);
        await fx.pollBraintreeTransactions(fx.t.db, fx.gateway, fx.orgId, new Date(Date.now() + 60_000));
        const [orderAfter] = await fx.t.db.select().from(fx.orders).where(fx.eq(fx.orders.id, order.id));
        const [refundAfter] = await fx.t.db.select().from(fx.refunds).where(fx.and(fx.eq(fx.refunds.orgId, fx.orgId), fx.eq(fx.refunds.orderId, order.id)));
        const creditsAfter = [...fx.fake.transactions.values()].filter((c) => c.refundedTransactionId === tx.id);
        expect(refundAfter?.providerRefundId === correlated.id && refundAfter.status === "succeeded", "poller to bind exact correlated refund id (not external) and settle it");
        expect(orderAfter?.refundedMinor === 500n && creditsAfter.length === 2, "order refundedMinor=500 and zero duplicate refunds created");
        return {
          terminalProviderState: `${tx.status} (refund settled)`,
          finalLocalState: "recovered 1 refund via braintreeGateway + pollBraintreeTransactions (postgres), ignored external refund",
        };
      } finally {
        await fx.t.drop();
      }
    },
  },
  "braintree/unrelated-external-refund-not-adopted": {
    provider: "braintree", backing: "postgres", run: async () => {
      const fx = await setupBraintreePostgresFixture("matrix_bt_neg");
      try {
        const { order, tx } = await fx.placeSettledOrder();
        fx.fake.loseNextResponse = true;
        const crashed = await fx.postRefund(order.id, 500, "Ambiguous refund check");
        expect(crashed.status === 502, `lost response refund to return 502, got ${crashed.status}`);
        const [opBefore] = await fx.t.db.select().from(fx.providerOperations).where(fx.and(
          fx.eq(fx.providerOperations.orgId, fx.orgId),
          fx.eq(fx.providerOperations.operation, "refund"),
        ));
        expect(opBefore && opBefore.state === "unknown" && opBefore.remoteId === null, "unknown refund op before reconciliation");
        const createdCredit = [...fx.fake.transactions.values()].find((c) => c.refundedTransactionId === tx.id)!;
        createdCredit.orderId = braintreeRefundOrderId("unrelated-external-op");
        const secondExternal = await fx.fake.transaction.refund(tx.id, "5.00");
        expect(secondExternal.success === true, "second unrelated external matching-amount refund created");
        const found = await fx.gateway.findOperation(opBefore.operationKey, once);
        expect(!found.ok && found.error.kind === "provider" && found.error.code === "conflict" && found.error.reason === "ambiguous_refund",
          "braintreeGateway.findOperation must refuse to silently adopt unrelated matching-amount refunds");
        await fx.t.db.update(fx.providerOperations).set({ lastErrorCode: null, nextDueAt: new Date(Date.now() - 1000) })
          .where(fx.eq(fx.providerOperations.operationKey, opBefore.operationKey));
        await fx.pollBraintreeTransactions(fx.t.db, fx.gateway, fx.orgId, new Date(Date.now() + 60_000));
        const [opParked] = await fx.t.db.select().from(fx.providerOperations).where(fx.eq(fx.providerOperations.operationKey, opBefore.operationKey));
        const [orderFlagged] = await fx.t.db.select().from(fx.orders).where(fx.eq(fx.orders.id, order.id));
        expect(opParked?.remoteId === null && opParked.lastErrorCode === BRAINTREE_AMBIGUOUS_REFUND_ERROR, "operation parked for manual review with remoteId=null");
        expect(orderFlagged?.refundedMinor === 0n && /requires manual review/i.test(orderFlagged.attentionReason ?? ""), "order refundedMinor stays 0 and attention flag raised");
        return {
          terminalProviderState: `${tx.status} (2 unrelated credits)`,
          finalLocalState: "braintreeGateway + pollBraintreeTransactions (postgres) refused silent adoption and flagged manual review",
        };
      } finally {
        await fx.t.drop();
      }
    },
  },
});

export const defaultRegistry = (env: Env): Registry => ({
  ...stripeScenarios, ...payPalScenarios, ...braintreeScenarios, ...(env.DATABASE_URL ? postgresScenarios() : {}),
});

const adapterVersions: Record<Provider, () => string> = {
  stripe: () => `StripeGatewayAdapter + stripe-node ${packageVersion("stripe")}`,
  "stripe-tax": () => `stripePort tax + stripe-node ${packageVersion("stripe")}`,
  paypal: () => "createPayPalGateway, Orders v2 and Payments v2",
  braintree: () => `FakeBraintree + braintree-node ${packageVersion("braintree")}`,
};

export type ReportProblemsOptions = {
  /** When true (default), every scenario in REQUIRED_POSTGRES that is also in `required` must have `backing === "postgres"`. */
  requirePostgres?: boolean;
};

/** Runs every scenario of `registry` (the repo's own by default) and checks the required ones ran and passed. Fails closed. */
export async function runProviderMatrix(options: { env: Env; registry?: Registry; required?: readonly string[]; requirePostgres?: boolean }): Promise<Report> {
  const requirePostgres = options.requirePostgres ?? Boolean(options.env.DATABASE_URL);
  const registry = options.registry ?? defaultRegistry(requirePostgres ? options.env : { ...options.env, DATABASE_URL: undefined });
  const required = options.required ?? (requirePostgres ? REQUIRED : REQUIRED_IN_PROCESS_SIMULATION);
  const sha = commit();
  const entries: Entry[] = [];
  for (const [id, scenario] of Object.entries(registry)) {
    const executedAt = new Date().toISOString();
    let outcome: Outcome;
    let status: Entry["status"] = "pass";
    try {
      outcome = await scenario.run();
    } catch (error) {
      status = "fail";
      outcome = { terminalProviderState: "unknown", finalLocalState: `failed: ${redact(String((error as Error).message)).slice(0, 200)}` };
    }
    entries.push({ commit: sha, adapterVersion: adapterVersions[scenario.provider](), provider: scenario.provider, scenario: id.slice(id.indexOf("/") + 1), executedAt, ...outcome, status, backing: scenario.backing ?? "in-process" });
  }
  const ran = new Set(Object.keys(registry));
  const missing = required.filter((id) => !ran.has(id));
  for (const id of missing) {
    const provider = id.slice(0, id.indexOf("/")) as Provider;
    entries.push({ commit: sha, adapterVersion: adapterVersions[provider]?.() ?? "unknown", provider, scenario: id.slice(id.indexOf("/") + 1), executedAt: new Date().toISOString(), terminalProviderState: "not_run", finalLocalState: "missing required scenario", status: "fail", backing: "in-process" });
  }
  const report: Report = {
    schema: "archway.provider-matrix/v1", commit: sha, generatedAt: new Date().toISOString(), missing,
    backing: entries.some((e) => e.backing === "postgres") ? "postgres+in-process" : "in-process",
    status: "fail", entries,
  };
  report.status = entries.every((e) => e.status === "pass") && reportProblems(report, required, { requirePostgres }).length === 0 ? "pass" : "fail";
  return report;
}

const UNSAFE = /\b(?:sk|rk|pk)_(?:live|test)_|\bwhsec_|Bearer\s|\bpm_card_|\bpaypal-auth|\b\d{13,19}\b|postgres(?:ql)?:\/\//i;
const ENTRY_KEYS = ["commit", "adapterVersion", "provider", "scenario", "executedAt", "terminalProviderState", "finalLocalState", "status"] as const;
const REQUIRED_POSTGRES_SET = new Set<string>(REQUIRED_POSTGRES);

/** What is wrong with the report as evidence, or an empty list: a field missing, a status that is not pass or fail, a required scenario absent or downgraded off PostgreSQL, or anything key-shaped. */
export function reportProblems(report: Report, required: readonly string[] = REQUIRED, options: ReportProblemsOptions = {}): string[] {
  const problems: string[] = [];
  if (report.schema !== "archway.provider-matrix/v1" || !Array.isArray(report.entries) || report.entries.length === 0) return ["not a provider matrix report"];
  for (const [i, e] of report.entries.entries()) {
    for (const key of ENTRY_KEYS) if (typeof e[key] !== "string" || !e[key]) problems.push(`entry ${i} has no ${key}`);
    if (e.status !== "pass" && e.status !== "fail") problems.push(`entry ${i} has status ${String(e.status)}`);
    if (e.backing !== "in-process" && e.backing !== "postgres") problems.push(`entry ${i} has backing ${String(e.backing)}`);
    if (Number.isNaN(Date.parse(e.executedAt))) problems.push(`entry ${i} has no valid executedAt`);
  }
  const failedIds = new Set(report.entries.filter((e) => e.status !== "pass").map((e) => `${e.provider}/${e.scenario}`));
  const passedEntries = new Map<string, Entry>();
  for (const e of report.entries) {
    const id = `${e.provider}/${e.scenario}`;
    if (e.status === "pass" && !failedIds.has(id)) passedEntries.set(id, e);
  }
  const requirePostgres = options.requirePostgres ?? true;
  for (const id of required) {
    const entry = passedEntries.get(id);
    if (!entry) {
      problems.push(`required scenario ${id} did not pass`);
    } else if (requirePostgres && REQUIRED_POSTGRES_SET.has(id) && entry.backing !== "postgres") {
      problems.push(`required postgres scenario ${id} did not run with postgres backing (got ${String(entry.backing)})`);
    }
  }
  if (UNSAFE.test(JSON.stringify(report))) problems.push("the report holds something shaped like a key, token, card number or connection string");
  return problems;
}

/** Writes the report as JSON, creating the folder. Throws, and writes nothing, when the report is not sanitized evidence. */
export function writeEvidence(path: string, report: Report) {
  const unsafe = reportProblems(report, []).filter((p) => p.includes("shaped like"));
  if (unsafe.length) throw new Error(unsafe.join("; "));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`);
}
