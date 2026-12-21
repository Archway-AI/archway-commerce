// Videos, external videos and 3D models on a product, through the whole app: what an upload and a media write accept, what each API reads back,
// and that every thumbnail is a picture, never the address of a video or model file.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import type { Hono } from "hono";
import { checkoutCatalog } from "../checkout/analytics-data.ts";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { files, media, shops, variants } from "../db/schema.ts";
import { feedRows } from "../feed/feed.ts";
import { createKey } from "../governance/keys.ts";
import { API_VERSION } from "../http/api-version.ts";
import { setLogSink } from "../ops/log.ts";
import { createShopApp } from "../server.ts";
import { GLB, MP4, USDZ } from "../storage/test-support.ts";

type Json = Record<string, any>;
const TOKEN = "media-kinds-storefront-token";
const IMAGE = "https://cdn.example.com/front.png";
const VIDEO = "https://cdn.example.com/spin.mp4";
const MODEL = "https://cdn.example.com/chair.usdz";
const POSTER = "https://cdn.example.com/poster.jpg";
const EMBED = "https://www.youtube.com/embed/dQw4w9WgXcQ";

describe("video, external video and 3D model product media", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Hono;
  let owner: string;
  let productId: string;
  let dir: string;
  const restoreLog = setLogSink(() => {});

  const admin = async (method: string, url: string, body?: unknown) => {
    const res = await app.request(`/admin/v1/orgs/${shop.orgId}${url}`, {
      method, headers: { authorization: `Bearer ${owner}`, "content-type": "application/json", "idempotency-key": randomUUID() }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as Json };
  };
  const graphql = async (url: string, headers: Record<string, string>, query: string, variables?: Json): Promise<Json> => {
    const res = await app.request(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ query, variables }) });
    const json = await res.json() as Json;
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return json.data;
  };
  const storefront = (query: string, variables?: Json) => graphql(`/api/${API_VERSION}/graphql.json`, { "x-shopify-storefront-access-token": TOKEN }, query, variables);
  const adminGraphql = (query: string, variables?: Json) => graphql(`/admin/api/${API_VERSION}/graphql.json`, { "x-shopify-access-token": owner }, query, variables);
  const put = (list: Json[], replace = true) => admin("PUT", `/products/${productId}/media`, { media: list, replace });
  const set = async (list: Json[], replace = true) => {
    const res = await put(list, replace);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return res.json;
  };
  const detail = async () => (await admin("GET", `/products/${productId}`)).json;

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "media-kinds-"));
    t = await testDatabase("media_kinds");
    shop = await seedShop(t.db);
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(TOKEN).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    owner = (await createKey(t.db, { orgId: shop.orgId, kind: "person", display: "Owner", role: "owner" })).key;
    [{ productId }] = await t.db.select({ productId: variants.productId }).from(variants).where(and(eq(variants.orgId, shop.orgId), eq(variants.id, shop.A.id)));
    app = await createShopApp(t.db, { env: { ARCHWAY_MEDIA_DIR: dir } }) as unknown as Hono;
  });
  after(async () => {
    restoreLog();
    await t?.drop();
    await rm(dir, { recursive: true, force: true });
  });
  beforeEach(async () => { await set([]); });

  test("an upload is filed by its kind, and a video is served in ranges", async () => {
    const upload = async (name: string, type: string, bytes: Uint8Array) => {
      const form = new FormData();
      form.set("file", new File([Buffer.from(bytes)], name, { type }));
      const res = await app.request(`/admin/v1/orgs/${shop.orgId}/media/upload`, { method: "POST", headers: { authorization: `Bearer ${owner}` }, body: form });
      return { status: res.status, json: await res.json() as Json };
    };
    const kindOf = async (id: string) => (await t.db.select({ kind: files.kind, mimeType: files.mimeType }).from(files).where(eq(files.id, id)))[0];
    const video = await upload("spin.mp4", "video/mp4", MP4);
    assert.equal(video.status, 201, JSON.stringify(video.json));
    assert.deepEqual(await kindOf(video.json.id), { kind: "video", mimeType: "video/mp4" });
    for (const [name, bytes, mimeType] of [["chair.glb", GLB, "model/gltf-binary"], ["chair.usdz", USDZ, "model/vnd.usdz+zip"]] as const) {
      const model = await upload(name, "", bytes);
      assert.equal(model.status, 201, JSON.stringify(model.json));
      assert.deepEqual(await kindOf(model.json.id), { kind: "generic_file", mimeType });
    }
    assert.equal((await upload("spin.mp4", "video/mp4", new TextEncoder().encode("<script>"))).status, 400);

    const at = new URL(video.json.url).pathname;
    const get = (range?: string) => app.request(at, { headers: range ? { range } : {} });
    const whole = await get();
    assert.deepEqual([whole.status, whole.headers.get("content-type"), whole.headers.get("accept-ranges")], [200, "video/mp4", "bytes"]);
    const part = await get("bytes=4-7");
    assert.deepEqual([part.status, part.headers.get("content-range"), await part.text()], [206, `bytes 4-7/${MP4.byteLength}`, "ftyp"]);
    const tail = await get("bytes=-4");
    assert.deepEqual([tail.status, await tail.text()], [206, "mp42"]);
    assert.equal((await get("bytes=9999-")).status, 416);

    await set([{ originalSource: video.json.url, kind: "video" }]);
    assert.deepEqual((await detail()).media.map((m: Json) => [m.kind, m.mimeType]), [["video", "video/mp4"]]);
  });

  test("POST /files takes the kind from the type when none is given", async () => {
    for (const [mimeType, kind] of [["video/webm", "video"], ["model/gltf-binary", "generic_file"], ["image/png", "image"], [undefined, "image"]] as const) {
      const made = await admin("POST", "/files", { url: "https://cdn.example.com/file", mimeType });
      assert.equal(made.status, 201, JSON.stringify(made.json));
      assert.equal((await t.db.select({ kind: files.kind }).from(files).where(eq(files.id, made.json.id)))[0].kind, kind);
    }
  });

  const ALL = [
    { originalSource: VIDEO, alt: "Spin", kind: "video", previewUrl: POSTER, previewWidth: 640, previewHeight: 360,
      sources: [{ url: VIDEO, mimeType: "video/mp4", width: 1280, height: 720 }, { url: "https://cdn.example.com/spin.webm", mimeType: "video/webm", format: "webm" }] },
    { originalSource: "https://youtu.be/dQw4w9WgXcQ?si=x", alt: "Review", kind: "external_video" },
    { originalSource: MODEL, alt: "Model", kind: "model_3d" },
    { originalSource: IMAGE, alt: "Front" },
  ];

  test("all four kinds read back from the admin, the Storefront API and the Admin GraphQL API", async () => {
    assert.equal((await set(ALL)).added, 4);
    const read = await detail();
    assert.deepEqual(read.media.map((m: Json) => [m.kind, m.url, m.mimeType, m.previewUrl]), [
      ["video", VIDEO, "video/mp4", POSTER], ["external_video", EMBED, null, null], ["model_3d", MODEL, "model/vnd.usdz+zip", null], ["image", IMAGE, null, null],
    ]);
    assert.deepEqual([read.media[0].previewWidth, read.media[0].previewHeight, read.media[0].sources.length], [640, 360, 2]);

    const kinds = `__typename mediaContentType alt
      ... on Video { sources { url mimeType format width height } }
      ... on ExternalVideo { embedUrl originUrl host }
      ... on Model3d { sources { url mimeType format } }
      ... on MediaImage { image { url } }`;
    const video = { __typename: "Video", mediaContentType: "VIDEO", alt: "Spin", sources: [
      { url: VIDEO, mimeType: "video/mp4", format: "mp4", width: 1280, height: 720 }, { url: "https://cdn.example.com/spin.webm", mimeType: "video/webm", format: "webm", width: 0, height: 0 },
    ] };
    const external = { __typename: "ExternalVideo", mediaContentType: "EXTERNAL_VIDEO", alt: "Review", embedUrl: EMBED, originUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", host: "YOUTUBE" };
    const model = { __typename: "Model3d", mediaContentType: "MODEL_3D", alt: "Model", sources: [{ url: MODEL, mimeType: "model/vnd.usdz+zip", format: "usdz" }] };
    const image = { __typename: "MediaImage", mediaContentType: "IMAGE", alt: "Front", image: { url: IMAGE } };

    const shown = (await storefront(`{ products(first: 1) { nodes { media(first: 9) { nodes { previewImage { url width height } ${kinds} } } } } }`)).products.nodes[0].media.nodes;
    assert.deepEqual(shown, [
      { previewImage: { url: POSTER, width: 640, height: 360 }, ...video }, { previewImage: null, ...external }, { previewImage: null, ...model },
      { previewImage: { url: IMAGE, width: null, height: null }, ...image },
    ]);
    const nodes = (await adminGraphql(`{ products(first: 1) { nodes { media(first: 9) { nodes { preview { image { url } } ${kinds} } } } } }`)).products.nodes[0].media.nodes;
    assert.deepEqual(nodes, [
      { preview: { image: { url: POSTER } }, ...video }, { preview: { image: null }, ...external }, { preview: { image: null }, ...model }, { preview: { image: { url: IMAGE } }, ...image },
    ]);
  });

  test("a caller that knows only images keeps what an item is, and an unchanged list writes nothing", async () => {
    await set(ALL);
    const before = (await detail()).media;
    assert.deepEqual(await set(ALL).then(({ added, updated, removed }) => ({ added, updated, removed })), { added: 0, updated: 0, removed: 0 });
    const reversed = before.map((m: Json) => ({ originalSource: m.url, alt: m.alt })).reverse();
    await set(reversed);
    const rows = (await detail()).media;
    assert.deepEqual(rows.map(({ position: _, ...m }: Json) => m), before.map(({ position: _, ...m }: Json) => m).reverse());
    await set([{ originalSource: VIDEO, kind: "video", previewUrl: "https://cdn.example.com/other.jpg" }]);
    const [changed] = (await detail()).media;
    assert.deepEqual([changed.id, changed.previewUrl, changed.previewWidth, changed.sources.length], [before[0].id, "https://cdn.example.com/other.jpg", null, 2]);
  });

  test("a wrong address, type or preview is refused with its field, and nothing is written", async () => {
    for (const [item, field] of [
      [{ originalSource: "https://evil.example/watch?v=dQw4w9WgXcQ", kind: "external_video" }, "originalSource"],
      [{ originalSource: "http://youtu.be/dQw4w9WgXcQ", kind: "external_video" }, "originalSource"],
      [{ originalSource: "http://169.254.169.254/latest/meta-data", kind: "external_video" }, "originalSource"],
      [{ originalSource: "https://youtube.com.evil.example/embed/dQw4w9WgXcQ", kind: "external_video" }, "originalSource"],
      [{ originalSource: "https://youtu.be/dQw4w9WgXcQ", kind: "external_video", sources: [{ url: VIDEO, mimeType: "video/mp4" }] }, "sources"],
      [{ originalSource: "javascript:alert(1)", kind: "video" }, "originalSource"],
      [{ originalSource: MODEL, kind: "video" }, "originalSource"],
      [{ originalSource: VIDEO, kind: "image" }, "originalSource"],
      [{ originalSource: VIDEO, kind: "video", mimeType: "text/html" }, "mimeType"],
      [{ originalSource: VIDEO, kind: "video", mimeType: "model/gltf-binary" }, "mimeType"],
      [{ originalSource: VIDEO, kind: "video", sources: [{ url: "data:video/mp4;base64,AA", mimeType: "video/mp4" }] }, "sources"],
      [{ originalSource: VIDEO, kind: "video", previewUrl: "http://cdn.example.com/p.jpg" }, "previewUrl"],
      [{ originalSource: VIDEO, kind: "video", previewUrl: "data:image/png;base64,AA" }, "previewUrl"],
      [{ originalSource: VIDEO, kind: "video", previewUrl: "//evil.example/p.jpg" }, "previewUrl"],
      [{ originalSource: VIDEO, kind: "video", previewUrl: "/media/../admin" }, "previewUrl"],
      [{ originalSource: VIDEO, kind: "video", previewUrl: VIDEO }, "previewUrl"],
      [{ originalSource: VIDEO, kind: "video", previewWidth: 0 }, "previewWidth"],
      [{ originalSource: VIDEO, kind: "movie" }, "kind"],
    ] as const) {
      const res = await put([item]);
      assert.equal(res.status, 400, JSON.stringify(item));
      assert.match(res.json.error, new RegExp(`media\\[0\\]\\.${field}`), JSON.stringify(res.json));
    }
    assert.deepEqual((await detail()).media, []);
    const own = `/media/${shop.orgId}/${randomUUID()}.png`;
    await set([{ originalSource: VIDEO, kind: "video", previewUrl: own }]);
    assert.equal((await detail()).media[0].previewUrl, own);
  });

  test("the Admin GraphQL API takes mediaContentType", async () => {
    const run = async (originalSource: string, mediaContentType: string) => (await adminGraphql(
      `mutation($product: ProductUpdateInput, $media: [CreateMediaInput!]) { productUpdate(product: $product, media: $media) { product { media(first: 9) { nodes { __typename } } } userErrors { field message } } }`,
      { product: { id: await gidOf() }, media: [{ originalSource, mediaContentType }] })).productUpdate;
    const gidOf = async () => (await adminGraphql(`{ products(first: 1) { nodes { id } } }`)).products.nodes[0].id;
    assert.deepEqual(await run("https://vimeo.com/76979871", "EXTERNAL_VIDEO"), { product: { media: { nodes: [{ __typename: "ExternalVideo" }] } }, userErrors: [] });
    assert.match((await run("https://evil.example/1", "EXTERNAL_VIDEO")).userErrors[0].message, /YouTube or Vimeo/);
  });

  /** The picture each surface shows for the product and for variant A. */
  async function thumbnails(): Promise<Record<string, string | null>> {
    const legacy = (gid: string) => gid.split("/").pop();
    const [product] = (await storefront(`{ products(first: 1) { nodes { featuredImage { url } variants(first: 9) { nodes { id image { url } } } } } }`)).products.nodes;
    const cart = (await storefront(`mutation($lines: [CartLineInput!]) { cartCreate(input: { lines: $lines }) { cart { lines(first: 1) { nodes { merchandise { ... on ProductVariant { image { url } } } } } } userErrors { message } } }`,
      { lines: [{ merchandiseId: shop.A.gid, quantity: 1 }] })).cartCreate.cart;
    const checkout = await checkoutCatalog(t.db, shop.orgId, [{ variantId: shop.A.id, productId }]);
    const feed = await feedRows(t.db, shop.orgId, { storefrontUrl: "https://shop.test", platform: "google" });
    const items = (await admin("GET", "/inventory/items?includeUnstocked=true")).json.items as Json[];
    return {
      featuredImage: product.featuredImage?.url ?? null,
      variantImage: product.variants.nodes.find((v: Json) => legacy(v.id) === legacy(shop.A.gid)).image?.url ?? null,
      cart: cart.lines.nodes[0].merchandise.image?.url ?? null,
      checkout: checkout.images.get(shop.A.id)?.url ?? null,
      feed: feed.find((r) => Object.values(r).some((v) => v.includes(String(legacy(shop.A.gid)))))?.image_link || null,
      list: (await admin("GET", "/products")).json.products.find((p: Json) => p.id === productId).imageUrl,
      detail: (await detail()).imageUrl,
      inventory: items.find((i) => i.inventoryItemId === shop.A.id)?.imageUrl ?? null,
    };
  }
  const all = (seen: Record<string, unknown>, url: string | null) => assert.deepEqual(seen, Object.fromEntries(Object.keys(seen).map((k) => [k, url])));

  test("every thumbnail is the first image, else the first preview, else nothing", async () => {
    await set([{ originalSource: VIDEO, kind: "video", previewUrl: POSTER }, { originalSource: IMAGE }]);
    all(await thumbnails(), IMAGE);
    await set([{ originalSource: MODEL, kind: "model_3d" }, { originalSource: VIDEO, kind: "video", previewUrl: POSTER }]);
    all(await thumbnails(), POSTER);
    await set([{ originalSource: MODEL, kind: "model_3d" }, { originalSource: VIDEO, kind: "video", previewUrl: null }]);
    all(await thumbnails(), null);
  });

  test("a variant's own video shows its preview, and falls back to the product's picture without one", async () => {
    await set([{ originalSource: IMAGE }, { originalSource: VIDEO, kind: "video", previewUrl: POSTER, variantIds: [shop.A.id] }]);
    const own = await thumbnails();
    assert.deepEqual([own.variantImage, own.cart, own.checkout, own.feed, own.inventory], [POSTER, POSTER, POSTER, POSTER, POSTER]);
    assert.deepEqual([own.featuredImage, own.list, own.detail], [IMAGE, IMAGE, IMAGE]);
    await t.db.update(media).set({ previewUrl: null }).where(and(eq(media.orgId, shop.orgId), eq(media.url, VIDEO)));
    all(await thumbnails(), IMAGE);
  });
});
