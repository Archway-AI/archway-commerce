// Storefront QueryRoot.node / nodes coverage across supported Node types, verifying __typename, fields,
// visibility/publication gating, cross-tenant isolation, and safe null handling for non-Node types (SellingPlan).
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import {
  articles,
  blogs,
  collections,
  files,
  marketCountries,
  markets,
  media,
  menuItems,
  menus,
  metaobjectDefinitions,
  metaobjects,
  pages,
  products,
  sellingPlanGroupProducts,
  sellingPlanGroups,
  sellingPlans,
  shopPolicies,
  shops,
  urlRedirects,
} from "../db/schema.ts";
import { gid } from "../format.ts";
import { createApp } from "../server.ts";
import { fakeDeps, FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";

const TOKEN = "storefront-token-node-lookup";

describe("Storefront QueryRoot.node and QueryRoot.nodes coverage", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shopA: Shop;
  let shopB: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;
  const ids: Record<string, string> = {};

  const call = async <T>(query: string, variables: Record<string, unknown> = {}): Promise<T> => {
    const res = await app.request("/api/2026-10/graphql.json", {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-storefront-access-token": TOKEN },
      body: JSON.stringify({ query, variables }),
    });
    const json = (await res.json()) as { data?: T; errors?: unknown };
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return json.data as T;
  };

  before(async () => {
    t = await testDatabase("sfnode");
    shopA = await seedShop(t.db, { stockA: 5 });
    shopB = await seedShop(t.db, { stockA: 5 });
    const TOKEN_B = "storefront-token-node-lookup-b";
    await t.db
      .update(shops)
      .set({ storefrontTokenSha256: createHash("sha256").update(TOKEN).digest("hex") })
      .where(eq(shops.orgId, shopA.orgId));
    await t.db
      .update(shops)
      .set({ storefrontTokenSha256: createHash("sha256").update(TOKEN_B).digest("hex") })
      .where(eq(shops.orgId, shopB.orgId));
    app = await createApp(t.db, fakeDeps(new FakeStripe()));

    const past = new Date("2025-01-01T00:00:00Z");
    const future = new Date("2199-01-01T00:00:00Z");

    const activeProdId = randomUUIDv7();
    const draftProdId = randomUUIDv7();
    const otherProdId = randomUUIDv7();
    await t.db.insert(products).values([
      { orgId: shopA.orgId, id: activeProdId, legacyId: 9099n, handle: "active-prod", title: "Active Prod", status: "active", publishedAt: past },
      { orgId: shopA.orgId, id: draftProdId, legacyId: 9100n, handle: "draft-prod", title: "Draft Prod", status: "draft" },
      { orgId: shopB.orgId, id: otherProdId, legacyId: 9101n, handle: "other-prod", title: "Other Prod", status: "active", publishedAt: past },
    ]);
    ids.draftProduct = gid("Product", 9100n);
    ids.otherProduct = gid("Product", 9101n);

    await t.db.insert(media).values([
      {
        orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9960n, imageLegacyId: 99601n, productId: activeProdId, position: 0,
        kind: "image", url: "https://cdn.example/prod-photo.jpg", alt: "Product Photo", width: 800, height: 600,
      },
      {
        orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9961n, productId: activeProdId, position: 1,
        kind: "video", url: "https://cdn.example/prod-demo.mp4", alt: "Product Demo", mimeType: "video/mp4", width: 1280, height: 720,
        previewUrl: "https://cdn.example/prod-demo-still.jpg", previewWidth: 1280, previewHeight: 720,
      },
      {
        orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9962n, productId: activeProdId, position: 2,
        kind: "external_video", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", alt: "Demo Video",
        previewUrl: "https://cdn.example/yt-thumb.jpg", previewWidth: 640, previewHeight: 360,
      },
      {
        orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9963n, productId: activeProdId, position: 3,
        kind: "model_3d", url: "https://cdn.example/shoe.glb", alt: "3D Shoe", mimeType: "model/gltf-binary",
        previewUrl: "https://cdn.example/shoe-still.jpg", previewWidth: 512, previewHeight: 512,
      },
      {
        orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9964n, productId: draftProdId, position: 0,
        kind: "image", url: "https://cdn.example/draft-secret.jpg", alt: "Draft Secret",
      },
      {
        orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9965n, productId: draftProdId, position: 1,
        kind: "external_video", url: "https://www.youtube.com/watch?v=draftsecret1", alt: "Draft Video",
      },
      {
        orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9966n, productId: draftProdId, position: 2,
        kind: "model_3d", url: "https://cdn.example/draft-model.glb", alt: "Draft Model", mimeType: "model/gltf-binary",
      },
      {
        orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9967n, productId: null, position: 0,
        kind: "image", url: "https://cdn.example/orphan.jpg", alt: "Orphan",
      },
      {
        orgId: shopB.orgId, id: randomUUIDv7(), legacyId: 9968n, productId: otherProdId, position: 0,
        kind: "image", url: "https://cdn.example/shop-b-prod.jpg", alt: "Shop B Photo",
      },
      {
        orgId: shopB.orgId, id: randomUUIDv7(), legacyId: 9969n, productId: otherProdId, position: 1,
        kind: "model_3d", url: "https://cdn.example/shop-b-model.glb", alt: "Shop B Model", mimeType: "model/gltf-binary",
      },
    ]);
    ids.productImage = gid("MediaImage", 9960n);
    ids.productVideo = gid("Video", 9961n);
    ids.productExternalVideo = gid("ExternalVideo", 9962n);
    ids.productModel3d = gid("Model3d", 9963n);
    ids.draftProductImage = gid("MediaImage", 9964n);
    ids.draftExternalVideo = gid("ExternalVideo", 9965n);
    ids.draftModel3d = gid("Model3d", 9966n);
    ids.orphanMedia = gid("MediaImage", 9967n);
    ids.otherShopProductImage = gid("MediaImage", 9968n);
    ids.otherShopModel3d = gid("Model3d", 9969n);
    ids.wrongProductMediaKind = gid("Video", 9960n);

    const createCart = async (token: string, note: string) => {
      const res = await app.request("/api/2026-10/graphql.json", {
        method: "POST",
        headers: { "content-type": "application/json", "x-shopify-storefront-access-token": token },
        body: JSON.stringify({
          query: `mutation($note: String!) { cartCreate(input: { note: $note }) { cart { id } userErrors { message } } }`,
          variables: { note },
        }),
      });
      const json = (await res.json()) as { data?: { cartCreate: { cart: { id: string } | null; userErrors: { message: string }[] } }; errors?: unknown };
      assert.equal(json.errors, undefined, JSON.stringify(json.errors));
      assert.deepEqual(json.data!.cartCreate.userErrors, []);
      return json.data!.cartCreate.cart!.id;
    };
    ids.cart = await createCart(TOKEN, "Node lookup cart");
    ids.cartWithoutKey = ids.cart.split("?")[0]!;
    ids.cartWrongKey = `${ids.cartWithoutKey}?key=wrong-capability-key`;
    ids.otherShopCart = await createCart(TOKEN_B, "Other shop cart");

    // Collection (published + future + other shop)
    await t.db.insert(collections).values([
      { orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9200n, handle: "featured", title: "Featured", publishedAt: past },
      { orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9201n, handle: "future-col", title: "Future", publishedAt: future },
      { orgId: shopB.orgId, id: randomUUIDv7(), legacyId: 9202n, handle: "other-col", title: "Other", publishedAt: past },
    ]);
    ids.collection = gid("Collection", 9200n);
    ids.futureCollection = gid("Collection", 9201n);
    ids.otherCollection = gid("Collection", 9202n);

    // Pages (published + draft + other shop)
    const pubPageId = randomUUIDv7();
    await t.db.insert(pages).values([
      { orgId: shopA.orgId, id: pubPageId, legacyId: 9300n, handle: "about", title: "About Us", bodyHtml: "<p>Hello</p>", published: true },
      { orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9301n, handle: "secret", title: "Secret", bodyHtml: "<p>Nope</p>", published: false },
      { orgId: shopB.orgId, id: randomUUIDv7(), legacyId: 9302n, handle: "other-about", title: "Other", bodyHtml: "<p>B</p>", published: true },
    ]);
    ids.page = gid("Page", 9300n);
    ids.onlineStorePage = gid("OnlineStorePage", 9300n);
    ids.draftPage = gid("Page", 9301n);
    ids.otherPage = gid("Page", 9302n);

    // Blogs & Articles
    const pubBlogId = randomUUIDv7();
    const draftBlogId = randomUUIDv7();
    const otherBlogId = randomUUIDv7();
    await t.db.insert(blogs).values([
      { orgId: shopA.orgId, id: pubBlogId, legacyId: 9400n, handle: "journal", title: "Journal", publishedAt: past },
      { orgId: shopA.orgId, id: draftBlogId, legacyId: 9401n, handle: "hidden-blog", title: "Hidden", publishedAt: null },
      { orgId: shopB.orgId, id: otherBlogId, legacyId: 9402n, handle: "other-blog", title: "Other Blog", publishedAt: past },
    ]);
    await t.db.insert(articles).values([
      { orgId: shopA.orgId, id: randomUUIDv7(), blogId: pubBlogId, legacyId: 9410n, handle: "launch", title: "Launch Day", contentHtml: "<p>Go</p>", publishedAt: past },
      { orgId: shopA.orgId, id: randomUUIDv7(), blogId: pubBlogId, legacyId: 9411n, handle: "draft-art", title: "Draft Art", contentHtml: "<p>No</p>", publishedAt: null },
      { orgId: shopB.orgId, id: randomUUIDv7(), blogId: otherBlogId, legacyId: 9412n, handle: "other-art", title: "Other Art", contentHtml: "<p>B</p>", publishedAt: past },
    ]);
    ids.blog = gid("Blog", 9400n);
    ids.draftBlog = gid("Blog", 9401n);
    ids.otherBlog = gid("Blog", 9402n);
    ids.article = gid("Article", 9410n);
    ids.draftArticle = gid("Article", 9411n);
    ids.otherArticle = gid("Article", 9412n);

    // ShopPolicy (standard privacy + subscription + other shop)
    await t.db.insert(shopPolicies).values([
      { orgId: shopA.orgId, kind: "privacy", legacyId: 9500n, title: "Privacy Policy", handle: "privacy-policy", bodyHtml: "<p>Safe</p>" },
      { orgId: shopA.orgId, kind: "subscription", legacyId: 9501n, title: "Subscription Policy", handle: "subscription-policy", bodyHtml: "<p>Sub</p>" },
      { orgId: shopB.orgId, kind: "privacy", legacyId: 9502n, title: "Other Privacy", handle: "privacy-policy", bodyHtml: "<p>B</p>" },
    ]);
    ids.policy = gid("ShopPolicy", 9500n);
    ids.subPolicy = gid("ShopPolicy", 9501n);
    ids.otherPolicy = gid("ShopPolicy", 9502n);

    // Metaobjects (public active, public draft, private active, other shop)
    const pubDefId = randomUUIDv7();
    const privDefId = randomUUIDv7();
    const otherDefId = randomUUIDv7();
    await t.db.insert(metaobjectDefinitions).values([
      {
        orgId: shopA.orgId, id: pubDefId, legacyId: 9600n, type: "designer", name: "Designer",
        storefrontAccess: true, fieldDefinitions: [{ key: "name", name: "Name", type: "single_line_text_field" }],
      },
      {
        orgId: shopA.orgId, id: privDefId, legacyId: 9601n, type: "internal_note", name: "Internal",
        storefrontAccess: false, fieldDefinitions: [{ key: "note", name: "Note", type: "single_line_text_field" }],
      },
      {
        orgId: shopB.orgId, id: otherDefId, legacyId: 9602n, type: "designer", name: "Designer",
        storefrontAccess: true, fieldDefinitions: [{ key: "name", name: "Name", type: "single_line_text_field" }],
      },
    ]);
    await t.db.insert(metaobjects).values([
      { orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9610n, definitionId: pubDefId, handle: "ada", status: "active", fields: { name: "Ada" } },
      { orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9611n, definitionId: pubDefId, handle: "draft-ada", status: "draft", fields: { name: "Draft" } },
      { orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9612n, definitionId: privDefId, handle: "priv", status: "active", fields: { note: "Private" } },
      { orgId: shopB.orgId, id: randomUUIDv7(), legacyId: 9613n, definitionId: otherDefId, handle: "other-ada", status: "active", fields: { name: "Other" } },
    ]);
    ids.metaobject = gid("Metaobject", 9610n);
    ids.draftMetaobject = gid("Metaobject", 9611n);
    ids.privateMetaobject = gid("Metaobject", 9612n);
    ids.otherMetaobject = gid("Metaobject", 9613n);

    // Menus (shopA + shopB)
    const menuAId = randomUUIDv7();
    const menuBId = randomUUIDv7();
    await t.db.insert(menus).values([
      { orgId: shopA.orgId, id: menuAId, legacyId: 9700n, handle: "main-menu", title: "Main menu" },
      { orgId: shopB.orgId, id: menuBId, legacyId: 9701n, handle: "main-menu", title: "Other menu" },
    ]);
    await t.db.insert(menuItems).values([
      { orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9710n, menuId: menuAId, position: 0, title: "About", type: "PAGE", resourceId: pubPageId },
      { orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9711n, menuId: menuAId, position: 1, title: "Privacy", type: "SHOP_POLICY", resourceId: "privacy" },
    ]);
    ids.menu = gid("Menu", 9700n);
    ids.otherMenu = gid("Menu", 9701n);

    // Markets (enabled, disabled, other shop)
    const mktEnabled = randomUUIDv7();
    const mktDisabled = randomUUIDv7();
    const mktOther = randomUUIDv7();
    await t.db.insert(markets).values([
      { orgId: shopA.orgId, id: mktEnabled, legacyId: 9800n, handle: "europe", name: "Europe", currency: "EUR", enabled: true },
      { orgId: shopA.orgId, id: mktDisabled, legacyId: 9801n, handle: "draft-mkt", name: "Draft Market", currency: "GBP", enabled: false },
      { orgId: shopB.orgId, id: mktOther, legacyId: 9802n, handle: "other-mkt", name: "Other Market", currency: "EUR", enabled: true },
    ]);
    await t.db.insert(marketCountries).values([
      { orgId: shopA.orgId, country: "DE", marketId: mktEnabled },
      { orgId: shopB.orgId, country: "DE", marketId: mktOther },
    ]);
    ids.market = gid("Market", 9800n);
    ids.disabledMarket = gid("Market", 9801n);
    ids.otherMarket = gid("Market", 9802n);

    // UrlRedirects
    await t.db.insert(urlRedirects).values([
      { orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9900n, path: "/old-sale", target: "/collections/featured" },
      { orgId: shopB.orgId, id: randomUUIDv7(), legacyId: 9901n, path: "/other-old", target: "/other-new" },
    ]);
    ids.redirect = gid("UrlRedirect", 9900n);
    ids.otherRedirect = gid("UrlRedirect", 9901n);

    // Files (MediaImage, GenericFile, Video, other shop)
    await t.db.insert(files).values([
      { orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9950n, kind: "image", url: "https://cdn.example/hero.jpg", alt: "Hero", width: 1200, height: 800 },
      { orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9951n, kind: "generic_file", url: "https://cdn.example/guide.pdf", mimeType: "application/pdf", sizeBytes: 4096n },
      { orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9952n, kind: "video", url: "https://cdn.example/clip.mp4", mimeType: "video/mp4", width: 1920, height: 1080 },
      { orgId: shopB.orgId, id: randomUUIDv7(), legacyId: 9953n, kind: "image", url: "https://cdn.example/other.jpg", alt: "Other" },
    ]);
    ids.mediaImage = gid("MediaImage", 9950n);
    ids.genericFile = gid("GenericFile", 9951n);
    ids.wrongFileKind = gid("MediaImage", 9951n);
    ids.video = gid("Video", 9952n);
    ids.otherFile = gid("MediaImage", 9953n);

    // SellingPlan (NOT a GraphQL Node in Storefront schema — must return null cleanly!)
    const groupId = randomUUIDv7();
    await t.db.insert(sellingPlanGroups).values({
      orgId: shopA.orgId, id: groupId, legacyId: 9980n, name: "Subscribe", optionNames: ["Cadence"],
    });
    await t.db.insert(sellingPlans).values({
      orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 9981n, groupId, name: "Monthly",
      optionValues: ["Monthly"], billingInterval: "MONTH", billingIntervalCount: 1, deliveryInterval: "MONTH", deliveryIntervalCount: 1,
    });
    await t.db.insert(sellingPlanGroupProducts).values({ orgId: shopA.orgId, groupId, productId: activeProdId });
    ids.sellingPlan = gid("SellingPlan", 9981n);
  });

  after(async () => {
    await t.drop();
  });

  test("node(id:) resolves Shop, Metaobject, Menu, Market, UrlRedirect, Files, and catalog/editorial types with accurate __typename and fields", async () => {
    const data = await call<{
      shop: { __typename: string; id: string; name: string };
      collection: unknown;
      page: unknown;
      osPage: unknown;
      blog: unknown;
      article: unknown;
      policy: unknown;
      metaobject: unknown;
      menu: unknown;
      market: unknown;
      redirect: unknown;
      img: unknown;
      file: unknown;
      video: unknown;
      prodImg: unknown;
      prodVideo: unknown;
      extVideo: unknown;
      model3d: unknown;
      cart: unknown;
    }>(
      `query(
        $shop: ID!, $collection: ID!, $page: ID!, $osPage: ID!, $blog: ID!, $article: ID!,
        $policy: ID!, $metaobject: ID!, $menu: ID!, $market: ID!, $redirect: ID!,
        $img: ID!, $file: ID!, $video: ID!,
        $prodImg: ID!, $prodVideo: ID!, $extVideo: ID!, $model3d: ID!, $cart: ID!
      ) {
        shop: node(id: $shop) { __typename id ... on Shop { name } }
        collection: node(id: $collection) { __typename id ... on Collection { handle title } }
        page: node(id: $page) { __typename id ... on Page { handle title } }
        osPage: node(id: $osPage) { __typename id ... on Page { handle } }
        blog: node(id: $blog) { __typename id ... on Blog { handle title } }
        article: node(id: $article) { __typename id ... on Article { handle title } }
        policy: node(id: $policy) { __typename id ... on ShopPolicy { handle title } }
        metaobject: node(id: $metaobject) { __typename id ... on Metaobject { type handle field(key: "name") { value } } }
        menu: node(id: $menu) {
          __typename id
          ... on Menu { handle title itemsCount items { title type resource { __typename ... on Page { handle } ... on ShopPolicy { handle } } } }
        }
        market: node(id: $market) { __typename id ... on Market { handle } }
        redirect: node(id: $redirect) { __typename id ... on UrlRedirect { path target } }
        img: node(id: $img) { __typename id ... on MediaImage { alt image { url width height } } }
        file: node(id: $file) { __typename id ... on GenericFile { url mimeType originalFileSize } }
        video: node(id: $video) { __typename id ... on Video { sources { url mimeType width height } } }
        prodImg: node(id: $prodImg) {
          __typename id
          ... on MediaImage { alt mediaContentType image { id url altText width height } previewImage { url } }
        }
        prodVideo: node(id: $prodVideo) {
          __typename id
          ... on Video { alt mediaContentType previewImage { url width height } sources { url mimeType format width height } }
        }
        extVideo: node(id: $extVideo) {
          __typename id
          ... on ExternalVideo { alt mediaContentType host embedUrl originUrl previewImage { url width height } }
        }
        model3d: node(id: $model3d) {
          __typename id
          ... on Model3d { alt mediaContentType previewImage { url width height } sources { url mimeType format filesize } }
        }
        cart: node(id: $cart) {
          __typename id
          ... on Cart { note totalQuantity }
        }
      }`,
      {
        shop: gid("Shop", "1"),
        collection: ids.collection,
        page: ids.page,
        osPage: ids.onlineStorePage,
        blog: ids.blog,
        article: ids.article,
        policy: ids.policy,
        metaobject: ids.metaobject,
        menu: ids.menu,
        market: ids.market,
        redirect: ids.redirect,
        img: ids.mediaImage,
        file: ids.genericFile,
        video: ids.video,
        prodImg: ids.productImage,
        prodVideo: ids.productVideo,
        extVideo: ids.productExternalVideo,
        model3d: ids.productModel3d,
        cart: ids.cart,
      },
    );

    assert.equal(data.shop.__typename, "Shop");
    assert.equal(data.shop.id, gid("Shop", "1"));
    assert.ok(data.shop.name);
    assert.deepEqual(data.collection, { __typename: "Collection", id: ids.collection, handle: "featured", title: "Featured" });
    assert.deepEqual(data.page, { __typename: "Page", id: ids.page, handle: "about", title: "About Us" });
    assert.deepEqual(data.osPage, { __typename: "Page", id: ids.page, handle: "about" });
    assert.deepEqual(data.blog, { __typename: "Blog", id: ids.blog, handle: "journal", title: "Journal" });
    assert.deepEqual(data.article, { __typename: "Article", id: ids.article, handle: "launch", title: "Launch Day" });
    assert.deepEqual(data.policy, { __typename: "ShopPolicy", id: ids.policy, handle: "privacy-policy", title: "Privacy Policy" });
    assert.deepEqual(data.metaobject, {
      __typename: "Metaobject", id: ids.metaobject, type: "designer", handle: "ada", field: { value: "Ada" },
    });
    assert.deepEqual(data.menu, {
      __typename: "Menu",
      id: ids.menu,
      handle: "main-menu",
      title: "Main menu",
      itemsCount: 2,
      items: [
        { title: "About", type: "PAGE", resource: { __typename: "Page", handle: "about" } },
        { title: "Privacy", type: "SHOP_POLICY", resource: { __typename: "ShopPolicy", handle: "privacy-policy" } },
      ],
    });
    assert.deepEqual(data.market, { __typename: "Market", id: ids.market, handle: "europe" });
    assert.deepEqual(data.redirect, { __typename: "UrlRedirect", id: ids.redirect, path: "/old-sale", target: "/collections/featured" });
    assert.deepEqual(data.img, {
      __typename: "MediaImage", id: ids.mediaImage, alt: "Hero", image: { url: "https://cdn.example/hero.jpg", width: 1200, height: 800 },
    });
    assert.deepEqual(data.file, {
      __typename: "GenericFile", id: ids.genericFile, url: "https://cdn.example/guide.pdf", mimeType: "application/pdf", originalFileSize: 4096,
    });
    assert.deepEqual(data.video, {
      __typename: "Video", id: ids.video, sources: [{ url: "https://cdn.example/clip.mp4", mimeType: "video/mp4", width: 1920, height: 1080 }],
    });
    assert.deepEqual(data.prodImg, {
      __typename: "MediaImage",
      id: ids.productImage,
      alt: "Product Photo",
      mediaContentType: "IMAGE",
      image: { id: gid("ProductImage", 99601n), url: "https://cdn.example/prod-photo.jpg", altText: "Product Photo", width: 800, height: 600 },
      previewImage: { url: "https://cdn.example/prod-photo.jpg" },
    });
    assert.deepEqual(data.prodVideo, {
      __typename: "Video",
      id: ids.productVideo,
      alt: "Product Demo",
      mediaContentType: "VIDEO",
      previewImage: { url: "https://cdn.example/prod-demo-still.jpg", width: 1280, height: 720 },
      sources: [{ url: "https://cdn.example/prod-demo.mp4", mimeType: "video/mp4", format: "mp4", width: 1280, height: 720 }],
    });
    assert.deepEqual(data.extVideo, {
      __typename: "ExternalVideo",
      id: ids.productExternalVideo,
      alt: "Demo Video",
      mediaContentType: "EXTERNAL_VIDEO",
      host: "YOUTUBE",
      embedUrl: "https://www.youtube.com/embed/dQw4w9WgXcQ",
      originUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      previewImage: { url: "https://cdn.example/yt-thumb.jpg", width: 640, height: 360 },
    });
    assert.deepEqual(data.model3d, {
      __typename: "Model3d",
      id: ids.productModel3d,
      alt: "3D Shoe",
      mediaContentType: "MODEL_3D",
      previewImage: { url: "https://cdn.example/shoe-still.jpg", width: 512, height: 512 },
      sources: [{ url: "https://cdn.example/shoe.glb", mimeType: "model/gltf-binary", format: "glb", filesize: 0 }],
    });
    assert.deepEqual(data.cart, {
      __typename: "Cart",
      id: ids.cart,
      note: "Node lookup cart",
      totalQuantity: 0,
    });
  });

  test("node(id:) and nodes(ids:) return null for unpublished items, disabled markets, other shops' IDs, wrong kinds, and non-Node types", async () => {
    const blockedIds = [
      gid("Shop", "2"),
      ids.draftProduct,
      ids.otherProduct,
      ids.futureCollection,
      ids.otherCollection,
      ids.draftPage,
      ids.otherPage,
      ids.draftBlog,
      ids.otherBlog,
      ids.draftArticle,
      ids.otherArticle,
      ids.subPolicy,
      ids.otherPolicy,
      ids.draftMetaobject,
      ids.privateMetaobject,
      ids.otherMetaobject,
      ids.otherMenu,
      ids.disabledMarket,
      ids.otherMarket,
      ids.otherRedirect,
      ids.wrongFileKind,
      ids.otherFile,
      ids.draftProductImage,
      ids.draftExternalVideo,
      ids.draftModel3d,
      ids.orphanMedia,
      ids.otherShopProductImage,
      ids.otherShopModel3d,
      ids.wrongProductMediaKind,
      ids.cartWithoutKey,
      ids.cartWrongKey,
      ids.otherShopCart,
      ids.sellingPlan,
      "not-a-gid",
    ];

    const data = await call<{ nodes: ({ __typename: string; id: string } | null)[] }>(
      `query($ids: [ID!]!) {
        nodes(ids: $ids) { __typename id }
      }`,
      { ids: [ids.metaobject, ...blockedIds, ids.market] },
    );

    assert.equal(data.nodes.length, blockedIds.length + 2);
    assert.deepEqual(data.nodes[0], { __typename: "Metaobject", id: ids.metaobject });
    for (let i = 0; i < blockedIds.length; i++) {
      assert.equal(data.nodes[i + 1], null, `expected null for blocked id ${blockedIds[i]}`);
    }
    assert.deepEqual(data.nodes.at(-1), { __typename: "Market", id: ids.market });
  });
});
