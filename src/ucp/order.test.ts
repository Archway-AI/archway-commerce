// Platform registry, signed requests and get_order, end to end through the real routes: two shops, two registered platforms, two buyers.
// The rules under test: a signature binds the request and the shop; an order is readable only by the platform that made its cart (signed) or the buyer who owns
// it (scoped token); everything else, including a missing order, answers the same way; and unsigned callers keep the public tools.
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { after, before, describe, test } from "node:test";
import { deliver, seedShop, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, SECRET, newClient } from "../customer/test-support.ts";
import { issueTokens } from "../customer/store.ts";
import { withTx } from "../db/client.ts";
import { parseAgentCheckoutId } from "../checkout/agent.ts";
import { agentCheckouts, carts, checkouts, customers, orders, shops, ucpCartOrigins } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { ORDER_SCOPE } from "./order.ts";
import { ucpRoutes } from "./routes.ts";
import { makeKey, signRequest } from "./signing-support.ts";
import type { TestPlatformKey } from "./signing-support.ts";

type Json = any;
const HOST = "http://archway.test";
const URL_MCP = `${HOST}/api/ucp/mcp`;
const PROFILE_1 = "https://platform-one.example/.well-known/ucp";
const PROFILE_2 = "https://platform-two.example/.well-known/ucp";
const IDEM = "11111111-1111-4111-8111-111111111111";

describe("platform signatures and get_order", () => {
  let w: OrderWorld;
  let k1: TestPlatformKey, k2: TestPlatformKey;
  let platform1 = "", platform2 = "";
  let other: Awaited<ReturnType<typeof seedShop>>;
  const OTHER_TOKEN = "other-shop-token";
  let rpcId = 0;

  /** One UCP call. `sign` signs it as that platform; `headers` adds more (a bearer token, a shop token). */
  async function call(tool: string, args: Json, o: { sign?: { key: TestPlatformKey; profile: string; tamper?: (h: Record<string, string>) => Record<string, string> }; headers?: Record<string, string>; bearer?: string; profile?: string | null } = {}) {
    const meta = { ...(o.profile === null ? {} : { "ucp-agent": { profile: o.sign?.profile ?? o.profile ?? "https://agent.example/p.json" } }), "idempotency-key": IDEM };
    const body = JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: tool, arguments: { meta, ...args } } });
    let headers: Record<string, string> = { "content-type": "application/json", ...(o.headers ?? {}), ...(o.bearer ? { authorization: `Bearer ${o.bearer}` } : {}) };
    if (o.sign) {
      headers = { ...headers, ...signRequest({ url: URL_MCP, body, key: o.sign.key, headers: { "idempotency-key": IDEM } }), "idempotency-key": IDEM };
      if (o.sign.tamper) headers = o.sign.tamper(headers);
    }
    const res = await w.app.request(URL_MCP, { method: "POST", headers, body });
    const json = (await res.json()) as Json;
    return { status: res.status, json, out: json.result?.structuredContent as Json, challenge: res.headers.get("www-authenticate"), error: json.error as Json };
  }

  const register = (name: string, profileUrl: string, key: TestPlatformKey, idem?: string) =>
    w.admin("POST", "/ucp/platforms", { name, profileUrl, keys: [key.publicJwk] }, ADMIN_TOKEN);

  before(async () => {
    w = await orderWorld("ucporder");
    w.app.route("/", ucpRoutes(w.db, { publicUrl: HOST, storefrontUrl: "http://store.test", checkoutOrigin: "http://store.test", orgId: w.shop.orgId }, { publicUrl: HOST, storefrontUrl: "http://store.test", checkoutOrigin: "http://store.test", checkoutUi: "elements", tag: { env: "local", host: new URL(HOST).host } }, undefined, undefined, { secret: SECRET, now: () => new Date(w.c.clock.now) }));
    other = await seedShop(w.db);
    await w.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(OTHER_TOKEN).digest("hex") }).where(eq(shops.orgId, other.orgId));
    k1 = makeKey("p1-2026"); k2 = makeKey("p2-2026", "Ed25519");
    const r1 = await register("Platform One", PROFILE_1, k1); assert.equal(r1.status, 201, JSON.stringify(r1.json));
    const r2 = await register("Platform Two", PROFILE_2, k2); assert.equal(r2.status, 201, JSON.stringify(r2.json));
    const rows = (await w.admin("GET", "/ucp/platforms")).json.platforms as Json[];
    platform1 = rows.find((p) => p.name === "Platform One")!.id;
    platform2 = rows.find((p) => p.name === "Platform Two")!.id;
  });
  after(async () => { await w.done(); });

  /** A cart made through UCP (signed as `as`, or unsigned), taken through checkout and paid: the order it becomes. */
  async function orderFrom(as: { key: TestPlatformKey; profile: string } | null) {
    const made = await call("create_cart", { cart: { line_items: [{ item: { id: w.shop.B.gid }, quantity: 1 }] } }, as ? { sign: as } : {});
    assert.equal(made.status, 200, JSON.stringify(made.json));
    const cartGid = made.out.id as string;
    const m = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cartGid)!;
    const started = await w.app.request(`/checkout/${m[1]}?key=${m[2]}`);
    assert.ok([200, 303].includes(started.status), String(started.status));
    const [checkout] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.status, "open")));
    const email = `buyer-${rpcId}@example.com`;
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: checkout.id, orgId: w.shop.orgId, sessionId: checkout.stripeSessionId!, amountTotal: Number(checkout.totalMinor), paymentStatus: "paid", email, paymentIntent: `pi_ucp_${rpcId}` }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, checkout.stripeSessionId!)));
    return { order, id: `gid://shopify/Order/${order.legacyId}`, cartId: checkout.cartId };
  }

  let o1: Awaited<ReturnType<typeof orderFrom>>, o2: Awaited<ReturnType<typeof orderFrom>>, o3: Awaited<ReturnType<typeof orderFrom>>;
  const as1 = () => ({ key: k1, profile: PROFILE_1 });
  const as2 = () => ({ key: k2, profile: PROFILE_2 });

  test("registering a platform is a governed write: public keys only, one active platform per profile, replay safe, revocable", async () => {
    const twice = await register("Dup", PROFILE_1, k1);
    assert.equal(twice.status, 409, "one active platform per profile address");
    const priv = await w.admin("POST", "/ucp/platforms", { name: "Leaky", profileUrl: "https://leaky.example/p", keys: [{ ...k1.publicJwk, kid: "x", d: "secret" }] });
    assert.equal(priv.status, 400);
    assert.match(JSON.stringify(priv.json), /private member/);
    for (const bad of [{ profileUrl: "http://plain.example/p" }, { profileUrl: "https://user:pw@x.example/p" }, { keys: [] }, { keys: [{ kid: "a", kty: "RSA", crv: "P-256", x: "AA" }] }, { name: "" }]) {
      const r = await w.admin("POST", "/ucp/platforms", { name: "Bad", profileUrl: "https://bad.example/p", keys: [k1.publicJwk], ...bad });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    // The same Idempotency-Key is one write: the second answer is the first, and no second row exists.
    const key = randomUUIDv7();
    const body = JSON.stringify({ name: "Replay", profileUrl: "https://replay.example/p", keys: [makeKey("r1").publicJwk] });
    const send = () => w.app.request(`/admin/v1/orgs/${w.shop.orgId}/ucp/platforms`, { method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": key }, body });
    const first = await send(); const second = await send();
    assert.equal(first.status, 201); assert.equal(second.status, 201);
    assert.deepEqual(await second.json(), await first.json());
    const list = (await w.admin("GET", "/ucp/platforms")).json.platforms as Json[];
    assert.equal(list.filter((p) => p.name === "Replay").length, 1);
    assert.equal(JSON.stringify(list).includes('"x"'), false, "the list never shows key material");
    assert.ok((await w.events("ucp_platforms/create")).length >= 3);
    assert.equal(JSON.stringify(await w.events("ucp_platforms/create")).includes(k1.publicJwk.x), false, "the event carries key ids, not keys");
    const replayId = list.find((p) => p.name === "Replay")!.id;
    assert.equal((await w.admin("POST", `/ucp/platforms/${replayId}/revoke`, {})).status, 200);
    assert.equal((await w.admin("POST", `/ucp/platforms/${replayId}/revoke`, {})).status, 409);
    assert.equal((await w.events("ucp_platforms/revoke")).length, 1);
  });

  test("a signed request verifies; unsigned requests keep every public tool", async () => {
    const search = await call("search_catalog", { catalog: { query: "tee" } }, { sign: as1() });
    assert.equal(search.status, 200, JSON.stringify(search.json));
    for (const [tool, args] of [["search_catalog", { catalog: { query: "tee" } }], ["ask_business", { ask: { query: "returns?" } }], ["search_locations", { location: {} }], ["lookup_locations", { location: { ids: ["gid://shopify/Location/00000000-0000-4000-8000-000000000000"] } }]] as const) {
      const r = await call(tool, args as Json);
      assert.equal(r.status, 200, `${tool}: ${JSON.stringify(r.json)}`);
      assert.ok(r.out, tool);
    }
    const withBearer = await call("search_catalog", { catalog: { query: "tee" } }, { bearer: "not-a-real-token" });
    assert.equal(withBearer.status, 200, "a bearer the public tools do not need is ignored");
  });

  test("a bad signature is an error, never a quiet downgrade to anonymous", async () => {
    const run = (tamper: (h: Record<string, string>) => Record<string, string>, over: Partial<Parameters<typeof call>[2]> = {}) => call("search_catalog", { catalog: { query: "tee" } }, { sign: { ...as1(), tamper }, ...over });
    const badSig = await run((h) => ({ ...h, signature: h.signature.replace(/.$/, (c) => (c === "A" ? "B" : "A")).replace(/:$/, ":") }));
    assert.equal(badSig.status, 401); assert.equal(badSig.error.data.code, "signature_invalid"); assert.equal(badSig.error.code, -32000);
    const wrongKey = await run((h) => ({ ...h, "signature-input": h["signature-input"].replace("p1-2026", "other-kid") }));
    assert.equal(wrongKey.error.data.code, "key_not_found");
    const noSig = await run((h) => { const { signature: _s, ...rest } = h; return rest; });
    assert.equal(noSig.status, 401); assert.equal(noSig.error.data.code, "signature_missing");
    const digest = await run((h) => ({ ...h, "content-digest": "sha-256=:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=:" }));
    assert.equal(digest.status, 401, "a swapped digest header breaks the signature that covers it");
    const unknown = await call("search_catalog", { catalog: { query: "tee" } }, { sign: { key: k1, profile: "https://stranger.example/.well-known/ucp" } });
    assert.equal(unknown.status, 403); assert.equal(unknown.error.data.code, "profile_not_trusted");
    const noProfile = await call("search_catalog", { catalog: { query: "tee" } }, { sign: { key: k1, profile: PROFILE_1 }, profile: null });
    assert.equal(noProfile.status, 400, "a signed request still names its profile in meta");
    // Another platform's key under platform one's profile.
    const stolen = await call("search_catalog", { catalog: { query: "tee" } }, { sign: { key: k2, profile: PROFILE_1 } });
    assert.equal(stolen.status, 401);
  });

  test("a signature made for another host or path is not valid here", async () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_catalog", arguments: { meta: { "ucp-agent": { profile: PROFILE_1 } }, catalog: { query: "tee" } } } });
    for (const signedUrl of ["https://other-shop.example/api/ucp/mcp", `${HOST}/api/ucp/other`]) {
      const h = signRequest({ url: signedUrl, body, key: k1 });
      const res = await w.app.request(URL_MCP, { method: "POST", headers: { "content-type": "application/json", ...h }, body });
      assert.equal(res.status, 401, signedUrl);
    }
    const good = signRequest({ url: URL_MCP, body, key: k1 });
    assert.equal((await w.app.request(URL_MCP, { method: "POST", headers: { "content-type": "application/json", ...good }, body })).status, 200);
    const replay = await w.app.request(URL_MCP, { method: "POST", headers: { "content-type": "application/json", ...good }, body: body.replace("tee", "hoodie") });
    assert.equal(replay.status, 400, "the same signature on a different body is a digest mismatch");
  });

  test("carts record which platform made them, and only a verified signature counts", async () => {
    o1 = await orderFrom(as1());
    o2 = await orderFrom(null);
    o3 = await orderFrom(as2());
    const origin = async (cartId: string) => (await w.db.select().from(ucpCartOrigins).where(and(eq(ucpCartOrigins.orgId, w.shop.orgId), eq(ucpCartOrigins.cartId, cartId))))[0]?.platformId;
    assert.equal(await origin(o1.cartId), platform1);
    assert.equal(await origin(o2.cartId), undefined, "an unsigned cart has no origin");
    assert.equal(await origin(o3.cartId), platform2);
    // update_cart by another platform does not move the origin.
    const made = await call("create_cart", { cart: { line_items: [{ item: { id: w.shop.B.gid }, quantity: 1 }] } }, { sign: as1() });
    await call("update_cart", { id: made.out.id, cart: { line_items: [{ item: { id: w.shop.B.gid }, quantity: 2 }] } }, { sign: as2() });
    const cartId = (await w.db.select().from(checkouts).limit(0), (await w.t.pool.query("select id from base.cm__carts where org_id=$1 and token=$2", [w.shop.orgId, /Cart\/([\w-]+)\?/.exec(made.out.id)![1]])).rows[0].id as string);
    assert.equal(await origin(cartId), platform1);
  });

  test("the signed authority is the host that picks the shop, never a forwarded one", async () => {
    // A request signed for another shop's host and replayed here with X-Forwarded-Host naming that host must not verify, even behind a trusted proxy.
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_catalog", arguments: { meta: { "ucp-agent": { profile: PROFILE_1 } }, catalog: { query: "tee" } } } });
    const elsewhere = signRequest({ url: "https://other-shop.example/api/ucp/mcp", body, key: k1 });
    const before = process.env.TRUST_PROXY;
    process.env.TRUST_PROXY = "true";
    try {
      const replay = await w.app.request(URL_MCP, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-host": "other-shop.example", ...elsewhere }, body });
      assert.equal(replay.status, 401);
      const own = signRequest({ url: URL_MCP, body, key: k1 });
      assert.equal((await w.app.request(URL_MCP, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-host": "other-shop.example", ...own }, body })).status, 200, "the host that picked the shop is the one signed");
    } finally {
      if (before === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = before;
    }
  });

  test("every signed request needs a fresh created, create_cart included, so a captured one cannot be replayed", async () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_cart", arguments: { meta: { "ucp-agent": { profile: PROFILE_1 }, "idempotency-key": IDEM }, cart: { line_items: [{ item: { id: w.shop.B.gid }, quantity: 1 }] } } } });
    const send = (extra: { params?: Record<string, number>; omitCreated?: boolean }) =>
      w.app.request(URL_MCP, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": IDEM, ...signRequest({ url: URL_MCP, body, key: k1, headers: { "idempotency-key": IDEM }, ...extra }) }, body });
    const now = Math.floor(Date.now() / 1000);
    for (const [label, extra] of [["old", { params: { created: now - 3600 } }], ["future", { params: { created: now + 3600 } }], ["missing", { omitCreated: true }]] as const) {
      const res = await send(extra);
      assert.equal(res.status, 401, label);
      assert.equal(((await res.json()) as Json).error.data.code, "signature_stale", label);
    }
    assert.equal((await send({})).status, 200, "a fresh signature is accepted");
  });

  test("a public key is active under one profile at a time", async () => {
    const shared = makeKey("shared-2026");
    const first = await register("Shared A", "https://shared-a.example/p", shared);
    assert.equal(first.status, 201, JSON.stringify(first.json));
    // The same key (here under a new kid) for a second profile would let A's key holder pass as B.
    const copy = await w.admin("POST", "/ucp/platforms", { name: "Shared B", profileUrl: "https://shared-b.example/p", keys: [{ ...shared.publicJwk, kid: "copied" }] });
    assert.equal(copy.status, 409, JSON.stringify(copy.json));
    assert.match(JSON.stringify(copy.json), /already active under another/);
    // Once the first is revoked, the key is free again.
    const id = ((await w.admin("GET", "/ucp/platforms")).json.platforms as Json[]).find((p) => p.name === "Shared A")!.id;
    assert.equal((await w.admin("POST", `/ucp/platforms/${id}/revoke`, {})).status, 200);
    assert.equal((await register("Shared B", "https://shared-b.example/p", shared)).status, 201);
  });

  test("get_order: the platform that made the cart reads the order, in UCP's shape", async () => {
    const r = await call("get_order", { id: o1.id }, { sign: as1() });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const o = r.out;
    assert.equal(o.id, o1.id);
    assert.equal((await call("get_order", { id: o1.id.replace("shopify", "archway") }, { sign: as1() })).out.id, o1.id);
    assert.equal((await call("get_order", { id: o1.id.replace("shopify", "other") }, { sign: as1() })).error.code, -32602);
    assert.equal(o.ucp.capabilities["dev.ucp.shopping.order"][0].version, "2026-08-25");
    assert.equal(o.currency, o1.order.currency);
    assert.equal(o.label, `#${o1.order.number}`);
    assert.equal(o.permalink_url, "http://store.test/", "a platform gets the storefront, never the buyer's signed status link");
    assert.match(o.checkout_id, /^gid:\/\/shopify\/Checkout\//);
    assert.equal(o.totals.find((t: Json) => t.type === "total").amount, Number(o1.order.totalMinor));
    assert.ok(Array.isArray(o.line_items) && o.line_items.length === 1);
    assert.equal(o.line_items[0].item.id, w.shop.B.gid);
    assert.deepEqual(o.line_items[0].quantity, { original: 1, total: 1, fulfilled: 0 });
    assert.equal(o.line_items[0].status, "processing");
    assert.ok(o.fulfillment && Array.isArray(o.fulfillment.events));
    assert.ok(Array.isArray(o.adjustments));
    // Nothing that identifies the buyer beyond the shipping destination the spec itself shows.
    assert.equal(/@example\.com/.test(JSON.stringify(o)), false, "no email address in the order");
    const text = JSON.parse(r.json.result.content[0].text);
    assert.deepEqual(text, o, "content[0].text is the same JSON as structuredContent");
  });

  test("get_order: no other platform, no unsigned caller and no other cart's order, and each looks the same as a missing order", async () => {
    const gone = await call("get_order", { id: "gid://shopify/Order/9999999999" }, { sign: as1() });
    assert.equal(gone.out.messages[0].code, "not_found");
    for (const [who, id, sign] of [["platform one, an unsigned cart's order", o2.id, as1()], ["platform one, platform two's order", o3.id, as1()], ["platform two, platform one's order", o1.id, as2()]] as const) {
      const r = await call("get_order", { id }, { sign });
      assert.equal(r.status, 200, who);
      assert.deepEqual(r.out, gone.out, `${who}: the same answer as a missing order`);
    }
    const anon = await call("get_order", { id: o1.id });
    assert.equal(anon.status, 401);
    assert.equal(anon.error.code, -32000);
    assert.equal(anon.error.data.code, "unauthorized");
    assert.match(anon.challenge ?? "", /^Bearer resource_metadata="http:\/\/archway\.test\/\.well-known\/oauth-protected-resource", scope="dev\.ucp\.shopping\.order:read"/);
    const anonMissing = await call("get_order", { id: "gid://shopify/Order/9999999999" });
    assert.deepEqual([anonMissing.status, anonMissing.error.message], [401, anon.error.message], "an anonymous caller cannot tell a missing order from a real one");
    assert.equal((await call("get_order", { id: 5 as unknown as string }, { sign: as1() })).error.code, -32602);
    assert.equal((await call("get_order", { id: "gid://shopify/Product/1" }, { sign: as1() })).error.code, -32602);
  });

  test("a captured get_order cannot be replayed later, and a signature must cover the header that picks the shop", async () => {
    const body = (id: string) => JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_order", arguments: { meta: { "ucp-agent": { profile: PROFILE_1 } }, id } } });
    const send = (b: string, headers: Record<string, string>) => w.app.request(URL_MCP, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: b });
    const asOf = (created: number) => signRequest({ url: URL_MCP, body: body(o1.id), key: k1, params: { created } });
    const now = Math.floor(Date.now() / 1000);
    assert.equal(((await (await send(body(o1.id), asOf(now))).json()) as Json).result.structuredContent.id, o1.id);
    for (const created of [now - 3600, now + 3600]) {
      const stale = await send(body(o1.id), asOf(created));
      assert.equal(stale.status, 401, String(created));
      assert.equal(((await stale.json()) as Json).error.data.code, "signature_stale");
    }
    // A signature that says nothing about when it was made is not enough to read an order.
    const noCreated = await send(body(o1.id), signRequest({ url: URL_MCP, body: body(o1.id), key: k1, omitCreated: true }));
    assert.equal(noCreated.status, 401);
    assert.equal(((await noCreated.json()) as Json).error.data.code, "signature_stale");
    // A storefront token the signature does not cover: swapping it would move the request to another shop.
    const uncovered = await send(body(o1.id), { ...asOf(now), "x-shopify-storefront-access-token": OTHER_TOKEN });
    // At the other shop this profile is not registered: refused (a shop that registered it too would refuse the uncovered token: signature.test.ts).
    assert.equal(uncovered.status, 403);
    // A renewal order (a bookkeeping checkout in mode "recurring") is not the platform's to read.
    await w.t.pool.query("update base.cm__checkouts set mode = 'recurring' where org_id = $1 and cart_id = $2", [w.shop.orgId, o1.cartId]);
    try {
      assert.equal((await call("get_order", { id: o1.id }, { sign: as1() })).out.messages[0].code, "not_found");
    } finally {
      await w.t.pool.query("update base.cm__checkouts set mode = 'payment' where org_id = $1 and cart_id = $2", [w.shop.orgId, o1.cartId]);
    }
    assert.equal((await call("get_order", { id: o1.id }, { sign: as1() })).out.id, o1.id);
  });

  test("get_order on an agent checkout's order (ord_…) follows the same rule: never unsigned, never another platform's; the platform that made the checkout reads it by both ids", async () => {
    const made = await call("create_checkout", { checkout: { line_items: [{ item: { id: w.shop.B.gid }, quantity: 1 }], buyer: { email: "agent-buyer@example.com" } } }, { sign: as1() });
    assert.equal(made.status, 200, JSON.stringify(made.json));
    const parsed = parseAgentCheckoutId(made.out.id)!;
    const [agent] = await w.db.select().from(agentCheckouts).where(and(eq(agentCheckouts.orgId, w.shop.orgId), eq(agentCheckouts.id, parsed.id)));
    const [origin] = await w.db.select().from(ucpCartOrigins).where(and(eq(ucpCartOrigins.orgId, w.shop.orgId), eq(ucpCartOrigins.cartId, agent.cartId)));
    assert.equal(origin?.platformId, platform1, "a checkout a signed platform made records its cart as that platform's");
    // The buyer pays in the browser (continue_url): the order grows out of the checkout's cart.
    const [cart] = await w.db.select().from(carts).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, agent.cartId)));
    const started = await w.app.request(`/checkout/${cart.token}?key=${parsed.key}`);
    assert.ok([200, 303].includes(started.status), String(started.status));
    const [checkout] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, agent.cartId), eq(checkouts.status, "open")));
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: checkout.id, orgId: w.shop.orgId, sessionId: checkout.stripeSessionId!, amountTotal: Number(checkout.totalMinor), paymentStatus: "paid", email: "agent-buyer@example.com", paymentIntent: "pi_ucp_agent_order" }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, checkout.id)));
    const ordId = (await call("get_checkout", { id: made.out.id }, { sign: as1() })).out.order.id as string;
    assert.match(ordId, /^ord_/);

    const anon = await call("get_order", { id: ordId });
    assert.equal(anon.status, 401, "an unsigned caller gets 401, even with the ord_ id");
    assert.equal(anon.error.data.code, "unauthorized");
    const missing = await call("get_order", { id: "gid://shopify/Order/9999999999" }, { sign: as2() });
    assert.deepEqual((await call("get_order", { id: ordId }, { sign: as2() })).out, missing.out, "another platform: the same answer as a missing order");
    const byOrd = await call("get_order", { id: ordId }, { sign: as1() });
    assert.equal(byOrd.status, 200, JSON.stringify(byOrd.json));
    assert.equal(byOrd.out.id, ordId);
    const gid = `gid://shopify/Order/${order.legacyId}`;
    const byGid = await call("get_order", { id: gid }, { sign: as1() });
    assert.equal(byGid.out.id, gid, JSON.stringify(byGid.json));
  });

  test("a revoked platform can no longer sign in or read an order", async () => {
    const k3 = makeKey("p3"); const profile3 = "https://platform-three.example/.well-known/ucp";
    assert.equal((await register("Platform Three", profile3, k3)).status, 201);
    const id3 = ((await w.admin("GET", "/ucp/platforms")).json.platforms as Json[]).find((p) => p.name === "Platform Three")!.id;
    const o = await orderFrom({ key: k3, profile: profile3 });
    assert.equal((await call("get_order", { id: o.id }, { sign: { key: k3, profile: profile3 } })).out.id, o.id);
    assert.equal((await w.admin("POST", `/ucp/platforms/${id3}/revoke`, {})).status, 200);
    const after = await call("get_order", { id: o.id }, { sign: { key: k3, profile: profile3 } });
    assert.equal(after.status, 403); assert.equal(after.error.data.code, "profile_not_trusted");
    // Registering the address again gives a new platform: the old platform's carts do not carry over.
    const k4 = makeKey("p3b");
    assert.equal((await register("Platform Three again", profile3, k4)).status, 201);
    const again = await call("get_order", { id: o.id }, { sign: { key: k4, profile: profile3 } });
    assert.equal(again.out.messages[0].code, "not_found", "the new registration is a different platform and does not inherit the old one's carts");
  });

  describe("the buyer path", () => {
    let bx: string, by: string, bxNoScope: string;
    before(async () => {
      const client = await newClient(w.db, w.shop.orgId);
      const mk = async (n: number, email: string) => {
        const id = randomUUIDv7();
        await w.db.insert(customers).values({ orgId: w.shop.orgId, id, legacyId: BigInt(9_000_000 + n), email });
        return id;
      };
      const [x, y] = [await mk(1, "x@example.com"), await mk(2, "y@example.com")];
      await w.db.update(orders).set({ customerId: x }).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, o1.order.id)));
      const now = new Date(w.c.clock.now);
      const tok = (c: string, scope: string) => withTx(w.db, (tx) => issueTokens(tx, w.shop.orgId, c, client.clientId, now, scope)).then((t) => t.accessToken);
      bx = await tok(x, `openid email ${ORDER_SCOPE}`);
      by = await tok(y, `openid email ${ORDER_SCOPE}`);
      bxNoScope = await tok(x, "openid email customer-account-api:full");
    });

    test("the buyer reads their own order, and only theirs", async () => {
      const mine = await call("get_order", { id: o1.id }, { bearer: bx });
      assert.equal(mine.status, 200, JSON.stringify(mine.json));
      assert.equal(mine.out.id, o1.id);
      // The buyer's token is held by an agent: a signed 90-day status link would outlive revoking it, so the buyer path gets the storefront too.
      assert.equal(mine.out.permalink_url, "http://store.test/");
      assert.equal(JSON.stringify(mine.out).includes("/orders/status/"), false);
      const theirs = await call("get_order", { id: o1.id }, { bearer: by });
      assert.equal(theirs.out.messages[0].code, "not_found", "buyer Y cannot read buyer X's order");
      const notOwned = await call("get_order", { id: o2.id }, { bearer: bx });
      assert.equal(notOwned.out.messages[0].code, "not_found");
    });

    test("a token without the order scope, or not valid at this shop, is a 401 challenge", async () => {
      const noScope = await call("get_order", { id: o1.id }, { bearer: bxNoScope });
      assert.equal(noScope.status, 403, "a good token that lacks the scope is a 403 (RFC 6750)");
      assert.equal(noScope.error.data.code, "insufficient_scope");
      assert.match(noScope.challenge ?? "", /error="insufficient_scope"/);
      const junk = await call("get_order", { id: o1.id }, { bearer: "shcat_not_a_token" });
      assert.equal(junk.status, 401);
      assert.match(junk.challenge ?? "", /error="invalid_token"/);
      // The same token, sent to the other shop: not a token of that shop.
      const elsewhere = await call("get_order", { id: o1.id }, { bearer: bx, headers: { "X-Shopify-Storefront-Access-Token": OTHER_TOKEN } });
      assert.equal(elsewhere.status, 401);
      assert.match(elsewhere.challenge ?? "", /error="invalid_token"/);
    });

    test("shop A's platform, signature and order never work at shop B", async () => {
      const theirHeaders = { "X-Shopify-Storefront-Access-Token": OTHER_TOKEN };
      // Platform one's profile is registered at shop A only.
      const signedAtB = await call("search_catalog", { catalog: { query: "tee" } }, { sign: as1(), headers: theirHeaders });
      assert.equal(signedAtB.status, 403);
      assert.equal(signedAtB.error.data.code, "profile_not_trusted");
      // Even when shop B registers the same profile and key, shop A's order is not shop B's to give.
      const otherAdmin = await w.app.request(`/admin/v1/orgs/${other.orgId}/ucp/platforms`, { method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ name: "P1 at B", profileUrl: PROFILE_1, keys: [k1.publicJwk] }) });
      assert.ok([201, 401, 403, 404].includes(otherAdmin.status), String(otherAdmin.status));
      if (otherAdmin.status === 201) {
        const read = await call("get_order", { id: o1.id }, { sign: as1(), headers: theirHeaders });
        assert.equal(read.out.messages[0].code, "not_found", "shop B has no such order");
      }
    });
  });
});
