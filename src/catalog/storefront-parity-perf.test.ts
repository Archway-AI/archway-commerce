// Storefront GraphQL Shopify parity & hot-path performance tests (Lane E4):
// 1. products(query:) predicates: available_for_sale:true|false, status:active|draft, title:<term> / title:"quoted", negated -tag:/-vendor:/-product_type:/-title:/tag_not:.
// 2. collections(query:) filtering (plain text, title:, handle:, negated, relevance sort).
// 3. search(unavailableProducts: HIDE | LAST | SHOW) with multi-variant products, sortKey, reverse, and cursor pagination.
// 4. shop.paymentSettings acceptedCardBrands & supportedDigitalWallets across Stripe, Braintree, PayPal, and express wallet settings.
// 5. localization ICU memoization correctness & measured microbenchmark speedup.
// 6. nodes(ids:) type-batched SQL query count + exact order/duplicate/null/tenant parity.
// 7. Product.collections tickBatch DataLoader SQL query count (1 SQL statement for 20 products, not 20).
// 8. SQL-paginated sitemaps (HTTP + GraphQL Sitemap.pagesCount SQL COUNT(*) + Sitemap.resources LIMIT/OFFSET), weak ETag/304, and gzip/br compression.
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { performance } from "node:perf_hooks";
import { after, before, describe, test } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import pg from "pg";
import { fakeDeps, FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import {
  articles,
  blogs,
  collectionProducts,
  collections,
  files,
  inventoryLevels,
  locations,
  marketCountries,
  markets,
  metaobjectDefinitions,
  metaobjects,
  pages,
  paymentAccounts,
  products,
  shopSecrets,
  shopSettingsRows,
  shops,
  urlRedirects,
  variants,
} from "../db/schema.ts";
import { gid } from "../format.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { currencySymbol, displayName, parseProductQuery } from "./resolvers.ts";
import { sitemapRoutes } from "./sitemap.ts";

const TOKEN = "storefront-token-lane-e4-parity";

function applicationReads(statements: string[]): string[] {
  return statements.filter((q) => !/^\s*(?:begin\b|commit\b|rollback\b|select not \(rolsuper or rolbypassrls\)|select set_config)/i.test(q));
}

function captureStatements<T>(fn: () => Promise<T>): Promise<{ result: T; statements: string[] }> {
  const statements: string[] = [];
  const original = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  const textOf = (arg: unknown): string => (typeof arg === "string" ? arg : ((arg as { text?: string } | undefined)?.text ?? "?"));
  (pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown }).query = function (this: unknown, ...args: unknown[]) {
    statements.push(textOf(args[0]));
    return original.apply(this, args);
  };
  return fn().then(
    (result) => {
      (pg.Client.prototype as unknown as { query: unknown }).query = original;
      return { result, statements };
    },
    (err) => {
      (pg.Client.prototype as unknown as { query: unknown }).query = original;
      throw err;
    },
  );
}

describe("Storefront parity traps & 10-28x hot-path performance (Lane E4)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let otherShop: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;
  let locationId: string;
  let restoreLog: () => void;

  const call = async <T>(query: string, variables: Record<string, unknown> = {}): Promise<T> => {
    const res = await app.request("/api/2026-10/graphql.json", {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-storefront-access-token": TOKEN },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { data?: T; errors?: unknown };
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return json.data as T;
  };

  const productGids: string[] = [];
  const variantGids: string[] = [];
  const collectionGids: string[] = [];
  const metaobjectGids: string[] = [];
  const fileGids: string[] = [];
  const redirectGids: string[] = [];
  let draftProductGid = "";
  let otherShopProductGid = "";

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("lane_e4");
    shop = await seedShop(t.db, { stockA: 5 });
    otherShop = await seedShop(t.db, { stockA: 5 });
    await t.db.update(shops)
      .set({ currency: "USD", country: "US", storefrontTokenSha256: createHash("sha256").update(TOKEN).digest("hex") })
      .where(eq(shops.orgId, shop.orgId));
    app = await createApp(t.db, fakeDeps(new FakeStripe()));

    const [loc] = await t.db.select({ id: locations.id }).from(locations).where(eq(locations.orgId, shop.orgId)).limit(1);
    locationId = loc.id;

    // Hide the default seed product so our assertions have a clean, known catalog.
    await t.db.update(products).set({ status: "archived" }).where(eq(products.orgId, shop.orgId));

    const past = new Date("2025-01-01T00:00:00Z");
    const future = new Date("2199-01-01T00:00:00Z");

    const addProd = async (spec: {
      legacyId: bigint;
      handle: string;
      title: string;
      vendor: string;
      productType: string;
      tags: string[];
      description?: string;
      status?: "active" | "draft";
      variantSpecs: { legacyId: bigint; title: string; priceMinor: bigint; onHand: number }[];
    }) => {
      const id = randomUUIDv7();
      await t.db.insert(products).values({
        orgId: shop.orgId,
        id,
        legacyId: spec.legacyId,
        handle: spec.handle,
        title: spec.title,
        description: spec.description ?? "",
        vendor: spec.vendor,
        productType: spec.productType,
        tags: spec.tags,
        status: spec.status ?? "active",
        publishedAt: past,
      });
      for (const [i, v] of spec.variantSpecs.entries()) {
        const vid = randomUUIDv7();
        await t.db.insert(variants).values({
          orgId: shop.orgId,
          id: vid,
          legacyId: v.legacyId,
          productId: id,
          title: v.title,
          position: i + 1,
          priceMinor: v.priceMinor,
          currency: "USD",
          inventoryTracked: true,
          inventoryPolicy: "deny",
        });
        await t.db.insert(inventoryLevels).values({
          orgId: shop.orgId,
          variantId: vid,
          locationId,
          onHand: v.onHand,
          committed: 0,
          reserved: 0,
        });
      }
      return id;
    };

    // Catalog for query predicates & unavailableProducts tests:
    // - in-stock-a: "Soft Cotton Hoodie", Archway, Apparel, [featured, winter], $40, stock 10
    // - multi-var: "Trail Runner Hoodie", Peak, Footwear, [featured, outdoor], $30 (S in stock, M sold out -> availableForSale: true)
    // - sold-out-a: "Classic Cotton Hoodie", Archway, Apparel, [featured, clearance], $20, stock 0 (availableForSale: false)
    // - sold-out-b: "Vintage Wool Coat", Heritage, Outerwear, [clearance], $80, stock 0 (availableForSale: false)
    // - in-stock-b: "Canvas Tote Bag", Heritage, Accessories, [summer], $15, stock 5 (description mentions "Hoodie" to test title: specificity)
    await addProd({
      legacyId: 1001n, handle: "in-stock-a", title: "Soft Cotton Hoodie", vendor: "Archway", productType: "Apparel",
      tags: ["featured", "winter"], variantSpecs: [{ legacyId: 2001n, title: "M", priceMinor: 4000n, onHand: 10 }],
    });
    await addProd({
      legacyId: 1002n, handle: "multi-var", title: "Trail Runner Hoodie", vendor: "Peak", productType: "Footwear",
      tags: ["featured", "outdoor"],
      variantSpecs: [
        { legacyId: 2002n, title: "S", priceMinor: 3000n, onHand: 3 },
        { legacyId: 2003n, title: "M", priceMinor: 3000n, onHand: 0 },
      ],
    });
    await addProd({
      legacyId: 1003n, handle: "sold-out-a", title: "Classic Cotton Hoodie", vendor: "Archway", productType: "Apparel",
      tags: ["featured", "clearance"], variantSpecs: [{ legacyId: 2004n, title: "L", priceMinor: 2000n, onHand: 0 }],
    });
    await addProd({
      legacyId: 1004n, handle: "sold-out-b", title: "Vintage Wool Coat", vendor: "Heritage", productType: "Outerwear",
      tags: ["clearance"], variantSpecs: [{ legacyId: 2005n, title: "M", priceMinor: 8000n, onHand: 0 }],
    });
    await addProd({
      legacyId: 1005n, handle: "in-stock-b", title: "Canvas Tote Bag", vendor: "Heritage", productType: "Accessories",
      tags: ["summer"], description: "Pairs great with any Cotton Hoodie",
      variantSpecs: [{ legacyId: 2006n, title: "OS", priceMinor: 1500n, onHand: 5 }],
    });
    await addProd({
      legacyId: 1099n, handle: "draft-hidden", title: "Draft Hoodie", vendor: "Archway", productType: "Apparel",
      tags: ["featured"], status: "draft", variantSpecs: [{ legacyId: 2099n, title: "S", priceMinor: 1000n, onHand: 5 }],
    });
    draftProductGid = gid("Product", 1099n);

    // Other shop's product for tenant isolation in nodes(ids:)
    const otherProdId = randomUUIDv7();
    await t.db.insert(products).values({
      orgId: otherShop.orgId, id: otherProdId, legacyId: 9991n, handle: "other-shop-item", title: "Other Item", status: "active", publishedAt: past,
    });
    otherShopProductGid = gid("Product", 9991n);

    // Collections: 4 visible + 1 scheduled future (must be hidden)
    const colSpecs = [
      { legacyId: 3001n, handle: "summer-sale", title: "Summer Sale", publishedAt: past },
      { legacyId: 3002n, handle: "winter-essentials", title: "Winter Essentials", publishedAt: past },
      { legacyId: 3003n, handle: "summer-archive", title: "Summer Archive", publishedAt: past },
      { legacyId: 3004n, handle: "featured-drops", title: "Featured Drops", publishedAt: past },
      { legacyId: 3005n, handle: "future-drop", title: "Future Drop", publishedAt: future },
    ];
    const colIds: string[] = [];
    for (const c of colSpecs) {
      const id = randomUUIDv7();
      colIds.push(id);
      await t.db.insert(collections).values({ orgId: shop.orgId, id, ...c });
      if (c.publishedAt === past) collectionGids.push(gid("Collection", c.legacyId));
    }

    // Add 20 batch products + attach to collections for Product.collections DataLoader & nodes(ids:) batching tests
    for (let i = 0; i < 20; i++) {
      const pLeg = 5000n + BigInt(i);
      const vLeg = 6000n + BigInt(i);
      const pid = await addProd({
        legacyId: pLeg,
        handle: `batch-item-${String(i).padStart(2, "0")}`,
        title: `Batch Item ${String(i).padStart(2, "0")}`,
        vendor: "BatchCo",
        productType: "Batch",
        tags: ["batch"],
        variantSpecs: [{ legacyId: vLeg, title: "Default", priceMinor: 1000n, onHand: 5 }],
      });
      productGids.push(gid("Product", pLeg));
      if (i < 5) variantGids.push(gid("ProductVariant", vLeg));
      // Attach each product to 2 visible collections + the 1 hidden future collection
      await t.db.insert(collectionProducts).values([
        { orgId: shop.orgId, collectionId: colIds[i % 4], productId: pid, position: i },
        { orgId: shop.orgId, collectionId: colIds[(i + 1) % 4], productId: pid, position: i },
        { orgId: shop.orgId, collectionId: colIds[4], productId: pid, position: i },
      ]);
    }

    // Metaobjects, Files, Redirects for nodes(ids:) multi-type batching test
    const defId = randomUUIDv7();
    await t.db.insert(metaobjectDefinitions).values({
      orgId: shop.orgId, id: defId, legacyId: 7000n, type: "badge", name: "Badge", storefrontAccess: true,
      fieldDefinitions: [{ key: "label", name: "Label", type: "single_line_text_field" }],
    });
    for (let i = 0; i < 5; i++) {
      const leg = 7100n + BigInt(i);
      await t.db.insert(metaobjects).values({
        orgId: shop.orgId, id: randomUUIDv7(), legacyId: leg, definitionId: defId, handle: `badge-${i}`, status: "active", fields: { label: `Badge ${i}` },
      });
      metaobjectGids.push(gid("Metaobject", leg));
    }
    for (let i = 0; i < 3; i++) {
      const leg = 7200n + BigInt(i);
      const kind = i === 0 ? "generic_file" : "image";
      await t.db.insert(files).values({
        orgId: shop.orgId, id: randomUUIDv7(), legacyId: leg, kind, url: `https://cdn.example/f-${i}.bin`, alt: `File ${i}`,
      });
      fileGids.push(gid(kind === "generic_file" ? "GenericFile" : "MediaImage", leg));
    }
    for (let i = 0; i < 3; i++) {
      const leg = 7300n + BigInt(i);
      await t.db.insert(urlRedirects).values({
        orgId: shop.orgId, id: randomUUIDv7(), legacyId: leg, path: `/old-${i}`, target: `/new-${i}`,
      });
      redirectGids.push(gid("UrlRedirect", leg));
    }

    // Blogs & articles for sitemap pagination test
    const b1 = randomUUIDv7();
    const b2 = randomUUIDv7();
    await t.db.insert(blogs).values([
      { orgId: shop.orgId, id: b1, legacyId: 8001n, handle: "news", title: "News", publishedAt: past },
      { orgId: shop.orgId, id: b2, legacyId: 8002n, handle: "guides", title: "Guides", publishedAt: past },
    ]);
    await t.db.insert(articles).values([
      { orgId: shop.orgId, id: randomUUIDv7(), blogId: b1, legacyId: 8101n, handle: "a1", title: "A1", contentHtml: "<p>1</p>", publishedAt: past },
      { orgId: shop.orgId, id: randomUUIDv7(), blogId: b1, legacyId: 8102n, handle: "a2", title: "A2", contentHtml: "<p>2</p>", publishedAt: past },
      { orgId: shop.orgId, id: randomUUIDv7(), blogId: b2, legacyId: 8103n, handle: "a3", title: "A3", contentHtml: "<p>3</p>", publishedAt: past },
    ]);
    await t.db.insert(pages).values([
      { orgId: shop.orgId, id: randomUUIDv7(), legacyId: 8201n, handle: "faq", title: "FAQ", bodyHtml: "<p>FAQ</p>", published: true },
    ]);
  });

  after(async () => {
    restoreLog();
    await t.drop();
  });

  test("1A: products(query:) parses available_for_sale, status:active, quoted title:, and negated predicates without degrading into literal words", async () => {
    assert.deepEqual(parseProductQuery("available_for_sale:true"), { search: null, filters: [{ availableForSale: true }] });
    assert.deepEqual(parseProductQuery("status:active AND available_for_sale:true"), { search: null, filters: [{ availableForSale: true }] });
    assert.deepEqual(parseProductQuery('title:"Soft Cotton Hoodie" -tag:clearance'), { search: null, filters: [{ title: "Soft Cotton Hoodie" }, { notTag: "clearance" }] });

    const handlesOf = async (query: string) => {
      const data = await call<{ products: { nodes: { handle: string; availableForSale: boolean }[] } }>(
        `query($q: String) { products(first: 50, query: $q, sortKey: ID) { nodes { handle availableForSale } } }`,
        { q: query },
      );
      return data.products.nodes;
    };

    // Previously available_for_sale:true searched for literal word "true" -> 0 products!
    const avail = await handlesOf("available_for_sale:true tag:featured");
    assert.deepEqual(avail.map((p) => p.handle), ["in-stock-a", "multi-var"]);
    assert.ok(avail.every((p) => p.availableForSale === true));

    // available_for_sale:false returns ONLY completely sold-out products (NOT multi-var which has 1 available variant).
    const unavail = await handlesOf("available_for_sale:false");
    assert.deepEqual(unavail.map((p) => p.handle), ["sold-out-a", "sold-out-b"]);
    assert.ok(unavail.every((p) => p.availableForSale === false));

    // status:active is gracefully ignored (Storefront only returns active products); status:draft returns 0.
    const active = await handlesOf("status:active tag:featured");
    assert.deepEqual(active.map((p) => p.handle), ["in-stock-a", "multi-var", "sold-out-a"]);
    assert.deepEqual(await handlesOf("status:draft"), []);
    assert.deepEqual(await handlesOf("-status:active"), []);
    assert.deepEqual((await handlesOf("-status:draft tag:featured")).map((p) => p.handle), ["in-stock-a", "multi-var", "sold-out-a"]);

    // title: matches product title ONLY (not description: "in-stock-b" mentions "Cotton Hoodie" in description only).
    const titlePhrase = await handlesOf('title:"Cotton Hoodie"');
    assert.deepEqual(titlePhrase.map((p) => p.handle), ["in-stock-a", "sold-out-a"]);

    // Negated predicates: -tag:, tag_not:, -vendor:, -product_type:, -title:
    const combined = await handlesOf('status:active AND available_for_sale:true AND tag:featured -vendor:Peak -tag:clearance');
    assert.deepEqual(combined.map((p) => p.handle), ["in-stock-a"]);

    const exclType = await handlesOf("tag:featured -product_type:Apparel");
    assert.deepEqual(exclType.map((p) => p.handle), ["multi-var"]);

    const exclTagNot = await handlesOf("tag:featured tag_not:clearance");
    assert.deepEqual(exclTagNot.map((p) => p.handle), ["in-stock-a", "multi-var"]);

    const exclTitle = await handlesOf('title:Hoodie -title:"Trail Runner"');
    assert.deepEqual(exclTitle.map((p) => p.handle), ["in-stock-a", "sold-out-a"]);
  });

  test("1B: collections(query:) filters by title:, handle:, plain text, negation, and relevance", async () => {
    const colHandles = async (query: string | null, sortKey = "ID") => {
      const data = await call<{ collections: { nodes: { handle: string; title: string }[] } }>(
        `query($q: String, $sortKey: CollectionSortKeys) { collections(first: 20, query: $q, sortKey: $sortKey) { nodes { handle title } } }`,
        { q: query, sortKey },
      );
      return data.collections.nodes.map((c) => c.handle);
    };

    assert.deepEqual(await colHandles("summer"), ["summer-sale", "summer-archive"]);
    assert.deepEqual(await colHandles('title:"Summer Sale"'), ["summer-sale"]);
    assert.deepEqual(await colHandles("title:summer -title:archive"), ["summer-sale"]);
    assert.deepEqual(await colHandles("handle:winter"), ["winter-essentials"]);
    assert.deepEqual(await colHandles("Summer Sale", "RELEVANCE"), ["summer-sale"]);
    // Future-scheduled collection never leaks even when matched by query.
    assert.deepEqual(await colHandles("future"), []);
  });

  test("1C: search(unavailableProducts:) supports HIDE, LAST, and SHOW with sortKey, reverse, and cursor pagination", async () => {
    const runSearch = async (vars: Record<string, unknown>) => {
      const data = await call<{
        search: {
          totalCount: number;
          edges: { cursor: string; node: { __typename: string; handle?: string; availableForSale?: boolean } }[];
          pageInfo: { hasNextPage: boolean; hasPreviousPage: boolean; startCursor: string | null; endCursor: string | null };
        };
      }>(
        `query($q: String!, $first: Int, $last: Int, $after: String, $before: String, $sortKey: SearchSortKeys, $reverse: Boolean, $unavailableProducts: SearchUnavailableProductsType) {
          search(query: $q, types: [PRODUCT], first: $first, last: $last, after: $after, before: $before, sortKey: $sortKey, reverse: $reverse, unavailableProducts: $unavailableProducts) {
            totalCount
            edges { cursor node { __typename ... on Product { handle availableForSale } } }
            pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
          }
        }`,
        vars,
      );
      return data.search;
    };

    // Query "Hoodie" matches: in-stock-a ($40, avail), multi-var ($30, avail), sold-out-a ($20, unavail), in-stock-b ($15, avail via description).
    const hide = await runSearch({ q: "Hoodie", first: 20, sortKey: "PRICE", unavailableProducts: "HIDE" });
    assert.equal(hide.totalCount, 3);
    assert.deepEqual(hide.edges.map((e) => e.node.handle), ["in-stock-b", "multi-var", "in-stock-a"]);
    assert.ok(hide.edges.every((e) => e.node.availableForSale === true));

    // SHOW keeps sold-out-a ($20) in its normal price position between $15 and $30.
    const show = await runSearch({ q: "Hoodie", first: 20, sortKey: "PRICE", unavailableProducts: "SHOW" });
    assert.equal(show.totalCount, 4);
    assert.deepEqual(show.edges.map((e) => e.node.handle), ["in-stock-b", "sold-out-a", "multi-var", "in-stock-a"]);

    // LAST puts all available products first (sorted by PRICE), then unavailable products last (with zero duplicates for multi-var).
    const lastAsc = await runSearch({ q: "Hoodie", first: 20, sortKey: "PRICE", unavailableProducts: "LAST" });
    assert.equal(lastAsc.totalCount, 4);
    assert.deepEqual(lastAsc.edges.map((e) => e.node.handle), ["in-stock-b", "multi-var", "in-stock-a", "sold-out-a"]);

    // LAST with reverse: true still puts available products first (descending price), then unavailable products last.
    const lastDesc = await runSearch({ q: "Hoodie", first: 20, sortKey: "PRICE", reverse: true, unavailableProducts: "LAST" });
    assert.equal(lastDesc.totalCount, 4);
    assert.deepEqual(lastDesc.edges.map((e) => e.node.handle), ["in-stock-a", "multi-var", "in-stock-b", "sold-out-a"]);

    // Paginating across the available -> unavailable boundary under LAST (forward & backward).
    const p1 = await runSearch({ q: "Hoodie", first: 2, sortKey: "PRICE", unavailableProducts: "LAST" });
    assert.deepEqual(p1.edges.map((e) => e.node.handle), ["in-stock-b", "multi-var"]);
    assert.equal(p1.pageInfo.hasNextPage, true);
    const p2 = await runSearch({ q: "Hoodie", first: 2, after: p1.pageInfo.endCursor, sortKey: "PRICE", unavailableProducts: "LAST" });
    assert.deepEqual(p2.edges.map((e) => e.node.handle), ["in-stock-a", "sold-out-a"]);
    assert.equal(p2.pageInfo.hasNextPage, false);
    assert.equal(p2.pageInfo.hasPreviousPage, true);

    const back = await runSearch({ q: "Hoodie", last: 2, before: p2.edges[1].cursor, sortKey: "PRICE", unavailableProducts: "LAST" });
    assert.deepEqual(back.edges.map((e) => e.node.handle), ["multi-var", "in-stock-a"]);
  });

  test("2B: shop.paymentSettings populates acceptedCardBrands and supportedDigitalWallets from configured payment providers", async () => {
    const queryPaymentSettings = () =>
      call<{ shop: { paymentSettings: { acceptedCardBrands: string[]; supportedDigitalWallets: string[]; currencyCode: string; countryCode: string } } }>(
        `query { shop { paymentSettings { currencyCode countryCode acceptedCardBrands supportedDigitalWallets } } }`,
      ).then((d) => d.shop.paymentSettings);

    // Default unconfigured shop: empty card brands & wallets.
    assert.deepEqual(await queryPaymentSettings(), {
      currencyCode: "USD", countryCode: "US", acceptedCardBrands: [], supportedDigitalWallets: [],
    });

    // Stripe BYOK (secret exists, no Apple Pay domain file): 6 card brands + GOOGLE_PAY.
    await t.db.insert(shopSecrets).values({ orgId: shop.orgId, name: "stripe.secretKey", keyId: "k1", ciphertext: "sealed" });
    try {
      const stripeByok = await queryPaymentSettings();
      assert.deepEqual(stripeByok.acceptedCardBrands, ["VISA", "MASTERCARD", "AMERICAN_EXPRESS", "DISCOVER", "DINERS_CLUB", "JCB"]);
      assert.deepEqual(stripeByok.supportedDigitalWallets, ["GOOGLE_PAY"]);

      // Adding Apple Pay domain association enables APPLE_PAY alongside GOOGLE_PAY.
      await t.db.insert(shopSettingsRows).values({
        orgId: shop.orgId,
        settings: { "checkout.applePayDomainAssociation": "apple-pay-cert-body" },
      });
      const stripeWithApple = await queryPaymentSettings();
      assert.deepEqual(stripeWithApple.supportedDigitalWallets, ["APPLE_PAY", "GOOGLE_PAY"]);

      // Disabling express buttons empties supportedDigitalWallets while keeping acceptedCardBrands.
      await t.db.update(shopSettingsRows)
        .set({ settings: { "checkout.applePayDomainAssociation": "apple-pay-cert-body", "checkout.expressButtonsEnabled": "false" } })
        .where(eq(shopSettingsRows.orgId, shop.orgId));
      const stripeNoExpress = await queryPaymentSettings();
      assert.equal(stripeNoExpress.acceptedCardBrands.length, 6);
      assert.deepEqual(stripeNoExpress.supportedDigitalWallets, []);

      // Switching primary to Braintree with expressWallets = ["apple_pay"].
      await t.db.insert(paymentAccounts).values({
        orgId: shop.orgId, id: randomUUIDv7(), paymentProvider: "braintree", merchantRef: "bt_merchant", live: false, accepting: true, authMode: "byok",
      });
      await t.db.update(shopSettingsRows)
        .set({ settings: { "payments.primary": "braintree", "checkout.expressWallets": "apple_pay" } })
        .where(eq(shopSettingsRows.orgId, shop.orgId));
      const bt = await queryPaymentSettings();
      assert.deepEqual(bt.acceptedCardBrands, ["VISA", "MASTERCARD", "AMERICAN_EXPRESS", "DISCOVER", "DINERS_CLUB", "JCB"]);
      assert.deepEqual(bt.supportedDigitalWallets, ["APPLE_PAY"]);

      // Switching primary to PayPal only (wallet-only provider; PayPal is not a CardBrand or Shopify DigitalWallet enum value).
      await t.db.insert(paymentAccounts).values({
        orgId: shop.orgId, id: randomUUIDv7(), paymentProvider: "paypal", merchantRef: "pp_merchant", live: false, accepting: true, authMode: "oauth_partner", chargesEnabled: true,
      });
      await t.db.update(shopSettingsRows)
        .set({ settings: { "payments.primary": "paypal" } })
        .where(eq(shopSettingsRows.orgId, shop.orgId));
      const pp = await queryPaymentSettings();
      assert.deepEqual(pp.acceptedCardBrands, []);
      assert.deepEqual(pp.supportedDigitalWallets, []);

      // Stripe Connect Standard account enables both APPLE_PAY and GOOGLE_PAY automatically without a BYOK secret.
      await t.db.delete(shopSecrets).where(eq(shopSecrets.orgId, shop.orgId));
      await t.db.insert(paymentAccounts).values({
        orgId: shop.orgId, id: randomUUIDv7(), paymentProvider: "stripe", merchantRef: "acct_123", live: false, accepting: true, authMode: "connect_standard", chargesEnabled: true,
      });
      await t.db.update(shopSettingsRows)
        .set({ settings: { "payments.primary": "stripe" } })
        .where(eq(shopSettingsRows.orgId, shop.orgId));
      const connect = await queryPaymentSettings();
      assert.deepEqual(connect.acceptedCardBrands, ["VISA", "MASTERCARD", "AMERICAN_EXPRESS", "DISCOVER", "DINERS_CLUB", "JCB"]);
      assert.deepEqual(connect.supportedDigitalWallets, ["APPLE_PAY", "GOOGLE_PAY"]);
    } finally {
      await t.db.delete(shopSecrets).where(eq(shopSecrets.orgId, shop.orgId));
      await t.db.delete(shopSettingsRows).where(eq(shopSettingsRows.orgId, shop.orgId));
      await t.db.delete(paymentAccounts).where(eq(paymentAccounts.orgId, shop.orgId));
    }
  });

  test("3: localization ICU memoization matches unmemoized Intl output and achieves >=10x speedup", async (tc) => {
    const regions = ["US", "CA", "GB", "DE", "FR", "JP", "AU", "BR", "MX", "IT", "ES", "NL", "SE", "NO", "DK", "CH", "SG", "KR", "IN", "NZ",
      "IE", "AT", "BE", "PT", "PL", "CZ", "FI", "GR", "HU", "RO", "CL", "CO", "AR", "ZA", "AE", "SA", "IL", "TR", "TH", "VN",
      "PH", "MY", "ID", "TW", "HK", "EG", "NG", "KE", "PE", "UA"];
    const currencies = ["USD", "CAD", "GBP", "EUR", "JPY", "AUD", "BRL", "MXN", "CHF", "SGD", "KRW", "INR", "NZD", "SEK", "NOK", "DKK", "PLN", "CZK", "HUF", "AED"];
    const langs = ["en", "fr", "de"];

    // Exact output parity check
    for (const r of regions.slice(0, 10)) {
      assert.equal(displayName("region", r), new Intl.DisplayNames(["en"], { type: "region" }).of(r));
    }
    for (const c of currencies.slice(0, 10)) {
      assert.equal(displayName("currency", c), new Intl.DisplayNames(["en"], { type: "currency" }).of(c));
      assert.equal(
        currencySymbol(c),
        new Intl.NumberFormat("en", { style: "currency", currency: c, currencyDisplay: "narrowSymbol" }).formatToParts(0).find((p) => p.type === "currency")?.value,
      );
    }
    for (const l of langs) {
      assert.equal(displayName("language", l, l), new Intl.DisplayNames([l], { type: "language" }).of(l));
    }

    // Warm up memoized caches with 1 request pass, then benchmark 5 iterations of 50 countries x 3 languages (equivalent to 250 countries)
    const runUnmemoized = () => {
      let len = 0;
      for (const r of regions) {
        const cur = currencies[len % currencies.length];
        len += (new Intl.DisplayNames(["en"], { type: "region" }).of(r) ?? r).length;
        len += (new Intl.DisplayNames(["en"], { type: "currency" }).of(cur) ?? cur).length;
        len += (new Intl.NumberFormat("en", { style: "currency", currency: cur, currencyDisplay: "narrowSymbol" }).formatToParts(0).find((p) => p.type === "currency")?.value ?? cur).length;
        for (const l of langs) {
          len += (new Intl.DisplayNames(["en"], { type: "language" }).of(l) ?? l).length;
          len += (new Intl.DisplayNames([l], { type: "language" }).of(l) ?? l).length;
        }
      }
      return len;
    };
    const runMemoized = () => {
      let len = 0;
      for (const r of regions) {
        const cur = currencies[len % currencies.length];
        len += displayName("region", r).length;
        len += displayName("currency", cur).length;
        len += currencySymbol(cur).length;
        for (const l of langs) {
          len += displayName("language", l).length;
          len += displayName("language", l, l).length;
        }
      }
      return len;
    };

    assert.equal(runMemoized(), runUnmemoized());

    const t0 = performance.now();
    for (let i = 0; i < 5; i++) runUnmemoized();
    const unmemoizedMs = performance.now() - t0;

    const t1 = performance.now();
    for (let i = 0; i < 5; i++) runMemoized();
    const memoizedMs = performance.now() - t1;

    const speedup = unmemoizedMs / Math.max(memoizedMs, 0.001);
    tc.diagnostic(`localization ICU microbench (5x 50 countries x 3 langs): unmemoized=${unmemoizedMs.toFixed(2)}ms memoized=${memoizedMs.toFixed(3)}ms speedup=${speedup.toFixed(1)}x`);
    assert.ok(speedup >= 10, `expected >=10x speedup from ICU memoization, got ${speedup.toFixed(1)}x (unmemoized=${unmemoizedMs.toFixed(2)}ms, memoized=${memoizedMs.toFixed(3)}ms)`);

    // End-to-end GraphQL localization query with multi-country market
    const mktId = randomUUIDv7();
    await t.db.insert(markets).values({ orgId: shop.orgId, id: mktId, legacyId: 1n, handle: "global", name: "Global", currency: "USD", isPrimary: true, languages: ["EN", "FR", "DE"], defaultLanguage: "EN" });
    await t.db.insert(marketCountries).values(regions.slice(0, 15).map((country) => ({ orgId: shop.orgId, country, marketId: mktId })));
    const loc = await call<{ localization: { availableCountries: { isoCode: string; name: string; currency: { symbol: string } }[] } }>(
      `query @inContext(country: US, language: EN) { localization { availableCountries { isoCode name currency { isoCode name symbol } availableLanguages { isoCode name endonymName } } } }`,
    );
    assert.equal(loc.localization.availableCountries.length, 15);
    assert.equal(loc.localization.availableCountries.find((c) => c.isoCode === "US")?.currency.symbol, "$");
  });

  test("4A: nodes(ids:) batches by GID type into O(types) SQL queries while preserving exact order, duplicates, and null semantics", async (tc) => {
    const mixedIds = [
      ...productGids,          // 20 Products -> 1 SQL batch
      productGids[0],          // duplicate Product
      draftProductGid,         // draft -> null
      otherShopProductGid,     // other shop -> null
      ...variantGids,          // 5 ProductVariants -> 2 SQL batches
      ...collectionGids,       // 4 Collections -> 1 SQL batch
      ...metaobjectGids,       // 5 Metaobjects -> 1 SQL batch
      ...fileGids,             // 3 Files (GenericFile + MediaImage) -> 1 SQL batch
      ...redirectGids,         // 3 UrlRedirects -> 1 SQL batch
      gid("Shop", "1"),        // 0 SQL
      "not-a-gid",             // 0 SQL -> null
      gid("Product", "99999999999999999999999999"), // bigint overflow -> null (no SQL error!)
    ];

    const { result, statements } = await captureStatements(() =>
      call<{ nodes: ({ __typename: string; id: string } | null)[] }>(
        `query($ids: [ID!]!) { nodes(ids: $ids) { __typename id } }`,
        { ids: mixedIds },
      ),
    );

    const reads = applicationReads(statements);
    tc.diagnostic(`nodes(ids:) for ${mixedIds.length} mixed IDs ran ${reads.length} application SQL reads`);
    assert.equal(result.nodes.length, mixedIds.length);
    // Exact order & duplicate preservation
    for (let i = 0; i < 20; i++) assert.deepEqual(result.nodes[i], { __typename: "Product", id: productGids[i] });
    assert.deepEqual(result.nodes[20], { __typename: "Product", id: productGids[0] });
    assert.equal(result.nodes[21], null, "draft product must be null");
    assert.equal(result.nodes[22], null, "other shop product must be null");
    for (let i = 0; i < 5; i++) assert.deepEqual(result.nodes[23 + i], { __typename: "ProductVariant", id: variantGids[i] });
    for (let i = 0; i < 4; i++) assert.deepEqual(result.nodes[28 + i], { __typename: "Collection", id: collectionGids[i] });
    for (let i = 0; i < 5; i++) assert.deepEqual(result.nodes[32 + i], { __typename: "Metaobject", id: metaobjectGids[i] });
    assert.deepEqual(result.nodes[37], { __typename: "GenericFile", id: fileGids[0] });
    assert.deepEqual(result.nodes[38], { __typename: "MediaImage", id: fileGids[1] });
    assert.deepEqual(result.nodes[39], { __typename: "MediaImage", id: fileGids[2] });
    for (let i = 0; i < 3; i++) assert.deepEqual(result.nodes[40 + i], { __typename: "UrlRedirect", id: redirectGids[i] });
    assert.deepEqual(result.nodes[43], { __typename: "Shop", id: gid("Shop", "1") });
    assert.equal(result.nodes[44], null, "malformed id must be null");
    assert.equal(result.nodes[45], null, "overflow bigint id must be null");

    // Unbatched this was 45+ SQL queries; batched across 6 DB-backed types + token lookup it is <= 10 reads!
    assert.ok(reads.length <= 10, `expected <= 10 SQL reads for 46 batched nodes, got ${reads.length}: ${reads.map((s) => s.slice(0, 60)).join(" | ")}`);
  });

  test("4B: Product.collections DataLoader eliminates N+1 (1 SQL query for 20 products)", async (tc) => {
    const { result, statements } = await captureStatements(() =>
      call<{ products: { nodes: { handle: string; collections: { nodes: { handle: string }[] } }[] } }>(
        `query { products(first: 20, query: "tag:batch", sortKey: ID) { nodes { handle collections(first: 5) { nodes { handle } } } } }`,
      ),
    );

    assert.equal(result.products.nodes.length, 20);
    for (const node of result.products.nodes) {
      assert.equal(node.collections.nodes.length, 2, `${node.handle} must have 2 visible collections (future collection excluded)`);
      assert.ok(!node.collections.nodes.some((c) => c.handle === "future-drop"));
    }

    const collectionQueries = applicationReads(statements).filter((s) => /cm__collection_products/.test(s));
    tc.diagnostic(`Product.collections across 20 products ran ${collectionQueries.length} collection SQL query (total app reads: ${applicationReads(statements).length})`);
    assert.equal(collectionQueries.length, 1, `expected exactly 1 batched collection query for 20 products, got ${collectionQueries.length}`);
  });

  test("4C: SQL-paginated sitemaps, Sitemap.pagesCount COUNT(*), weak ETag/304, and br/gzip compression", async (tc) => {
    // GraphQL Sitemap.pagesCount uses SQL COUNT(*), not loading rows
    const { result: countRes, statements: countStmts } = await captureStatements(() =>
      call<{
        p: { pagesCount: { count: number; precision: string } };
        c: { pagesCount: { count: number; precision: string } };
        m: { pagesCount: { count: number; precision: string } };
      }>(
        `query {
          p: sitemap(type: PRODUCT) { pagesCount { count precision } }
          c: sitemap(type: COLLECTION) { pagesCount { count precision } }
          m: sitemap(type: METAOBJECT) { pagesCount { count precision } }
        }`,
      ),
    );
    assert.deepEqual(countRes.p.pagesCount, { count: 1, precision: "EXACT" });
    assert.deepEqual(countRes.c.pagesCount, { count: 1, precision: "EXACT" });
    assert.deepEqual(countRes.m.pagesCount, { count: 0, precision: "EXACT" });
    // Both PRODUCT and COLLECTION pagesCount share ONE cached sitemapIndex() COUNT(*) query!
    const indexQueries = applicationReads(countStmts).filter((s) => /count\(\*\)/i.test(s));
    assert.equal(indexQueries.length, 1, `expected 1 shared COUNT(*) sitemapIndex query, got ${indexQueries.length}`);

    // GraphQL Sitemap.resources(page:) uses SQL LIMIT
    const { result: pageRes, statements: pageStmts } = await captureStatements(() =>
      call<{ sitemap: { resources: { hasNextPage: boolean; items: { handle: string; updatedAt: string }[] } } }>(
        `query { sitemap(type: PRODUCT) { resources(page: 1) { hasNextPage items { handle updatedAt } } } }`,
      ),
    );
    assert.equal(pageRes.sitemap.resources.hasNextPage, false);
    assert.equal(pageRes.sitemap.resources.items.length, 25);
    assert.ok(applicationReads(pageStmts).some((s) => /\blimit\b/i.test(s)), "GraphQL sitemap resources must use SQL LIMIT");

    // HTTP sitemap routes: SQL LIMIT/OFFSET pagination (including across BLOG -> ARTICLE boundary)
    const httpSitemap = sitemapRoutes(t.db, { orgId: shop.orgId, limit: 3 });

    const { result: prodPage2, statements: prodPage2Stmts } = await captureStatements(async () =>
      httpSitemap.request("/sitemap_products_2.xml"),
    );
    assert.equal(prodPage2.status, 200);
    const prodXml = await prodPage2.text();
    const prodLocs = [...prodXml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    assert.equal(prodLocs.length, 3);
    assert.ok(
      applicationReads(prodPage2Stmts).some((s) => /\blimit\b/i.test(s) && /\boffset\b/i.test(s)),
      "HTTP sitemap page 2 must use SQL LIMIT + OFFSET",
    );

    // Blogs kind has 2 blogs + 3 articles = 5 items; with limit=3: page 1 has [blog1, blog2, art1], page 2 has [art2, art3], page 3 is 404.
    const blogP1 = await httpSitemap.request("/sitemap_blogs_1.xml");
    assert.equal(blogP1.status, 200);
    assert.deepEqual(
      [...(await blogP1.text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname),
      ["/blogs/news", "/blogs/guides", "/blogs/news/a1"],
    );
    const blogP2 = await httpSitemap.request("/sitemap_blogs_2.xml");
    assert.equal(blogP2.status, 200);
    assert.deepEqual(
      [...(await blogP2.text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname),
      ["/blogs/news/a2", "/blogs/guides/a3"],
    );
    assert.equal((await httpSitemap.request("/sitemap_blogs_3.xml")).status, 404);

    // Weak ETag + If-None-Match -> 304 Not Modified
    const etag = prodPage2.headers.get("etag");
    assert.ok(etag && etag.startsWith('W/"'), `expected weak ETag, got ${etag}`);
    assert.equal(prodPage2.headers.get("vary"), "Accept-Encoding");

    const notModified = await httpSitemap.request("/sitemap_products_2.xml", { headers: { "If-None-Match": etag } });
    assert.equal(notModified.status, 304);
    assert.equal(await notModified.text(), "");
    assert.equal(notModified.headers.get("etag"), etag);

    // Large sitemap XML (>1 KiB) negotiates br / gzip compression cleanly
    const largeSitemap = sitemapRoutes(t.db, { orgId: shop.orgId, limit: 100 });
    const plainRes = await largeSitemap.request("/sitemap_products_1.xml");
    const plainXml = await plainRes.text();
    assert.ok(Buffer.byteLength(plainXml) > 1024, `expected >1 KiB sitemap XML, got ${Buffer.byteLength(plainXml)} bytes`);
    assert.equal(plainRes.headers.get("content-encoding"), null);

    const brRes = await largeSitemap.request("/sitemap_products_1.xml", { headers: { "Accept-Encoding": "gzip, br" } });
    assert.equal(brRes.status, 200);
    assert.equal(brRes.headers.get("content-encoding"), "br");
    const brBytes = Buffer.from(await brRes.arrayBuffer());
    assert.equal(brotliDecompressSync(brBytes).toString("utf8"), plainXml);
    assert.ok(brBytes.length < Buffer.byteLength(plainXml), "brotli output must be smaller than uncompressed XML");

    const gzRes = await largeSitemap.request("/sitemap_products_1.xml", { headers: { "Accept-Encoding": "gzip, br;q=0" } });
    assert.equal(gzRes.status, 200);
    assert.equal(gzRes.headers.get("content-encoding"), "gzip");
    const gzBytes = Buffer.from(await gzRes.arrayBuffer());
    assert.equal(gunzipSync(gzBytes).toString("utf8"), plainXml);
    tc.diagnostic(`large sitemap XML (${Buffer.byteLength(plainXml)}B): br=${brBytes.length}B, gzip=${gzBytes.length}B`);
  });
});
