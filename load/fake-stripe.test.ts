// Explicit local suite. Build tools/fake-stripe first. Uses a throwaway database
// and the workspace's Admin Playwright installation, with no external requests.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { serve } from "@hono/node-server";
import { createShopApp } from "../src/server.ts";
import { paymentsFromSettings } from "../src/shop/payments.ts";
import { settingsFromEnv } from "../src/shop/settings.ts";
import { eq } from "drizzle-orm";
import { GROUP_BODY, planCart, world } from "../src/subscriptions/test-support.ts";
import { newCart, WEBHOOK_SECRET } from "../src/checkout/test-support.ts";
import { STRIPE_CLIENT_CALL as call, verifyEvent, type StripeEvent } from "../src/checkout/stripe.ts";
import { checkouts, customerPaymentMethods, orders, sellingPlans, subscriptionContracts } from "../src/db/schema.ts";

test("Commerce with the Rust simulator", { timeout: 60_000 }, async (t) => {
  const database = new URL(process.env.DATABASE_URL ?? "about:blank");
  assert.ok(["127.0.0.1", "[::1]", "localhost"].includes(database.hostname), "Use a local test database");
  const { t: db, shop, admin, product } = await world("simulator", { flatShippingMinor: 0n });
  t.after(() => db.drop());
  const deliveries: { event: StripeEvent; status: number }[] = [];
  let app: Awaited<ReturnType<typeof createShopApp>>;
  let forward = false;
  const server = serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (new URL(req.url).pathname.startsWith("/webhooks/stripe/")) {
      const raw = await req.clone().text();
      const event = verifyEvent(raw, req.headers.get("stripe-signature")!, WEBHOOK_SECRET);
      const response = forward ? await app.fetch(req) : new Response("ok");
      deliveries.push({ event, status: response.status });
      return response;
    }
    return app.fetch(req);
  } });
  t.after(() => { server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const child = spawn("tools/fake-stripe/target/debug/fake-stripe", [], {
    env: {
      FAKE_STRIPE_ADDR: "127.0.0.1:0", FAKE_STRIPE_LATENCY_P50_MS: "0", FAKE_STRIPE_LATENCY_P95_MS: "0",
      FAKE_STRIPE_WEBHOOK_URL: `${origin}/webhooks/stripe/${shop.orgId}`, FAKE_STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    }, stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => { child.kill(); });
  const [url] = await Promise.race([once(createInterface({ input: child.stdout }), "line"), once(child, "exit")]);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const env = {
    ARCHWAY_ENV: "loadtest", ARCHWAY_LOADTEST_FAKE_STRIPE: "1", ARCHWAY_FAKE_STRIPE_URL: url,
    STRIPE_SECRET_KEY: "sk_fakestripe_0123456789abcdef", STRIPE_PUBLISHABLE_KEY: "pk_fakestripe_0123456789abcdef",
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  };
  app = await createShopApp(db.db, { env });
  await t.test("shopless dispatch exposes no simulator routes when disabled", async () => {
    const off = await createShopApp(db.db, { env: {} });
    for (const suffix of [".js", "-update", "-confirm"]) {
      const response = await off.request("/checkout-assets/fake-stripe" + suffix, { method: suffix === ".js" ? "GET" : "POST" });
      assert.equal(response.status, 404);
    }
  });
  const stripe = paymentsFromSettings(settingsFromEnv({}), env).stripe!;
  async function delivered(...types: string[]) {
    for (let i = 0; i < 200 && deliveries.length < types.length; i++) await sleep(25);
    const batch = deliveries.splice(0).map(({ event, status }) => {
      assert.equal(status, 200, event.type);
      return event;
    });
    assert.deepEqual(batch.map(e => e.type), types);
    for (const e of batch) assert.match(e.id, /^evt_fakestripe_/);
    return batch;
  }

  // These isolated SDK sessions have no Commerce checkout. Forward real carts below.
  for (const mode of ["payment", "subscription"] as const) {
    await t.test(`${mode} through stripe-node and signed webhooks`, async () => {
      const create = () => stripe.createSession({
        mode, metadata: { request_id: mode }, line_items: [{ quantity: 2, price_data: {
          currency: "usd", unit_amount: 1000, product_data: { name: "Sample" },
          ...(mode === "subscription" && { recurring: { interval: "month" as const } }),
        } }],
      }, mode, call);
      const sessions = await Promise.all(Array.from({ length: 8 }, create));
      const { id, client_secret } = sessions[0];
      assert.ok(sessions.every(s => s.id === id));
      assert.equal(client_secret, id + "_secret_fakestripe");
      const response = await fetch(`${url}/v1/fakestripe/sessions/${id}/confirm`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cardNumber: "4242424242424242", email: "buyer@example.test" }),
      });
      assert.equal(response.status, 200);
      const paid = await stripe.retrieveSession(id, call, { expand: ["line_items"] });
      assert.equal(paid.amount_total, 2000);
      assert.equal(paid.line_items?.data[0].quantity, 2);
      assert.equal(paid.metadata?.request_id, mode);
      assert.equal(paid.payment_status, "paid");
      if (mode === "payment") {
        await delivered("payment_intent.succeeded", "checkout.session.completed");
        assert.ok(typeof paid.payment_intent === "string");
        const refund = await stripe.createRefund({ payment_intent: paid.payment_intent, amount: 500 }, "refund", call);
        assert.match(refund.id, /^re_fakestripe_/);
        const [event] = await delivered("charge.refunded");
        assert.equal(event.data.object.object, "charge");
      } else {
        await delivered("checkout.session.completed", "payment_method.attached", "customer.subscription.created", "invoice.paid");
        assert.ok(typeof paid.subscription === "string");
        const sub = await stripe.retrieveSubscription(paid.subscription, call);
        assert.ok(typeof sub.latest_invoice === "string");
        assert.equal((await stripe.retrieveInvoice(sub.latest_invoice, call)).amount_paid, 2000);
        const payments = await Array.fromAsync(stripe.listInvoicePayments({ invoice: sub.latest_invoice }, call));
        assert.equal(payments[0].payment.type, "payment_intent");
        const items = await Array.fromAsync(stripe.listSubscriptionItems(sub.id, call));
        assert.match(items[0].id, /^si_fakestripe_/);
        await stripe.updateSubscription(sub.id, { items: [{ id: items[0].id, quantity: 3 }] }, "change", call);
        await delivered("customer.subscription.updated");
        assert.equal((await stripe.retrieveSubscription(sub.id, call)).items.data[0].quantity, 3);
        assert.equal((await stripe.cancelSubscription(sub.id, "cancel", call)).status, "canceled");
        await delivered("customer.subscription.deleted");
      }
    });
  }

  await t.test("payment intent search, retrieval and cancellation", async () => {
    const pi = await stripe.createPaymentIntent({ currency: "usd", amount: 1500, metadata: { attempt_id: "aa-bb" } }, "intent", call);
    assert.match(pi.id, /^pi_fakestripe_/);
    assert.equal((await stripe.findPaymentIntent("aa-bb", call))?.id, pi.id);
    assert.equal((await stripe.cancelPaymentIntent(pi.id, "cancel", call)).status, "canceled");
    assert.equal((await stripe.retrievePaymentIntent(pi.id, call)).status, "canceled");
  });

  await t.test("tax sale, reversal and restoration", async () => {
    const quote = await stripe.calculateTax({
      currency: "usd", customer_details: { address_source: "shipping", address: { country: "US", state: "TX" } },
      line_items: [{ reference: "line", amount: 10000, tax_behavior: "exclusive" }], expand: ["line_items"],
    }, "quote", call);
    assert.equal(quote.lineTaxes?.line, 825);
    const sale = await stripe.recordTax(quote.id!, "sale", call);
    const reversal = await stripe.reverseTax(sale.id, 10825, "return", "reverse", call,
      [{ reference: "line", amountMinor: 10000, taxMinor: 825 }]);
    assert.equal((await stripe.retrieveTaxTransactionLines(reversal.id, call)).lineItems[0].amountTax, -825);
    const restored = await stripe.restoreTax(sale.id, 10825, "restore", "correct", call, reversal.id);
    assert.equal((await stripe.retrieveTaxTransaction(restored.id, call))?.grossMinor, 10825n);
  });

  await t.test("subscription checkout saves the card and only an active due cycle renews", async () => {
    forward = true;
    assert.equal((await admin("/selling-plan-groups", GROUP_BODY(product.id))).status, 201);
    const [weekly] = await db.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const email = "weekly@example.test";
    const cart = await planCart(shop, [{ variant: shop.B, quantity: 1, plan: `gid://shopify/SellingPlan/${weekly.legacyId}` }], email);
    const page = await fetch(`${origin}/checkout/${cart.token}?key=${cart.key}`);
    assert.equal(page.status, 200);
    const [checkout] = await db.db.select().from(checkouts).where(eq(checkouts.cartId, cart.id));
    assert.equal(checkout.mode, "subscription");
    const confirm = await fetch(`${url}/v1/fakestripe/sessions/${checkout.stripeSessionId}/confirm`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cardNumber: "4242424242424242", email,
        shipping: { name: "Test Buyer", address: { line1: "1 Main St", city: "Toronto", state: "ON", postal_code: "M5V 2T6", country: "CA" } },
      }),
    });
    assert.equal(confirm.status, 200);
    const [, attached, created] = await delivered("checkout.session.completed", "payment_method.attached", "customer.subscription.created", "invoice.paid");
    assert.equal(attached.type, "payment_method.attached");
    assert.equal(created.type, "customer.subscription.created");
    const sub = created.data.object;
    const initial = await db.db.select().from(orders);
    assert.equal(initial.length, 1);
    assert.equal(initial[0].stripeCheckoutSessionId, checkout.stripeSessionId);
    assert.equal(initial[0].financialStatus, "paid");
    assert.match(initial[0].stripePaymentIntentId ?? "", /^pi_fakestripe_/);
    const contracts = await db.db.select().from(subscriptionContracts);
    assert.equal(contracts.length, 1);
    assert.equal(contracts[0].originOrderId, initial[0].id);
    assert.equal(initial[0].subscriptionContractId, contracts[0].id);
    assert.equal(contracts[0].stripeSubscriptionId, sub.id);
    const cards = await db.db.select().from(customerPaymentMethods);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].stripePaymentMethodId, attached.data.object.id);
    assert.equal(cards[0].stripeCustomerId, sub.customer);

    const billDue = (now: number, key?: string) => fetch(`${url}/v1/fakestripe/subscriptions/${sub.id}/bill-due`, {
      method: "POST", headers: { "Content-Type": "application/json", ...(key && { "Idempotency-Key": key }) },
      body: JSON.stringify({ now }),
    });
    const due = sub.items.data[0].current_period_end;
    const cycle = await billDue(due, "weekly-renewal");
    assert.equal(cycle.status, 200);
    const replay = await billDue(due, "weekly-renewal");
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), await cycle.json());
    const [paid, updated] = await delivered("invoice.paid", "customer.subscription.updated");
    assert.equal(paid.type, "invoice.paid");
    assert.equal(paid.data.object.billing_reason, "subscription_cycle");
    assert.equal(updated.type, "customer.subscription.updated");
    const next = updated.data.object.items.data[0].current_period_end;
    assert.ok(next > due);
    const all = await db.db.select().from(orders);
    assert.equal(all.length, 2);
    const renewal = all.find(row => row.stripeInvoiceId === paid.data.object.id);
    assert.equal(renewal?.subscriptionContractId, contracts[0].id);
    assert.equal(renewal?.financialStatus, "paid");
    assert.match(renewal?.stripePaymentIntentId ?? "", /^pi_fakestripe_/);
    assert.notEqual(renewal?.stripePaymentIntentId, initial[0].stripePaymentIntentId);
    assert.ok(typeof sub.customer === "string");
    const customer = sub.customer;
    const charges = () => Array.fromAsync(stripe.listCharges({ customer }, call));
    assert.equal((await charges()).length, 2);

    await stripe.updateSubscription(sub.id, { pause_collection: { behavior: "void" } }, "pause", call);
    await delivered("customer.subscription.updated");
    const paused = await billDue(next);
    assert.equal(paused.status, 200);
    const invoice = await paused.json();
    assert.equal(invoice.status, "void");
    assert.equal(invoice.amount_paid, 0);
    const [rolled] = await delivered("customer.subscription.updated");
    assert.equal(rolled.type, "customer.subscription.updated");
    const canceledDue = rolled.data.object.items.data[0].current_period_end;
    assert.ok(canceledDue > next);
    assert.equal((await db.db.select().from(orders)).length, 2);
    assert.equal((await charges()).length, 2);

    await stripe.updateSubscription(sub.id, { pause_collection: "" }, "resume", call);
    await delivered("customer.subscription.updated");
    await stripe.cancelSubscription(sub.id, "cancel-weekly", call);
    await delivered("customer.subscription.deleted");
    assert.ok([400, 409].includes((await billDue(canceledDue)).status));
    assert.equal((await db.db.select().from(orders)).length, 2);
    assert.equal((await charges()).length, 2);
    assert.deepEqual(deliveries, []);
  });

  await t.test("Chromium declines, retries, reaches thanks and records one order for duplicate deliveries", async () => {
    forward = true;
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
    const { chromium } = createRequire(new URL("../apps/admin/package.json", import.meta.url))("@playwright/test");
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(8000);
      await page.route("**/*", (route: { request(): { url(): string }; continue(): Promise<void>; abort(): Promise<void> }) =>
        route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
      await page.goto(`${origin}/checkout/${cart.token}?key=${cart.key}`);
      await page.getByLabel("Card number").waitFor();
      for (const [key, value] of Object.entries({
        email: "fakestripe-dup-webhook@example.test", firstName: "Test", lastName: "Buyer",
        address1: "1 Main St", city: "Toronto", postalCode: "M5V 2T6",
      })) await page.fill(`#f-${key}`, value);
      await page.selectOption("#f-province", "ON");
      await page.getByLabel("Card number").fill("4000000000000002");
      await page.getByLabel("Expiration").fill("12/40");
      await page.getByLabel("CVC").fill("123");
      await page.click("#pay");
      await page.getByText("Your card was declined.").waitFor();
      await page.getByLabel("Card number").fill("4242424242424242");
      await page.click("#pay");
      const [, first, second] = await delivered("payment_intent.succeeded", "checkout.session.completed", "checkout.session.completed");
      assert.equal(first.id, second.id);
      await page.waitForURL("**/orders/thanks?session_id=cs_fakestripe_*");
      assert.equal(first.type, "checkout.session.completed");
      const rows = await db.db.select().from(orders).where(eq(orders.stripeCheckoutSessionId, first.data.object.id));
      assert.equal(rows.length, 1);
      assert.equal(first.data.object.id, new URL(page.url()).searchParams.get("session_id"));
    } finally {
      await browser.close();
    }
  });
});
