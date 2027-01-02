// Customer Accounts MCP, the discovery documents and the identity-linking pieces of the sign-in server (RFC 8414, 9207, 9728, 7009).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { seedShop } from "../checkout/test-support.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { MCP_SCOPE, UCP_ORDER_SCOPE, parseScopes, registerClient } from "./clients.ts";
import { shopNumber } from "./clients.ts";
import { customerMcpRoutes } from "./mcp.ts";
import { REDIRECT, authorizeUrl, basic, pkce, signIn } from "./test-support.ts";
import type { Client } from "./test-support.ts";

type Json = any;
const SCOPES = ["openid", "email", "customer-account-api:full", MCP_SCOPE, UCP_ORDER_SCOPE];

describe("Customer Accounts MCP and sign-in discovery", () => {
  let w: OrderWorld;
  let agent: Client, plain: Client;
  let ids: { ana: string; bob: string };
  let ana: string, bob: string, anaNoMcp: string;
  let mine: Awaited<ReturnType<OrderWorld["place"]>>, bobs: Awaited<ReturnType<OrderWorld["place"]>>;
  let rpcId = 0;

  const rpc = async (method: string, params: Json | undefined, token: string | null, raw = false) => {
    const res = await w.app.request("/customer/api/mcp", {
      method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: raw ? token : `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, ...(params ? { params } : {}) }),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, challenge: res.headers.get("www-authenticate") };
  };
  const call = (name: string, args: Json, token: string | null) => rpc("tools/call", { name, arguments: args }, token);
  const get = async (path: string) => { const r = await w.app.request(path); return { status: r.status, json: r.status === 200 || r.status === 503 ? await r.json() as Json : null, headers: r.headers }; };

  before(async () => {
    w = await orderWorld("cmcp");
    w.app.route("/", customerMcpRoutes(w.db, w.c.deps, { orgId: w.shop.orgId }));
    const reg = async (scopes?: string[]) => { const c = await registerClient(w.db, w.shop.orgId, { redirectUris: [REDIRECT], ...(scopes ? { scopes } : {}) }); return { clientId: c.clientId, clientSecret: c.clientSecret!, shop: shopNumber(w.shop.orgId) }; };
    agent = await reg(SCOPES);
    plain = await reg();
    ana = (await signIn(w.c, agent, "ana@example.com", { scope: SCOPES.join(" ") })).tokens.access_token;
    bob = (await signIn(w.c, agent, "bob@example.com", { scope: SCOPES.join(" ") })).tokens.access_token;
    // A client registered with the defaults that asks for the agent scope is granted the sign-in scopes and nothing more.
    anaNoMcp = (await signIn(w.c, plain, "ana@example.com", { scope: SCOPES.join(" ") })).tokens.access_token;
    ids = { ana: "ana@example.com", bob: "bob@example.com" };
    mine = await w.place([{ variant: w.shop.B, quantity: 2 }], { email: ids.ana });
    bobs = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: ids.bob });
    await w.place([{ variant: w.shop.B, quantity: 1 }], { email: ids.ana });
  });
  after(async () => { await w.done(); });

  test("a chunked body over the cap is cut off while it is read (P2-12)", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { if (pulled >= 1024 * 1024) return controller.close(); pulled += 16 * 1024; controller.enqueue(new Uint8Array(16 * 1024).fill(0x20)); },
    }, { highWaterMark: 0 });
    const res = await w.app.request("/customer/api/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ana}` }, body, duplex: "half" } as RequestInit);
    assert.equal(res.status, 413);
    assert.ok(pulled <= 100_000 + 16 * 1024, `read ${pulled} bytes`);
  });

  test("the agent scopes are never granted by default", async () => {
    assert.deepEqual(parseScopes(undefined), ["openid", "email", "customer-account-api:full"]);
    assert.throws(() => parseScopes(["email"]));
    const scopeOf = async (t: string) => (await rpc("ping", undefined, t)).status;
    assert.equal(await scopeOf(anaNoMcp), 403, "a token without customer-account-mcp-api:full opens nothing");
    const forbidden = await rpc("ping", undefined, anaNoMcp);
    assert.match(forbidden.challenge ?? "", /error="insufficient_scope"/);
  });

  test("no token, or a token the shop does not know, is a 401 with a challenge that names the way in", async () => {
    const none = await rpc("tools/list", undefined, null);
    assert.equal(none.status, 401);
    assert.match(none.challenge ?? "", /^Bearer resource_metadata="http:\/\/archway\.test\/\.well-known\/oauth-protected-resource\/customer\/api\/mcp", scope="customer-account-mcp-api:full"$/);
    const junk = await rpc("tools/list", undefined, "shcat_nope");
    assert.equal(junk.status, 401);
    assert.match(junk.challenge ?? "", /error="invalid_token"/);
  });

  test("the token is accepted with or without the Bearer prefix; initialize and tools/list answer", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }, ana, true);
    assert.equal(init.status, 200);
    assert.equal(init.json.result.protocolVersion, "2025-06-18");
    const list = await rpc("tools/list", undefined, ana);
    assert.deepEqual(list.json.result.tools.map((t: Json) => t.name).sort(), ["get_order_status", "list_orders"]);
    assert.ok(list.json.result.tools.every((t: Json) => t.annotations.readOnlyHint === true && t.inputSchema.type === "object"), "every tool is read-only and has a schema");
    assert.equal((await rpc("nope", undefined, ana)).json.error.code, -32601);
    assert.equal((await call("nope", {}, ana)).json.error.code, -32602);
  });

  test("a customer lists and reads their own orders and nobody else's", async () => {
    const listed = (await call("list_orders", {}, ana)).json.result.structuredContent;
    assert.equal(listed.orders.length, 2);
    assert.ok(listed.orders[0].number > listed.orders[1].number, "newest first");
    assert.ok(listed.orders.every((o: Json) => !JSON.stringify(o).includes("bob")));
    assert.equal(listed.next_cursor, null);
    assert.ok(listed.orders.every((o: Json) => o.status_page_url === `http://store.test/account/orders/${o.number}`), "links to the signed-in account portal, never a signed status link that would outlive the token");
    const paged = (await call("list_orders", { limit: 1 }, ana)).json.result.structuredContent;
    assert.equal(paged.orders.length, 1);
    const next = (await call("list_orders", { limit: 1, cursor: paged.next_cursor }, ana)).json.result.structuredContent;
    assert.equal(next.orders[0].number, listed.orders[1].number);
    assert.equal((await call("list_orders", { limit: 0 }, ana)).json.error.code, -32602);
    assert.equal((await call("list_orders", { cursor: "x" }, ana)).json.error.code, -32602);

    const one = (await call("get_order_status", { order_number: `#${mine.number}` }, ana)).json.result;
    assert.equal(one.isError, undefined);
    assert.equal(one.structuredContent.number, mine.number);
    assert.equal(one.structuredContent.items[0].quantity, 2);
    assert.equal(one.structuredContent.status_page_url, `http://store.test/account/orders/${mine.number}`, "the account portal order route, never a signed status link that would outlive the token");
    assert.deepEqual(JSON.parse(one.content[0].text), one.structuredContent);
    const byId = (await call("get_order_status", { order_id: listed.orders.find((o: Json) => o.number === mine.number).id }, ana)).json.result.structuredContent;
    assert.equal(byId.number, mine.number);
    const native = await call("get_order_status", { order_id: byId.id.replace("shopify", "archway") }, ana);
    assert.deepEqual(native.json.result.structuredContent, byId);
    assert.equal((await call("get_order_status", { order_id: byId.id.replace("shopify", "other") }, ana)).json.error.code, -32602);

    const theirs = await call("get_order_status", { order_number: String(bobs.number) }, ana);
    const missing = await call("get_order_status", { order_number: "999999" }, ana);
    assert.equal(theirs.json.result.isError, true);
    assert.equal(theirs.json.result.structuredContent.error, "not_found");
    assert.equal(theirs.json.result.structuredContent.message.replace(String(bobs.number), "N"), missing.json.result.structuredContent.message.replace("999999", "N"), "another customer's order looks like a missing one");
    assert.equal((await call("get_order_status", {}, ana)).json.error.code, -32602);
  });

  test("a customer of another shop sees none of this shop's orders", async () => {
    const other = await seedShop(w.db);
    const stranger = await registerClient(w.db, other.orgId, { redirectUris: [REDIRECT], scopes: SCOPES });
    // The sign-in server finds the shop from the client, so the same address serves both shops' customers.
    const { tokens } = await signIn(w.c, { clientId: stranger.clientId, clientSecret: stranger.clientSecret!, shop: shopNumber(other.orgId) }, "ana@example.com", { scope: SCOPES.join(" ") });
    const listed = (await call("list_orders", {}, tokens.access_token)).json.result.structuredContent;
    assert.deepEqual(listed.orders, [], "the same email at another shop is another customer");
    assert.equal((await call("get_order_status", { order_number: String(mine.number) }, tokens.access_token)).json.result.structuredContent.error, "not_found");
  });

  test("discovery documents agree with each other and with the sign-in server", async () => {
    const shop = shopNumber(w.shop.orgId);
    const issuer = `http://archway.test/authentication/${shop}`;
    const api = (await get("/.well-known/customer-account-api")).json;
    assert.equal(api.mcp_api, "http://archway.test/customer/api/mcp");
    assert.match(api.graphql_api, new RegExp(`^http://archway\\.test/${shop}/account/customer/api/[\\d-]+/graphql$`));
    assert.equal(api.issuer, issuer);
    const root = (await get("/.well-known/openid-configuration")).json;
    assert.equal(root.issuer, issuer);
    assert.equal(root.authorization_endpoint, `${issuer}/oauth/authorize`);
    const as = (await get(`/.well-known/oauth-authorization-server/authentication/${shop}`)).json;
    assert.deepEqual(as, root, "RFC 8414 and OpenID discovery carry the same document");
    assert.equal(as.authorization_response_iss_parameter_supported, true);
    assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
    assert.ok(as.scopes_supported.includes(UCP_ORDER_SCOPE) && as.scopes_supported.includes(MCP_SCOPE));
    assert.ok(as.token_endpoint_auth_methods_supported.includes("none"));
    assert.equal(as.revocation_endpoint, `${issuer}/oauth/revoke`);
    // The sign-in server's own copy says the same.
    const own = (await get(`/authentication/${shop}/.well-known/openid-configuration`)).json;
    assert.deepEqual(own, root);
    const pr = (await get("/.well-known/oauth-protected-resource")).json;
    assert.deepEqual(pr.authorization_servers, [issuer]);
    assert.equal(pr.resource, "http://archway.test");
    assert.deepEqual(pr.scopes_supported, [UCP_ORDER_SCOPE]);
    const prMcp = (await get("/.well-known/oauth-protected-resource/customer/api/mcp")).json;
    assert.equal(prMcp.resource, "http://archway.test/customer/api/mcp");
    assert.deepEqual(prMcp.scopes_supported, [MCP_SCOPE]);
  });

  test("RFC 9207: the authorization response names the issuer, on success and on error", async () => {
    const done = await signIn(w.c, agent, "ana@example.com", { scope: SCOPES.join(" ") });
    assert.equal(done.iss, `http://archway.test/authentication/${agent.shop}`);
    const { challenge } = pkce();
    const bad = await w.app.request(authorizeUrl(agent, { challenge }).replace("response_type=code", "response_type=token"));
    assert.equal(bad.status, 302);
    const back = new URL(bad.headers.get("location")!);
    assert.equal(back.searchParams.get("error"), "unsupported_response_type");
    assert.equal(back.searchParams.get("iss"), `http://archway.test/authentication/${agent.shop}`);
  });

  test("a client is served only under its own shop's number, on authorize, token and revoke", async () => {
    const wrong = "999";
    assert.notEqual(wrong, agent.shop);
    const { challenge } = pkce();
    const authorize = await w.app.request(authorizeUrl({ ...agent, shop: wrong }, { challenge }));
    assert.equal(authorize.status, 400, "no redirect, so no iss naming a shop that is not the client's");
    assert.equal(authorize.headers.get("location"), null);
    const done = await signIn(w.c, agent, "ana@example.com", { scope: SCOPES.join(" ") });
    const FORM = { "content-type": "application/x-www-form-urlencoded" };
    const token = await w.app.request(`/authentication/${wrong}/oauth/token`, { method: "POST", headers: { ...FORM, authorization: basic(agent) }, body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(done.tokens.refresh_token)}` });
    assert.equal(token.status, 400);
    const revoke = await w.app.request(`/authentication/${wrong}/oauth/revoke`, { method: "POST", headers: { ...FORM, authorization: basic(agent) }, body: `token=${encodeURIComponent(done.tokens.access_token)}` });
    assert.equal(revoke.status, 400);
    assert.equal((await rpc("ping", undefined, done.tokens.access_token)).status, 200, "the refused revoke changed nothing");
    // The RFC 8414 document is likewise only for the shop's own number.
    assert.equal((await get(`/.well-known/oauth-authorization-server/authentication/${wrong}`)).status, 404);
  });

  test("RFC 7009: a client revokes its own token, and only its own", async () => {
    const { tokens } = await signIn(w.c, agent, "ana@example.com", { scope: SCOPES.join(" ") });
    const revoke = (client: Client, token: string) => w.app.request(`/authentication/${agent.shop}/oauth/revoke`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: basic(client) }, body: `token=${encodeURIComponent(token)}`,
    });
    assert.equal((await rpc("ping", undefined, tokens.access_token)).status, 200);
    assert.equal((await revoke(plain, tokens.access_token)).status, 200, "another client's revoke answers 200 and does nothing");
    assert.equal((await rpc("ping", undefined, tokens.access_token)).status, 200);
    assert.equal((await revoke(agent, tokens.refresh_token)).status, 200, "a refresh token ends the session too");
    assert.equal((await rpc("ping", undefined, tokens.access_token)).status, 401);
    assert.equal((await revoke(agent, "never-issued")).status, 200);
    const unauth = await w.app.request(`/authentication/${agent.shop}/oauth/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Basic Zm9vOmJhcg==" }, body: "token=x" });
    assert.equal(unauth.status, 401);
    assert.equal((await w.events("customer_sessions/delete")).length >= 1, true);
  });

  test("the business profile lists identity linking only because sign-in is configured, and keeps order:read out of config.scopes", async () => {
    const { ucpRoutes } = await import("../ucp/routes.ts");
    const on = new (await import("hono")).Hono();
    on.route("/", ucpRoutes(w.db, { publicUrl: "http://archway.test", storefrontUrl: "http://store.test", checkoutOrigin: "http://store.test", orgId: w.shop.orgId }, { publicUrl: "http://archway.test", storefrontUrl: "http://store.test", checkoutOrigin: "http://store.test", checkoutUi: "elements", tag: { env: "local", host: new URL("http://archway.test").host } }, undefined, undefined, { secret: "x".repeat(40) }));
    const off = new (await import("hono")).Hono();
    off.route("/", ucpRoutes(w.db, { publicUrl: "http://archway.test", storefrontUrl: "http://store.test", checkoutOrigin: "http://store.test", orgId: w.shop.orgId }, { publicUrl: "http://archway.test", storefrontUrl: "http://store.test", checkoutOrigin: "http://store.test", checkoutUi: "elements", tag: { env: "local", host: new URL("http://archway.test").host } }));
    const withIt = (await (await on.request("/.well-known/ucp")).json() as Json).ucp.capabilities;
    const without = (await (await off.request("/.well-known/ucp")).json() as Json).ucp.capabilities;
    assert.ok(withIt["dev.ucp.common.identity_linking"]);
    assert.equal(without["dev.ucp.common.identity_linking"], undefined);
    assert.equal(JSON.stringify(withIt["dev.ucp.common.identity_linking"]).includes("order:read"), false);
  });
});
