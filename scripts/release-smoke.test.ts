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

type Mode = {
  health?: number;
  ready?: number;
  discovery?: number;
  playground?: number;
  playgroundHtml?: string;
  adminUi?: "ok" | "sign-in" | "offsite" | "500";
  review?: 200 | 503 | 303;
  adminOrders?: "match" | "unrelated" | "none";
  financialStatus?: string | null;
  orgId?: string;
  refundDelta?: string;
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
        apiVersion: "2026-10",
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

    if (path === "/api/2026-10/graphql.json") {
      const { query } = JSON.parse(await body(req)) as { query: string };
      if (query.includes("cartLinesAdd")) cartOpen = true;
      const cart = {
        id: "gid://shopify/Cart/1",
        checkoutUrl: `${url}/checkouts/cn/abc`,
        totalQuantity: cartOpen ? 1 : 0,
        discountCodes: [{ code: "WELCOME10", applicable: true }],
        appliedGiftCards: [{ lastCharacters: "2026", amountUsed: { amount: "20.0", currencyCode: "CAD" } }],
      };
      if (query.includes("SmokeCatalog")) {
        return json(res, 200, { data: {
          shop: { paymentSettings: { countryCode: "CA" } },
          products: { nodes: [{ title: "Tee", variants: { nodes: [{ id: "gid://shopify/ProductVariant/1", availableForSale: true, price: { amount: "20.0", currencyCode: "CAD" } }] } }] },
        } });
      }
      const field = /(cart[A-Za-z]+)\(/.exec(query)?.[1] ?? "cartCreate";
      return json(res, 200, { data: { [field]: { cart, userErrors: [] } } });
    }

    if (path === "/checkouts/cn/abc" && req.method === "GET") {
      if (mode.review === 503) { res.writeHead(503, { "content-type": "text/html" }); return void res.end("<p>no payment provider</p>"); }
      if (mode.review === 303) { res.writeHead(303, { location: "/orders/thanks?session_id=free_1" }); return void res.end(); }
      res.writeHead(200, { "content-type": "text/html", "set-cookie": "chk=abc123; Path=/; HttpOnly" });
      return void res.end(`<html><form action='/checkouts/cn/abc/confirm' method='POST'><input name="token" type="hidden" value="t&amp;1"><button>Place order</button></form></html>`);
    }
    if (path === "/checkouts/cn/abc/confirm" && req.method === "POST") {
      const form = new URLSearchParams(await body(req));
      const good = req.headers.origin === url && req.headers.cookie === "chk=abc123" && form.get("token") === "t&1"
        && (req.headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded");
      if (!good) { res.writeHead(403); return void res.end(); }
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
      if (query.includes("SmokeOrders")) {
        const nodes = mode.adminOrders === "unrelated" ? [{ id: "gid://shopify/Order/999", name: "#999", displayFinancialStatus: "PAID" }]
          : mode.adminOrders === "none" ? []
            : [{ id: "gid://shopify/Order/999", name: "#999", displayFinancialStatus: "PAID" }, { id: "gid://shopify/Order/101", name: "#101", displayFinancialStatus: status }];
        return json(res, 200, { data: { orders: { nodes } } });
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
        refunded += 10;
        return json(res, 200, { data: { refundCreate: { refund: { totalRefundedSet: { shopMoney: { amount: "10.0", currencyCode: "CAD" } } }, userErrors: [] } } });
      }
      if (query.includes("SmokeOrder")) {
        const shown = refunded + Number(mode.refundDelta ?? 0) * (refunded > 0 ? 1 : 0);
        return json(res, 200, { data: { order: { totalRefundedSet: { shopMoney: { amount: shown.toFixed(1), currencyCode: "CAD" } }, lineItems: { nodes: [{ id: "gid://shopify/LineItem/1", quantity: 1 }] } } } });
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
  test("review -> confirm -> thanks -> exact admin match", async () => {
    const { result, mock } = await smoke({});
    assert.deepEqual(result.checks.filter((c) => !c.ok), []);
    assert.equal(result.ok, true);
    assert.equal(result.orderName, "#101");
    assert.equal(result.financialStatus, "PAID");
    assert.ok(mock.hits.indexOf("GET /checkouts/cn/abc") < mock.hits.indexOf("POST /checkouts/cn/abc/confirm"));
    assert.ok(mock.hits.includes("GET /orders/thanks"));
  });

  test("with refund and org id", async () => {
    const { result, mock } = await smoke({}, { withRefund: true, orgId: ORG });
    assert.deepEqual(result.checks.filter((c) => !c.ok), []);
    assert.match(byName(result, "refund")!.detail, /exactly 10/);
    assert.equal(mock.refundKeys.length, 1);
    assert.ok(mock.refundKeys[0].trim().length > 0);
    assert.ok(byName(result, "admin-org"));
  });
});

describe("failures", () => {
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
    assertFailsAt(result, "admin-order", /no order named #101/);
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
