// UCP Catalog and Cart MCP: the published-example fixtures (conformance/ucp/fixtures) replayed in-process, then the properties that make this server
// better than the retired Shopify one: no stock numbers, facets with counts, one cart implementation, a checkout link that opens the real checkout.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { runFixtures } from "../../conformance/ucp/lib.ts";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import { carts, checkouts, discountCodes, exchangeRates, inventoryLevels, filterSettings, marketCountries, markets, shops } from "../db/schema.ts";
import { createHash, randomUUIDv7 } from "node:crypto";
import { findAbandoned } from "../abandoned/queue.ts";
import { customerDepsFromEnv } from "../customer/config.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { eq, sql } from "drizzle-orm";

type Json = any;

describe("UCP over MCP", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let orgId: string;
  let app: Awaited<ReturnType<typeof createApp>>;
  const rpcOf = (body: unknown, headers: Record<string, string> = {}) => app.request("/api/ucp/mcp", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  let id = 0;
  const call = async (tool: string, args: Json, headers: Record<string, string> = {}) => {
    const res = await rpcOf({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: tool, arguments: { meta: { "ucp-agent": { profile: "https://agent.example/p.json" }, "idempotency-key": "11111111-1111-4111-8111-111111111111" }, ...args } } }, headers);
    const json = (await res.json()) as Json;
    return { status: res.status, json, out: json.result?.structuredContent as Json };
  };

  before(async () => {
    t = await testDatabase("ucp", { seeded: true }); // The mock shop: many products with options and stock, the catalog the Storefront API conformance runs on.
    orgId = (await t.db.execute<{ org_id: string }>(sql`select org_id from base.cm__shops limit 1`)).rows[0].org_id;
    app = await createApp(t.db, fakeDeps(new FakeStripe(), { statusLinkSecret: "u".repeat(40) }), { hydrogen: { orgId }, admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}), customer: customerDepsFromEnv({ ARCHWAY_CUSTOMER_SECRET: "u".repeat(40) }, emailDepsFromEnv({})) });
  });
  after(async () => { await t.drop(); });

  test("every fixture in conformance/ucp/fixtures passes", async () => {
    const answer = async (res: Response) => ({ status: res.status, json: res.status === 202 ? null : await res.json(), header: (n: string) => res.headers.get(n) });
    const { ran, failures } = await runFixtures(async (body, headers) => answer(await rpcOf(body, headers)), {
      query: "hoodie",
      http: async ({ method, path, body, headers = {} }) => answer(await app.request(path, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })),
    });
    assert.deepEqual(failures, []);
    assert.ok(ran >= 30, `${ran} steps`);
  });

  test("the business profile lists the capabilities and payment handlers this server serves", async () => {
    const res = await app.request("/.well-known/ucp");
    assert.equal(res.status, 200);
    const p = ((await res.json()) as Json).ucp;
    assert.equal(p.version, "2026-08-25");
    assert.ok(Array.isArray(p.services["dev.ucp.shopping"]), "services entry is an array per UCP 2026-08-25 profile schema");
    assert.equal(p.services["dev.ucp.shopping"][0].transport, "mcp");
    assert.match(p.services["dev.ucp.shopping"][0].endpoint, /\/api\/ucp\/mcp$/);
    assert.ok(Object.values(p.capabilities).every((versions) => Array.isArray(versions)), "each capability is an array of versions");
    assert.deepEqual(Object.keys(p.capabilities).sort(), [
      "dev.ucp.common.ask", "dev.ucp.common.identity_linking", "dev.ucp.common.location.lookup", "dev.ucp.common.location.search",
      "dev.ucp.shopping.buyer_consent", "dev.ucp.shopping.cart", "dev.ucp.shopping.catalog.lookup", "dev.ucp.shopping.catalog.search",
      "dev.ucp.shopping.checkout", "dev.ucp.shopping.discount", "dev.ucp.shopping.fulfillment", "dev.ucp.shopping.order",
    ]);
    assert.equal(p.payment_handlers["com.stripe.payments"][0].id, "stripe_payments");
    assert.equal(p.payment_handlers["com.stripe.payments"][0].config.environment, "testmode");
  });

  test("search, lookup, create_cart, update_cart, then the checkout link opens the checkout for that very cart", async () => {
    const search = (await call("search_catalog", { catalog: { query: "hoodie" } })).out;
    const product = search.products[0];
    const lookup = (await call("lookup_catalog", { catalog: { ids: [product.id] } })).out;
    assert.equal(lookup.products[0].id, product.id);
    const native = (await call("lookup_catalog", { catalog: { ids: [product.id.replace("shopify", "archway")] } })).out;
    assert.deepEqual(native, lookup);
    const variant = lookup.products[0].variants[0].id;
    const made = (await call("create_cart", { cart: { line_items: [{ item: { id: variant }, quantity: 1 }] } })).out;
    const updated = (await call("update_cart", { id: made.id, cart: { line_items: [{ id: made.line_items[0].id, item: { id: variant }, quantity: 2 }] } })).out;
    assert.equal(updated.line_items[0].quantity, 2);
    assert.equal(updated.line_items[0].id, made.line_items[0].id, "the same line, not a new one");
    assert.equal(updated.totals.find((x: Json) => x.type === "subtotal").amount, 2 * made.line_items[0].item.price.amount);
    const link = new URL(updated.continue_url);
    assert.match(link.pathname, /^\/checkouts\/cn\/[\w-]+$/, "Shopify's checkout path");
    const page = await app.request(`${link.pathname}${link.search}`);
    assert.notEqual(page.status, 404, "the checkout link is a real page");
  });

  test("prices are the pricing engine's: a cart's total equals the Storefront API cart for the same lines", async () => {
    const variant = (await call("search_catalog", { catalog: { query: "hoodie" } })).out.products[0].variants[0].id;
    const made = (await call("create_cart", { cart: { line_items: [{ item: { id: variant }, quantity: 3 }] } })).out;
    const sf = await app.request("/api/2026-10/graphql.json", { method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": "prototype-not-a-secret" },
      body: JSON.stringify({ query: "mutation($l:[CartLineInput!]){cartCreate(input:{lines:$l}){cart{cost{totalAmount{amount} subtotalAmount{amount}}}}}", variables: { l: [{ merchandiseId: variant, quantity: 3 }] } }) });
    const cost = ((await sf.json()) as Json).data.cartCreate.cart.cost;
    const minor = (d: string) => Math.round(Number(d) * 100);
    assert.equal(made.totals.find((x: Json) => x.type === "total").amount, minor(cost.totalAmount.amount));
    assert.equal(made.totals.find((x: Json) => x.type === "subtotal").amount, minor(cost.subtotalAmount.amount));
  });

  describe("stock is never a number", () => {
    test("availability is available / limited / out of stock; a quantity above the stock is refused without saying how many are left", async () => {
      const levels = await t.db.select().from(inventoryLevels).where(eq(inventoryLevels.orgId, orgId));
      assert.ok(levels.length > 0);
      const search = (await call("search_catalog", { catalog: { query: "hoodie" } })).out;
      const bands = new Set(search.products.flatMap((p: Json) => p.variants.map((v: Json) => v.availability.status)));
      for (const b of bands) assert.ok(["in_stock", "limited", "out_of_stock"].includes(b as string));
      assert.ok(!JSON.stringify(search).match(/"(onHand|on_hand|quantity_available|inventory_quantity)"/));
      const variant = search.products[0].variants[0].id;
      const refused = (await call("create_cart", { cart: { line_items: [{ item: { id: variant }, quantity: 1_000_000 }] } })).out;
      assert.equal(refused.ucp.status, "error");
      assert.ok(!/\d/.test(refused.messages[0].content), refused.messages[0].content);
      // asking for 3 and then 4 of a variant that has 3: the refusal is the same sentence whatever the shortfall
      const a = (await call("create_cart", { cart: { line_items: [{ item: { id: variant }, quantity: 999 }] } })).out;
      const b = (await call("create_cart", { cart: { line_items: [{ item: { id: variant }, quantity: 1_000 }] } })).out;
      assert.deepEqual(a.messages, b.messages);
    });
  });

  test("search_catalog carries facets with counts once the shop has filter settings, and the counts are the Storefront API's", async () => {
    await t.db.insert(filterSettings).values([{ orgId, key: "availability", enabled: true, position: 0 }, { orgId, key: "price", enabled: true, position: 1 }] as never).onConflictDoNothing();
    const out = (await call("search_catalog", { catalog: { query: "hoodie" } })).out;
    assert.ok(out.facets?.length >= 1, JSON.stringify(out.facets));
    const availability = out.facets.find((f: Json) => f.id === "filter.v.availability");
    assert.ok(availability);
    for (const v of availability.values) assert.ok(Number.isInteger(v.count) && v.count >= 0);
    assert.ok(out.ucp.capabilities["com.archway.shopping.catalog.facets"]);
    // a value's count is what you get when you apply it
    const inStock = availability.values.find((v: Json) => v.label === "In stock");
    const filtered = (await call("search_catalog", { catalog: { query: "hoodie", filters: { available: true } } })).out;
    assert.equal(filtered.pagination.total_count, inStock.count);
  });

  test("a body that is not JSON-RPC is refused and does not reach a tool", async () => {
    const bad = await app.request("/api/ucp/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "not json" });
    assert.equal(bad.status, 400);
    const batch = await rpcOf([{ jsonrpc: "2.0", id: 1, method: "ping" }]);
    assert.equal(batch.status, 400);
    assert.equal((await app.request("/api/ucp/mcp")).status, 405);
    const note = await rpcOf({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(note.status, 202);
  });

  test("malformed input is refused as invalid params or a UCP error, never a server error", async () => {
    const huge = "gid://shopify/ProductVariant/99999999999999999999999";
    const cases: [string, Json][] = [
      ["create_cart", { cart: { line_items: [{ item: { id: huge }, quantity: 1 }] } }],
      ["create_cart", { cart: { line_items: [{ item: { id: "gid://shopify/Product/1" }, quantity: 1 }] } }],
      ["create_cart", { cart: { line_items: [{ item: { id: "gid://shopify/ProductVariant/123456789" }, quantity: 1 }] } }],
      ["lookup_catalog", { catalog: { ids: [huge, "gid://shopify/Product/99999999999999999999999"] } }],
      ["get_product", { catalog: { id: huge } }],
      ["search_catalog", { catalog: { query: "hoodie", filters: { price: null } } }],
      ["search_catalog", { catalog: { query: "hoodie", filters: { price: [1, 2] } } }],
      ["search_catalog", { catalog: null }],
      ["get_cart", { id: 42 }],
    ];
    for (const [tool, args] of cases) {
      const r = await call(tool, args);
      assert.equal(r.status, 200, `${tool} ${JSON.stringify(args)}`);
      assert.ok(r.json.error?.code === -32602 || r.out?.ucp?.status === "error" || r.out?.messages?.length, `${tool} ${JSON.stringify(r.json)}`);
    }
    const big = await app.request("/api/ucp/mcp", { method: "POST", body: `{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"${"x".repeat(1_100_000)}"}}` });
    assert.equal(big.status, 413, "a body over the limit is refused by its size, with or without a content-length");
  });

  describe("stock probing", () => {
    // A caller who refuses itself a few times learns nothing more: past the cap every quantity above one gets the same answer, in stock or not.
    const probeApp = (now: () => number) => limitedApp({ perClient: 1000, perShop: 10_000, windowMs: 60_000, now, probe: { refusals: 5, windowMs: 10 * 60_000, delayMs: 0 } });
    const rpc = async (a: Awaited<ReturnType<typeof createApp>>, tool: string, args: Json) => {
      const res = await a.request("/api/ucp/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: { meta: { "ucp-agent": { profile: "https://agent.example/p.json" } }, ...args } } }) });
      return ((await res.json()) as Json).result.structuredContent as Json;
    };
    const variantOf = async (a: Awaited<ReturnType<typeof createApp>>, n: number) => (await rpc(a, "search_catalog", { catalog: { query: "hoodie" } })).products[n].variants[0].id as string;
    const create = (a: Awaited<ReturnType<typeof createApp>>, variant: string, quantity: number) => rpc(a, "create_cart", { cart: { line_items: [{ item: { id: variant }, quantity }] } });

    test("after five refused quantities for a variant, every quantity above one is answered alike, so a search for the stock finds nothing", async () => {
      let now = Date.now();
      const a = await probeApp(() => now);
      const variant = await variantOf(a, 1);
      for (let i = 0; i < 5; i++) assert.equal((await create(a, variant, 1_000 + i)).ucp.status, "error");
      const inStock = await create(a, variant, 2);   // would be fine on a shop that stocks 25
      const overStock = await create(a, variant, 100_000);
      assert.equal(inStock.ucp.status, "error", "even a quantity the shop has is not confirmed once probing is suspected");
      assert.deepEqual(inStock.messages, overStock.messages, "same answer whatever the stock");
      assert.ok(!/\d/.test(inStock.messages[0].content));
      assert.equal((await create(a, variant, 1)).ucp.status, undefined, "a single unit is as public as the availability flag, so it still works");
      now += 10 * 60_000 + 1;
      assert.equal((await create(a, variant, 2)).ucp.status, undefined, "the window passed");
    });

    test("the cap is per variant, so another variant is not held", async () => {
      const a = await probeApp(() => Date.now());
      const [v1, v2] = [await variantOf(a, 2), await variantOf(a, 3)];
      for (let i = 0; i < 5; i++) await create(a, v1, 1_000 + i);
      assert.equal((await create(a, v1, 2)).ucp.status, "error");
      assert.equal((await create(a, v2, 2)).ucp.status, undefined);
    });

    test("update_cart is capped per cart across variants, and a line the cart already holds is not refused", async () => {
      const a = await probeApp(() => Date.now());
      const [v1, v2, v3] = [await variantOf(a, 4), await variantOf(a, 5), await variantOf(a, 6)];
      const made = await rpc(a, "create_cart", { cart: { line_items: [{ item: { id: v1 }, quantity: 3 }] } });
      assert.ok(made.id);
      const update = (lines: [string, number][]) => rpc(a, "update_cart", { id: made.id, cart: { line_items: lines.map(([id, quantity]) => ({ item: { id }, quantity })) } });
      for (let i = 0; i < 5; i++) assert.equal((await update([[v1, 3], [v2, 1_000 + i]])).ucp.status, "error");
      const again = await update([[v1, 3], [v3, 2]]);       // a variant never probed, in the probed cart
      assert.equal(again.ucp.status, "error");
      assert.equal(again.messages[0].code, (await update([[v1, 3], [v3, 100_000]])).messages[0].code);
      assert.equal((await update([[v1, 3]])).ucp.status, undefined, "what the cart already holds goes through");
    });
  });

  test("a refused update_cart changes nothing, even when an earlier step would have applied", async () => {
    const variant = (await call("search_catalog", { catalog: { query: "hoodie" } })).out.products[0].variants[0].id;
    const made = (await call("create_cart", { cart: { line_items: [{ item: { id: variant }, quantity: 1 }] } })).out;
    const unknown = (await call("update_cart", { id: made.id, cart: { line_items: [{ item: { id: "gid://shopify/ProductVariant/123456789" }, quantity: 1 }] } })).out;
    assert.equal(unknown.ucp.status, "error");
    assert.equal(unknown.messages[0].code, "merchandise_not_applicable");
    const tooMany = (await call("update_cart", { id: made.id, cart: { line_items: [{ item: { id: variant }, quantity: 1_000_000 }] } })).out;
    assert.equal(tooMany.ucp.status, "error");
    assert.ok(!/\d/.test(tooMany.messages[0].content), tooMany.messages[0].content);
    const after = (await call("get_cart", { id: made.id })).out;
    assert.deepEqual(after.line_items.map((l: Json) => [l.item.id, l.quantity]), [[variant, 1]]);
  });

  test("update_cart validates every field before it writes: one refused field and nothing changes", async () => {
    const hits = (await call("search_catalog", { catalog: { query: "hoodie" } })).out.products;
    const variant = hits[0].variants[0].id;
    const other = hits.flatMap((p: Json) => p.variants).find((v: Json) => v.id !== variant).id;
    const made = (await call("create_cart", { cart: { line_items: [{ item: { id: variant }, quantity: 1 }], buyer: { email: "first@example.com" } } })).out;
    const snapshot = async () => { const c = (await call("get_cart", { id: made.id })).out; return JSON.stringify([c.line_items.map((l: Json) => [l.item.id, l.quantity]), c.buyer ?? null, c.totals]); };
    const before = await snapshot();
    const lines = [{ item: { id: variant }, quantity: 1 }, { item: { id: other }, quantity: 1 }]; // would add a line, so a step has something to apply
    const bad: [string, Json][] = [
      ["a country that is not a two-letter code", { line_items: lines, buyer: { email: "second@example.com" }, context: { address_country: "Canada" } }],
      ["an email that is not an address", { line_items: lines, buyer: { email: "not an address" } }],
      ["an email that is not a string", { line_items: lines, buyer: { email: 5 } }],
      ["a buyer that is not an object", { line_items: lines, buyer: "second@example.com" }],
      ["a discount code that is not a string", { line_items: lines, discounts: { codes: ["WELCOME10", 7] } }],
      ["discounts that are not an object", { line_items: lines, discounts: "WELCOME10" }],
      ["a context that is not an object", { line_items: lines, context: "CA" }],
      ["too many discount codes", { line_items: lines, discounts: { codes: Array.from({ length: 251 }, (_, i) => `C${i}`) } }],
      ["a cart larger than a cart can hold", { line_items: [{ item: { id: variant }, quantity: 2_000_000_000 }, { item: { id: other }, quantity: 2_000_000_000 }] }],
    ];
    for (const [name, cart] of bad) {
      const r = await call("update_cart", { id: made.id, cart });
      assert.equal(r.status, 200, name);
      assert.ok(r.json.error?.code === -32602 || r.out?.ucp?.status === "error", `${name}: ${JSON.stringify(r.json).slice(0, 300)}`);
      assert.equal(await snapshot(), before, `${name}: the cart must be as it was`);
    }
    const ok = (await call("update_cart", { id: made.id, cart: { line_items: lines, buyer: { email: "Second@Example.com" }, context: { address_country: "CA" } } })).out;
    assert.equal(ok.line_items.length, 2);
    assert.equal(ok.buyer.email, "second@example.com");
  });

  test("a cart opens only with its key: a wrong key, no key or another shop's token finds nothing and changes nothing", async () => {
    const variant = (await call("search_catalog", { catalog: { query: "hoodie" } })).out.products[0].variants[0].id;
    const made = (await call("create_cart", { cart: { line_items: [{ item: { id: variant }, quantity: 1 }] } })).out;
    const token = /Cart\/([\w-]+)\?/.exec(made.id)![1];
    const forged = [`gid://shopify/Cart/${token}?key=${"0".repeat(32)}`, `gid://shopify/Cart/${token}`, `gid://shopify/Cart/${token}?key=`];
    for (const id of forged) {
      for (const [tool, args] of [["get_cart", { id }], ["update_cart", { id, cart: { line_items: [] } }], ["cancel_cart", { id }]] as [string, Json][]) {
        const r = await call(tool, args);
        assert.equal(r.status, 200);
        assert.equal(r.out.messages[0].code, "not_found", `${tool} ${id}`);
        assert.ok(!JSON.stringify(r.json).includes(made.id), "the real id is never echoed");
      }
    }
    const after = (await call("get_cart", { id: made.id })).out;
    assert.deepEqual(after.line_items.map((l: Json) => l.quantity), [1], "the cart is as it was");
  });

  test("cancel_cart closes a cart that went to checkout and came back, without touching that checkout's record or reminding the shopper", async () => {
    const variant = (await call("search_catalog", { catalog: { query: "hoodie" } })).out.products[0].variants[0].id;
    const made = (await call("create_cart", { cart: { line_items: [{ item: { id: variant }, quantity: 1 }], buyer: { email: "shopper@example.com" } } })).out;
    const link = new URL(made.continue_url);
    assert.equal((await app.request(`${link.pathname}${link.search}`)).status, 200, "the checkout starts");
    const token = /Cart\/([\w-]+)\?/.exec(made.id)![1];
    const [cart] = await t.db.select().from(carts).where(eq(carts.token, token));
    assert.equal((await call("cancel_cart", { id: made.id })).out.messages[0].code, "cart_not_cancellable", "an open checkout holds it");
    // The checkout ends unpaid (its session expired), and the cart is the shopper's again.
    await t.db.update(checkouts).set({ status: "expired" }).where(eq(checkouts.cartId, cart.id));
    await t.db.update(carts).set({ status: "open" }).where(eq(carts.id, cart.id));
    const canceled = await call("cancel_cart", { id: made.id });
    assert.equal(canceled.status, 200, JSON.stringify(canceled.json));
    assert.equal(canceled.out.messages[0].code, "cart_canceled");
    assert.equal((await call("get_cart", { id: made.id })).out.messages[0].code, "not_found");
    assert.equal((await call("cancel_cart", { id: made.id })).out.messages[0].code, "not_found", "a retry finds nothing");
    assert.equal((await t.db.select().from(checkouts).where(eq(checkouts.cartId, cart.id))).length, 1, "the checkout's record stays");
    const due = await findAbandoned(t.db, { afterHours: 0, orgId, now: new Date(Date.now() + 3_600_000) });
    assert.ok(!due.some((d) => d.cart_id === cart.id), "a cancelled cart gets no abandoned-checkout reminder");
  });

  /** Runs `body` with TRUST_PROXY set as given (the proxy setting is deployment-wide, read from the environment). */
  const withProxy = async (trust: string | undefined, body: () => Promise<void>) => {
    const before = process.env.TRUST_PROXY;
    if (trust === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = trust;
    try { await body(); } finally { if (before === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = before; }
  };
  const limitedApp = (ucp: Record<string, unknown>) => createApp(t.db, fakeDeps(new FakeStripe()), { hydrogen: { orgId }, admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}), ucp: ucp as any });
  const pingBy = (a: Awaited<ReturnType<typeof createApp>>, headers: Record<string, string> = {}, socket?: string) =>
    a.request("/api/ucp/mcp", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) },
      socket ? { incoming: { socket: { remoteAddress: socket } } } : undefined);

  test("calls are limited per caller address and per shop, and the limit lifts when the window passes", () => withProxy("true", async () => {
    let now = Date.now();
    const limited = await limitedApp({ perClient: 3, perShop: 5, windowMs: 60_000, now: () => now });
    const ping = (ip?: string) => pingBy(limited, ip ? { "x-real-ip": ip } : {});
    for (let i = 0; i < 3; i++) assert.equal((await ping("203.0.113.1")).status, 200);
    const refused = await ping("203.0.113.1");
    assert.equal(refused.status, 429);
    assert.ok(Number(refused.headers.get("retry-after")) > 0);
    assert.equal(((await refused.json()) as Json).error.code, -32000);
    assert.equal((await ping("203.0.113.2")).status, 200, "another caller is not held by the first one's limit");
    assert.equal((await ping()).status, 200, "a caller with no reported address still counts for the shop");
    assert.equal((await ping("203.0.113.3")).status, 429, "the shop has had its five calls in this window");
    now += 60_001;
    assert.equal((await ping("203.0.113.1")).status, 200);
  }));

  test("not behind a trusted proxy, a caller cannot buy itself a fresh budget by writing x-real-ip or x-forwarded-for", () => withProxy(undefined, async () => {
    const limited = await limitedApp({ perClient: 3, perShop: 1000, windowMs: 60_000 });
    for (let i = 0; i < 3; i++) assert.equal((await pingBy(limited, { "x-real-ip": `198.51.100.${i}`, "x-forwarded-for": `192.0.2.${i}` }, "203.0.113.9")).status, 200);
    assert.equal((await pingBy(limited, { "x-real-ip": "198.51.100.99" }, "203.0.113.9")).status, 429, "the socket's address is the one counted");
    assert.equal((await pingBy(limited, {}, "203.0.113.10")).status, 200, "another socket is not held");
  }));

  test("one address, or the callers with no address, cannot use up the shop's whole budget", () => withProxy("true", async () => {
    const limited = await limitedApp({ perClient: 100, perShop: 10, perShopClient: 3, windowMs: 60_000 });
    const ping = (ip?: string) => pingBy(limited, ip ? { "x-real-ip": ip } : {});
    for (let i = 0; i < 3; i++) assert.equal((await ping("203.0.113.1")).status, 200);
    assert.equal((await ping("203.0.113.1")).status, 429, "its share of the shop is spent while the shop still has 7 calls");
    for (let i = 0; i < 3; i++) assert.equal((await ping()).status, 200);
    assert.equal((await ping()).status, 429, "callers with no address share one slice");
    assert.equal((await ping("203.0.113.2")).status, 200, "a different address still has its own share");
  }));

  test("create_cart and update_cart omit zero items_discount, emit negative items_discount when discounted, and honor context.address_country without buyer.email", async () => {
    const variant = (await call("search_catalog", { catalog: { query: "hoodie" } })).out.products[0].variants[0].id;
    const noDiscount = (await call("create_cart", { cart: { line_items: [{ item: { id: variant }, quantity: 1 }] } })).out;
    assert.equal(noDiscount.totals.find((x: Json) => x.type === "items_discount"), undefined, "zero cart items_discount must be omitted");
    assert.equal(noDiscount.line_items[0].totals.find((x: Json) => x.type === "items_discount"), undefined, "zero line items_discount must be omitted");

    const codeId = randomUUIDv7();
    const gbMarketId = randomUUIDv7();
    const deMarketId = randomUUIDv7();
    const gbpRateId = randomUUIDv7();
    const eurRateId = randomUUIDv7();
    const [shopRow] = await t.db.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
    await t.db.insert(discountCodes).values({ orgId, id: codeId, code: "UCP10", kind: "percentage", percentOff: "10.00" });
    await t.db.insert(markets).values([
      { orgId, id: gbMarketId, legacyId: 8801n, handle: "ucp-gb", name: "UCP UK", currency: "GBP" },
      { orgId, id: deMarketId, legacyId: 8802n, handle: "ucp-de", name: "UCP Germany", currency: "EUR" },
    ]);
    await t.db.insert(marketCountries).values([
      { orgId, country: "GB", marketId: gbMarketId },
      { orgId, country: "DE", marketId: deMarketId },
    ]);
    await t.db.insert(exchangeRates).values([
      { orgId, id: gbpRateId, baseCurrency: shopRow.currency, quoteCurrency: "GBP", rate: "0.55", source: "test", fetchedAt: new Date() },
      { orgId, id: eurRateId, baseCurrency: shopRow.currency, quoteCurrency: "EUR", rate: "0.65", source: "test", fetchedAt: new Date() },
    ]);
    try {
      const discounted = (await call("create_cart", {
        cart: { line_items: [{ item: { id: variant }, quantity: 1 }], discounts: { codes: ["UCP10"] } },
      })).out;
      const cartDisc = discounted.totals.find((x: Json) => x.type === "items_discount");
      const lineDisc = discounted.line_items[0].totals.find((x: Json) => x.type === "items_discount");
      assert.ok(cartDisc && cartDisc.amount < 0, `expected negative cart items_discount, got ${JSON.stringify(discounted.totals)}`);
      assert.ok(lineDisc && lineDisc.amount < 0, `expected negative line items_discount, got ${JSON.stringify(discounted.line_items[0].totals)}`);

      // create_cart with context.address_country and NO buyer.email must still apply buyerIdentity.countryCode -> GBP market.
      const gbCart = (await call("create_cart", {
        cart: { line_items: [{ item: { id: variant }, quantity: 1 }], context: { address_country: "gb" } },
      })).out;
      assert.equal(gbCart.currency, "GBP");
      assert.equal(gbCart.buyer, undefined);
      const gbToken = /Cart\/([\w-]+)\?/.exec(gbCart.id)![1];
      const [gbRow] = await t.db.select().from(carts).where(eq(carts.token, gbToken));
      assert.equal(gbRow.buyerCountry, "GB");

      // update_cart with context.address_country and NO buyer.email must update buyerCountry -> EUR market.
      const deCart = (await call("update_cart", {
        id: gbCart.id,
        cart: { line_items: [{ id: gbCart.line_items[0].id, item: { id: variant }, quantity: 1 }], context: { address_country: "de" } },
      })).out;
      assert.equal(deCart.currency, "EUR");
      const [deRow] = await t.db.select().from(carts).where(eq(carts.token, gbToken));
      assert.equal(deRow.buyerCountry, "DE");

      // update_cart changing only context.address_country preserves an existing buyer.email.
      const withEmail = (await call("create_cart", {
        cart: { line_items: [{ item: { id: variant }, quantity: 1 }], buyer: { email: "keep@example.com" }, context: { address_country: "GB" } },
      })).out;
      assert.equal(withEmail.currency, "GBP");
      assert.equal(withEmail.buyer.email, "keep@example.com");
      const movedCountry = (await call("update_cart", {
        id: withEmail.id,
        cart: { line_items: [{ id: withEmail.line_items[0].id, item: { id: variant }, quantity: 1 }], context: { address_country: "DE" } },
      })).out;
      assert.equal(movedCountry.currency, "EUR");
      assert.equal(movedCountry.buyer.email, "keep@example.com");
    } finally {
      await t.db.update(carts).set({ marketId: null }).where(eq(carts.marketId, gbMarketId));
      await t.db.update(carts).set({ marketId: null }).where(eq(carts.marketId, deMarketId));
      await t.db.delete(marketCountries).where(eq(marketCountries.marketId, gbMarketId));
      await t.db.delete(marketCountries).where(eq(marketCountries.marketId, deMarketId));
      await t.db.delete(markets).where(eq(markets.id, gbMarketId));
      await t.db.delete(markets).where(eq(markets.id, deMarketId));
      await t.db.delete(exchangeRates).where(eq(exchangeRates.id, gbpRateId));
      await t.db.delete(exchangeRates).where(eq(exchangeRates.id, eurRateId));
      await t.db.delete(discountCodes).where(eq(discountCodes.id, codeId));
    }
  });

  // Last: a second shop makes the shop ambiguous for the token-less calls above.
  test("a cart id sent under another shop's storefront token finds nothing", async () => {
    const variant = (await call("search_catalog", { catalog: { query: "hoodie" } })).out.products[0].variants[0].id;
    const made = (await call("create_cart", { cart: { line_items: [{ item: { id: variant }, quantity: 1 }] } })).out;
    const other = await seedShop(t.db);
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update("other-shop-token").digest("hex") }).where(eq(shops.orgId, other.orgId));
    const theirs = { "X-Shopify-Storefront-Access-Token": "other-shop-token" };
    assert.equal((await call("get_cart", { id: made.id }, theirs)).out.messages[0].code, "not_found");
    assert.equal((await call("cancel_cart", { id: made.id }, theirs)).out.messages[0].code, "not_found");
    const ours = (await call("get_cart", { id: made.id }, { "X-Shopify-Storefront-Access-Token": "prototype-not-a-secret" })).out;
    assert.equal(ours.id, made.id);
  });
});
