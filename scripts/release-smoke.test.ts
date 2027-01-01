import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfirmationForm, runReleaseSmoke, type ReleaseSmokeResult } from "./release-smoke.ts";

const SCRIPT = fileURLToPath(new URL("./release-smoke.ts", import.meta.url));
const TOKEN = "cmk_smoke_token";
const ORG = "00000000-0000-4000-8000-000000000001";
const GIFT_CARD_UUID = "00000000-0000-4000-8000-000000000042";
const GIFT_CARD_GID = "gid://shopify/GiftCard/4200000000001";

type Mode = {
  health?: number;
  ready?: number;
  discovery?: number;
  apiVersion?: string;
  playground?: number;
  playgroundHtml?: string;
  adminUi?: "ok" | "sign-in" | "offsite" | "500";
  review?: 200 | 503 | 303;
  confirmToken?: "present" | "missing" | "empty";
  adminOrders?: "match" | "unrelated" | "none";
  financialStatus?: string | null;
  postRefundFinancialStatus?: string | null;
  orgId?: string;
  catalogCurrency?: string;
  orderTotal?: string;
  orderShipping?: string;
  orderTax?: string;
  orderCurrency?: string;
  cartGiftCardAmount?: string;
  cartGiftCardCurrency?: string;
  cartDueAmount?: string;
  omitCartTotalAmount?: boolean;
  omitPaymentTransactions?: boolean;
  emptyPaymentTransactions?: boolean;
  gcTxStatus?: string | null;
  omitGcTxStatus?: boolean;
  omitGcTxCurrency?: boolean;
  omitGcTxAmount?: boolean;
  giftCardDebitMinor?: string;
  giftCardDebitCurrency?: string;
  giftCardSaleCount?: number;
  initialGiftCardBalance?: string;
  giftCardIdOverride?: string;
  actualPurchaseDebit?: string;
  preRefundExtraDebit?: string;
  cartReportedBalanceOverride?: string;
  refundAmount?: string;
  refundCurrency?: string;
  refundDelta?: string;
  giftCardRestoreDelta?: string;
};

type Mock = { url: string; hits: string[]; refundKeys: string[]; close: () => Promise<void> };

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

const json = (res: ServerResponse, status: number, payload: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
};

async function startMock(mode: Mode = {}): Promise<Mock> {
  const hits: string[] = [];
  const refundKeys: string[] = [];
  let url = "";
  let refunded = 0;
  let cartOpen = false;
  let giftCardReadCountAfterConfirm = 0;
  const orderTotal = Number(mode.orderTotal ?? "20.0");
  const orderCurrency = mode.orderCurrency ?? "CAD";
  const catalogCurrency = mode.catalogCurrency ?? orderCurrency;
  let giftCardBalance = Number(mode.initialGiftCardBalance ?? "100");
  const status = mode.financialStatus === undefined ? "PAID" : mode.financialStatus;

  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    hits.push(`${req.method} ${path}`);
    const accept = req.headers.accept ?? "";

    if (path === "/health") return json(res, mode.health ?? 200, { ok: true });
    if (path === "/ready") return json(res, mode.ready ?? 200, { ok: true });
    if (path === "/" && req.method === "GET" && accept.includes("json")) {
      if ((mode.discovery ?? 200) !== 200) return json(res, mode.discovery!, { error: "nope" });
      return json(res, 200, {
        service: "archway-commerce",
        apiVersion: mode.apiVersion ?? "2026-10",
        endpoints: { storefrontGraphql: "/api/2026-10/graphql.json", adminGraphql: "/admin/api/2026-10/graphql.json" },
      });
    }
    if (path === "/playground") {
      if ((mode.playground ?? 200) !== 200) return json(res, mode.playground!, { error: "not found" });
      res.writeHead(200, { "content-type": "text/html" });
      return void res.end(mode.playgroundHtml ?? "<html><title>Archway Commerce GraphQL Playground</title></html>");
    }
    if (path === "/admin-ui") {
      const ui = mode.adminUi ?? "ok";
      if (ui === "sign-in") { res.writeHead(303, { location: "/sign-in" }); return void res.end(); }
      if (ui === "offsite") { res.writeHead(302, { location: "https://evil.example/sign-in" }); return void res.end(); }
      if (ui === "500") { res.writeHead(500); return void res.end(); }
      res.writeHead(200, { "content-type": "text/html" });
      return void res.end("<html>admin</html>");
    }
    if (path === "/admin/v1/me") return json(res, 200, { orgId: mode.orgId ?? ORG });
    if (/^\/admin\/v1\/orgs\/[^/]+\/orders\/101$/.test(path) && req.method === "GET") {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(res, 401, { error: "unauthorized" });
      if (mode.adminOrders === "none") return json(res, 404, { error: "order not found" });
      if (mode.adminOrders === "unrelated") {
        return json(res, 200, { order: { id: "ord-999", legacyId: "999", name: "#999" }, paymentTransactions: [] });
      }
      if (mode.omitPaymentTransactions) {
        return json(res, 200, { order: { id: "ord-101", legacyId: "101", name: "#101" } });
      }
      if (mode.emptyPaymentTransactions) {
        return json(res, 200, { order: { id: "ord-101", legacyId: "101", name: "#101" }, paymentTransactions: [] });
      }
      const gcTx: Record<string, unknown> = {
        provider: "gift_card",
        giftCardId: mode.giftCardIdOverride ?? GIFT_CARD_UUID,
        kind: "sale",
      };
      if (!mode.omitGcTxStatus) gcTx.status = mode.gcTxStatus === undefined ? "succeeded" : mode.gcTxStatus;
      if (!mode.omitGcTxAmount) gcTx.amountMinor = mode.giftCardDebitMinor ?? String(Math.round(orderTotal * 100));
      if (!mode.omitGcTxCurrency) gcTx.currency = mode.giftCardDebitCurrency ?? orderCurrency;
      const saleCount = mode.giftCardSaleCount ?? 1;
      return json(res, 200, {
        order: { id: "ord-101", legacyId: "101", name: "#101" },
        paymentTransactions: Array.from({ length: saleCount }, () => ({ ...gcTx })),
      });
    }

    if (path === "/api/2026-10/graphql.json") {
      const { query } = JSON.parse(await body(req)) as { query: string };
      if (query.includes("cartLinesAdd")) cartOpen = true;
      const cartGiftCardAmount = mode.cartGiftCardAmount ?? orderTotal.toFixed(2);
      const cartGiftCardCurrency = mode.cartGiftCardCurrency ?? catalogCurrency;
      const cartBalance = mode.cartReportedBalanceOverride ?? (giftCardBalance - Number(cartGiftCardAmount)).toFixed(2);
      const cart = {
        id: "gid://shopify/Cart/1",
        checkoutUrl: `${url}/checkouts/cn/abc`,
        totalQuantity: cartOpen ? 1 : 0,
        cost: mode.omitCartTotalAmount ? null : { totalAmount: { amount: mode.cartDueAmount ?? "0.00", currencyCode: catalogCurrency } },
        discountCodes: [{ code: "WELCOME10", applicable: true }],
        appliedGiftCards: [{
          lastCharacters: "2026",
          amountUsed: { amount: cartGiftCardAmount, currencyCode: cartGiftCardCurrency },
          balance: { amount: cartBalance, currencyCode: catalogCurrency },
        }],
      };
      if (query.includes("SmokeCatalog")) {
        return json(res, 200, { data: {
          shop: { paymentSettings: { countryCode: "CA" } },
          products: { nodes: [{ title: "Tee", variants: { nodes: [{ id: "gid://shopify/ProductVariant/1", availableForSale: true, price: { amount: orderTotal.toFixed(2), currencyCode: catalogCurrency } }] } }] },
        } });
      }
      const field = /(cart[A-Za-z]+)\(/.exec(query)?.[1] ?? "cartCreate";
      return json(res, 200, { data: { [field]: { cart, userErrors: [] } } });
    }

    if (path === "/checkouts/cn/abc" && req.method === "GET") {
      if (mode.review === 503) { res.writeHead(503, { "content-type": "text/html" }); return void res.end("<p>no payment provider</p>"); }
      if (mode.review === 303) { res.writeHead(303, { location: "/orders/thanks?session_id=free_1" }); return void res.end(); }
      res.writeHead(200, { "content-type": "text/html", "set-cookie": "chk=abc123; Path=/; HttpOnly" });
      const hidden = mode.confirmToken === "missing"
        ? `<input name="other_field" type="hidden" value="x">`
        : mode.confirmToken === "empty"
          ? `<input name="confirm_token" type="hidden" value="   ">`
          : `<input name="confirm_token" type="hidden" value="t&amp;1">`;
      return void res.end(`<html><form action='/checkouts/cn/abc/confirm' method='POST'>${hidden}<button>Place order</button></form></html>`);
    }
    if (path === "/checkouts/cn/abc/confirm" && req.method === "POST") {
      const form = new URLSearchParams(await body(req));
      const good = req.headers.origin === url && req.headers.cookie === "chk=abc123" && form.get("confirm_token") === "t&1"
        && (req.headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded");
      if (!good) { res.writeHead(403); return void res.end(); }
      const purchaseDebit = mode.actualPurchaseDebit !== undefined
        ? Number(mode.actualPurchaseDebit)
        : orderTotal * (mode.giftCardSaleCount ?? 1);
      giftCardBalance -= purchaseDebit;
      res.writeHead(303, { location: "/orders/thanks?session_id=free_1" });
      return void res.end();
    }
    if (path === "/orders/thanks") {
      res.writeHead(200, { "content-type": "text/html" });
      return void res.end(`<html><p>Order <strong id="order-number">#101</strong></p></html>`);
    }

    if (path === "/admin/api/2026-10/graphql.json") {
      if (req.headers["x-shopify-access-token"] !== TOKEN) return json(res, 401, { errors: "unauthorized" });
      const { query, variables } = JSON.parse(await body(req)) as { query: string; variables?: Record<string, unknown> };
      if (query.includes("orders(")) {
        return json(res, 400, { errors: [{ message: "bounded orders() list scan must not be used" }] });
      }
      if (query.includes("refundCreate")) {
        const hasDirective = /refundCreate\s*\([^)]*\)\s*@idempotent\s*\(\s*key\s*:\s*\$key\s*\)/.test(query);
        const key = variables?.key;
        const headerKey = req.headers["idempotency-key"];
        if (!hasDirective || typeof key !== "string" || !key.trim()) {
          return json(res, 200, { errors: [{ message: "refundCreate requires @idempotent(key: ...).", extensions: { code: "BAD_USER_INPUT" } }] });
        }
        if (headerKey !== undefined && headerKey !== key) {
          return json(res, 200, { errors: [{ message: "Conflicting idempotency keys.", extensions: { code: "BAD_USER_INPUT" } }] });
        }
        refundKeys.push(key);
        const appliedRefund = Number(mode.refundAmount ?? orderTotal.toFixed(2));
        const appliedCurrency = mode.refundCurrency ?? orderCurrency;
        refunded += appliedRefund;
        const restore = mode.giftCardRestoreDelta !== undefined ? Number(mode.giftCardRestoreDelta) : appliedRefund;
        giftCardBalance += restore;
        return json(res, 200, {
          data: {
            refundCreate: {
              refund: { totalRefundedSet: { shopMoney: { amount: appliedRefund.toFixed(2), currencyCode: appliedCurrency } } },
              userErrors: [],
            },
          },
        });
      }
      if (query.includes("SmokeGiftCardById")) {
        const reqId = String(variables?.id ?? "");
        const knownId = reqId === `gid://shopify/GiftCard/${GIFT_CARD_UUID}` || reqId === GIFT_CARD_GID;
        if (!knownId) {
          return json(res, 200, { data: { giftCard: null } });
        }
        giftCardReadCountAfterConfirm++;
        if (giftCardReadCountAfterConfirm === 2 && mode.preRefundExtraDebit !== undefined) {
          giftCardBalance -= Number(mode.preRefundExtraDebit);
        }
        return json(res, 200, {
          data: {
            giftCard: {
              id: GIFT_CARD_GID,
              lastCharacters: "2026",
              balance: { amount: giftCardBalance.toFixed(2), currencyCode: catalogCurrency },
            },
          },
        });
      }
      if (query.includes("SmokeGiftCards")) {
        return json(res, 200, {
          data: {
            giftCards: {
              nodes: [{
                id: GIFT_CARD_GID,
                lastCharacters: "2026",
                balance: { amount: giftCardBalance.toFixed(2), currencyCode: catalogCurrency },
              }],
            },
          },
        });
      }
      if (query.includes("SmokeOrder")) {
        const shown = refunded + Number(mode.refundDelta ?? 0) * (refunded > 0 ? 1 : 0);
        const currentStatus = refunded > 0
          ? (mode.postRefundFinancialStatus === undefined ? "REFUNDED" : mode.postRefundFinancialStatus)
          : status;
        return json(res, 200, {
          data: {
            order: {
              id: String(variables?.id ?? "gid://shopify/Order/101"),
              name: "#101",
              displayFinancialStatus: currentStatus,
              totalPriceSet: { shopMoney: { amount: orderTotal.toFixed(2), currencyCode: orderCurrency } },
              totalShippingPriceSet: { shopMoney: { amount: Number(mode.orderShipping ?? "0").toFixed(2), currencyCode: orderCurrency } },
              totalTaxSet: { shopMoney: { amount: Number(mode.orderTax ?? "0").toFixed(2), currencyCode: orderCurrency } },
              totalRefundedSet: { shopMoney: { amount: shown.toFixed(2), currencyCode: orderCurrency } },
              lineItems: { nodes: [{ id: "gid://shopify/LineItem/1", quantity: 1 }] },
            },
          },
        });
      }
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, hits, refundKeys, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

const open: Mock[] = [];
after(async () => { await Promise.all(open.map((m) => m.close())); });

async function smoke(mode: Mode, extra: { withRefund?: boolean; orgId?: string } = {}): Promise<{ result: ReleaseSmokeResult; mock: Mock }> {
  const mock = await startMock(mode);
  open.push(mock);
  const result = await runReleaseSmoke({
    apiUrl: mock.url,
    adminUrl: `${mock.url}/admin-ui`,
    adminToken: TOKEN,
    storefrontToken: "tok",
    giftCardCode: "DEMO-GIFT-CARD-2026",
    discountCode: "WELCOME10",
    withRefund: extra.withRefund ?? false,
    orgId: extra.orgId,
    timeoutMs: 5000,
  });
  return { result, mock };
}

const byName = (r: ReleaseSmokeResult, name: string) => r.checks.find((c) => c.name === name);

function assertFailsAt(r: ReleaseSmokeResult, name: string, pattern: RegExp) {
  assert.equal(r.ok, false);
  const c = byName(r, name);
  assert.ok(c, `check ${name} recorded`);
  assert.equal(c.ok, false);
  assert.match(c.detail, pattern);
  assert.ok(r.checks.every((x) => x.ok || x.name === name || /^skipped/.test(x.detail) || !x.ok), "others ok or skipped");
}

describe("happy path", () => {
  test("review -> confirm -> thanks -> exact direct admin lookup by id", async () => {
    const { result, mock } = await smoke({});
    assert.deepEqual(result.checks.filter((c) => !c.ok), []);
    assert.equal(result.ok, true);
    assert.equal(result.orderName, "#101");
    assert.equal(result.financialStatus, "PAID");
    assert.ok(mock.hits.indexOf("GET /checkouts/cn/abc") < mock.hits.indexOf("POST /checkouts/cn/abc/confirm"));
    assert.ok(mock.hits.includes("GET /orders/thanks"));
    assert.ok(mock.hits.includes(`GET /admin/v1/orgs/${ORG}/orders/101`));
  });

  test("with refund and org id verifies exact refund total, currency, REFUNDED status, and gift card balance restoration", async () => {
    const { result, mock } = await smoke({}, { withRefund: true, orgId: ORG });
    assert.deepEqual(result.checks.filter((c) => !c.ok), []);
    assert.equal(result.financialStatus, "REFUNDED");
    assert.match(byName(result, "refund")!.detail, /refunded 20\.00 CAD, order delta 20, status REFUNDED, gift card \.\.\.2026 restored by 20 CAD/);
    assert.equal(mock.refundKeys.length, 1);
    assert.ok(mock.refundKeys[0].trim().length > 0);
    assert.ok(byName(result, "admin-org"));
  });

  test("checkout-added shipping (22.50 CAD cart + 5.00 CAD shipping = 27.50 CAD order) passes and verifies full 27.50 CAD debit and refund", async () => {
    const { result } = await smoke(
      {
        orderTotal: "27.50",
        orderShipping: "5.00",
        orderTax: "0.00",
        orderCurrency: "CAD",
        cartGiftCardAmount: "22.50",
        cartGiftCardCurrency: "CAD",
        giftCardDebitMinor: "2750",
        giftCardDebitCurrency: "CAD",
        refundAmount: "27.50",
        refundCurrency: "CAD",
      },
      { withRefund: true, orgId: ORG },
    );
    assert.deepEqual(result.checks.filter((c) => !c.ok), []);
    assert.equal(result.ok, true);
    assert.equal(result.financialStatus, "REFUNDED");
    assert.match(byName(result, "refund")!.detail, /refunded 27\.50 CAD, order delta 27\.5, status REFUNDED, gift card \.\.\.2026 restored by 27\.5 CAD/);
  });

  test("post-tour.ts balance (72.50 CAD pre-purchase, 22.50 CAD cart + 5.00 CAD shipping = 27.50 CAD debit -> 45.00 CAD -> 72.50 CAD) resolves UUID giftCardId to legacy GID and passes", async () => {
    const { result } = await smoke(
      {
        initialGiftCardBalance: "72.50",
        orderTotal: "27.50",
        orderShipping: "5.00",
        orderTax: "0.00",
        orderCurrency: "CAD",
        cartGiftCardAmount: "22.50",
        cartGiftCardCurrency: "CAD",
        giftCardDebitMinor: "2750",
        giftCardDebitCurrency: "CAD",
        refundAmount: "27.50",
        refundCurrency: "CAD",
      },
      { withRefund: true, orgId: ORG },
    );
    assert.deepEqual(result.checks.filter((c) => !c.ok), []);
    assert.equal(result.ok, true);
    assert.equal(result.financialStatus, "REFUNDED");
    assert.match(
      byName(result, "refund")!.detail,
      /refunded 27\.50 CAD, order delta 27\.5, status REFUNDED, gift card \.\.\.2026 restored by 27\.5 CAD \(round-trip 72\.5 -> 45 -> 72\.5 CAD\)/,
    );
  });
});

describe("failures", () => {
  test("Astra false-positive (a): confirmation form lacking confirm_token or with empty confirm_token fails hard", async () => {
    const missing = await smoke({ confirmToken: "missing" });
    assertFailsAt(missing.result, "checkout-review", /confirm_token/);
    assert.ok(!missing.mock.hits.includes("POST /checkouts/cn/abc/confirm"));

    const empty = await smoke({ confirmToken: "empty" });
    assertFailsAt(empty.result, "checkout-review", /confirm_token/);
    assert.ok(!empty.mock.hits.includes("POST /checkouts/cn/abc/confirm"));
  });

  test("Astra false-positive (b): GET / discovery advertising apiVersion 2025-01 fails hard", async () => {
    const { result, mock } = await smoke({ apiVersion: "2025-01" });
    assertFailsAt(result, "discovery", /apiVersion="2025-01", expected 2026-10/);
    assert.match(byName(result, "catalog")!.detail, /^skipped/);
    assert.ok(!mock.hits.some((h) => h.includes("graphql")));
  });

  test("Astra false-positive (c): $0.01 USD refund on a $9 CAD order fails hard on currency and amount", async () => {
    const wrongBoth = await smoke(
      { orderTotal: "9.00", orderCurrency: "CAD", refundAmount: "0.01", refundCurrency: "USD" },
      { withRefund: true },
    );
    assertFailsAt(wrongBoth.result, "refund", /refund currency USD does not match order currency CAD/);

    const wrongAmount = await smoke(
      { orderTotal: "9.00", orderCurrency: "CAD", refundAmount: "0.01", refundCurrency: "CAD" },
      { withRefund: true },
    );
    assertFailsAt(wrongAmount.result, "refund", /refund amount 0\.01 CAD does not equal expected order total 9\.00 CAD/);

    const wrongCurrency = await smoke(
      { orderTotal: "9.00", orderCurrency: "CAD", refundAmount: "9.00", refundCurrency: "USD" },
      { withRefund: true },
    );
    assertFailsAt(wrongCurrency.result, "refund", /refund currency USD does not match order currency CAD/);
  });

  test("gift card balance restoration mismatch fails hard", async () => {
    const { result } = await smoke({ orderTotal: "9.00", orderCurrency: "CAD", giftCardRestoreDelta: "4.00" }, { withRefund: true });
    assertFailsAt(result, "refund", /gift card balance moved by 4 CAD, expected restoration of 9 CAD/);
  });

  test("v3 audit false-positive #1: US$0.01 applied to C$20 order fails hard on currency, amount, and debit agreement", async () => {
    const wrongCurrency = await smoke({
      orderTotal: "20.00",
      orderCurrency: "CAD",
      cartGiftCardAmount: "0.01",
      cartGiftCardCurrency: "USD",
    });
    assertFailsAt(wrongCurrency.result, "cart-gift-card", /applied currency USD does not match cart currency CAD/);
    assert.ok(!wrongCurrency.mock.hits.includes("POST /checkouts/cn/abc/confirm"));

    const wrongAmountSameCurrency = await smoke({
      orderTotal: "20.00",
      orderCurrency: "CAD",
      cartGiftCardAmount: "0.01",
      cartGiftCardCurrency: "CAD",
    });
    assertFailsAt(wrongAmountSameCurrency.result, "admin-order", /gift card applied amount 0\.01 CAD does not equal order total 20\.00 CAD/);

    const wrongOrderCurrency = await smoke({
      orderTotal: "20.00",
      catalogCurrency: "USD",
      orderCurrency: "CAD",
      cartGiftCardAmount: "20.00",
      cartGiftCardCurrency: "USD",
    });
    assertFailsAt(wrongOrderCurrency.result, "admin-order", /gift card applied currency USD does not match order currency CAD/);

    const wrongDebitTx = await smoke({
      orderTotal: "20.00",
      orderCurrency: "CAD",
      giftCardDebitMinor: "1",
      giftCardDebitCurrency: "CAD",
    });
    assertFailsAt(wrongDebitTx.result, "admin-order", /gift_card debit 1 minor does not equal order total 20\.00 CAD/);
  });

  test("v3 audit false-positive #2: fully refunded order staying PAID (or null) fails hard", async () => {
    const staysPaid = await smoke({ postRefundFinancialStatus: "PAID" }, { withRefund: true });
    assertFailsAt(staysPaid.result, "refund", /displayFinancialStatus="PAID" after full refund, expected REFUNDED/);

    const nullAfterRefund = await smoke({ postRefundFinancialStatus: null }, { withRefund: true });
    assertFailsAt(nullAfterRefund.result, "refund", /displayFinancialStatus=null after full refund, expected REFUNDED/);
  });

  test("v4 audit adversarial #1: two C$20 gift_card sale debits on one C$20 order + one C$20 refund fails hard on duplicate debit", async () => {
    const duplicate = await smoke(
      { orderTotal: "20.00", orderCurrency: "CAD", giftCardSaleCount: 2 },
      { withRefund: true },
    );
    assertFailsAt(duplicate.result, "admin-order", /2 gift_card sale transactions, expected exactly 1/);
  });

  test("v4 audit adversarial #2: single C$20 REST sale but C$40 actual gift card balance drop (leaving C$60 before refund and C$80 after) fails hard on pre-purchase balance mismatch", async () => {
    const withoutRefund = await smoke(
      { orderTotal: "20.00", orderCurrency: "CAD", actualPurchaseDebit: "40.00" },
      { withRefund: false },
    );
    assertFailsAt(withoutRefund.result, "admin-order", /gift card balance after purchase is 60 CAD, expected 80 CAD/);

    const withRefund = await smoke(
      { orderTotal: "20.00", orderCurrency: "CAD", actualPurchaseDebit: "40.00" },
      { withRefund: true },
    );
    assertFailsAt(withRefund.result, "admin-order", /gift card balance after purchase is 60 CAD, expected 80 CAD/);

    const delayedDriftBeforeRefund = await smoke(
      { orderTotal: "20.00", orderCurrency: "CAD", preRefundExtraDebit: "20.00" },
      { withRefund: true },
    );
    assertFailsAt(delayedDriftBeforeRefund.result, "refund", /gift card balance before refund is 60 CAD, expected 80 CAD/);

    const storefrontBalanceMismatch = await smoke(
      { orderTotal: "20.00", orderCurrency: "CAD", cartReportedBalanceOverride: "70.00" },
      { withRefund: false },
    );
    assertFailsAt(storefrontBalanceMismatch.result, "checkout-confirm", /pre-purchase gift card balance 100 CAD does not match storefront cart balance \+ applied \(90 CAD\)/);
  });

  test("optional-guard loopholes fail closed: missing cart.cost.totalAmount, omitted paymentTransactions, or missing gcTx fields", async () => {
    const missingTotalAmount = await smoke({ omitCartTotalAmount: true });
    assertFailsAt(missingTotalAmount.result, "cart-gift-card", /lacks cost\.totalAmount/);
    assert.ok(!missingTotalAmount.mock.hits.includes("POST /checkouts/cn/abc/confirm"));

    const omittedTxs = await smoke({ omitPaymentTransactions: true });
    assertFailsAt(omittedTxs.result, "admin-order", /omitted paymentTransactions/);

    const emptyTxs = await smoke({ emptyPaymentTransactions: true });
    assertFailsAt(emptyTxs.result, "admin-order", /no gift_card sale transaction/);

    const missingStatus = await smoke({ omitGcTxStatus: true });
    assertFailsAt(missingStatus.result, "admin-order", /gift_card transaction status=undefined, expected succeeded/);

    const pendingStatus = await smoke({ gcTxStatus: "pending" });
    assertFailsAt(pendingStatus.result, "admin-order", /gift_card transaction status="pending", expected succeeded/);

    const missingCurrency = await smoke({ omitGcTxCurrency: true });
    assertFailsAt(missingCurrency.result, "admin-order", /gift_card transaction lacks currency/);

    const missingAmount = await smoke({ omitGcTxAmount: true });
    assertFailsAt(missingAmount.result, "admin-order", /gift_card transaction lacks amountMinor/);

    const unknownGiftCardUuid = await smoke({ giftCardIdOverride: "00000000-0000-4000-8000-000000000099" });
    assertFailsAt(unknownGiftCardUuid.result, "admin-order", /not readable after purchase/);
  });

  test("GET checkoutUrl 503", async () => {
    const { result, mock } = await smoke({ review: 503 });
    assertFailsAt(result, "checkout-review", /503/);
    assert.match(byName(result, "checkout-confirm")!.detail, /^skipped/);
    assert.match(byName(result, "admin-order")!.detail, /^skipped/);
    assert.ok(!mock.hits.includes("POST /checkouts/cn/abc/confirm"));
  });

  test("GET checkoutUrl auto-redirects with 303", async () => {
    const { result } = await smoke({ review: 303 });
    assertFailsAt(result, "checkout-review", /auto-redirected/);
    assert.equal(result.orderName, null);
  });

  test("admin has only an unrelated order", async () => {
    const { result } = await smoke({ adminOrders: "unrelated" });
    assertFailsAt(result, "admin-order", /expected #101/);
  });

  test("matching order has null displayFinancialStatus", async () => {
    const { result } = await smoke({ financialStatus: null });
    assertFailsAt(result, "admin-order", /displayFinancialStatus is null/);
  });

  test("matching order is not PAID", async () => {
    const { result } = await smoke({ financialStatus: "PENDING" });
    assertFailsAt(result, "admin-order", /expected PAID/);
  });

  test("refund total that moves by a different amount fails", async () => {
    const { result } = await smoke({ refundDelta: "1" }, { withRefund: true });
    assertFailsAt(result, "refund", /moved by/);
  });

  test("admin mock rejects refundCreate without @idempotent(key: $key), empty key, or conflicting header", async () => {
    const mock = await startMock({});
    open.push(mock);
    const post = (query: string, variables: Record<string, unknown>, headerKey?: string) => fetch(`${mock.url}/admin/api/2026-10/graphql.json`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-shopify-access-token": TOKEN,
        ...(headerKey !== undefined ? { "idempotency-key": headerKey } : {}),
      },
      body: JSON.stringify({ query, variables }),
    }).then((r) => r.json() as Promise<{ errors?: { message: string; extensions?: { code?: string } }[] }>);

    const noDirective = await post(
      "mutation SmokeRefund($input: RefundInput!) { refundCreate(input: $input) { refund { totalRefundedSet { shopMoney { amount currencyCode } } } userErrors { field message } } }",
      { input: { orderId: "gid://shopify/Order/101" } },
      "key-1",
    );
    assert.match(noDirective.errors?.[0]?.message ?? "", /requires @idempotent/);
    assert.equal(noDirective.errors?.[0]?.extensions?.code, "BAD_USER_INPUT");

    const emptyKey = await post(
      "mutation SmokeRefund($input: RefundInput!, $key: String!) { refundCreate(input: $input) @idempotent(key: $key) { refund { totalRefundedSet { shopMoney { amount currencyCode } } } userErrors { field message } } }",
      { input: { orderId: "gid://shopify/Order/101" }, key: "   " },
      "   ",
    );
    assert.match(emptyKey.errors?.[0]?.message ?? "", /requires @idempotent/);

    const conflicting = await post(
      "mutation SmokeRefund($input: RefundInput!, $key: String!) { refundCreate(input: $input) @idempotent(key: $key) { refund { totalRefundedSet { shopMoney { amount currencyCode } } } userErrors { field message } } }",
      { input: { orderId: "gid://shopify/Order/101" }, key: "key-a" },
      "key-b",
    );
    assert.match(conflicting.errors?.[0]?.message ?? "", /Conflicting idempotency keys/);
  });

  test("/ready fails and the flow is skipped without side effects", async () => {
    const { result, mock } = await smoke({ ready: 500 });
    assertFailsAt(result, "ready", /HTTP 500/);
    assert.match(byName(result, "catalog")!.detail, /^skipped/);
    assert.ok(!mock.hits.some((h) => h.includes("graphql")));
  });

  test("/health fails", async () => {
    assertFailsAt((await smoke({ health: 503 })).result, "health", /HTTP 503/);
  });

  test("/playground fails", async () => {
    assertFailsAt((await smoke({ playground: 404 })).result, "playground", /HTTP 404/);
  });

  test("/playground is not the playground", async () => {
    assertFailsAt((await smoke({ playgroundHtml: "<title>Other</title>" })).result, "playground", /not the GraphQL Playground/);
  });

  test("discovery fails", async () => {
    assertFailsAt((await smoke({ discovery: 500 })).result, "discovery", /HTTP 500/);
  });

  test("admin UI redirect to a non sign-in location or off-origin", async () => {
    assertFailsAt((await smoke({ adminUi: "offsite" })).result, "admin-ui", /off-origin/);
    assertFailsAt((await smoke({ adminUi: "500" })).result, "admin-ui", /HTTP 500/);
  });

  test("admin UI redirecting to sign-in passes", async () => {
    const { result } = await smoke({ adminUi: "sign-in" });
    assert.equal(result.ok, true);
    assert.match(byName(result, "admin-ui")!.detail, /\/sign-in/);
  });

  test("wrong org id", async () => {
    const { result } = await smoke({ orgId: "00000000-0000-4000-8000-0000000000ff" }, { orgId: ORG });
    assertFailsAt(result, "admin-org", /expected/);
  });
});

describe("parseConfirmationForm", () => {
  const base = "https://shop.example/checkouts/cn/abc?x=1";

  test("varied quoting, attribute order, entities", () => {
    const html = `
      <form class=f data-x='1' action="/confirm?a=1&amp;b=2" METHOD=post>
        <input type="hidden" name="a" value="1 &amp; 2">
        <input value='it&#39;s' name='b' type='hidden'>
        <input name=c type=hidden value=plain>
        <input type="hidden" value="no-name">
        <input type="text" name="visible" value="x">
        <input type="hidden" name="empty">
      </form>
      <input type="hidden" name="outside" value="x">`;
    const form = parseConfirmationForm(html, base);
    assert.equal(form.action, "https://shop.example/confirm?a=1&b=2");
    assert.deepEqual(form.fields, [["a", "1 & 2"], ["b", "it's"], ["c", "plain"], ["empty", ""]]);
  });

  test("skips GET forms and resolves relative actions", () => {
    const html = `<form method="get" action="/search"></form><form action="confirm" method="post"><input type=hidden name=t value=&#x41;></form>`;
    const form = parseConfirmationForm(html, base);
    assert.equal(form.action, "https://shop.example/checkouts/cn/confirm");
    assert.deepEqual(form.fields, [["t", "A"]]);
  });

  test("throws without a post form or without an action", () => {
    assert.throws(() => parseConfirmationForm("<form method=get action=/x></form>", base), /no <form/);
    assert.throws(() => parseConfirmationForm("<form method=post></form>", base), /no action/);
  });
});

describe("cli", () => {
  const run = (args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH ?? "" } }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr });
    });
  });

  test("--json exits 0 on success and 1 on failure", async () => {
    const good = await startMock({});
    const bad = await startMock({ ready: 500 });
    open.push(good, bad);
    const ok = await run(["--api-url", good.url, "--admin-url", `${good.url}/admin-ui`, "--admin-token", TOKEN, "--json"]);
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    const parsed = JSON.parse(ok.stdout) as ReleaseSmokeResult;
    assert.equal(parsed.ok, true);
    assert.equal(parsed.orderName, "#101");
    assert.equal(parsed.financialStatus, "PAID");

    const failed = await run(["--api-url", bad.url, "--admin-url", `${bad.url}/admin-ui`, "--admin-token", TOKEN, "--json"]);
    assert.equal(failed.code, 1);
    assert.equal((JSON.parse(failed.stdout) as ReleaseSmokeResult).ok, false);
  });

  test("--help exits 0; a missing token exits 1", async () => {
    const help = await run(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /--with-refund/);
    const missing = await run([]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /Missing admin token/);
  });
});
