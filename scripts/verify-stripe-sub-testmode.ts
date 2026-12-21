// Opt-in rehearsal against a dedicated Stripe test account. Run with Node 26 from the repository root.
// No shop config, local database, saved provider payloads or live-mode fallback. See docs/subscriptions.md.
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import type Stripe from "stripe";
import { trialTestPayments, type TrialTestPayments } from "../src/shop/payments.ts";
import { settingsFromEnv } from "../src/shop/settings.ts";
import { sessionParams, type Created, type SnapshotLine } from "../src/checkout/start.ts";
import { minorAsNumber, subtractMinor, sumMinor } from "../src/money/money.ts";
import { dueAtSignupMinor, signupCouponMinor, trialSignup } from "../src/subscriptions/checkout.ts";
import { renewalLineTaxes } from "../src/subscriptions/invoice-tax.ts";
import { liveKeyVariables, type Env } from "./verify/safety.ts";

const RETURN_ORIGIN = "https://checkout.example.invalid";
let stage = "environment";
type Scenario = "free" | "mixed" | "coupon";
class VerificationFailure extends Error {}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new VerificationFailure(message);
}

export function validateEnvironment(env: Env) {
  check(!liveKeyVariables(env).length, "Requires only a Stripe test secret in STRIPE_SECRET_KEY.");
  check(!env.DEBUG && !env.PWDEBUG && !env.NODE_DEBUG && env.NODE_TLS_REJECT_UNAUTHORIZED !== "0",
    "Turn off diagnostic logging and require TLS verification.");
  const payments = trialTestPayments(settingsFromEnv(env));
  check(payments, "Requires only a Stripe test secret in STRIPE_SECRET_KEY.");
  return payments;
}

export function testObject<T extends { livemode?: boolean }>(value: T): T {
  check(value?.livemode === false, "Missing or unsafe Stripe response mode.");
  return value;
}

export function hostedUrl(session: Pick<Stripe.Checkout.Session, "id" | "livemode" | "url">) {
  const target = URL.parse(testObject(session).url ?? "");
  check(session.id.startsWith("cs_test_"), "Expected a Stripe-hosted test session ID.");
  check(target?.origin === "https://checkout.stripe.com" && !target.username && !target.password, "Expected the Stripe-hosted checkout origin.");
  check(target.pathname === "/c/pay/" + session.id, "Expected the Stripe-hosted checkout path for this session.");
  return target.href;
}

function checkout(scenario: Scenario): Created {
  const coupon = scenario === "coupon";
  const discountMinor = coupon ? 500n : 0n;
  const item = (productTitle: string, unitMinor: string): SnapshotLine => ({
    lineId: randomUUID(), variantId: randomUUID(), productId: randomUUID(), productTitle, variantTitle: "", sku: null,
    quantity: 1, unitMinor, requiresShipping: false, discountMinor: "0", attributes: [], allocations: [],
  });
  const plan = item("Weekly trial", "1000");
  plan.sellingPlan = { id: randomUUID(), name: "Weekly", groupName: "Trials", billingInterval: "WEEK", billingIntervalCount: 1,
    deliveryInterval: "WEEK", deliveryIntervalCount: 1, trialDays: 14 };
  const lines = [plan];
  if (scenario !== "free") lines.push(item("One-time item", "2000"));
  if (coupon) {
    lines.push(item("Second item", "1000"));
    const discountCodeId = randomUUID();
    for (const [index, amountMinor] of ["125", "250", "125"].entries()) {
      lines[index].discountMinor = amountMinor;
      lines[index].allocations = [{ code: "TEST", kind: "fixed_amount", discountCodeId, percentOff: null, amountMinor }];
    }
  }
  const subtotalMinor = sumMinor(lines.map(l => BigInt(l.unitMinor)));
  return {
    kind: "created", mode: "subscription", orgId: randomUUID(), cartId: randomUUID(), checkoutId: randomUUID(), currency: "USD",
    buyerEmail: "trial-" + randomUUID() + "@example.com", subtotalMinor, discountMinor, discountCodes: coupon ? ["TEST"] : [],
    totalMinor: subtractMinor(subtotalMinor, discountMinor), shippingMinor: 0n, shipping: false, shippingPhone: "DONT_INCLUDE",
    offer: null, shipTo: [], shopCountry: "US", taxMode: "none", lines, expiresAt: new Date(Date.now() + 3_600_000),
  };
}

// Use the admin project's installed browser driver. The browser process never inherits the Stripe key.
// The synthetic success and cancel origins are intercepted locally, including the session query string.
async function confirm(session: Stripe.Checkout.Session) {
  const target = hostedUrl(session);
  const { chromium } = createRequire(new URL("../apps/admin/package.json", import.meta.url))("@playwright/test");
  stage = "launching Chromium";
  const browser = await chromium.launch({
    headless: true, chromiumSandbox: true, executablePath: process.env.CHROMIUM_PATH,
    env: { HOME: homedir(), TMPDIR: tmpdir() },
  });
  try {
    const page = await browser.newPage({ locale: "en-US", serviceWorkers: "block" });
    page.setDefaultTimeout(20_000);
    await page.route(RETURN_ORIGIN + "/**", (route: { fulfill(options: { body: string }): Promise<void> }) => route.fulfill({ body: "Done" }));
    stage = "loading Stripe Checkout";
    await page.goto(target, { waitUntil: "domcontentloaded" });
    check(new URL(page.url()).origin === "https://checkout.stripe.com", "Unexpected checkout destination.");
    stage = "selecting the test card";
    const number = page.locator("#cardNumber, input[autocomplete='cc-number']").first();
    const card = page.getByText("Card", { exact: true }).first();
    await number.or(card).first().waitFor({ state: "visible" });
    if (!await number.isVisible()) await card.click();
    stage = "entering test card details";
    await number.fill("4242".repeat(4));
    await page.locator("#cardExpiry, input[autocomplete='cc-exp']").first().fill("12/39");
    await page.locator("#cardCvc, input[autocomplete='cc-csc']").first().fill("123");
    stage = "entering test billing details";
    const name = page.locator("#billingName, input[autocomplete='cc-name']").first();
    if (await name.isVisible()) await name.fill("Test Shopper");
    const country = page.locator("#billingCountry").first();
    if (await country.isVisible()) await country.selectOption("US");
    const zip = page.locator("#billingPostalCode, input[autocomplete='postal-code']").first();
    if (await zip.isVisible()) await zip.fill("94104");
    check(new URL(page.url()).origin === "https://checkout.stripe.com", "Unexpected confirmation destination.");
    stage = "submitting Stripe Checkout";
    await page.locator("button[type='submit']:visible").last().click();
    stage = "waiting for Checkout completion";
    await page.waitForURL(RETURN_ORIGIN + "/orders/thanks**", { timeout: 45_000 });
  } finally {
    await browser.close();
  }
}

function id(value: string | { id: string } | null | undefined) {
  const result = typeof value === "string" ? value : value?.id;
  check(result, "Missing linked object.");
  return result;
}

function invoiceOf(subscription: Stripe.Subscription) {
  const invoice = subscription.latest_invoice;
  check(invoice && typeof invoice !== "string", "Expected the subscription invoice.");
  testObject(invoice);
  check(id(invoice.parent?.subscription_details?.subscription) === subscription.id && !invoice.lines.has_more, "Invoice does not match its subscription.");
  invoice.lines.data.forEach(testObject);
  return invoice;
}

async function signup(stripe: TrialTestPayments, scenario: Scenario, run: string) {
  const c = checkout(scenario);
  const metadata = { archway_validation: run };
  const operation = (action: string) => [run, scenario, action].join("-");
  const coupon = signupCouponMinor(c.lines, c.discountMinor);
  stage = "creating the test coupon";
  const discount = coupon ? testObject(await stripe.createCoupon({
    amount_off: minorAsNumber(coupon), currency: "usd", duration: "once", max_redemptions: 1, metadata,
    redeem_by: Math.floor(c.expiresAt.getTime() / 1000),
  }, operation("coupon"))) : null;
  const params = sessionParams(c, {
    checkoutOrigin: RETURN_ORIGIN, storefrontUrl: RETURN_ORIGIN, checkoutUi: "hosted",
    tag: { env: "test", host: new URL(RETURN_ORIGIN).host },
  }, discount?.id);
  params.allowed_payment_method_types = ["card"];
  params.locale = "en";
  params.metadata = { ...params.metadata, ...metadata };
  params.subscription_data = { ...params.subscription_data, metadata: { ...params.subscription_data?.metadata, ...metadata } };
  const create = async () => testObject(await stripe.createSession(params, operation("session")));
  stage = "creating Checkout";
  const opened = await create();
  check(opened.metadata?.archway_validation === run && opened.status === "open", "Expected a new test checkout.");
  console.log(scenario, "confirming hosted checkout");
  stage = "validating hosted checkout";
  await confirm(opened);
  const completed = async () => testObject(await stripe.sessionWithItems(opened.id));
  stage = "reading completed Checkout";
  const session = await completed();
  check(session.id === opened.id && session.metadata?.archway_validation === run && session.status === "complete", "Checkout did not complete.");
  stage = "reading the new subscription";
  const subscription = testObject(await stripe.subscriptionWithInvoice(id(session.subscription)));
  check(subscription.metadata.archway_validation === run && subscription.status === "trialing", "Expected a trial for this run.");
  // Do not leave this synthetic subscription renewing indefinitely in the test account.
  stage = "scheduling the trial to end";
  const ending = testObject(await stripe.endAfterTrial(subscription.id, operation("end")));
  check(ending.cancel_at_period_end, "Could not schedule the test trial to end.");
  const invoice = invoiceOf(subscription);
  const due = dueAtSignupMinor(c);
  check(due !== null && due === (scenario === "free" ? 0n : scenario === "mixed" ? 2000n : 2500n), "Unexpected signup quote.");
  check(invoice.billing_reason === "subscription_create" && invoice.status === "paid" && invoice.currency === "usd" &&
    invoice.amount_paid === minorAsNumber(due) && invoice.total === invoice.amount_paid, "Invoice differs from the signup quote.");
  check(session.currency === invoice.currency && session.amount_total === invoice.total &&
    session.payment_status === (scenario === "free" ? "no_payment_required" : "paid"), "Checkout payment differs from the first invoice.");
  if (scenario === "free") {
    check((await create()).id === session.id, "Repeating checkout creation returned another session.");
    const replay = await completed();
    const again = testObject(await stripe.subscriptionWithInvoice(id(replay.subscription)));
    check(again.id === subscription.id && invoiceOf(again).id === invoice.id, "First invoice changed on replay.");
    console.log("PASS free trial, paid zero invoice and idempotent checkout creation");
    console.log("PASS complete checkout with no_payment_required");
  } else if (scenario === "mixed") {
    console.log("PASS mixed trial, 2000 charged once");
  } else {
    check(session.total_details?.amount_discount === 500 && invoice.total_discount_amounts?.length === 1 &&
      invoice.total_discount_amounts[0].amount === 500, "Coupon total differs between Checkout and invoice.");
    check(session.line_items && !session.line_items.has_more && session.line_items.data.length === c.lines.length, "Receipt is incomplete.");
    const receipt = new Map<string, bigint>();
    for (const row of session.line_items.data) {
      const key = row.metadata?.cart_line_id;
      check(key && row.price && testObject(row.price), "Missing cart line metadata or price.");
      receipt.set(key, BigInt(row.amount_discount));
    }
    const signup = trialSignup(c.lines, 0n, false, { lines: receipt, shipping: 0n });
    check(signup && receipt.size === c.lines.length && receipt.get(c.lines[0].lineId) === 0n, "Coupon reached the trial line or a line is missing.");
    const paid = signup.lines.slice(1);
    const amounts = paid.map(line => BigInt(line.discountMinor));
    check(sumMinor(amounts) === coupon && paid.every((line, i) => receipt.get(line.lineId) === amounts[i] &&
      invoice.lines.data.some(l => l.amount === minorAsNumber(line.unitMinor) && l.discount_amounts?.[0]?.amount === minorAsNumber(amounts[i]))),
      "Order discounts differ from the receipt or the first invoice.");
    console.log("PASS coupon, 2500 charged once, item discounts", amounts.join(", "));
  }
}

async function renewal(stripe: TrialTestPayments, run: string) {
  const operation = (action: string) => [run, "renewal", action].join("-");
  const metadata = { archway_validation: run };
  stage = "creating the test clock";
  const clock = testObject(await stripe.createClock(run, Math.floor(Date.now() / 1000), operation("clock")));
  stage = "creating the clock customer";
  const customer = testObject(await stripe.createClockCustomer(clock.id, run, operation("customer")));
  stage = "attaching the test card";
  const card = testObject(await stripe.attachTestCard(customer.id, operation("card")));
  const lines = ["Weekly item", "Weekly item (extra)"].map(productTitle => ({ productTitle, quantity: 1, unitMinor: "1000" }));
  const items = [];
  for (const [index, line] of lines.entries()) {
    stage = "creating the renewal products";
    const product = testObject(await stripe.createProduct(line.productTitle, run, operation("product" + index)));
    items.push({ quantity: 1, price_data: { currency: "usd", product: product.id, unit_amount: 1000, recurring: { interval: "week" as const } } });
  }
  stage = "creating the renewal trial";
  const sub = testObject(await stripe.createSubscription({
    customer: customer.id, default_payment_method: card.id, trial_period_days: 3, metadata, items,
  }, operation("subscription")));
  check(sub.status === "trialing" && sub.trial_end && id(sub.test_clock) === clock.id, "Expected a trial on the test clock.");
  const target = sub.trial_end + 2 * 3600;
  console.log("advancing isolated test clock");
  stage = "advancing the test clock";
  let state = testObject(await stripe.advanceClock(clock.id, target, operation("advance")));
  const until = Date.now() + 120_000;
  while (state.status === "advancing" && Date.now() < until) {
    await delay(2000);
    state = testObject(await stripe.readClock(clock.id));
  }
  check(state.status === "ready" && state.frozen_time === target, "Test clock did not reach the renewal.");
  stage = "reading the renewal invoice";
  const renewed = testObject(await stripe.subscriptionWithInvoice(sub.id));
  const invoice = invoiceOf(renewed);
  check(invoice.billing_reason === "subscription_cycle" && invoice.total === 2000 && invoice.lines.data.length === 2, "Expected the first cycle invoice.");
  // Both lines cost the same. Test in both orders so an amount-only match cannot pass.
  const expected = lines.map(line => invoice.lines.data.find(l => l.description?.startsWith("1 × " + line.productTitle + " (at "))?.id);
  check(expected.every(Boolean), "Unexpected renewal description format.");
  for (const data of [invoice.lines.data, invoice.lines.data.toReversed()]) {
    const taxes = renewalLineTaxes(lines, 0n, { total: invoice.total, total_taxes: invoice.total_taxes, lines: { data } });
    check(taxes.every((tax, i) => tax?.reference === expected[i]), "Renewal tax matcher assigned a different line.");
  }
  console.log("PASS renewal description and tax matching in both line orders");
}

export function verificationMode(args: string[]) {
  if (!args.length) return "all";
  if (args.length === 1 && args[0] === "--renewal-only") return "renewal";
  throw new VerificationFailure("Usage: node scripts/verify-stripe-sub-testmode.ts [--renewal-only]");
}

async function main() {
  const mode = verificationMode(process.argv.slice(2));
  const stripe = validateEnvironment(process.env);
  const run = "trial-" + randomUUID();
  if (mode === "all") {
    for (const scenario of ["free", "mixed", "coupon"] as const) await signup(stripe, scenario, run);
  } else {
    console.log("Renewal only. No hosted checkout checks requested.");
  }
  await renewal(stripe, run);
}

if (import.meta.main) main().catch(error => {
  // SDK and browser errors can contain URLs, IDs and payment data. Emit only our own fixed diagnostics.
  const reason = error instanceof VerificationFailure ? error.message :
    Number.isInteger(error?.statusCode) ? "Stripe API request failed (HTTP " + error.statusCode + ")." :
      "Browser or runtime failure.";
  console.error("FAIL", stage, reason);
  process.exitCode = 1;
});
