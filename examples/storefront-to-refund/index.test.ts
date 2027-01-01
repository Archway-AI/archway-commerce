import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import test from "node:test";
import { run } from "./index.ts";

const steps = ["Catalog", "Create", "Review", "Confirm", "Thanks", "PaidOrder", "Ship", "Refund", "Verify"];
const orderId = "gid://shopify/Order/101";
const lineId = "gid://shopify/LineItem/9";
const fulfillmentOrderId = "gid://shopify/FulfillmentOrder/1";
const variantId = "gid://shopify/ProductVariant/12";
const money = (amount: string) => ({ amount, currencyCode: "CAD" });

async function exercise(fault?: "auto" | "wrong" | "unpaid" | "short" | "pending" | "refused" | "foreign") {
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
      assert.equal(step, steps[seen.length]);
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
            lines: [{ merchandiseId: variantId, quantity: 1 }],
            buyerIdentity: { email, countryCode: "CA", deliveryAddressPreferences: [{ deliveryAddress: {
              firstName: "Demo", lastName: "Buyer", address1: "150 Elgin St", city: "Ottawa",
              country: "CA", province: "ON", zip: "K2P 1L4",
            } }] },
            discountCodes: ["WELCOME10"], giftCardCodes: ["DEMO-GIFT-CARD-2026"],
          });
          return send({ cartCreate: { userErrors: [], cart: {
            checkoutUrl: api + "/checkouts/cn/demo?key=test", cost: { totalAmount: money("0.00") },
            discountCodes: [{ code: "WELCOME10", applicable: true }],
            appliedGiftCards: [{ lastCharacters: "2026", amountUsed: money("22.50") }],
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
            name: fault === "wrong" ? "#1011" : "#101", email, id: orderId,
            displayFinancialStatus: fault === "unpaid" ? null : "PAID",
            totalPriceSet: { shopMoney: money("27.50") }, totalRefundedSet: { shopMoney: money("0.00") },
            lineItems: { nodes: [{ id: lineId, quantity: 1 }] },
            fulfillmentOrders: { nodes: [{ id: fulfillmentOrderId }] },
          }] } });
        case "Ship":
          assert.equal(req.headers["idempotency-key"], "ship-" + orderId);
          assert.deepEqual(variables, { fulfillment: { notifyCustomer: false, lineItemsByFulfillmentOrder: [{ fulfillmentOrderId }] } });
          return send({ fulfillmentCreate: { fulfillment: { status: "SUCCESS", totalQuantity: 1 }, userErrors: [] } });
        case "Refund":
          assert.match(query, /refundCreate\s*\(\s*input:\s*\$input\s*\)\s*@idempotent\s*\(\s*key:\s*\$key\s*\)/);
          assert.equal(req.headers["idempotency-key"], "refund-" + orderId);
          assert.deepEqual(variables, { input: { orderId, notify: false, shipping: { fullRefund: true },
            refundLineItems: [{ lineItemId: lineId, quantity: 1, restockType: "NO_RESTOCK" }] }, key: "refund-" + orderId });
          if (fault === "refused") return send({ refundCreate: { refund: null, userErrors: [{ message: "Approval required" }] } });
          return send({ refundCreate: { refund: { id: "gid://shopify/Refund/1" }, userErrors: [] } });
        case "Verify":
          assert.deepEqual(variables, { id: orderId });
          return send({ order: { id: orderId, name: "#101", displayFinancialStatus: fault === "pending" ? "PAID" : "REFUNDED",
            totalRefundedSet: { shopMoney: money(fault === "short" ? "22.50" : "27.50") } } });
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
    await run(api, "cmk_demo");
    assert.deepEqual(seen, steps);
  } finally {
    await server[Symbol.asyncDispose]();
    if (failure) throw failure;
  }
}

test("reviews, confirms, fulfills and refunds one gift-card order including shipping", () => exercise());
test("rejects a checkout that completes on GET", () => assert.rejects(exercise("auto"), /checkout review/));
test("rejects a foreign confirmation action", () => assert.rejects(exercise("foreign"), /confirmation origin/));
test("refuses a similar order name", () => assert.rejects(exercise("wrong"), /No matching order/));
test("requires explicit PAID", () => assert.rejects(exercise("unpaid"), /PAID/));
test("reports refund user errors", () => assert.rejects(exercise("refused"), /Approval required/));
test("verifies full refund including shipping", () => assert.rejects(exercise("short"), /original order total/));
test("requires REFUNDED after refundCreate", () => assert.rejects(exercise("pending"), /REFUNDED/));
