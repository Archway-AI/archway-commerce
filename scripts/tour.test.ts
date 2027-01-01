import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const TOUR_SCRIPT = fileURLToPath(new URL("../examples/tour.ts", import.meta.url));
const CART_CHECKOUT_SCRIPT = fileURLToPath(new URL("../examples/storefront-graphql/cart-checkout.ts", import.meta.url));

type MockMode =
  | "happy"
  | "real_engine_shipping"
  | "free_zero_order"
  | "depleted_empty"
  | "depleted_partial_503"
  | "external_redirect_303"
  | "ready_404"
  | "ready_not_ok"
  | "missing_order_name"
  | "admin_order_mismatch"
  | "preexisting_order"
  | "preexisting_order_id_reused"
  | "missing_order_id"
  | "currency_mismatch"
  | "amount_mismatch"
  | "amount_zero_mismatch"
  | "financial_status_pending"
  | "checkout_200_html";

type MockServerHandle = {
  baseUrl: string;
  requests: { method: string; path: string; authHeader?: string; storefrontToken?: string; operation?: string }[];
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
  externalRedirectUrl = "https://checkout.stripe.com/c/pay/cs_test_123",
): Promise<MockServerHandle> {
  const requests: MockServerHandle["requests"] = [];
  let baseUrl = "";
  const cartToken = "c1-tour-token";
  const cartKey = "c1-tour-key";
  let discountApplied = false;
  let giftCardApplied = false;
  let buyerEmail: string | null = null;
  let placedOrders = 0;

  type StoredOrder = {
    id: string;
    legacyResourceId: string;
    name: string;
    displayFinancialStatus: string;
    subtotalPriceSet: { shopMoney: { amount: string; currencyCode: string } };
    totalShippingPriceSet: { shopMoney: { amount: string; currencyCode: string } };
    totalTaxSet: { shopMoney: { amount: string; currencyCode: string } };
    totalPriceSet: { shopMoney: { amount: string; currencyCode: string } };
  };

  const orders: StoredOrder[] = [];
  if (mode === "preexisting_order") {
    orders.push({
      id: "gid://shopify/Order/500001",
      legacyResourceId: "500001",
      name: "#1042",
      displayFinancialStatus: "PAID",
      subtotalPriceSet: { shopMoney: { amount: "22.50", currencyCode: "CAD" } },
      totalShippingPriceSet: { shopMoney: { amount: "5.00", currencyCode: "CAD" } },
      totalTaxSet: { shopMoney: { amount: "0.00", currencyCode: "CAD" } },
      totalPriceSet: { shopMoney: { amount: "27.50", currencyCode: "CAD" } },
    });
  } else if (mode === "preexisting_order_id_reused") {
    orders.push({
      id: "gid://shopify/Order/500001",
      legacyResourceId: "500001",
      name: "#1041",
      displayFinancialStatus: "PAID",
      subtotalPriceSet: { shopMoney: { amount: "22.50", currencyCode: "CAD" } },
      totalShippingPriceSet: { shopMoney: { amount: "5.00", currencyCode: "CAD" } },
      totalTaxSet: { shopMoney: { amount: "0.00", currencyCode: "CAD" } },
      totalPriceSet: { shopMoney: { amount: "27.50", currencyCode: "CAD" } },
    });
  }

  const makeCart = () => {
    if (mode === "free_zero_order") {
      return {
        id: `gid://shopify/Cart/${cartToken}?key=${cartKey}`,
        checkoutUrl: `${baseUrl}/checkouts/cn/${cartToken}?key=${cartKey}`,
        totalQuantity: 1,
        cost: {
          subtotalAmount: { amount: "0.0", currencyCode: "CAD" },
          totalAmount: { amount: "0.0", currencyCode: "CAD" },
        },
        discountCodes: discountApplied ? [{ code: "WELCOME10", applicable: true }] : [],
        appliedGiftCards: [],
      };
    }

    const subtotal = 25;
    const afterDiscount = discountApplied ? 22.5 : subtotal;
    const cartTotal = mode === "real_engine_shipping" ? afterDiscount : afterDiscount + 5;
    let amountUsed = 0;
    let balance = 100;
    let appliedGiftCards: { lastCharacters: string; amountUsed: { amount: string; currencyCode: string }; balance: { amount: string; currencyCode: string } }[] = [];

    if (giftCardApplied) {
      if (mode !== "depleted_empty" && mode !== "depleted_partial_503") {
        amountUsed = cartTotal;
        balance = 100 - cartTotal;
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

    const due = Math.max(0, cartTotal - amountUsed);
    return {
      id: `gid://shopify/Cart/${cartToken}?key=${cartKey}`,
      checkoutUrl: `${baseUrl}/checkouts/cn/${cartToken}?key=${cartKey}`,
      totalQuantity: 1,
      cost: {
        subtotalAmount: { amount: subtotal.toFixed(1), currencyCode: "CAD" },
        totalAmount: { amount: due.toFixed(1), currencyCode: "CAD" },
      },
      discountCodes: discountApplied ? [{ code: "WELCOME10", applicable: true }] : [],
      appliedGiftCards,
    };
  };

  const latestOrderNumber = () => (mode === "preexisting_order" ? 1042 : 1041 + Math.max(1, placedOrders));

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = parsed.pathname;

    if (method === "GET" && path === "/") {
      requests.push({ method, path });
      sendJson(res, 200, {
        service: "archway-commerce",
        apiVersion: "2026-10",
        endpoints: {
          health: "/health",
          ready: "/ready",
          storefrontGraphql: "/api/2026-10/graphql.json",
          adminGraphql: "/admin/api/2026-10/graphql.json",
        },
      });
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
        const productsNodes = mode === "free_zero_order"
          ? [
            {
              id: "gid://shopify/Product/3",
              title: "Free Sticker Pack",
              handle: "free-sticker-pack",
              variants: {
                nodes: [
                  { id: "gid://shopify/ProductVariant/301", title: "Default", availableForSale: true, price: { amount: "0.0", currencyCode: "CAD" } },
                ],
              },
            },
          ]
          : [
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
          ];
        sendJson(res, 200, {
          data: {
            shop: { name: "mock.shop", paymentSettings: { countryCode: "CA", currencyCode: "CAD" } },
            products: { nodes: productsNodes },
          },
        });
        return;
      }

      if (q.includes("cartCreate")) {
        operation = "cartCreate";
        discountApplied = false;
        giftCardApplied = false;
        buyerEmail = null;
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
      if (mode === "depleted_partial_503") {
        res.writeHead(503, { "content-type": "text/html; charset=utf-8" });
        res.end("<p>Checkout is not configured on this server.</p>");
        return;
      }
      if (mode === "external_redirect_303") {
        res.writeHead(303, { location: externalRedirectUrl });
        res.end();
        return;
      }
      if (mode === "checkout_200_html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><body><p>Stripe Elements Checkout</p></body></html>");
        return;
      }
      if (!buyerEmail) {
        res.writeHead(409, { "content-type": "text/html; charset=utf-8" });
        res.end("<p>Add your email to the cart to place it.</p>");
        return;
      }
      placedOrders++;
      if (mode !== "preexisting_order") {
        const num = latestOrderNumber();
        const legacyId = String(500000 + placedOrders);
        const orderName = mode === "admin_order_mismatch" ? "#1001" : `#${num}`;
        const orderId =
          mode === "missing_order_id"
            ? ""
            : mode === "preexisting_order_id_reused"
              ? "gid://shopify/Order/500001"
              : `gid://shopify/Order/${legacyId}`;
        const currency = mode === "currency_mismatch" ? "USD" : "CAD";
        const financialStatus = mode === "financial_status_pending" ? "PENDING" : "PAID";
        const amounts =
          mode === "free_zero_order"
            ? { subtotal: "0.00", shipping: "0.00", tax: "0.00", total: "0.00" }
            : mode === "amount_mismatch"
              ? { subtotal: "94.99", shipping: "5.00", tax: "0.00", total: "99.99" }
              : mode === "amount_zero_mismatch"
                ? { subtotal: "0.00", shipping: "0.00", tax: "0.00", total: "0.00" }
                : { subtotal: "22.50", shipping: "5.00", tax: "0.00", total: "27.50" };
        orders.unshift({
          id: orderId,
          legacyResourceId: legacyId,
          name: orderName,
          displayFinancialStatus: financialStatus,
          subtotalPriceSet: { shopMoney: { amount: amounts.subtotal, currencyCode: currency } },
          totalShippingPriceSet: { shopMoney: { amount: amounts.shipping, currencyCode: currency } },
          totalTaxSet: { shopMoney: { amount: amounts.tax, currencyCode: currency } },
          totalPriceSet: { shopMoney: { amount: amounts.total, currencyCode: currency } },
        });
      }
      res.writeHead(303, { location: `${baseUrl}/orders/thanks?session_id=free_tour_checkout_1` });
      res.end();
      return;
    }

    if (method === "GET" && path === "/orders/thanks") {
      requests.push({ method, path });
      assert.equal(parsed.searchParams.get("session_id"), "free_tour_checkout_1");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (mode === "missing_order_name") {
        res.end("<!doctype html><html><body><h1>Thank you</h1><p>Confirmed.</p></body></html>");
        return;
      }
      res.end(`<!doctype html><html><body><h1>Thank you</h1><p>Order <strong id="order-number">#${latestOrderNumber()}</strong> confirmed.</p></body></html>`);
      return;
    }

    if (method === "GET" && path === "/orders/status") {
      requests.push({ method, path });
      sendJson(res, 200, mode === "missing_order_name" ? {} : { orderNumber: latestOrderNumber() });
      return;
    }

    if (method === "POST" && path === "/admin/api/2026-10/graphql.json") {
      const key = String(req.headers["x-shopify-access-token"] ?? "");
      const body = JSON.parse(await readBody(req)) as { query?: string };
      const operation = body.query?.includes("TourPreCheckoutOrders") ? "adminPreCheckoutOrders" : "adminOrders";
      requests.push({ method, path, authHeader: key, operation });
      if (key !== expectedAdminKey) {
        sendJson(res, 401, { errors: "[API] Invalid API key or access token" });
        return;
      }
      sendJson(res, 200, {
        data: {
          orders: {
            nodes: orders,
          },
        },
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
  test("completes Steps 1-4 without ARCHWAY_OWNER_KEY, prints Step 5 hint, exits 0, and leaks zero secrets", async () => {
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
      assert.match(run.stdout, /ARCHWAY_OWNER_KEY=<cmk_\.\.\.> node examples\/tour\.ts/);
      assert.equal(run.stdout.includes(storefrontToken), false, "must never print storefront token");
      assert.doesNotMatch(run.stdout, /[\u2013\u2014]/, "no en or em dashes");
      assert.deepEqual(
        mock.requests.map((r) => r.operation ?? r.path),
        ["/", "/ready", "catalog", "cartCreate", "cartLinesAdd", "cartDiscountCodesUpdate", "cartGiftCardCodesUpdate", "cartBuyerIdentityUpdate", "/checkouts/cn/c1-tour-token", "/orders/thanks"],
      );
    } finally {
      await mock.close();
    }
  });

  test("runs Step 5 Admin GraphQL check when ARCHWAY_OWNER_KEY is set, prints cost, order ID, and Merchant Admin link, and never prints key", async () => {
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
      assert.match(run.stdout, /Order ID\s+gid:\/\/shopify\/Order\/500001/);
      assert.match(run.stdout, /Merchant UI\s+http:\/\/127\.0\.0\.1:3713\/orders\/1042/);
      assert.equal(run.stdout.includes(ownerKey), false, "must never print ARCHWAY_OWNER_KEY");
      assert.equal(run.stderr.includes(ownerKey), false, "must never print ARCHWAY_OWNER_KEY to stderr");
      assert.equal(run.stdout.includes(storefrontToken), false, "must never print storefront token");
      assert.ok(mock.requests.some((r) => r.operation === "adminOrders" && r.authHeader === ownerKey));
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

  test("handles depleted DEMO-GIFT-CARD-2026 gracefully (empty appliedGiftCards) with reset instructions and exit 0", async () => {
    const mock = await startMockEngine("depleted_empty");
    try {
      const run = await runScript(TOUR_SCRIPT, [], {
        ARCHWAY_API_URL: mock.baseUrl,
        ADMIN_BASE_URL: "http://127.0.0.1:3713",
      });
      assert.equal(run.code, 0, run.stderr);
      assert.equal(run.stderr, "");
      assert.match(run.stdout, /DEMO-GIFT-CARD-2026 has no remaining balance/);
      assert.match(run.stdout, /4\. Checkout\s+skipped/);
      assert.match(run.stdout, /http:\/\/127\.0\.0\.1:3713\/gift-cards/);
      assert.match(run.stdout, /docker compose down -v && \.\/scripts\/quickstart\.sh/);
      assert.equal(mock.requests.some((r) => r.path.startsWith("/checkouts/")), false);
    } finally {
      await mock.close();
    }
  });

  test("handles partially spent DEMO-GIFT-CARD-2026 (503 checkout fallback) gracefully with exit 0", async () => {
    const mock = await startMockEngine("depleted_partial_503");
    try {
      const run = await runScript(TOUR_SCRIPT, [], {
        ARCHWAY_API_URL: mock.baseUrl,
        ADMIN_BASE_URL: "http://127.0.0.1:3713",
      });
      assert.equal(run.code, 0, run.stderr);
      assert.equal(run.stderr, "");
      assert.match(run.stdout, /4\. Checkout\s+skipped.*only covered 10\.00 CAD/);
      assert.match(run.stdout, /Settings -> Payments/);
    } finally {
      await mock.close();
    }
  });

  test("does not fetch an external 303 redirect (e.g. Stripe Hosted Checkout), skips order claim and Step 5, and exits 0", async () => {
    const ownerKey = "cmk_owner_redirect_guard_secret";
    const stripeMock = await startMockEngine("external_redirect_303", ownerKey, "https://checkout.stripe.com/c/pay/cs_test_123");
    try {
      const run = await runScript(TOUR_SCRIPT, [], {
        ARCHWAY_API_URL: stripeMock.baseUrl,
        ADMIN_BASE_URL: "http://127.0.0.1:3713",
        ARCHWAY_OWNER_KEY: ownerKey,
      });
      assert.equal(run.code, 0, run.stderr);
      assert.equal(run.stderr, "");
      assert.match(run.stdout, /4\. Checkout\s+hosted payment redirect \(HTTP 303; payment provider is configured on this server\)/);
      assert.match(run.stdout, new RegExp(`Checkout URL\\s+${stripeMock.baseUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/checkouts/cn/c1-tour-token`));
      assert.doesNotMatch(run.stdout, /\$0 order placed/);
      assert.doesNotMatch(run.stdout, /Thank-you URL/);
      assert.doesNotMatch(run.stdout, /checkout\.stripe\.com/);
      assert.doesNotMatch(run.stdout, /5\. Admin API\s+Order/);
      assert.equal(stripeMock.requests.some((r) => r.path === "/orders/thanks"), false);
      assert.equal(stripeMock.requests.some((r) => r.operation === "adminOrders"), false);
    } finally {
      await stripeMock.close();
    }

    let trapHits = 0;
    const trapServer = createServer((_req, res) => {
      trapHits++;
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<strong id="order-number">#9999</strong>`);
    });
    await new Promise<void>((resolve) => trapServer.listen(0, "127.0.0.1", resolve));
    const trapAddress = trapServer.address();
    assert.ok(trapAddress && typeof trapAddress === "object");
    const trapUrl = `http://127.0.0.1:${trapAddress.port}/orders/thanks?session_id=free_cross_origin_trap`;
    const crossOriginMock = await startMockEngine("external_redirect_303", ownerKey, trapUrl);
    try {
      const run = await runScript(TOUR_SCRIPT, [], {
        ARCHWAY_API_URL: crossOriginMock.baseUrl,
        ADMIN_BASE_URL: "http://127.0.0.1:3713",
      });
      assert.equal(run.code, 0, run.stderr);
      assert.equal(trapHits, 0, "must never fetch a cross-origin redirect target");
      assert.doesNotMatch(run.stdout, /\$0 order placed/);
      assert.match(run.stdout, /payment provider is configured on this server/);
    } finally {
      await crossOriginMock.close();
      trapServer.closeAllConnections();
      await new Promise<void>((resolve, reject) => trapServer.close((err) => (err ? reject(err) : resolve())));
    }
  });

  test("strict mode (--strict and TOUR_STRICT=1) verifies a newly created order ID, total, and currency across pre-shipping, full-cart, and $0 free orders", async () => {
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
      assert.match(viaFlag.stdout, /5\. Admin API\s+Order #1042\s+27\.50 CAD\s+PAID/);
      assert.match(viaFlag.stdout, /Order ID\s+gid:\/\/shopify\/Order\/500001/);
      assert.equal(viaFlag.stdout.includes(ownerKey), false);
      const ops = mock.requests.map((r) => r.operation ?? r.path);
      assert.ok(ops.indexOf("adminPreCheckoutOrders") > 0 && ops.indexOf("adminPreCheckoutOrders") < ops.indexOf("/checkouts/cn/c1-tour-token"));

      const viaEnv = await runScript(TOUR_SCRIPT, [], {
        ARCHWAY_API_URL: mock.baseUrl,
        ADMIN_BASE_URL: "http://127.0.0.1:3713",
        ARCHWAY_OWNER_KEY: ownerKey,
        TOUR_STRICT: "1",
      });
      assert.equal(viaEnv.code, 0, viaEnv.stderr);
      assert.match(viaEnv.stdout, /5\. Admin API\s+Order #1043\s+27\.50 CAD\s+PAID/);
      assert.match(viaEnv.stdout, /Order ID\s+gid:\/\/shopify\/Order\/500002/);
    } finally {
      await mock.close();
    }

    const realShippingMock = await startMockEngine("real_engine_shipping", ownerKey);
    try {
      const run = await runScript(TOUR_SCRIPT, ["--strict"], {
        ARCHWAY_API_URL: realShippingMock.baseUrl,
        ADMIN_BASE_URL: "http://127.0.0.1:3713",
        ARCHWAY_OWNER_KEY: ownerKey,
      });
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /3\. Cart\s+1 item, WELCOME10 applied, gift card \.\.\.2026 \(-22\.50 CAD, 77\.50 CAD left\)/);
      assert.match(run.stdout, /5\. Admin API\s+Order #1042\s+27\.50 CAD\s+PAID/);
      assert.match(run.stdout, /Order ID\s+gid:\/\/shopify\/Order\/500001/);
    } finally {
      await realShippingMock.close();
    }

    const freeMock = await startMockEngine("free_zero_order", ownerKey);
    try {
      const run = await runScript(TOUR_SCRIPT, ["--strict"], {
        ARCHWAY_API_URL: freeMock.baseUrl,
        ADMIN_BASE_URL: "http://127.0.0.1:3713",
        ARCHWAY_OWNER_KEY: ownerKey,
      });
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /5\. Admin API\s+Order #1042\s+0\.00 CAD\s+PAID/);
      assert.match(run.stdout, /Order ID\s+gid:\/\/shopify\/Order\/500001/);
    } finally {
      await freeMock.close();
    }
  });

  test("strict mode fails closed on non-200 /ready, skipped checkout, missing order number, missing owner key, pre-existing orders, missing ID, or financial mismatches", async () => {
    const ownerKey = "cmk_strict_fail_owner_key";
    const cases: { name: string; mode: MockMode; withOwnerKey: boolean; expectedError: RegExp; useEnv?: boolean }[] = [
      { name: "ready 404", mode: "ready_404", withOwnerKey: true, expectedError: /GET \/ready answered HTTP 404/ },
      { name: "ready missing ok=true", mode: "ready_not_ok", withOwnerKey: true, expectedError: /readiness check did not return ok=true/ },
      { name: "depleted gift card skips checkout", mode: "depleted_empty", withOwnerKey: true, expectedError: /Strict mode requires \$0 checkout completion, but checkout was skipped/ },
      { name: "503 partial gift card skips checkout", mode: "depleted_partial_503", withOwnerKey: true, expectedError: /hosted checkout answered HTTP 503/, useEnv: true },
      { name: "external redirect instead of $0 order", mode: "external_redirect_303", withOwnerKey: true, expectedError: /redirect to \/orders\/thanks\?session_id=free_/ },
      { name: "HTTP 200 hosted payment page instead of $0 order", mode: "checkout_200_html", withOwnerKey: true, expectedError: /rendered HTTP 200 instead of redirecting/ },
      { name: "missing order number on thank-you and status", mode: "missing_order_name", withOwnerKey: true, expectedError: /requires an order number/ },
      { name: "missing owner key skips Admin verification", mode: "happy", withOwnerKey: false, expectedError: /requires ARCHWAY_OWNER_KEY/ },
      { name: "Admin GraphQL returns a different order (no fallback to nodes[0])", mode: "admin_order_mismatch", withOwnerKey: true, expectedError: /Admin GraphQL did not return order #1042 \(returned: #1001\)/ },
      { name: "pre-existing order already present before checkout", mode: "preexisting_order", withOwnerKey: true, expectedError: /newly created order, but #1042 \(gid:\/\/shopify\/Order\/500001\) already existed/ },
      { name: "pre-existing order ID reused on a new order name", mode: "preexisting_order_id_reused", withOwnerKey: true, expectedError: /newly created order, but #1042 \(gid:\/\/shopify\/Order\/500001\) already existed/ },
      { name: "missing order ID in Admin GraphQL response", mode: "missing_order_id", withOwnerKey: true, expectedError: /non-empty Admin GraphQL order ID for #1042/ },
      { name: "currency mismatch in Admin GraphQL response", mode: "currency_mismatch", withOwnerKey: true, expectedError: /currency CAD, got USD/ },
      { name: "amount mismatch in Admin GraphQL response", mode: "amount_mismatch", withOwnerKey: true, expectedError: /total 27\.50 CAD, got 99\.99 CAD/ },
      { name: "zero total mismatch when gift card funded cart", mode: "amount_zero_mismatch", withOwnerKey: true, expectedError: /total 27\.50 CAD, got 0\.00 CAD/ },
      { name: "unsettled financial status in Admin GraphQL response", mode: "financial_status_pending", withOwnerKey: true, expectedError: /financial status PAID, got PENDING/ },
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
        assert.equal(run.stdout.includes(ownerKey), false, `${c.name}: must never leak owner key to stdout`);
      } finally {
        await mock.close();
      }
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
