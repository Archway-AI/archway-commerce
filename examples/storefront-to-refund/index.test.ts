import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import test from "node:test";
import { parseMinor, run } from "./index.ts";

const giftSteps = ["Catalog", "Create", "Review", "Confirm", "Thanks", "PaidOrder", "PartialShip", "AfterPartialFulfillment", "PartialRefund", "Verify"];
const stripeSteps = ["Catalog", "Create", "StripeCheckout", "StripeWebhook", "PaidOrder", "PartialShip", "AfterPartialFulfillment", "PartialRefund", "Verify"];
const orgId = "00000000-0000-4000-8000-000000000001";
const orderId = "gid://shopify/Order/101";
const lineId = "gid://shopify/LineItem/9";
const fulfillmentOrderId = "gid://shopify/FulfillmentOrder/1";
const fulfillmentOrderLineId = "gid://shopify/FulfillmentOrderLineItem/9";
const variantId = "gid://shopify/ProductVariant/12";
const money = (amount: string) => ({ amount, currencyCode: "CAD" });

type Fault =
  | "auto"
  | "wrong"
  | "unpaid"
  | "not-partial-fulfill"
  | "wrong-remaining"
  | "refused"
  | "pending"
  | "conservation"
  | "foreign";

async function exerciseGiftCard(fault?: Fault) {
  let email = "";
  let api = "";
  const seen: string[] = [];
  let failure: unknown;
  const server = createServer(async (req, res) => {
    try {
      const path = req.url;
      const raw = await text(req);
      const gql = path?.endsWith("graphql.json");
      const { query, variables } = gql ? JSON.parse(raw) : {};
      const step = gql ? /(?:mutation|query) (\w+)/.exec(query)?.[1]
        : path === "/checkouts/cn/demo?key=test" ? "Review"
        : path === "/checkouts/cn/demo/place?a=1&b=2" ? "Confirm"
        : path === "/orders/thanks?session_id=free_demo" ? "Thanks" : undefined;
      assert.equal(step, giftSteps[seen.length]);
      assert(step);
      seen.push(step);
      assert.equal(req.method, gql || step === "Confirm" ? "POST" : "GET");
      if (gql) {
        const admin = step !== "Catalog" && step !== "Create";
        assert.equal(path, `${admin ? "/admin" : ""}/api/2026-10/graphql.json`);
        assert.equal(req.headers["x-shopify-access-token"], admin ? "cmk_demo" : undefined);
        assert.equal(req.headers["x-shopify-storefront-access-token"], admin ? undefined : "prototype-not-a-secret");
        assert.equal(req.headers["content-type"], "application/json");
      } else {
        assert.equal(req.headers["x-shopify-access-token"], undefined);
      }
      const send = (data: unknown) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data }));
      const redirect = () => res.writeHead(303, { location: "/orders/thanks?session_id=free_demo" }).end();
      switch (step) {
        case "Catalog":
          assert.deepEqual(variables, {});
          return send({ products: { nodes: [{ variants: { nodes: [
            { id: "out", availableForSale: false, requiresShipping: true, price: money("1.00") },
            { id: variantId, availableForSale: true, requiresShipping: true, price: money("25.00") },
          ] } }] } });
        case "Create":
          email = variables.input.buyerIdentity.email;
          assert.match(email, /^demo\+[a-f0-9-]+@example\.com$/);
          assert.deepEqual(variables.input, {
            lines: [{ merchandiseId: variantId, quantity: 2 }],
            buyerIdentity: { email, countryCode: "CA", deliveryAddressPreferences: [{ deliveryAddress: {
              firstName: "Demo", lastName: "Buyer", address1: "150 Elgin St", city: "Ottawa",
              country: "CA", province: "ON", zip: "K2P 1L4",
            } }] },
            discountCodes: ["WELCOME10"],
            giftCardCodes: ["DEMO-GIFT-CARD-2026"],
          });
          return send({ cartCreate: { userErrors: [], cart: {
            checkoutUrl: api + "/checkouts/cn/demo?key=test",
            cost: { totalAmount: money("0.00") },
            discountCodes: [{ code: "WELCOME10", applicable: true }],
            appliedGiftCards: [{ lastCharacters: "2026", amountUsed: money("50.00") }],
          } } });
        case "Review":
          if (fault === "auto") return redirect();
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          if (fault === "foreign") return res.end('<form method="post" action="https://example.invalid/place"></form>');
          res.setHeader("Set-Cookie", "session=demo; HttpOnly");
          return res.end(`<form method="post" action="/checkouts/cn/demo/place?a=1&amp;b=2">
            <input type="hidden" name="key" value="a&amp;b">
            <input name="version" value="3" type="hidden">
            <button>Confirm</button></form>`);
        case "Confirm":
          assert.match(req.headers["content-type"]!, /^application\/x-www-form-urlencoded/);
          assert.equal(req.headers.origin, api);
          assert.equal(req.headers.cookie, "session=demo");
          assert.equal(raw, "key=a%26b&version=3");
          res.setHeader("Set-Cookie", "session=confirmed; HttpOnly");
          return redirect();
        case "Thanks":
          assert.equal(req.headers.cookie, "session=confirmed");
          return res.end('<strong id="order-number">#101</strong>');
        case "PaidOrder":
          assert.deepEqual(variables, { query: `name:"#101" email:"${email}"` });
          return send({ orders: { nodes: [{
            name: fault === "wrong" ? "#1011" : "#101",
            email,
            id: orderId,
            displayFinancialStatus: fault === "unpaid" ? null : "PAID",
            displayFulfillmentStatus: "UNFULFILLED",
            totalPriceSet: { shopMoney: money("50.00") },
            currentTotalPriceSet: { shopMoney: money("50.00") },
            totalRefundedSet: { shopMoney: money("0.00") },
            lineItems: { nodes: [{ id: lineId, quantity: 2 }] },
            fulfillmentOrders: { nodes: [{
              id: fulfillmentOrderId,
              status: "OPEN",
              lineItems: { nodes: [{ id: fulfillmentOrderLineId, remainingQuantity: 2, totalQuantity: 2 }] },
            }] },
          }] } });
        case "PartialShip":
          assert.equal(req.headers["idempotency-key"], "ship-partial-" + orderId);
          assert.deepEqual(variables, {
            fulfillment: {
              notifyCustomer: false,
              lineItemsByFulfillmentOrder: [{
                fulfillmentOrderId,
                fulfillmentOrderLineItems: [{ id: fulfillmentOrderLineId, quantity: 1 }],
              }],
            },
          });
          return send({ fulfillmentCreate: { fulfillment: { status: "SUCCESS", totalQuantity: 1 }, userErrors: [] } });
        case "AfterPartialFulfillment":
          assert.deepEqual(variables, { id: orderId });
          return send({ order: {
            id: orderId,
            displayFinancialStatus: "PAID",
            displayFulfillmentStatus: fault === "not-partial-fulfill" ? "FULFILLED" : "PARTIALLY_FULFILLED",
            fulfillments: [{ status: "SUCCESS", totalQuantity: 1 }],
            fulfillmentOrders: { nodes: [{
              id: fulfillmentOrderId,
              status: "IN_PROGRESS",
              lineItems: { nodes: [{ id: fulfillmentOrderLineId, remainingQuantity: fault === "wrong-remaining" ? 2 : 1, totalQuantity: 2 }] },
            }] },
          } });
        case "PartialRefund":
          assert.match(query, /refundCreate\s*\(\s*input:\s*\$input\s*\)\s*@idempotent\s*\(\s*key:\s*\$key\s*\)/);
          assert.equal(req.headers["idempotency-key"], "refund-partial-" + orderId);
          assert.deepEqual(variables, {
            input: {
              orderId,
              notify: false,
              refundLineItems: [{ lineItemId: lineId, quantity: 1, restockType: "CANCEL" }],
            },
            key: "refund-partial-" + orderId,
          });
          if (fault === "refused") return send({ refundCreate: { refund: null, userErrors: [{ message: "Approval required" }] } });
          return send({ refundCreate: { refund: { id: "gid://shopify/Refund/1", totalRefundedSet: { shopMoney: money("22.50") } }, userErrors: [] } });
        case "Verify":
          assert.deepEqual(variables, { id: orderId });
          return send({ order: {
            id: orderId,
            name: "#101",
            displayFinancialStatus: fault === "pending" ? "PAID" : "PARTIALLY_REFUNDED",
            displayFulfillmentStatus: "FULFILLED",
            totalPriceSet: { shopMoney: money("50.00") },
            currentTotalPriceSet: { shopMoney: money(fault === "conservation" ? "27.49" : "27.50") },
            totalRefundedSet: { shopMoney: money("22.50") },
            fulfillments: [{ status: "SUCCESS", totalQuantity: 1 }],
            fulfillmentOrders: { nodes: [{
              id: fulfillmentOrderId,
              status: "CLOSED",
              lineItems: { nodes: [{ id: fulfillmentOrderLineId, remainingQuantity: 0, totalQuantity: 2 }] },
            }] },
          } });
      }
    } catch (error) {
      failure = error;
      res.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert(address && typeof address !== "string");
    api = `http://127.0.0.1:${address.port}`;
    const summary = await run(api, "cmk_demo");
    assert.deepEqual(seen, giftSteps);
    assert.equal(summary.displayFinancialStatus, "PARTIALLY_REFUNDED");
    assert.equal(summary.displayFulfillmentStatus, "FULFILLED");
    assert.equal(summary.fulfilledQuantity, 1);
    assert.equal(summary.refundedQuantity, 1);
    assert.deepEqual(summary.currentTotal, money("27.50"));
    assert.deepEqual(summary.refundedTotal, money("22.50"));
  } finally {
    await server[Symbol.asyncDispose]();
    if (failure) throw failure;
  }
}

test("gift-card mode: 2-unit cart -> 1-unit partial fulfillment -> 1-unit partial CANCEL refund with money conservation", () => exerciseGiftCard());
test("rejects a checkout that completes on GET", () => assert.rejects(exerciseGiftCard("auto"), /checkout review/));
test("rejects a foreign confirmation action", () => assert.rejects(exerciseGiftCard("foreign"), /confirmation origin/));
test("refuses a similar order name", () => assert.rejects(exerciseGiftCard("wrong"), /No matching order/));
test("requires explicit PAID", () => assert.rejects(exerciseGiftCard("unpaid"), /PAID/));
test("requires PARTIALLY_FULFILLED after 1-of-2 shipment", () => assert.rejects(exerciseGiftCard("not-partial-fulfill"), /PARTIALLY_FULFILLED/));
test("requires remainingQuantity=1 after 1-of-2 shipment", () => assert.rejects(exerciseGiftCard("wrong-remaining"), /1 unshipped unit remaining/));
test("reports refund user errors", () => assert.rejects(exerciseGiftCard("refused"), /Approval required/));
test("requires PARTIALLY_REFUNDED after refundCreate", () => assert.rejects(exerciseGiftCard("pending"), /PARTIALLY_REFUNDED/));
test("detects 1-cent money conservation drift", () => assert.rejects(exerciseGiftCard("conservation"), /Money conservation failed/));

test("--stripe-test mode refuses live keys before making any request", async () => {
  await assert.rejects(
    run("http://127.0.0.1:1", "cmk_demo", { paymentMode: "stripe-test", stripeSecretKey: "sk_live_not_allowed" }),
    /live Stripe key/,
  );
  await assert.rejects(
    run("http://127.0.0.1:1", "cmk_demo", { paymentMode: "stripe-test", stripeSecretKey: "" }),
    /STRIPE_SECRET_KEY=sk_test_/,
  );
});

test("--stripe-test mode drives Stripe test session, PaymentIntent, webhook settlement, partial fulfillment, and partial refund", async () => {
  const stripeKey = "sk_test_example_not_real";
  const webhookSecret = "whsec_stripe_example_test";
  const sessionId = "cs_test_example_2unit_001";
  const paymentIntentId = "pi_test_example_2unit_001";
  let email = "";
  let engineApi = "";
  const seen: string[] = [];
  const stripeCalls: string[] = [];
  let failure: unknown;

  const stripeServer = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, `Bearer ${stripeKey}`);
      const raw = await text(req);
      if (req.method === "GET" && req.url === `/v1/checkout/sessions/${sessionId}`) {
        stripeCalls.push("session:get");
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          id: sessionId,
          livemode: false,
          mode: "payment",
          status: "open",
          amount_total: 5000,
          currency: "cad",
          metadata: { org_id: orgId, checkout_id: "chk_demo_2unit" },
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/payment_intents") {
        stripeCalls.push("pi:create");
        assert.equal(req.headers["idempotency-key"], `example-pi-${sessionId}`);
        const form = new URLSearchParams(raw);
        assert.equal(form.get("amount"), "5000");
        assert.equal(form.get("currency"), "cad");
        assert.equal(form.get("payment_method"), "pm_card_visa");
        assert.equal(form.get("confirm"), "true");
        assert.equal(form.get("metadata[org_id]"), orgId);
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          id: paymentIntentId,
          livemode: false,
          status: "succeeded",
        }));
        return;
      }
      res.writeHead(404).end("{}");
    } catch (error) {
      failure = error;
      res.writeHead(500).end("{}");
    }
  });

  const engineServer = createServer(async (req, res) => {
    try {
      const path = req.url;
      const raw = await text(req);
      if (req.method === "GET" && path === "/checkouts/cn/stripe-demo?key=test") {
        seen.push("StripeCheckout");
        res.writeHead(200, { "Content-Type": "text/html" }).end(`<script>const secret="${sessionId}_secret_abc123";</script>`);
        return;
      }
      if (req.method === "POST" && path === `/webhooks/stripe/${orgId}`) {
        seen.push("StripeWebhook");
        const sigHeader = req.headers["stripe-signature"];
        assert.equal(typeof sigHeader, "string");
        const match = /^t=(\d+),v1=([0-9a-f]+)$/.exec(sigHeader as string);
        assert(match, "Expected Stripe-Signature header");
        const expected = createHmac("sha256", webhookSecret).update(`${match[1]}.${raw}`, "utf8").digest("hex");
        assert.equal(match[2], expected, "Stripe webhook signature mismatch");
        const event = JSON.parse(raw) as { type: string; data: { object: { id: string; payment_intent: string; payment_status: string } } };
        assert.equal(event.type, "checkout.session.completed");
        assert.equal(event.data.object.id, sessionId);
        assert.equal(event.data.object.payment_intent, paymentIntentId);
        assert.equal(event.data.object.payment_status, "paid");
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ received: true, receipt: "applied" }));
        return;
      }

      const { query, variables } = JSON.parse(raw);
      const step = /(?:mutation|query) (\w+)/.exec(query)?.[1];
      assert(step);
      seen.push(step);
      const send = (data: unknown) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data }));

      switch (step) {
        case "Catalog":
          return send({ products: { nodes: [{ variants: { nodes: [
            { id: variantId, availableForSale: true, requiresShipping: true, price: money("25.00") },
          ] } }] } });
        case "Create":
          email = variables.input.buyerIdentity.email;
          assert.equal(variables.input.giftCardCodes, undefined);
          assert.deepEqual(variables.input.lines, [{ merchandiseId: variantId, quantity: 2 }]);
          return send({ cartCreate: { userErrors: [], cart: {
            checkoutUrl: engineApi + "/checkouts/cn/stripe-demo?key=test",
            cost: { totalAmount: money("50.00") },
            discountCodes: [{ code: "WELCOME10", applicable: true }],
            appliedGiftCards: [],
          } } });
        case "PaidOrder":
          return send({ orders: { nodes: [{
            id: orderId,
            name: "#102",
            email,
            displayFinancialStatus: "PAID",
            displayFulfillmentStatus: "UNFULFILLED",
            totalPriceSet: { shopMoney: money("50.00") },
            currentTotalPriceSet: { shopMoney: money("50.00") },
            totalRefundedSet: { shopMoney: money("0.00") },
            lineItems: { nodes: [{ id: lineId, quantity: 2 }] },
            fulfillmentOrders: { nodes: [{
              id: fulfillmentOrderId,
              status: "OPEN",
              lineItems: { nodes: [{ id: fulfillmentOrderLineId, remainingQuantity: 2, totalQuantity: 2 }] },
            }] },
          }] } });
        case "PartialShip":
          return send({ fulfillmentCreate: { fulfillment: { status: "SUCCESS", totalQuantity: 1 }, userErrors: [] } });
        case "AfterPartialFulfillment":
          return send({ order: {
            id: orderId,
            displayFinancialStatus: "PAID",
            displayFulfillmentStatus: "PARTIALLY_FULFILLED",
            fulfillments: [{ status: "SUCCESS", totalQuantity: 1 }],
            fulfillmentOrders: { nodes: [{
              id: fulfillmentOrderId,
              status: "IN_PROGRESS",
              lineItems: { nodes: [{ id: fulfillmentOrderLineId, remainingQuantity: 1, totalQuantity: 2 }] },
            }] },
          } });
        case "PartialRefund":
          return send({ refundCreate: { refund: { id: "gid://shopify/Refund/2", totalRefundedSet: { shopMoney: money("22.50") } }, userErrors: [] } });
        case "Verify":
          return send({ order: {
            id: orderId,
            name: "#102",
            displayFinancialStatus: "PARTIALLY_REFUNDED",
            displayFulfillmentStatus: "FULFILLED",
            totalPriceSet: { shopMoney: money("50.00") },
            currentTotalPriceSet: { shopMoney: money("27.50") },
            totalRefundedSet: { shopMoney: money("22.50") },
            fulfillments: [{ status: "SUCCESS", totalQuantity: 1 }],
            fulfillmentOrders: { nodes: [{
              id: fulfillmentOrderId,
              status: "CLOSED",
              lineItems: { nodes: [{ id: fulfillmentOrderLineId, remainingQuantity: 0, totalQuantity: 2 }] },
            }] },
          } });
      }
    } catch (error) {
      failure = error;
      res.writeHead(500).end();
    }
  });

  stripeServer.listen(0, "127.0.0.1");
  engineServer.listen(0, "127.0.0.1");
  await Promise.all([once(stripeServer, "listening"), once(engineServer, "listening")]);

  try {
    const stripeAddr = stripeServer.address();
    const engineAddr = engineServer.address();
    assert(stripeAddr && typeof stripeAddr !== "string");
    assert(engineAddr && typeof engineAddr !== "string");
    engineApi = `http://127.0.0.1:${engineAddr.port}`;
    const stripeApiBase = `http://127.0.0.1:${stripeAddr.port}`;

    const summary = await run(engineApi, "cmk_demo", {
      paymentMode: "stripe-test",
      stripeSecretKey: stripeKey,
      stripeWebhookSecret: webhookSecret,
      stripeApiBase,
    });
    assert.deepEqual(seen, stripeSteps);
    assert.deepEqual(stripeCalls, ["session:get", "pi:create"]);
    assert.equal(summary.paymentMode, "stripe-test");
    assert.equal(summary.orderName, "#102");
    assert.equal(summary.displayFinancialStatus, "PARTIALLY_REFUNDED");
    assert.equal(summary.displayFulfillmentStatus, "FULFILLED");
  } finally {
    await Promise.all([stripeServer[Symbol.asyncDispose](), engineServer[Symbol.asyncDispose]()]);
    if (failure) throw failure;
  }
});

test("--stripe-test browser mode without STRIPE_WEBHOOK_SECRET never creates a stray PaymentIntent and verifies session payment linkage", async () => {
  const stripeKey = "sk_test_example_browser_only";
  const sessionId = "cs_test_example_browser_001";
  const completedPiId = "pi_test_browser_completed_001";
  let email = "";
  let engineApi = "";
  let pollCount = 0;
  let sessionGetCount = 0;
  const stripeCalls: string[] = [];
  let failure: unknown;

  const stripeServer = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, `Bearer ${stripeKey}`);
      if (req.method === "POST" && req.url === "/v1/payment_intents") {
        stripeCalls.push("pi:create");
        res.writeHead(500).end(JSON.stringify({ error: { message: "must not create stray PaymentIntent in browser mode" } }));
        return;
      }
      if (req.method === "GET" && req.url === `/v1/checkout/sessions/${sessionId}`) {
        sessionGetCount++;
        stripeCalls.push(`session:get:${sessionGetCount}`);
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          id: sessionId,
          livemode: false,
          mode: "payment",
          status: sessionGetCount === 1 ? "open" : "complete",
          amount_total: 5000,
          currency: "cad",
          url: `https://checkout.stripe.com/c/pay/${sessionId}`,
          payment_intent: sessionGetCount === 1 ? null : completedPiId,
          metadata: { org_id: orgId, checkout_id: "chk_browser_2unit" },
        }));
        return;
      }
      res.writeHead(404).end("{}");
    } catch (error) {
      failure = error;
      res.writeHead(500).end("{}");
    }
  });

  const engineServer = createServer(async (req, res) => {
    try {
      const path = req.url;
      const raw = await text(req);
      if (req.method === "GET" && path === "/checkouts/cn/stripe-browser?key=test") {
        res.writeHead(303, { location: `https://checkout.stripe.com/c/pay/${sessionId}` }).end();
        return;
      }
      if (req.method === "GET" && path === `/admin/v1/orgs/${orgId}/orders/103`) {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          order: { id: orderId, name: "#103" },
          paymentTransactions: [{ provider: "stripe", stripeObjectId: completedPiId, status: "succeeded", amountMinor: "5000", currency: "CAD" }],
        }));
        return;
      }
      const { query, variables } = JSON.parse(raw);
      const step = /(?:mutation|query) (\w+)/.exec(query)?.[1];
      const send = (data: unknown) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data }));

      switch (step) {
        case "Catalog":
          return send({ products: { nodes: [{ variants: { nodes: [
            { id: variantId, availableForSale: true, requiresShipping: true, price: money("25.00") },
          ] } }] } });
        case "Create":
          email = variables.input.buyerIdentity.email;
          return send({ cartCreate: { userErrors: [], cart: {
            checkoutUrl: engineApi + "/checkouts/cn/stripe-browser?key=test",
            cost: { totalAmount: money("50.00") },
            discountCodes: [{ code: "WELCOME10", applicable: true }],
            appliedGiftCards: [],
          } } });
        case "PaidOrder":
          pollCount++;
          if (pollCount < 2) return send({ orders: { nodes: [] } });
          return send({ orders: { nodes: [{
            id: orderId,
            name: "#103",
            email,
            displayFinancialStatus: "PAID",
            displayFulfillmentStatus: "UNFULFILLED",
            totalPriceSet: { shopMoney: money("50.00") },
            currentTotalPriceSet: { shopMoney: money("50.00") },
            totalRefundedSet: { shopMoney: money("0.00") },
            lineItems: { nodes: [{ id: lineId, quantity: 2 }] },
            fulfillmentOrders: { nodes: [{
              id: fulfillmentOrderId,
              status: "OPEN",
              lineItems: { nodes: [{ id: fulfillmentOrderLineId, remainingQuantity: 2, totalQuantity: 2 }] },
            }] },
          }] } });
        case "PartialShip":
          return send({ fulfillmentCreate: { fulfillment: { status: "SUCCESS", totalQuantity: 1 }, userErrors: [] } });
        case "AfterPartialFulfillment":
          return send({ order: {
            id: orderId,
            displayFinancialStatus: "PAID",
            displayFulfillmentStatus: "PARTIALLY_FULFILLED",
            fulfillments: [{ status: "SUCCESS", totalQuantity: 1 }],
            fulfillmentOrders: { nodes: [{
              id: fulfillmentOrderId,
              status: "IN_PROGRESS",
              lineItems: { nodes: [{ id: fulfillmentOrderLineId, remainingQuantity: 1, totalQuantity: 2 }] },
            }] },
          } });
        case "PartialRefund":
          return send({ refundCreate: { refund: { id: "gid://shopify/Refund/3", totalRefundedSet: { shopMoney: money("22.50") } }, userErrors: [] } });
        case "Verify":
          return send({ order: {
            id: orderId,
            name: "#103",
            displayFinancialStatus: "PARTIALLY_REFUNDED",
            displayFulfillmentStatus: "FULFILLED",
            totalPriceSet: { shopMoney: money("50.00") },
            currentTotalPriceSet: { shopMoney: money("27.50") },
            totalRefundedSet: { shopMoney: money("22.50") },
            fulfillments: [{ status: "SUCCESS", totalQuantity: 1 }],
            fulfillmentOrders: { nodes: [{
              id: fulfillmentOrderId,
              status: "CLOSED",
              lineItems: { nodes: [{ id: fulfillmentOrderLineId, remainingQuantity: 0, totalQuantity: 2 }] },
            }] },
          } });
      }
    } catch (error) {
      failure = error;
      res.writeHead(500).end();
    }
  });

  stripeServer.listen(0, "127.0.0.1");
  engineServer.listen(0, "127.0.0.1");
  await Promise.all([once(stripeServer, "listening"), once(engineServer, "listening")]);

  try {
    const stripeAddr = stripeServer.address();
    const engineAddr = engineServer.address();
    assert(stripeAddr && typeof stripeAddr !== "string");
    assert(engineAddr && typeof engineAddr !== "string");
    engineApi = `http://127.0.0.1:${engineAddr.port}`;
    const stripeApiBase = `http://127.0.0.1:${stripeAddr.port}`;

    const summary = await run(engineApi, "cmk_demo", {
      paymentMode: "stripe-test",
      stripeSecretKey: stripeKey,
      stripeApiBase,
      pollIntervalMs: 10,
      paymentTimeoutMs: 2_000,
    });
    assert.deepEqual(stripeCalls, ["session:get:1", "session:get:2"]);
    assert.equal(pollCount, 2);
    assert.equal(summary.orderName, "#103");
    assert.equal(summary.displayFinancialStatus, "PARTIALLY_REFUNDED");
  } finally {
    await Promise.all([stripeServer[Symbol.asyncDispose](), engineServer[Symbol.asyncDispose]()]);
    if (failure) throw failure;
  }
});

test("parseMinor handles integer minor units without floating-point math", () => {
  assert.equal(parseMinor({ amount: "27.50", currencyCode: "CAD" }), 2750n);
  assert.equal(parseMinor({ amount: "1000", currencyCode: "JPY" }), 1000n);
  assert.equal(parseMinor({ amount: "1.250", currencyCode: "KWD" }), 1250n);
  assert.throws(() => parseMinor({ amount: "1.255", currencyCode: "CAD" }), /Too many decimal/);
});
