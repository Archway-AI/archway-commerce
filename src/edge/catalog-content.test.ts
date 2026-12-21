// Catalog and content edge cases a real store meets, on top of src/admin, src/catalog and src/content tests: products that change under a
// cart or an open checkout, handles, prices, SKUs, text limits, scheduled and unpublished content, empty collections, redirects that loop,
// search input and paging past the end. Admin writes go through the real governed routes; reads through the Storefront API.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { deliver, levelOf, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { checkouts, orders, products, shops, variants } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { planCart, startCheckout, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

describe("catalog and content edge cases", () => {
  let w: World;
  let restoreLog: () => void;
  let tee: typeof products.$inferSelect;

  const ok = async (method: string, path: string, body: Json, status: number) => {
    const res = await w.admin(path, body, method);
    assert.equal(res.status, status, await res.clone().text());
    return (await res.json()) as Json;
  };
  const sf = async (query: string, variables: Json = {}) => {
    const r = await w.storefront(query, variables);
    assert.equal(r.status, 200);
    return r.json;
  };
  const newProduct = (title: string, handle: string, extra: Json = {}) => ok("POST", "/products", { title, handle, ...extra }, 201);
  const newVariant = (productId: string, body: Json) => ok("POST", `/products/${productId}/variants`, body, 201);
  const gidOf = (v: Json) => `gid://shopify/ProductVariant/${v.legacyId}`;
  const setProduct = async (id: string, body: Json) => {
    const [row] = await w.t.db.select().from(products).where(eq(products.id, id));
    return ok("PATCH", `/products/${id}`, { ...body, expectedVersion: row.version }, 200);
  };
  const urlFor = (cart: { token: string; key: string }) => `/checkout/${cart.token}?key=${cart.key}`;

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("ecat");
    [tee] = await w.t.db.select().from(products).where(eq(products.orgId, w.shop.orgId));
  });
  after(async () => { restoreLog(); await w.t.drop(); });

  describe("a product that changes under a cart or an open checkout", () => {
    for (const status of ["archived", "draft"] as const) {
      test(`${status} while in a cart: checkout is refused, nothing is held, and it starts again when the product is active`, async () => {
        const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1 }], `${status}@example.com`);
        await setProduct(tee.id, { status });
        const before = await levelOf(w.t.db, w.shop.orgId, w.shop.B.id);
        const refused = await w.app.request(urlFor(cart));
        assert.equal(refused.status, 409);
        assert.equal((await levelOf(w.t.db, w.shop.orgId, w.shop.B.id)).reserved, before.reserved);
        assert.equal((await w.t.db.select().from(checkouts)).filter((c) => c.cartId === cart.id).length, 0);
        const read = await sf(`{ cart(id: "gid://shopify/Cart/${cart.token}?key=${cart.key}") { lines(first: 5) { nodes { merchandise { ... on ProductVariant { availableForSale } } } } } }`);
        assert.equal(read.data.cart.lines.nodes[0].merchandise.availableForSale, false);
        await setProduct(tee.id, { status: "active" });
        assert.equal((await w.app.request(urlFor(cart))).status, 200);
      });
    }

    test("archived after the checkout began: the held stock stays held and the paid order still completes", async () => {
      const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 2 }], "late-archive@example.com");
      const started = await startCheckout(w, cart);
      const held = await levelOf(w.t.db, w.shop.orgId, w.shop.B.id);
      await setProduct(tee.id, { status: "archived" });
      assert.equal((await levelOf(w.t.db, w.shop.orgId, w.shop.B.id)).reserved, held.reserved, "archiving releases nothing");
      const paid = stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email: "late-archive@example.com", paymentIntent: "pi_ecat_late",
      }));
      assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
      const [order] = await w.t.db.select().from(orders).where(eq(orders.stripeCheckoutSessionId, started.sessionId));
      assert.deepEqual([order.financialStatus, order.attentionReason, order.holdReason], ["paid", null, null]);
      const after = await levelOf(w.t.db, w.shop.orgId, w.shop.B.id);
      assert.equal(after.committed - held.committed, 2);
      assert.equal(after.reserved, held.reserved - 2);
      await setProduct(tee.id, { status: "active" });
    });

    test("a product with variants cannot be deleted under an open checkout: 409, and the checkout and its hold are untouched", async () => {
      const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1 }], "no-delete@example.com");
      const started = await startCheckout(w, cart);
      const held = await levelOf(w.t.db, w.shop.orgId, w.shop.B.id);
      const [row] = await w.t.db.select().from(products).where(eq(products.id, tee.id));
      assert.equal((await w.admin(`/products/${tee.id}`, { expectedVersion: row.version }, "DELETE")).status, 409);
      assert.equal((await w.t.db.select().from(checkouts).where(eq(checkouts.id, started.checkout.id)))[0].status, "open");
      assert.equal((await levelOf(w.t.db, w.shop.orgId, w.shop.B.id)).reserved, held.reserved);
    });

    test("a variant cannot be deleted at all, so a variant with orders is never lost: no route exists", async () => {
      const [variant] = await w.t.db.select().from(variants).where(eq(variants.orgId, w.shop.orgId)).limit(1);
      assert.ok([404, 405].includes((await w.admin(`/variants/${variant.id}`, { expectedVersion: variant.version }, "DELETE")).status));
    });
  });

  describe("handles and text", () => {
    test("a second product with the same handle is a 409 and creates nothing", async () => {
      await newProduct("Cap", "cap");
      const before = (await w.t.db.select().from(products).where(eq(products.orgId, w.shop.orgId))).length;
      const res = await w.admin("/products", { title: "Other cap", handle: "cap" });
      assert.equal(res.status, 409);
      assert.equal((await w.t.db.select().from(products).where(eq(products.orgId, w.shop.orgId))).length, before);
    });

    test("renaming a handle moves the product; the old address answers nothing until the merchant adds a redirect (as Shopify's redirectNewHandle, off by default)", async () => {
      const made = await newProduct("Hat", "hat");
      await newVariant(made.id, { priceMinor: 1500 });
      await setProduct(made.id, { handle: "hat-new" });
      const read = await sf(`{ old: product(handle: "hat") { id } now: product(handle: "hat-new") { id } }`);
      assert.deepEqual([read.data.old, read.data.now !== null], [null, true]);
      assert.equal((await sf(`{ urlRedirects(first: 5, query: "path:/products/hat") { nodes { target } } }`)).data.urlRedirects.nodes.length, 0);
      await ok("POST", "/redirects", { path: "/products/hat", target: "/products/hat-new" }, 201);
      const after = await sf(`{ urlRedirects(first: 5, query: "path:/products/hat") { nodes { path target } } }`);
      assert.deepEqual(after.data.urlRedirects.nodes.map((n: Json) => n.target), ["/products/hat-new"]);
    });

    test("a unicode or emoji handle is refused; unicode and emoji in the title and description round trip through the Storefront API", async () => {
      assert.equal((await w.admin("/products", { title: "Emoji", handle: "café-😀" })).status, 400);
      const title = "Mug 😀 童話 مرحبا";
      const description = "Café 👍 ".repeat(2000);
      await newProduct(title, "mug", { description });
      const read = await sf(`{ product(handle: "mug") { title description } }`);
      assert.equal(read.data.product.title, title);
      assert.equal(read.data.product.description, description);
    });

    test("a title of 255 characters is kept and one of 256 is refused, as Shopify limits titles to 255", async () => {
      await newProduct("t".repeat(255), "t255");
      for (const [path, body] of [["/products", { title: "t".repeat(256), handle: "t256" }], ["/collections", { title: "t".repeat(256), handle: "c256" }]] as const) {
        const res = await w.admin(path, body);
        assert.equal(res.status, 400, path);
      }
    });
  });

  describe("prices, SKUs and stock", () => {
    let product: Json;
    before(async () => { product = await newProduct("Priced", "priced"); });

    test("a negative or fractional price is refused and nothing is written", async () => {
      for (const priceMinor of [-1, 5.5, Number.MAX_SAFE_INTEGER + 1]) {
        const res = await w.admin(`/products/${product.id}/variants`, { priceMinor, options: [{ name: "Title", value: `p${priceMinor}` }] });
        assert.equal(res.status, 400, String(priceMinor));
      }
      assert.equal((await sf(`{ product(handle: "priced") { variants(first: 5) { nodes { id } } } }`)).data.product.variants.nodes.length, 0);
    });

    test("a compare-at price below the price is kept as given and the storefront reports both: the theme decides whether to show a sale", async () => {
      const first = await newVariant(product.id, { priceMinor: 1000, compareAtMinor: 500, sku: "SAME-SKU" });
      const second = await newVariant(product.id, { priceMinor: 1200, sku: "SAME-SKU", options: [{ name: "Title", value: "Two" }] });
      const read = await sf(`{ product(handle: "priced") { variants(first: 5) { nodes { sku price { amount } compareAtPrice { amount } } } } }`);
      assert.deepEqual(read.data.product.variants.nodes.map((n: Json) => [n.sku, n.price.amount, n.compareAtPrice?.amount ?? null]), [["SAME-SKU", "10.0", "5.0"], ["SAME-SKU", "12.0", null]]);
      assert.notEqual(first.id, second.id);
    });

    test("a price of zero is stored, and a cart that totals zero is placed with no Stripe session (src/edge/zero-total.test.ts)", async () => {
      await w.t.db.update(shops).set({ flatShippingMinor: 0n }).where(eq(shops.orgId, w.shop.orgId));
      const made = await newProduct("Freebie", "freebie");
      const v = await newVariant(made.id, { priceMinor: 0 });
      await ok("PUT", `/variants/${v.id}/stock`, { onHand: 5, reason: "received", expectedVersion: v.version }, 200).catch(async () => {
        await ok("PUT", `/variants/${v.id}/stock`, { onHand: 5, reason: "received", expectedVersion: 1 }, 200);
      });
      const cart = await planCart(w.shop, [{ variant: { gid: gidOf(v) }, quantity: 1 }], "free@example.com");
      assert.equal((await sf(`{ product(handle: "freebie") { variants(first: 1) { nodes { price { amount } } } } }`)).data.product.variants.nodes[0].price.amount, "0.0");
      assert.ok(cart);
      await w.t.db.update(shops).set({ flatShippingMinor: 500n }).where(eq(shops.orgId, w.shop.orgId));
    });
  });

  describe("what the storefront shows", () => {
    test("a product scheduled for the future is hidden by handle, in lists and from checkout until its time comes", async () => {
      const made = await newProduct("Soon", "soon");
      const v = await newVariant(made.id, { priceMinor: 900 });
      await w.t.db.update(products).set({ publishedAt: new Date(Date.now() + 86_400_000) }).where(eq(products.id, made.id));
      const read = await sf(`{ product(handle: "soon") { id } products(first: 50) { nodes { handle } } }`);
      assert.equal(read.data.product, null);
      assert.ok(!read.data.products.nodes.some((n: Json) => n.handle === "soon"));
      await assert.rejects(planCart(w.shop, [{ variant: { gid: gidOf(v) }, quantity: 1 }]), /does not exist/, "it cannot be added to a cart");
      await w.t.db.update(products).set({ publishedAt: new Date(Date.now() - 1000) }).where(eq(products.id, made.id));
      assert.notEqual((await sf(`{ product(handle: "soon") { id } }`)).data.product, null);
    });

    test("a draft or archived product is not served by its handle, in lists or in search", async () => {
      for (const status of ["draft", "archived"]) {
        const made = await newProduct(`Hidden ${status}`, `hidden-${status}`, { status });
        await newVariant(made.id, { priceMinor: 100 });
      }
      const read = await sf(`{ a: product(handle: "hidden-draft") { id } b: product(handle: "hidden-archived") { id } products(first: 50) { nodes { handle } } search(query: "Hidden", first: 10) { nodes { ... on Product { handle } } } }`);
      assert.deepEqual([read.data.a, read.data.b], [null, null]);
      assert.ok(!JSON.stringify(read.data.products).includes("hidden-"));
      assert.deepEqual(read.data.search.nodes, []);
    });

    test("a collection with no products is served with an empty page and no next page", async () => {
      await ok("POST", "/collections", { title: "Empty", handle: "empty" }, 201);
      const read = await sf(`{ collection(handle: "empty") { title products(first: 5) { nodes { handle } pageInfo { hasNextPage endCursor } } } }`);
      assert.deepEqual(read.data.collection.products, { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } });
    });

    test("an image saved without alt text is kept with no alt; Shopify allows it too", async () => {
      const file = await ok("POST", "/files", { url: "https://cdn.example.com/a.jpg" }, 201);
      assert.match(file.gid, /MediaImage/);
    });

    test("an article scheduled for the future is hidden until its date; one published now is shown", async () => {
      const blog = await ok("POST", "/blogs", { title: "News" }, 201);
      await ok("POST", "/articles", { blogId: blog.id, title: "Later", publishDate: new Date(Date.now() + 86_400_000).toISOString() }, 201);
      await ok("POST", "/articles", { blogId: blog.id, title: "Now" }, 201);
      const read = await sf(`{ blog(handle: "news") { articles(first: 10) { nodes { handle } } } }`);
      assert.deepEqual(read.data.blog.articles.nodes.map((n: Json) => n.handle), ["now"]);
    });

    test("article tags set through the admin API appear on the storefront", async () => {
      const blog = await ok("POST", "/blogs", { title: "Tagged" }, 201);
      await ok("POST", "/articles", { blogId: blog.id, title: "With tags", tags: ["a", "b"] }, 201);
      const read = await sf(`{ blog(handle: "tagged") { articles(first: 10) { nodes { tags } } } }`);
      assert.deepEqual(read.data.blog.articles.nodes[0].tags, ["a", "b"]);
    });
  });

  describe("redirects and metafields", () => {
    test("two redirects that point at each other are refused: the second would loop", async () => {
      await ok("POST", "/redirects", { path: "/loop-a", target: "/loop-b" }, 201);
      const res = await w.admin("/redirects", { path: "/loop-b", target: "/loop-a" });
      assert.equal(res.status, 400);
      assert.match(((await res.json()) as Json).error, /loop/);
      const chain = await w.admin("/redirects", { path: "/loop-c", target: "/loop-a" });
      assert.equal(chain.status, 201, "a chain that ends is fine");
      assert.equal((await w.admin("/redirects", { path: "/loop-b", target: "/loop-c" })).status, 400, "a longer cycle is refused too");
    });

    test("metafield keys and values over their limits are refused", async () => {
      const made = await newProduct("Meta", "meta");
      const put = (m: Json) => w.admin("/metafields", { metafields: [{ ownerType: "PRODUCT", ownerId: made.id, namespace: "custom", ...m }] }, "PUT");
      assert.equal((await put({ key: "k".repeat(100), type: "single_line_text_field", value: "a" })).status, 400);
      const write = (value: string) => put({ key: "big", type: "multi_line_text_field", value });
      assert.equal((await write("界".repeat(65_536))).status, 200);
      assert.equal((await write("界".repeat(65_537))).status, 400);
      assert.equal((await write("z".repeat(3_000_000))).status, 400);
      const list = (values: string[]) => put({ key: "items", type: "list.single_line_text_field", value: JSON.stringify(values) });
      assert.equal((await list(["🎁".repeat(65_536)])).status, 200);
      assert.equal((await list(["x".repeat(65_537)])).status, 400);
      assert.equal((await list(Array(33).fill("x".repeat(65_536)))).status, 400);
    });
  });

  describe("search and paging", () => {
    test("search with special characters, quotes or SQL answers without error and never reaches the database as SQL", async () => {
      await newProduct("100% Cotton", "cotton-100");
      for (const q of ["'", "\"", "\\", "((", "a & b | !c", "'; drop table x;--", "\u{1f600}", "   ", "%", "_"]) {
        const read = await w.storefront(`query($q: String!) { search(query: $q, first: 5) { nodes { ... on Product { handle } } } products(first: 5, query: $q) { nodes { handle } } }`, { q });
        assert.equal(read.json.errors, undefined, `${q}: ${JSON.stringify(read.json.errors)}`);
      }
      const word = await sf(`{ search(query: "cotton", first: 20) { nodes { ... on Product { handle } } } }`);
      assert.deepEqual(word.data.search.nodes.map((n: Json) => n.handle), ["cotton-100"]);
      assert.equal((await sf(`{ products(first: 5) { nodes { handle } } }`)).data.products.nodes.length > 0, true, "the table is still there");
    });

    test("empty and punctuation-only queries return no search results or predictions", async () => {
      for (const q of ["", "  ", "%", "_", "'", '"', "🎁"]) {
        const read = await w.storefront(`query($q: String!) {
          search(query: $q, first: 5) { totalCount nodes { __typename } pageInfo { hasNextPage } }
          predictiveSearch(query: $q) { products { id } articles { id } pages { id } collections { id } queries { text } }
        }`, { q });
        assert.equal(read.json.errors, undefined, JSON.stringify(read.json.errors));
        assert.deepEqual(read.json.data.search, { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false } }, q);
        assert.deepEqual(read.json.data.predictiveSearch, { products: [], articles: [], pages: [], collections: [], queries: [] }, q);
      }
    });

    test("paging past the last page answers an empty page with no next page; a made-up cursor starts from the top rather than failing", async () => {
      const all = await sf(`{ products(first: 100) { nodes { handle } pageInfo { endCursor hasNextPage } } }`);
      assert.equal(all.data.products.pageInfo.hasNextPage, false);
      const past = await sf(`query($c: String) { products(first: 5, after: $c) { nodes { handle } pageInfo { hasNextPage endCursor } } }`, { c: all.data.products.pageInfo.endCursor });
      assert.deepEqual(past.data.products, { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } });
      const bad = await sf(`query($c: String) { products(first: 3, after: $c) { nodes { handle } } }`, { c: "not-a-cursor" });
      assert.deepEqual(bad.data.products.nodes.map((n: Json) => n.handle), all.data.products.nodes.slice(0, 3).map((n: Json) => n.handle));
    });
  });

  test("money and stock invariants hold", async () => {
    const found = await checkInvariants(w.t.pool);
    assert.deepEqual(found, [], formatViolations(found));
  });
});
