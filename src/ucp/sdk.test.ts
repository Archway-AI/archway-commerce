// The proof an outside client can use these servers: the official MCP TypeScript SDK (the one in packages/mcp) connects, lists the tools and calls every one,
// over the real routes. The business profile is checked against what tools/list offers, so it advertises only what is served.
// Skipped, with the reason, when packages/mcp has no installed SDK (run pnpm install at the repository root).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { after, before, describe, test } from "node:test";
import { deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { MCP_SCOPE, UCP_ORDER_SCOPE, registerClient, shopNumber } from "../customer/clients.ts";
import { customerMcpRoutes } from "../customer/mcp.ts";
import { REDIRECT, signIn } from "../customer/test-support.ts";
import { checkouts, orders } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { ucpRoutes } from "./routes.ts";
import { TOOLS } from "./protocol.ts";
import { makeKey, signRequest } from "./signing-support.ts";
import type { TestPlatformKey } from "./signing-support.ts";

type Json = any;
const SDK = new URL("../../packages/mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/", import.meta.url);
const HOST = "http://archway.test";
const PROFILE = "https://platform-sdk.example/.well-known/ucp";
const IDEM = "22222222-2222-4222-8222-222222222222";

describe("the official MCP SDK client", { skip: existsSync(SDK) ? false : "the MCP SDK is not installed in packages/mcp" }, () => {
  let w: OrderWorld;
  let Client: any, Transport: any;
  let key: TestPlatformKey;
  let order: { id: string };
  let buyerToken = "";
  let agentToken = "";
  const called = new Set<string>();

  /** A client whose every request goes to the in-process app; `extra` adds headers (and signs, when `sign`). */
  async function connect(path: string, o: { sign?: boolean; bearer?: string } = {}) {
    const fetcher = async (input: URL | string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      if (o.bearer) headers.set("authorization", `Bearer ${o.bearer}`);
      if (o.sign && init.method === "POST") {
        headers.set("ucp-agent", `profile="${PROFILE}"`);
        headers.set("idempotency-key", IDEM);
        const body = typeof init.body === "string" ? init.body : undefined;
        const signed = signRequest({ url: String(input), body, key, headers: { "ucp-agent": `profile="${PROFILE}"`, "idempotency-key": IDEM }, contentType: headers.get("content-type") ?? "application/json" });
        for (const name of ["content-digest", "signature-input", "signature"]) headers.set(name, signed[name]);
      }
      return w.app.fetch(new Request(String(input), { ...init, headers }));
    };
    const client = new Client({ name: "sdk-proof", version: "1" });
    await client.connect(new Transport(new URL(`${HOST}${path}`), { fetch: fetcher }));
    return client;
  }
  const meta = { "ucp-agent": { profile: PROFILE }, "idempotency-key": IDEM };
  const use = async (client: any, name: string, args: Json = {}) => {
    called.add(name);
    const res = await client.callTool({ name, arguments: { meta, ...args } });
    assert.ok(!res.isError, JSON.stringify(res));
    assert.ok(res.structuredContent && typeof res.structuredContent === "object", `${name} returned structuredContent`);
    assert.deepEqual(JSON.parse(res.content[0].text), res.structuredContent, `${name}: text equals structuredContent`);
    return res.structuredContent as Json;
  };

  before(async () => {
    if (!existsSync(SDK)) return;
    Client = (await import(new URL("client/index.js", SDK).href)).Client;
    Transport = (await import(new URL("client/streamableHttp.js", SDK).href)).StreamableHTTPClientTransport;
    w = await orderWorld("sdk");
    w.app.route("/", ucpRoutes(w.db, { publicUrl: HOST, storefrontUrl: "http://store.test", checkoutOrigin: "http://store.test", orgId: w.shop.orgId }, { publicUrl: HOST, storefrontUrl: "http://store.test", checkoutOrigin: "http://store.test", checkoutUi: "elements", tag: { env: "local", host: new URL(HOST).host } }, undefined, undefined, { secret: w.c.deps.secret, now: w.c.deps.now }));
    w.app.route("/", customerMcpRoutes(w.db, w.c.deps, { orgId: w.shop.orgId }));
    key = makeKey("sdk-2026");
    const reg = await w.admin("POST", "/ucp/platforms", { name: "SDK platform", profileUrl: PROFILE, keys: [key.publicJwk] });
    assert.equal(reg.status, 201, JSON.stringify(reg.json));
    // One order, from a cart this platform made (signed), placed by a signed-in buyer.
    const client = await registerClient(w.db, w.shop.orgId, { redirectUris: [REDIRECT], scopes: ["openid", "email", "customer-account-api:full", MCP_SCOPE, UCP_ORDER_SCOPE] });
    const creds = { clientId: client.clientId, clientSecret: client.clientSecret!, shop: shopNumber(w.shop.orgId) };
    const scope = ["openid", "email", MCP_SCOPE, UCP_ORDER_SCOPE].join(" ");
    buyerToken = (await signIn(w.c, creds, "buyer@example.com", { scope })).tokens.access_token;
    agentToken = buyerToken;
    const signedClient = await connect("/api/ucp/mcp", { sign: true });
    const cart = (await signedClient.callTool({ name: "create_cart", arguments: { meta, cart: { line_items: [{ item: { id: w.shop.B.gid }, quantity: 1 }] } } })).structuredContent as Json;
    await signedClient.close();
    const m = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cart.id)!;
    assert.ok([200, 303].includes((await w.app.request(`/checkout/${m[1]}?key=${m[2]}`)).status));
    const [checkout] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.status, "open")));
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: checkout.id, orgId: w.shop.orgId, sessionId: checkout.stripeSessionId!, amountTotal: Number(checkout.totalMinor), paymentStatus: "paid", email: "buyer@example.com", paymentIntent: "pi_sdk_1" }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [row] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, checkout.stripeSessionId!)));
    order = { id: `gid://shopify/Order/${row.legacyId}` };
  });
  after(async () => { if (w) await w.done(); });

  test("the profile advertises the capabilities tools/list serves, and nothing else", async () => {
    const client = await connect("/api/ucp/mcp");
    const { tools } = await client.listTools();
    const profile = (await (await w.app.request("/.well-known/ucp")).json() as Json).ucp;
    assert.deepEqual(tools.map((t: Json) => t.name).sort(), TOOLS.map((t) => t.name).sort());
    const served = new Set(TOOLS.map((t) => t.cap));
    // Extensions (FD2's fulfillment, discount, buyer consent) extend a served capability and have no tool of their own.
    const advertised = Object.keys(profile.capabilities)
      .filter((c) => c !== "dev.ucp.common.identity_linking" && !profile.capabilities[c].some((v: Json) => v.extends));
    assert.deepEqual(advertised.sort(), [...served].sort());
    for (const service of Object.values(profile.services).flat() as Json[]) assert.equal(service.endpoint, `${HOST}/api/ucp/mcp`);
    // Every advertised capability has at least one tool, and every tool belongs to one advertised capability.
    for (const tool of TOOLS) assert.ok(profile.capabilities[tool.cap], `${tool.name} is under an advertised capability`);
    assert.ok(tools.every((t: Json) => t.inputSchema.type === "object"));
    await client.close();
  });

  test("UCP: an SDK client lists and calls every tool", async () => {
    const client = await connect("/api/ucp/mcp");
    const { tools } = await client.listTools();
    const found = await use(client, "search_catalog", { catalog: { query: "tee" } });
    assert.ok(found.products.length > 0);
    const variant = found.products[0].variants[0].id;
    await use(client, "lookup_catalog", { catalog: { ids: [found.products[0].id] } });
    await use(client, "get_product", { catalog: { id: found.products[0].id } });
    const made = await use(client, "create_cart", { cart: { line_items: [{ item: { id: variant }, quantity: 1 }] } });
    await use(client, "get_cart", { id: made.id });
    await use(client, "update_cart", { id: made.id, cart: { line_items: [{ id: made.line_items[0].id, item: { id: variant }, quantity: 2 }] } });
    await use(client, "cancel_cart", { id: made.id });
    // FD2's agent checkout: each write takes its own idempotency key.
    const keyed = () => ({ ...meta, "idempotency-key": randomUUID() });
    const checkout = await use(client, "create_checkout", { meta: keyed(), checkout: { line_items: [{ item: { id: variant }, quantity: 1 }], buyer: { email: "sdk@example.com" } } });
    await use(client, "get_checkout", { id: checkout.id });
    await use(client, "update_checkout", { meta: keyed(), id: checkout.id, checkout: { line_items: [{ item: { id: variant }, quantity: 2 }] } });
    await use(client, "cancel_checkout", { meta: keyed(), id: checkout.id });
    // A canceled checkout cannot be completed: the SDK sees UCP's error message, not a transport error.
    const refused = await use(client, "complete_checkout", { meta: keyed(), id: checkout.id, checkout: { payment: { instruments: [{
      id: "instr_sdk", handler_id: "stripe_payments", type: "card", credential: { type: "token", token: "pm_card_visa" },
    }] } } });
    assert.ok(refused.messages?.length, JSON.stringify(refused));
    await use(client, "ask_business", { ask: { query: "What is your returns policy?" } });
    await use(client, "search_locations", { location: {} });
    await use(client, "lookup_locations", { location: { ids: ["gid://shopify/Location/00000000-0000-4000-8000-000000000000"] } });
    // get_order is the one tool that needs an identity: with none, the SDK sees the 401.
    called.add("get_order");
    await assert.rejects(client.callTool({ name: "get_order", arguments: { meta, id: order.id } }), (e: Json) => e.code === 401 || /401/.test(String(e.message)));
    assert.deepEqual([...called].filter((n) => tools.some((t: Json) => t.name === n)).sort(), tools.map((t: Json) => t.name).sort(), "every listed tool was called");
    await client.close();
  });

  test("UCP: a signed SDK client reads its order; a buyer token reads its own", async () => {
    const signed = await connect("/api/ucp/mcp", { sign: true });
    const mine = await use(signed, "get_order", { id: order.id });
    assert.equal(mine.id, order.id);
    assert.equal(mine.ucp.capabilities["dev.ucp.shopping.order"][0].version, "2026-08-25");
    assert.equal((await use(signed, "get_order", { id: "gid://shopify/Order/9999999999" })).messages[0].code, "not_found");
    await signed.close();
    const buyer = await connect("/api/ucp/mcp", { bearer: buyerToken });
    assert.equal((await use(buyer, "get_order", { id: order.id })).id, order.id);
    await buyer.close();
  });

  test("Customer Accounts MCP: an SDK client with the token lists and calls both tools", async () => {
    const client = await connect("/customer/api/mcp", { bearer: agentToken });
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t: Json) => t.name).sort(), ["get_order_status", "list_orders"]);
    const listed = await use(client, "list_orders", {});
    assert.equal(listed.orders.length, 1);
    const status = await use(client, "get_order_status", { order_id: listed.orders[0].id });
    assert.equal(status.number, listed.orders[0].number);
    await client.close();
    const nobody = new Client({ name: "sdk-proof", version: "1" });
    await assert.rejects(nobody.connect(new Transport(new URL(`${HOST}/customer/api/mcp`), { fetch: (i: URL | string, init?: RequestInit) => w.app.fetch(new Request(String(i), init)) })), (e: Json) => e.code === 401 || /401/.test(String(e.message)));
  });
});
