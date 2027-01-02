import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { rewriteLoopbackRequestUrl } from "../examples/tour.ts";

const TOUR_SCRIPT = fileURLToPath(new URL("../examples/tour.ts", import.meta.url));
const CART_CHECKOUT_SCRIPT = fileURLToPath(new URL("../examples/storefront-graphql/cart-checkout.ts", import.meta.url));

type MockMode =
  | "happy"
  | "depleted_empty"
  | "depleted_partial_503"
  | "checkout_503"
  | "unexpected_get_303"
  | "external_post_redirect_303"
  | "discovery_2025"
  | "ready_404"
  | "ready_not_ok"
  | "checkout_200_no_form"
  | "receipt_missing_order_name"
  | "admin_wrong_order"
  | "admin_null_financial_status"
  | "refund_mismatch"
  | "refund_stays_paid"
  | "loopback_public_port";

type MockServerHandle = {
  baseUrl: string;
  requests: {
    method: string;
    path: string;
    authHeader?: string;
    storefrontToken?: string;
    origin?: string;
    contentType?: string;
    operation?: string;
  }[];
  close: () => Promise<void>;
};

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

async function startMockEngine(
  mode: MockMode,
  expectedAdminKey = "cmk_test_secret_owner_key_999",
): Promise<MockServerHandle> {
  const requests: MockServerHandle["requests"] = [];
  let baseUrl = "";
  const publicOrigin = () => (mode === "loopback_public_port" ? "http://127.0.0.1:1" : baseUrl);
  const cartToken = "c1-tour-token";
  const cartKey = "c1-tour-key";
  const confirmToken = "signed_review_token_abc123";
  let discountApplied = false;
  let giftCardApplied = false;
  let buyerEmail: string | null = null;
  let orderPlaced = false;
  let orderRefunded = false;

  const receiptOrderName = mode === "admin_wrong_order" ? "#101" : "#1042";

  const makeCart = () => {
    const subtotal = 25;
    const afterDiscount = discountApplied ? 22.5 : subtotal;
    const totalWithShipping = afterDiscount + 5;
    let amountUsed = 0;
    let balance = 100;
    let appliedGiftCards: {
      lastCharacters: string;
      amountUsed: { amount: string; currencyCode: string };
      balance: { amount: string; currencyCode: string };
    }[] = [];

    if (giftCardApplied) {
      if (mode !== "depleted_empty" && mode !== "depleted_partial_503") {
        amountUsed = totalWithShipping;
        balance = 100 - totalWithShipping;
        appliedGiftCards = [{
          lastCharacters: "2026",
          amountUsed: { amount: amountUsed.toFixed(1), currencyCode: "CAD" },
          balance: { amount: balance.toFixed(1), currencyCode: "CAD" },
        }];
      } else if (mode === "depleted_partial_503") {
        amountUsed = 10;
        balance = 0;
        appliedGiftCards = [{
          lastCharacters: "2026",
          amountUsed: { amount: "10.0", currencyCode: "CAD" },
          balance: { amount: "0.0", currencyCode: "CAD" },
        }];
      }
    }

    const due = Math.max(0, totalWithShipping - amountUsed);
    return {
      id: `gid://shopify/Cart/${cartToken}?key=${cartKey}`,
      checkoutUrl: `${publicOrigin()}/checkouts/cn/${cartToken}?key=${cartKey}`,
      totalQuantity: 1,
      cost: {
        subtotalAmount: { amount: subtotal.toFixed(1), currencyCode: "CAD" },
        totalAmount: { amount: due.toFixed(1), currencyCode: "CAD" },
      },
      discountCodes: discountApplied ? [{ code: "WELCOME10", applicable: true }] : [],
      appliedGiftCards,
    };
  };

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = parsed.pathname;

    if (method === "GET" && path === "/") {
      requests.push({ method, path });
      sendJson(res, 200, {
        service: "archway-commerce",
        apiVersion: mode === "discovery_2025" ? "2025-01" : "2026-10",
        endpoints: {
          health: "/health",
          ready: "/ready",
          storefrontGraphql: "/api/2026-10/graphql.json",
          adminGraphql: "/admin/api/2026-10/graphql.json",
        },
      });
      return;
    }

    if (method === "GET" && path === "/admin/v1/me") {
      const auth = String(req.headers.authorization ?? "");
      requests.push({ method, path, authHeader: auth });
      if (auth !== `Bearer ${expectedAdminKey}`) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      sendJson(res, 200, { orgId: "00000000-0000-4000-8000-000000000001" });
      return;
    }

    if (method === "GET" && /^\/admin\/v1\/orgs\/00000000-0000-4000-8000-000000000001\/orders\/\d+$/.test(path)) {
      const auth = String(req.headers.authorization ?? "");
      requests.push({ method, path, authHeader: auth, operation: "adminRestOrder" });
      if (auth !== `Bearer ${expectedAdminKey}`) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (!orderPlaced) {
        sendJson(res, 404, { error: "order not found" });
        return;
      }
      const orderPayload = mode === "admin_wrong_order"
        ? { id: "ord-500999", legacyId: "500999", name: "#999" }
        : { id: "ord-500001", legacyId: "500001", name: receiptOrderName };
      sendJson(res, 200, { order: orderPayload });
      return;
    }

    if (method === "GET" && path === "/ready") {
      requests.push({ method, path });
      if (mode === "ready_404") {
        res.writeHead(404).end("not found");
        return;
      }
      if (mode === "ready_not_ok") {
        sendJson(res, 200, { ready: true });
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && path === "/api/2026-10/graphql.json") {
      const token = String(req.headers["x-shopify-storefront-access-token"] ?? "");
      const body = JSON.parse(await readBody(req)) as { query: string; variables?: Record<string, unknown> };
      const q = body.query;
      let operation = "unknown";

      if (q.includes("products(")) {
        operation = "catalog";
        requests.push({ method, path, storefrontToken: token, operation });
        sendJson(res, 200, {
          data: {
            shop: { name: "mock.shop", paymentSettings: { countryCode: "CA", currencyCode: "CAD" } },
            products: {
              nodes: [
                {
                  id: "gid://shopify/Product/1",
                  title: "Expensive Parka",
                  handle: "expensive-parka",
                  variants: {
                    nodes: [
                      { id: "gid://shopify/ProductVariant/101", title: "L", availableForSale: true, price: { amount: "180.0", currencyCode: "CAD" } },
                    ],
                  },
                },
                {
                  id: "gid://shopify/Product/2",
                  title: "Classic Tee",
                  handle: "classic-tee",
                  variants: {
                    nodes: [
                      { id: "gid://shopify/ProductVariant/201", title: "Sold Out", availableForSale: false, price: { amount: "15.0", currencyCode: "CAD" } },
                      { id: "gid://shopify/ProductVariant/202", title: "Medium", availableForSale: true, price: { amount: "25.0", currencyCode: "CAD" } },
                    ],
                  },
                },
              ],
            },
          },
        });
        return;
      }

      if (q.includes("cartCreate")) {
        operation = "cartCreate";
        discountApplied = false;
        giftCardApplied = false;
        buyerEmail = null;
        orderPlaced = false;
        orderRefunded = false;
        requests.push({ method, path, storefrontToken: token, operation });
        sendJson(res, 200, { data: { cartCreate: { cart: makeCart(), userErrors: [] } } });
        return;
      }

      if (q.includes("cartLinesAdd")) {
        operation = "cartLinesAdd";
        requests.push({ method, path, storefrontToken: token, operation });
        sendJson(res, 200, { data: { cartLinesAdd: { cart: makeCart(), userErrors: [] } } });
        return;
      }

      if (q.includes("cartDiscountCodesUpdate")) {
        operation = "cartDiscountCodesUpdate";
        const codes = (body.variables?.discountCodes as string[] | undefined) ?? [];
        discountApplied = codes.includes("WELCOME10");
        requests.push({ method, path, storefrontToken: token, operation });
        sendJson(res, 200, { data: { cartDiscountCodesUpdate: { cart: makeCart(), userErrors: [] } } });
        return;
      }

      if (q.includes("cartGiftCardCodesUpdate")) {
        operation = "cartGiftCardCodesUpdate";
        const codes = (body.variables?.giftCardCodes as string[] | undefined) ?? [];
        giftCardApplied = codes.includes("DEMO-GIFT-CARD-2026");
        requests.push({ method, path, storefrontToken: token, operation });
        sendJson(res, 200, { data: { cartGiftCardCodesUpdate: { cart: makeCart(), userErrors: [] } } });
        return;
      }

      if (q.includes("cartBuyerIdentityUpdate")) {
        operation = "cartBuyerIdentityUpdate";
        const bi = body.variables?.buyerIdentity as { email?: string } | undefined;
        buyerEmail = bi?.email ?? null;
        requests.push({ method, path, storefrontToken: token, operation });
        sendJson(res, 200, { data: { cartBuyerIdentityUpdate: { cart: makeCart(), userErrors: [] } } });
        return;
      }

      sendJson(res, 400, { errors: [{ message: `Unexpected Storefront query: ${q.slice(0, 60)}` }] });
      return;
    }

    if (method === "GET" && path === `/checkouts/cn/${cartToken}`) {
      requests.push({ method, path });
      if (mode === "checkout_503") {
        res.writeHead(503, { "content-type": "text/html; charset=utf-8" });
        res.end("<p>Checkout is not configured on this server.</p>");
        return;
      }
      if (mode === "unexpected_get_303") {
        res.writeHead(303, { location: `${baseUrl}/orders/thanks?session_id=free_auto_placed_on_get` });
        res.end();
        return;
      }
      if (mode === "checkout_200_no_form") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><body><p>Stripe Elements Checkout</p></body></html>");
        return;
      }
      if (!buyerEmail) {
        res.writeHead(409, { "content-type": "text/html; charset=utf-8" });
        res.end("<p>Add your email to the cart to place it.</p>");
        return;
      }
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      });
      res.end(`<!doctype html><html><body>
        <h1>Review and place your order</h1>
        <form method="post" action="/checkouts/cn/${cartToken}/complete?key=${cartKey}" id="zero-due-confirm-form">
          <input type="hidden" name="confirm_token" value="${confirmToken}">
          <button type="submit">Place order</button>
        </form>
      </body></html>`);
      return;
    }

    if (method === "POST" && path === `/checkouts/cn/${cartToken}/complete`) {
      const origin = String(req.headers.origin ?? "");
      const contentType = String(req.headers["content-type"] ?? "");
      const raw = await readBody(req);
      requests.push({ method, path, origin, contentType });
      if (origin !== publicOrigin()) {
        res.writeHead(403, { "content-type": "text/html; charset=utf-8" });
        res.end("<p>Forbidden</p>");
        return;
      }
      const params = new URLSearchParams(raw);
      if (parsed.searchParams.get("key") !== cartKey || params.get("confirm_token") !== confirmToken) {
        res.writeHead(403, { "content-type": "text/html; charset=utf-8" });
        res.end("<p>Invalid confirmation token</p>");
        return;
      }
      orderPlaced = true;
      if (mode === "external_post_redirect_303") {
        res.writeHead(303, { location: "https://checkout.stripe.com/c/pay/cs_test_123" });
        res.end();
        return;
      }
      res.writeHead(303, { location: `${publicOrigin()}/orders/thanks?session_id=free_tour_checkout_1` });
      res.end();
      return;
    }

    if (method === "GET" && path === "/orders/thanks") {
      requests.push({ method, path });
      assert.equal(parsed.searchParams.get("session_id"), "free_tour_checkout_1");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (mode === "receipt_missing_order_name") {
        res.end("<!doctype html><html><body><h1>Thank you</h1><p>Confirmed.</p></body></html>");
        return;
      }
      res.end(`<!doctype html><html><body><h1>Thank you</h1><p>Order <strong id="order-number">${receiptOrderName}</strong> confirmed.</p></body></html>`);
      return;
    }

    if (method === "GET" && path === "/orders/status") {
      requests.push({ method, path });
      sendJson(res, 200, mode === "receipt_missing_order_name" ? {} : { orderNumber: 1042 });
      return;
    }

    if (method === "POST" && path === "/admin/api/2026-10/graphql.json") {
      const key = String(req.headers["x-shopify-access-token"] ?? "");
      const body = JSON.parse(await readBody(req)) as { query: string; variables?: Record<string, unknown> };
      if (key !== expectedAdminKey) {
        requests.push({ method, path, authHeader: key, operation: "adminUnauthorized" });
        sendJson(res, 401, { errors: "[API] Invalid API key or access token" });
        return;
      }
      if (body.query.includes("orders(")) {
        sendJson(res, 400, { errors: [{ message: "bounded orders() list scan must not be used" }] });
        return;
      }
      if (body.query.includes("refundCreate")) {
        requests.push({ method, path, authHeader: key, operation: "adminRefund" });
        if (mode !== "refund_stays_paid") orderRefunded = true;
        const refundedMoney = mode === "refund_mismatch"
          ? { amount: "0.01", currencyCode: "USD" }
          : { amount: "27.50", currencyCode: "CAD" };
        sendJson(res, 200, {
          data: {
            refundCreate: {
              refund: { totalRefundedSet: { shopMoney: refundedMoney } },
              userErrors: [],
            },
          },
        });
        return;
      }
      requests.push({ method, path, authHeader: key, operation: "adminOrderById" });
      const adminOrder = !orderPlaced
        ? null
        : mode === "admin_wrong_order"
          ? {
            id: "gid://shopify/Order/500999",
            legacyResourceId: "500999",
            name: "#999",
            displayFinancialStatus: "PAID",
            totalPriceSet: { shopMoney: { amount: "27.50", currencyCode: "CAD" } },
            totalShippingPriceSet: { shopMoney: { amount: "5.00", currencyCode: "CAD" } },
            lineItems: { nodes: [{ id: "gid://shopify/LineItem/1", quantity: 1 }] },
          }
          : mode === "admin_null_financial_status"
            ? {
              id: "gid://shopify/Order/500001",
              legacyResourceId: "500001",
              name: receiptOrderName,
              displayFinancialStatus: null,
              totalPriceSet: { shopMoney: { amount: "27.50", currencyCode: "CAD" } },
              totalShippingPriceSet: { shopMoney: { amount: "5.00", currencyCode: "CAD" } },
              lineItems: { nodes: [{ id: "gid://shopify/LineItem/1", quantity: 1 }] },
            }
            : {
              id: "gid://shopify/Order/500001",
              legacyResourceId: "500001",
              name: receiptOrderName,
              displayFinancialStatus: orderRefunded ? "REFUNDED" : "PAID",
              totalPriceSet: { shopMoney: { amount: "27.50", currencyCode: "CAD" } },
              totalShippingPriceSet: { shopMoney: { amount: "5.00", currencyCode: "CAD" } },
              lineItems: { nodes: [{ id: "gid://shopify/LineItem/1", quantity: 1 }] },
            };
      sendJson(res, 200, {
        data: { order: adminOrder },
        extensions: {
          cost: {
            requestedQueryCost: 12,
            actualQueryCost: 4,
            throttleStatus: {
              maximumAvailable: 2000,
              currentlyAvailable: 1996,
              restoreRate: 100,
            },
          },
        },
      });
      return;
    }

    res.writeHead(404).end("not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    requests,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

function runScript(scriptPath: string, args: string[], envOverrides: Record<string, string | undefined>): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of ["ARCHWAY_API_URL", "ADMIN_BASE_URL", "ARCHWAY_STOREFRONT_TOKEN", "ARCHWAY_OWNER_KEY", "ARCHWAY_ADMIN_KEY", "ARCHWAY_ADMIN_TOKEN", "TOUR_STRICT"]) {
      delete env[key];
    }
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    const child = spawn(process.execPath, [scriptPath, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

describe("examples/tour.ts", () => {
  test("completes Steps 1-4 via GET review + POST confirm without ARCHWAY_OWNER_KEY, exits 0, and leaks zero secrets", async () => {
    const storefrontToken = "sf_test_secret_token_never_print";
    const mock = await startMockEngine("happy");
    try {
      const run = await runScript(TOUR_SCRIPT, [], {
        ARCHWAY_API_URL: mock.baseUrl,
        ADMIN_BASE_URL: "http://127.0.0.1:3713",
        ARCHWAY_STOREFRONT_TOKEN: storefrontToken,
      });
      assert.equal(run.code, 0, run.stderr);
      assert.equal(run.stderr, "");
      assert.match(run.stdout, /1\. Engine\s+archway-commerce\s+api=2026-10/);
      assert.match(run.stdout, /Readiness\s+ok/);
      assert.match(run.stdout, /2\. Catalog\s+mock\.shop \(CA\/CAD\).*Classic Tee.*25\.00 CAD/);
      assert.match(run.stdout, /3\. Cart\s+1 item, WELCOME10 applied, gift card \.\.\.2026 \(-27\.50 CAD, 72\.50 CAD left\)/);
      assert.match(run.stdout, /4\. Checkout\s+\$0 order placed \(#1042\)/);
      assert.match(run.stdout, /Thank-you URL .*\/orders\/thanks\?session_id=free_tour_checkout_1/);
      assert.match(run.stdout, /ARCHWAY_OWNER_KEY='cmk_\.\.\.' node examples\/tour\.ts/);
      assert.doesNotMatch(run.stdout, /ARCHWAY_OWNER_KEY=</, "must not print unquoted shell redirection placeholder");
      assert.equal(run.stdout.includes(storefrontToken), false, "must never print storefront token");
      assert.doesNotMatch(run.stdout, /[\u2013\u2014]/, "no en or em dashes");
      assert.deepEqual(
        mock.requests.map((r) => r.operation ?? `${r.method} ${r.path}`),
        [
          "GET /",
          "GET /ready",
          "catalog",
          "cartCreate",
          "cartLinesAdd",
          "cartDiscountCodesUpdate",
          "cartGiftCardCodesUpdate",
          "cartBuyerIdentityUpdate",
          "GET /checkouts/cn/c1-tour-token",
          "POST /checkouts/cn/c1-tour-token/complete",
          "GET /orders/thanks",
        ],
      );
      const postReq = mock.requests.find((r) => r.method === "POST" && r.path.endsWith("/complete"));
      assert.equal(postReq?.origin, mock.baseUrl);
      assert.match(postReq?.contentType ?? "", /^application\/x-www-form-urlencoded/);
    } finally {
      await mock.close();
    }
  });

  test("runs Step 5 Admin GraphQL check when ARCHWAY_OWNER_KEY is set, matches exact order and real PAID status, and never prints secrets", async () => {
    const ownerKey = "cmk_owner_live_secret_value_do_not_print";
    const storefrontToken = "sf_token_secret_do_not_print";
    const mock = await startMockEngine("happy", ownerKey);
    try {
      const run = await runScript(TOUR_SCRIPT, [], {
        ARCHWAY_API_URL: mock.baseUrl,
        ADMIN_BASE_URL: "http://127.0.0.1:3713",
        ARCHWAY_STOREFRONT_TOKEN: storefrontToken,
        ARCHWAY_OWNER_KEY: ownerKey,
      });
      assert.equal(run.code, 0, run.stderr);
      assert.equal(run.stderr, "");
      assert.match(run.stdout, /5\. Admin API\s+Order #1042\s+27\.50 CAD\s+PAID\s+\(cost 4\/12, 1996\/2000 left, restore 100\/s\)/);
      assert.match(run.stdout, /Merchant UI\s+http:\/\/127\.0\.0\.1:3713\/orders\/1042/);
      assert.equal(run.stdout.includes(ownerKey), false, "must never print ARCHWAY_OWNER_KEY");
      assert.equal(run.stderr.includes(ownerKey), false, "must never print ARCHWAY_OWNER_KEY to stderr");
      assert.equal(run.stdout.includes(storefrontToken), false, "must never print storefront token");
      assert.ok(mock.requests.some((r) => r.operation === "adminRestOrder"));
      assert.ok(mock.requests.some((r) => r.operation === "adminOrderById" && r.authHeader === ownerKey));
    } finally {
      await mock.close();
    }
  });

  test("accepts ARCHWAY_ADMIN_KEY fallback when starting with cmk_ and never prints it", async () => {
    const adminKey = "cmk_admin_fallback_secret_value";
    const mock = await startMockEngine("happy", adminKey);
    try {
      const run = await runScript(TOUR_SCRIPT, [], {
        ARCHWAY_API_URL: mock.baseUrl,
        ADMIN_BASE_URL: "http://127.0.0.1:3713",
        ARCHWAY_ADMIN_KEY: adminKey,
      });
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /5\. Admin API\s+Order #1042\s+27\.50 CAD\s+PAID/);
      assert.equal(run.stdout.includes(adminKey), false);
    } finally {
      await mock.close();
    }
  });

  test("fails non-zero on HTTP 503 checkout", async () => {
    const mock = await startMockEngine("checkout_503");
    try {
      const run = await runScript(TOUR_SCRIPT, [], {
        ARCHWAY_API_URL: mock.baseUrl,
        ADMIN_BASE_URL: "http://127.0.0.1:3713",
      });
      assert.notEqual(run.code, 0, "must exit non-zero on HTTP 503");
      assert.match(run.stderr, /503/);
    } finally {
      await mock.close();
    }
  });

  test("fails non-zero on unexpected 303 auto-placement during GET checkout", async () => {
    const mock = await startMockEngine("unexpected_get_303");
    try {
      const run = await runScript(TOUR_SCRIPT, [], {
        ARCHWAY_API_URL: mock.baseUrl,
        ADMIN_BASE_URL: "http://127.0.0.1:3713",
      });
      assert.notEqual(run.code, 0, "must exit non-zero on unexpected GET 303");
      assert.match(run.stderr, /unexpectedly redirected \(HTTP 303/i);
      assert.equal(mock.requests.some((r) => r.path === "/orders/thanks"), false);
    } finally {
      await mock.close();
    }
  });

  test("fails non-zero when DEMO-GIFT-CARD-2026 is depleted and balance remains due", async () => {
    const mock = await startMockEngine("depleted_empty");
    try {
      const run = await runScript(TOUR_SCRIPT, [], {
        ARCHWAY_API_URL: mock.baseUrl,
        ADMIN_BASE_URL: "http://127.0.0.1:3713",
      });
      assert.notEqual(run.code, 0, "must exit non-zero when gift card is depleted");
      assert.match(run.stderr, /DEMO-GIFT-CARD-2026/);
      assert.match(run.stderr, /--refund to restore the gift card balance automatically/i);
      assert.match(run.stderr, /ARCHWAY_OWNER_KEY='cmk_\.\.\.' node examples\/tour\.ts --refund/);
      assert.match(run.stderr, /docker compose -f docker-compose\.prebuilt\.yml down -v && \.\/scripts\/quickstart\.sh --prebuilt/);
      assert.match(run.stderr, /docker compose down -v && \.\/scripts\/quickstart\.sh/);
      assert.doesNotMatch(run.stderr, /ARCHWAY_OWNER_KEY=</, "must not print unquoted shell redirection placeholder");
      assert.equal(mock.requests.some((r) => r.path.startsWith("/checkouts/")), false);
    } finally {
      await mock.close();
    }
  });

  test("fails non-zero when thank-you receipt HTML has no concrete order name", async () => {
    const mock = await startMockEngine("receipt_missing_order_name");
    try {
      const run = await runScript(TOUR_SCRIPT, [], {
        ARCHWAY_API_URL: mock.baseUrl,
        ADMIN_BASE_URL: "http://127.0.0.1:3713",
      });
      assert.notEqual(run.code, 0, "must fail when receipt has no order number");
      assert.match(run.stderr, /order number/i);
    } finally {
      await mock.close();
    }
  });

  test("fails non-zero when Admin GraphQL returns unrelated #999 instead of receipt #101 (never falls back to nodes[0])", async () => {
    const ownerKey = "cmk_owner_mismatch_secret";
    const mock = await startMockEngine("admin_wrong_order", ownerKey);
    try {
      const run = await runScript(TOUR_SCRIPT, [], {
        ARCHWAY_API_URL: mock.baseUrl,
        ADMIN_BASE_URL: "http://127.0.0.1:3713",
        ARCHWAY_OWNER_KEY: ownerKey,
      });
      assert.notEqual(run.code, 0, "must exit non-zero when exact order #101 is missing");
      assert.match(run.stderr, /#101/);
      assert.match(run.stderr, /#999/);
      assert.doesNotMatch(run.stdout, /5\. Admin API\s+Order #999/);
    } finally {
      await mock.close();
    }
  });

  test("fails non-zero when matching Admin order has displayFinancialStatus: null (never fabricates PAID)", async () => {
    const ownerKey = "cmk_owner_null_status_secret";
    const mock = await startMockEngine("admin_null_financial_status", ownerKey);
    try {
      const run = await runScript(TOUR_SCRIPT, [], {
        ARCHWAY_API_URL: mock.baseUrl,
        ADMIN_BASE_URL: "http://127.0.0.1:3713",
        ARCHWAY_OWNER_KEY: ownerKey,
      });
      assert.notEqual(run.code, 0, "must exit non-zero when displayFinancialStatus is null");
      assert.match(run.stderr, /displayFinancialStatus=null/);
      assert.doesNotMatch(run.stdout, /5\. Admin API\s+Order #1042.*PAID/);
    } finally {
      await mock.close();
    }
  });

  test("strict mode (--strict and TOUR_STRICT=1) succeeds only when /ready is 200 ok, $0 checkout returns an order number, and Admin GraphQL matches that exact order", async () => {
    const ownerKey = "cmk_strict_owner_key_secret";
    const mock = await startMockEngine("happy", ownerKey);
    try {
      const viaFlag = await runScript(TOUR_SCRIPT, ["--strict"], {
        ARCHWAY_API_URL: mock.baseUrl,
        ADMIN_BASE_URL: "http://127.0.0.1:3713",
        ARCHWAY_OWNER_KEY: ownerKey,
      });
      assert.equal(viaFlag.code, 0, viaFlag.stderr);
      assert.match(viaFlag.stdout, /4\. Checkout\s+\$0 order placed \(#1042\)/);
      assert.match(viaFlag.stdout, /5\. Admin API\s+Order #1042/);
      assert.equal(viaFlag.stdout.includes(ownerKey), false);

      const viaEnv = await runScript(TOUR_SCRIPT, [], {
        ARCHWAY_API_URL: mock.baseUrl,
        ADMIN_BASE_URL: "http://127.0.0.1:3713",
        ARCHWAY_OWNER_KEY: ownerKey,
        TOUR_STRICT: "1",
      });
      assert.equal(viaEnv.code, 0, viaEnv.stderr);
      assert.match(viaEnv.stdout, /5\. Admin API\s+Order #1042/);
    } finally {
      await mock.close();
    }
  });

  test("strict mode fails closed BEFORE creating any cart or order on missing/invalid owner key or wrong apiVersion, and on later mismatches", async () => {
    const ownerKey = "cmk_strict_fail_owner_key";
    const preflightCases: { name: string; mode: MockMode; key?: string; expectedError: RegExp }[] = [
      { name: "missing owner key before any request", mode: "happy", key: undefined, expectedError: /requires ARCHWAY_OWNER_KEY/ },
      { name: "invalid owner key rejected at /admin/v1/me before cartCreate", mode: "happy", key: "cmk_wrong_owner_key", expectedError: /GET \/admin\/v1\/me answered HTTP 401/ },
      { name: "discovery apiVersion 2025-01 before cartCreate", mode: "discovery_2025", key: ownerKey, expectedError: /apiVersion="2025-01", expected "2026-10"/ },
      { name: "ready 404 before cartCreate", mode: "ready_404", key: ownerKey, expectedError: /GET \/ready answered HTTP 404/ },
      { name: "ready missing ok=true before cartCreate", mode: "ready_not_ok", key: ownerKey, expectedError: /readiness check did not return ok=true/ },
    ];
    for (const c of preflightCases) {
      const mock = await startMockEngine(c.mode, ownerKey);
      try {
        const run = await runScript(TOUR_SCRIPT, ["--strict"], {
          ARCHWAY_API_URL: mock.baseUrl,
          ADMIN_BASE_URL: "http://127.0.0.1:3713",
          ...(c.key ? { ARCHWAY_OWNER_KEY: c.key } : {}),
        });
        assert.equal(run.code, 1, `${c.name}: expected exit 1, got ${run.code}`);
        assert.match(run.stderr, c.expectedError, c.name);
        assert.equal(mock.requests.some((r) => r.operation === "cartCreate" || r.path.startsWith("/checkouts/")), false, `${c.name}: must NOT create cart or place order`);
      } finally {
        await mock.close();
      }
    }

    const cases: { name: string; mode: MockMode; withOwnerKey: boolean; expectedError: RegExp; useEnv?: boolean }[] = [
      { name: "depleted gift card fails closed", mode: "depleted_empty", withOwnerKey: true, expectedError: /Checkout cannot complete with \$0 due/ },
      { name: "partial gift card leaves balance due", mode: "depleted_partial_503", withOwnerKey: true, expectedError: /Checkout cannot complete with \$0 due/, useEnv: true },
      { name: "external redirect on POST instead of $0 receipt", mode: "external_post_redirect_303", withOwnerKey: true, expectedError: /redirected to unexpected URL/ },
      { name: "HTTP 200 page without confirm_token form", mode: "checkout_200_no_form", withOwnerKey: true, expectedError: /confirm_token/ },
      { name: "missing order number on thank-you page", mode: "receipt_missing_order_name", withOwnerKey: true, expectedError: /concrete order number/ },
      { name: "direct Admin lookup returns a different order", mode: "admin_wrong_order", withOwnerKey: true, expectedError: /did not return order #101 \(returned: #999\)/ },
    ];
    for (const c of cases) {
      const mock = await startMockEngine(c.mode, ownerKey);
      try {
        const run = await runScript(
          TOUR_SCRIPT,
          c.useEnv ? [] : ["--strict"],
          {
            ARCHWAY_API_URL: mock.baseUrl,
            ADMIN_BASE_URL: "http://127.0.0.1:3713",
            ...(c.withOwnerKey ? { ARCHWAY_OWNER_KEY: ownerKey } : {}),
            ...(c.useEnv ? { TOUR_STRICT: "1" } : {}),
          },
        );
        assert.equal(run.code, 1, `${c.name}: expected exit 1, got ${run.code} (stdout=${run.stdout})`);
        assert.match(run.stderr, c.expectedError, c.name);
        assert.equal(run.stderr.includes(ownerKey), false, `${c.name}: must never leak owner key`);
      } finally {
        await mock.close();
      }
    }
  });

  test("--refund and --cleanup refund the placed order cleanly and fail closed on refund mismatch or missing owner key", async () => {
    const ownerKey = "cmk_cleanup_owner_key_secret";
    for (const flag of ["--refund", "--cleanup"]) {
      const mock = await startMockEngine("happy", ownerKey);
      try {
        const run = await runScript(TOUR_SCRIPT, [flag], {
          ARCHWAY_API_URL: mock.baseUrl,
          ADMIN_BASE_URL: "http://127.0.0.1:3713",
          ARCHWAY_OWNER_KEY: ownerKey,
        });
        assert.equal(run.code, 0, `${flag}: ${run.stderr}`);
        assert.match(run.stdout, /6\. Cleanup\s+Refunded 27\.50 CAD back to gift card \.\.\.2026/);
        assert.ok(mock.requests.some((r) => r.operation === "adminRefund"));
      } finally {
        await mock.close();
      }
    }

    const noKeyMock = await startMockEngine("happy", ownerKey);
    try {
      const noKey = await runScript(TOUR_SCRIPT, ["--cleanup"], { ARCHWAY_API_URL: noKeyMock.baseUrl });
      assert.equal(noKey.code, 1);
      assert.match(noKey.stderr, /requires ARCHWAY_OWNER_KEY/);
      assert.equal(noKeyMock.requests.length, 0);
    } finally {
      await noKeyMock.close();
    }

    const mismatchMock = await startMockEngine("refund_mismatch", ownerKey);
    try {
      const mismatch = await runScript(TOUR_SCRIPT, ["--refund"], {
        ARCHWAY_API_URL: mismatchMock.baseUrl,
        ARCHWAY_OWNER_KEY: ownerKey,
      });
      assert.equal(mismatch.code, 1);
      assert.match(mismatch.stderr, /Cleanup refund returned 0\.01 USD, expected 27\.50 CAD/);
    } finally {
      await mismatchMock.close();
    }

    const staysPaidMock = await startMockEngine("refund_stays_paid", ownerKey);
    try {
      const staysPaid = await runScript(TOUR_SCRIPT, ["--refund"], {
        ARCHWAY_API_URL: staysPaidMock.baseUrl,
        ARCHWAY_OWNER_KEY: ownerKey,
      });
      assert.equal(staysPaid.code, 1);
      assert.match(staysPaid.stderr, /left displayFinancialStatus="PAID" \(expected "REFUNDED"\)/);
    } finally {
      await staysPaidMock.close();
    }
  });

  test("rewrites only loopback checkout origins to apiUrl (supporting custom host COMMERCE_PORT inside Docker) and never alters non-loopback origins", async () => {
    const apiLoopback = new URL("http://127.0.0.1:4318");
    assert.equal(
      rewriteLoopbackRequestUrl(new URL("http://127.0.0.1:4399/checkouts/cn/c1?key=k#frag"), apiLoopback).toString(),
      "http://127.0.0.1:4318/checkouts/cn/c1?key=k#frag",
    );
    assert.equal(
      rewriteLoopbackRequestUrl(new URL("http://localhost:4399/orders/thanks?session_id=free_1"), apiLoopback).toString(),
      "http://127.0.0.1:4318/orders/thanks?session_id=free_1",
    );
    assert.equal(
      rewriteLoopbackRequestUrl(new URL("http://[::1]:4399/checkouts/cn/c1"), apiLoopback).toString(),
      "http://127.0.0.1:4318/checkouts/cn/c1",
    );
    assert.equal(
      rewriteLoopbackRequestUrl(new URL("https://checkout.shop.example/checkouts/cn/c1?key=k"), apiLoopback).toString(),
      "https://checkout.shop.example/checkouts/cn/c1?key=k",
      "must never rewrite non-loopback checkout origins",
    );
    assert.equal(
      rewriteLoopbackRequestUrl(new URL("http://127.0.0.1:4399/checkouts/cn/c1"), new URL("https://api.shop.example")).toString(),
      "http://127.0.0.1:4399/checkouts/cn/c1",
      "must never rewrite when apiUrl is non-loopback",
    );

    const mock = await startMockEngine("loopback_public_port");
    try {
      const run = await runScript(TOUR_SCRIPT, [], {
        ARCHWAY_API_URL: mock.baseUrl,
        ADMIN_BASE_URL: "http://127.0.0.1:3713",
      });
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /4\. Checkout\s+\$0 order placed \(#1042\)/);
      assert.match(run.stdout, /Thank-you URL http:\/\/127\.0\.0\.1:1\/orders\/thanks\?session_id=free_tour_checkout_1/);
      const postReq = mock.requests.find((r) => r.method === "POST" && r.path.endsWith("/complete"));
      assert.equal(postReq?.origin, "http://127.0.0.1:1");
      assert.ok(mock.requests.some((r) => r.method === "GET" && r.path === "/orders/thanks"));
    } finally {
      await mock.close();
    }
  });

  test("runs via stdin (--input-type=module-typescript -) for container Node 26 fallback without leaking secrets", async () => {
    const ownerKey = "cmk_stdin_fallback_owner_key_secret";
    const mock = await startMockEngine("happy", ownerKey);
    try {
      const source = readFileSync(TOUR_SCRIPT, "utf8");
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const key of ["ARCHWAY_API_URL", "ADMIN_BASE_URL", "ARCHWAY_STOREFRONT_TOKEN", "ARCHWAY_OWNER_KEY", "ARCHWAY_ADMIN_KEY", "ARCHWAY_ADMIN_TOKEN", "TOUR_STRICT"]) {
        delete env[key];
      }
      env.ARCHWAY_API_URL = mock.baseUrl;
      env.ADMIN_BASE_URL = "http://127.0.0.1:3713";
      env.ARCHWAY_OWNER_KEY = ownerKey;

      const run = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module-typescript", "-", "--strict", "--refund"], {
          env,
          stdio: ["pipe", "pipe", "pipe"],
        });
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        child.stdout.on("data", (d: Buffer) => out.push(d));
        child.stderr.on("data", (d: Buffer) => err.push(d));
        child.on("error", reject);
        child.on("close", (code) => {
          resolve({
            code,
            stdout: Buffer.concat(out).toString("utf8"),
            stderr: Buffer.concat(err).toString("utf8"),
          });
        });
        child.stdin.end(source);
      });

      assert.equal(run.code, 0, run.stderr);
      assert.equal(run.stderr, "");
      assert.match(run.stdout, /4\. Checkout\s+\$0 order placed \(#1042\)/);
      assert.match(run.stdout, /5\. Admin API\s+Order #1042\s+27\.50 CAD\s+PAID/);
      assert.match(run.stdout, /6\. Cleanup\s+Refunded 27\.50 CAD back to gift card \.\.\.2026 \(order #1042 REFUNDED\)/);
      assert.equal(run.stdout.includes(ownerKey), false, "must never print owner key");
      assert.equal(run.stderr.includes(ownerKey), false, "must never print owner key to stderr");
    } finally {
      await mock.close();
    }
  });
});

describe("examples/storefront-graphql/cart-checkout.ts", () => {
  test("prints the tour tip by default and applies WELCOME10 + DEMO-GIFT-CARD-2026 with --demo-gift-card", async () => {
    const mock = await startMockEngine("happy");
    try {
      const plain = await runScript(CART_CHECKOUT_SCRIPT, [], { ARCHWAY_API_URL: mock.baseUrl });
      assert.equal(plain.code, 0, plain.stderr);
      assert.match(plain.stdout, /checkoutUrl\s+http:\/\/127\.0\.0\.1:\d+\/checkouts\/cn\/c1-tour-token/);
      assert.match(plain.stdout, /Tip: run 'node examples\/tour\.ts' to apply DEMO-GIFT-CARD-2026 and complete a \$0 order without Stripe keys\./);

      const gifted = await runScript(CART_CHECKOUT_SCRIPT, ["--demo-gift-card"], { ARCHWAY_API_URL: mock.baseUrl });
      assert.equal(gifted.code, 0, gifted.stderr);
      assert.match(gifted.stdout, /demoGiftCard\s+WELCOME10 \+ DEMO-GIFT-CARD-2026 applied, due 0\.0 CAD/);
      assert.match(gifted.stdout, /checkoutUrl\s+http:\/\/127\.0\.0\.1:\d+\/checkouts\/cn\/c1-tour-token/);
    } finally {
      await mock.close();
    }
  });
});
