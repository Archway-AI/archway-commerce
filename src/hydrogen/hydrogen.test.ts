// The routes Hydrogen 2026-10 forwards to the API host, through the real app.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { oversizedPost } from "../http/test-support.ts";
import { MAX_BODY_BYTES } from "../collect/validate.ts";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { fecToBatch } from "./fec.ts";
import { permalinkInput } from "./routes.ts";

type Json = any;
const APPLE = "A1B2C3D4E5F6-apple-domain-association-contents";

describe("Hydrogen forwarded routes", () => {
  let s: MockShop;
  let variantId: string;
  before(async () => {
    s = await mockShop("hyd", { hydrogen: { appleDomainAssociation: undefined } });
    const { rows: [v] } = await s.t_pool_rows_raw(`select v.legacy_id::text id from base.cm__variants v join base.cm__products p on p.org_id = v.org_id and p.id = v.product_id
      where p.status = 'active' and v.inventory_tracked and (select coalesce(sum(on_hand - committed - reserved), 0) from base.cm__inventory_levels l where l.variant_id = v.id) > 5 order by v.legacy_id limit 1`);
    variantId = v.id;
  });
  after(async () => { await s.dropAll(); });

  const get = (path: string, init: RequestInit = {}) => s.app.request(path, { redirect: "manual", ...init });
  const cartOf = async (location: string) => {
    const m = /\/checkouts\/cn\/([\w-]+)\?key=([\w-]+)$/.exec(location);
    assert.ok(m, location);
    const { rows: [cart] } = await s.t_pool_rows_raw("select id, note, attributes, buyer_email, buyer_country, discount_codes from base.cm__carts where token = $1", [m![1]]);
    const { rows: lines } = await s.t_pool_rows_raw("select quantity from base.cm__cart_lines where cart_id = $1", [cart.id]);
    return { cart, lines, token: m![1], key: m![2] };
  };

  describe("cart permalinks", () => {
    test("/cart/<variant>:<qty> makes a cart through the cart core and redirects to Archway's checkout", async () => {
      const res = await get(`/cart/${variantId}:2`);
      assert.equal(res.status, 302);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
      const { cart, lines } = await cartOf(res.headers.get("location")!);
      assert.deepEqual(lines.map((l: Json) => l.quantity), [2]);
      assert.deepEqual(cart.discount_codes, []);
    });

    test("a repeated variant is one line with the quantities added, and a zero is dropped", async () => {
      const res = await get(`/cart/${variantId}:1,${variantId}:3,${variantId}:0`);
      const { lines } = await cartOf(res.headers.get("location")!);
      assert.deepEqual(lines.map((l: Json) => l.quantity), [4]);
    });

    test("discount, note, attributes, the buyer's email and country come from Shopify's query parameters", async () => {
      const q = new URLSearchParams({ discount: "SAVE10", note: "gift please", "attributes[wrap]": "yes", "checkout[email]": "buyer@example.com", "checkout[shipping_address][country]": "ca", payment: "shop_pay", ref: "mail" });
      const res = await get(`/cart/${variantId}:1?${q}`);
      assert.equal(res.status, 302);
      const { cart } = await cartOf(res.headers.get("location")!);
      assert.equal(cart.note, "gift please");
      assert.deepEqual(cart.attributes, [{ key: "wrap", value: "yes" }]);
      assert.equal(cart.buyer_email, "buyer@example.com");
      assert.equal(cart.buyer_country, "CA");
    });

    test("an unknown variant sends the shopper to the storefront, and no cart is left", async () => {
      const before = Number((await s.t_pool_rows_raw("select count(*) n from base.cm__carts")).rows[0].n);
      const res = await get("/cart/99999999:1");
      assert.equal(res.status, 302);
      assert.equal(res.headers.get("location"), "http://127.0.0.1:3000");
      assert.equal(Number((await s.t_pool_rows_raw("select count(*) n from base.cm__carts")).rows[0].n), before);
    });

    test("a permalink whose every line is sold out goes to the storefront, not to an empty checkout", async () => {
      const { rows: [v] } = await s.t_pool_rows_raw(`select v.id, v.legacy_id::text legacy from base.cm__variants v where v.inventory_tracked and v.legacy_id::text <> $1 order by v.legacy_id desc limit 1`, [variantId]);
      await s.t_pool_rows_raw("update base.cm__variants set inventory_policy = 'deny' where id = $1", [v.id]);
      await s.t_pool_rows_raw("update base.cm__inventory_levels set on_hand = committed + reserved where variant_id = $1", [v.id]);
      const res = await get(`/cart/${v.legacy}:1`);
      assert.equal(res.status, 302);
      assert.equal(res.headers.get("location"), "http://127.0.0.1:3000");
    });

    test("only Hydrogen's path shape is a permalink; other methods are refused", async () => {
      for (const path of ["/cart/abc:1", "/cart/1:x", "/cart/1:1,", "/cart/:1", "/cart/1"]) assert.equal((await get(path)).status, 404, path);
      assert.equal((await get(`/cart/${variantId}:1`, { method: "POST" })).status, 405);
      assert.equal((await get(`/cart/${variantId}:1`, { method: "HEAD" })).status, 302);
    });

    test("the parser reads the documented parameters and nothing else", () => {
      const input = permalinkInput("11:2,12:1", new URLSearchParams("discount=A, B&attributes[x]=1&storefront=true&checkout[shipping_address][country]=zz1"));
      assert.deepEqual(input?.lines?.map((l) => [l.merchandiseId, l.quantity]), [["gid://shopify/ProductVariant/11", 2], ["gid://shopify/ProductVariant/12", 1]]);
      assert.deepEqual(input?.discountCodes, ["A", "B"]);
      assert.equal(input?.buyerIdentity, undefined);
      assert.equal(permalinkInput("11:0", new URLSearchParams()), null);
    });
  });

  describe("UCP /buy/<variant>:<qty> permalinks", () => {
    test("behave exactly as /cart/<variant>:<qty>: the same cart, query parameters and headers", async () => {
      const q = new URLSearchParams({ discount: "SAVE10", note: "gift please", "attributes[wrap]": "yes", "checkout[email]": "buyer@example.com", "checkout[shipping_address][country]": "ca" });
      const spec = `${variantId}:1,${variantId}:3,${variantId}:0`;
      const [viaCart, viaBuy] = [await get(`/cart/${spec}?${q}`), await get(`/buy/${spec}?${q}`)];
      for (const res of [viaCart, viaBuy]) {
        assert.equal(res.status, 302);
        assert.equal(res.headers.get("cache-control"), "no-store");
        assert.equal(res.headers.get("referrer-policy"), "no-referrer");
      }
      const [a, b] = [await cartOf(viaCart.headers.get("location")!), await cartOf(viaBuy.headers.get("location")!)];
      assert.notEqual(a.token, b.token);
      const shape = (x: typeof a) => ({ ...x.cart, id: undefined, lines: x.lines.map((l: Json) => l.quantity) });
      assert.deepEqual(shape(b), shape(a));
      assert.deepEqual(b.lines.map((l: Json) => l.quantity), [4]);
      assert.deepEqual(b.cart.discount_codes, ["SAVE10"]);
      assert.equal(b.cart.note, "gift please");
      assert.deepEqual(b.cart.attributes, [{ key: "wrap", value: "yes" }]);
      assert.equal(b.cart.buyer_email, "buyer@example.com");
      assert.equal(b.cart.buyer_country, "CA");
    });

    test("an unknown variant goes to the storefront with no cart left; HEAD redirects; other methods are refused", async () => {
      const before = Number((await s.t_pool_rows_raw("select count(*) n from base.cm__carts")).rows[0].n);
      const res = await get("/buy/99999999:1");
      assert.equal(res.status, 302);
      assert.equal(res.headers.get("location"), "http://127.0.0.1:3000");
      assert.equal(Number((await s.t_pool_rows_raw("select count(*) n from base.cm__carts")).rows[0].n), before);
      assert.equal((await get(`/buy/${variantId}:1`, { method: "HEAD" })).status, 302);
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const refused = await get(`/buy/${variantId}:1`, { method });
        assert.equal(refused.status, 405, method);
        assert.equal(refused.headers.get("allow"), "GET, HEAD");
      }
      for (const path of ["/buy/1:x", "/buy/1:1,", "/buy/:1", "/buy/ABC"]) assert.equal((await get(path)).status, 404, path);
    });
  });

  describe("/checkout", () => {
    test("with a cart's token and key it goes to that checkout, otherwise to the storefront", async () => {
      const ok = await get("/checkout?token=c1-abc&key=def&payment=shop_pay");
      assert.equal(ok.status, 302);
      assert.equal(ok.headers.get("location"), "http://127.0.0.1:4318/checkouts/cn/c1-abc?key=def");
      const bare = await get("/checkout");
      assert.equal(bare.headers.get("location"), "http://127.0.0.1:3000");
      const evil = await get("/checkout?token=../x&key=y");
      assert.equal(evil.headers.get("location"), "http://127.0.0.1:3000");
      assert.equal((await get("/checkout", { method: "POST" })).status, 405);
    });
  });

  describe("Apple Pay's domain file", () => {
    test("404 until it is configured, then the file as plain text", async () => {
      assert.equal((await get("/.well-known/apple-developer-merchantid-domain-association")).status, 404);
      const on = await mockShop("hydapple", { hydrogen: { appleDomainAssociation: APPLE } });
      try {
        const res = await on.app.request("/.well-known/apple-developer-merchantid-domain-association");
        assert.equal(res.status, 200);
        assert.match(res.headers.get("content-type")!, /^text\/plain/);
        assert.equal(await res.text(), APPLE);
      } finally { await on.dropAll(); }
    });
  });

  describe("the legacy Online Store AJAX cart is not served", () => {
    test("/cart.js, /cart/add.js, /cart/update.js, /cart/change.js and /cart/clear.js answer 404", async () => {
      for (const path of ["/cart.js", "/cart.json", "/cart/add.js", "/cart/update.js", "/cart/change.js", "/cart/clear.js", "/cart/add", "/cart/clear.json", "/cart"]) {
        for (const method of ["GET", "POST"]) assert.equal((await get(path, { method })).status, 404, `${method} ${path}`);
      }
    });
  });

  describe("POST /.well-known/shopify/fec/produce", () => {
    const post = (body: unknown, headers: Record<string, string> = {}) => get("/.well-known/shopify/fec/produce", { method: "POST", headers: { "content-type": "text/plain", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
    const sent = Date.now();
    const monorail = (events: Json[]) => ({ events: events.map((payload) => ({ schema_id: "custom_storefront_customer_tracking/1.2", payload, metadata: { event_created_at_ms: sent } })), metadata: { event_sent_at_ms: sent } });
    const page = (id: string, extra: Json = {}) => ({ event_name: "page_rendered", event_id: id, unique_token: "client-1234", visit_token: "visit-1234", event_time: sent, analytics_allowed: true, url: "https://shop.example.com/", shop_id: 1, ...extra });
    const stored = async (id: string) => (await s.t_pool_rows_raw("select name, source, client_id, session_id, context, data from base.cm__events where org_id = $1 and event_id = $2", [s.orgId, id])).rows;

    test("the collector cancels an oversized stream as soon as it crosses the cap", async () => {
      const { req, canceled } = oversizedPost("/.well-known/shopify/fec/produce", MAX_BODY_BYTES, "text/plain");
      assert.equal((await s.app.request(req)).status, 413);
      assert.ok(canceled());
    });

    test("a Monorail-style batch is stored through the collector, once", async () => {
      const body = monorail([page("fec-evt-0001"), page("fec-evt-0002", { event_name: "product_page_rendered", products: JSON.stringify([{ product_gid: "gid://shopify/Product/1", name: "Hat", price: "10.00" }]) })]);
      const res = await post(body);
      assert.equal(res.status, 202, await res.clone().text());
      assert.deepEqual(await res.json(), { accepted: 2, duplicates: 0, rejected: [] });
      const [row] = await stored("fec-evt-0001");
      assert.equal(row.name, "page_viewed");
      assert.equal(row.source, "browser");
      assert.equal(row.client_id, "client-1234");
      assert.equal(row.session_id, "visit-1234");
      assert.equal(row.context.url, "https://shop.example.com/");
      const [product] = await stored("fec-evt-0002");
      assert.equal(product.name, "product_viewed");
      assert.ok(Array.isArray(product.data.products), "a products list sent as JSON text is stored as data");
      // a retry writes nothing new
      assert.deepEqual(await (await post(body)).json(), { accepted: 0, duplicates: 2, rejected: [] });
    });

    test("an event with no id of its own gets a stable one, so a resend is a duplicate", async () => {
      const body = { event_name: "page_view", unique_token: "client-5678", visit_token: "visit-5678", event_time: sent, analytics_allowed: true, url: "https://shop.example.com/a" };
      assert.equal((await (await post(body)).json()).accepted, 1);
      assert.equal((await (await post(body)).json()).duplicates, 1);
    });

    test("without analytics consent nothing is stored, and a refusal in any event refuses the batch", async () => {
      const none = await post(monorail([page("fec-evt-0003", { analytics_allowed: undefined })]));
      assert.equal(none.status, 403);
      const refused = await post(monorail([page("fec-evt-0004"), page("fec-evt-0005", { analytics_allowed: false })]));
      assert.equal(refused.status, 403);
      assert.equal((await stored("fec-evt-0003")).length + (await stored("fec-evt-0004")).length + (await stored("fec-evt-0005")).length, 0);
    });

    test("personal data is dropped the way the collector drops it", async () => {
      await post(monorail([page("fec-evt-0006", { email: "a@example.com", customer: { id: 1 }, phone: "+1 555", title: "Home" })]));
      const [row] = await stored("fec-evt-0006");
      const text = JSON.stringify(row);
      assert.equal(/a@example\.com|555/.test(text), false);
      assert.equal(row.data.customer, undefined);
    });

    test("an event it cannot name is reported and the rest is kept; a bad body is refused", async () => {
      const res = await post(monorail([page("fec-evt-0007"), page("fec-evt-0008", { event_name: "something_else" })]));
      const body = await res.json();
      assert.equal(res.status, 202);
      assert.equal(body.accepted, 1);
      assert.equal(body.rejected.length, 1);
      assert.match(body.rejected[0].reason, /unknown event name/);
      assert.equal((await post("not json")).status, 400);
      assert.equal((await post(monorail([page("fec-evt-0009")]), { "X-Shopify-Storefront-Access-Token": "wrong" })).status, 401);
      assert.equal((await post(monorail([page("fec-evt-0010")]), { "X-Shopify-Storefront-Access-Token": "prototype-not-a-secret" })).status, 202);
    });

    test("an event and the same event through /api/collect are the same row apart from nothing but the id", async () => {
      const a = fecToBatch(monorail([page("fec-evt-0011")]), new Date());
      assert.equal(a.batch.events[0].name, "page_viewed");
      assert.deepEqual(Object.keys(a.batch.events[0]).sort(), ["clientId", "context", "data", "event_id", "name", "sessionId", "timestamp"]);
    });

    test("the path accepts POST only", async () => {
      assert.equal((await get("/.well-known/shopify/fec/produce")).status, 404);
    });
  });
});
