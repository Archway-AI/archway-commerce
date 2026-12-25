// The media lane through the real product: a deployed engine, a shop's media settings and secrets set through the governed settings API,
// an upload that reaches an S3-compatible server over HTTP with a valid SigV4 signature, and the Storefront API's Image.url(transform:).
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { eq, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { products, shops, shopSettingsRows } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { API_VERSION } from "../http/api-version.ts";
import { setLogSink } from "../ops/log.ts";
import { createShopApp } from "../server.ts";
import { invalidateShopSettings } from "../shop/settings.ts";
import { signS3Request } from "./s3.ts";
import { signImgproxyPath } from "./transform.ts";

const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const STOREFRONT_TOKEN = "media-lane-storefront-token";
const S3_ID = "AKIDMEDIALANE";
const S3_SECRET = randomBytes(20).toString("hex");
const IMGPROXY_KEY = randomBytes(32).toString("hex");
const IMGPROXY_SALT = randomBytes(32).toString("hex");

type Received = { method: string; path: string; contentType?: string; bytes: Buffer; signatureValid: boolean };

/** A minimal S3-compatible server: accepts a path-style PUT only when its SigV4 signature is right for S3_SECRET, and keeps the bytes. */
function fakeS3() {
  const received: Received[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const bytes = Buffer.concat(chunks);
      const auth = String(req.headers.authorization ?? "");
      const signedNames = /SignedHeaders=([^,]+)/.exec(auth)?.[1].split(";") ?? [];
      const date = String(req.headers["x-amz-date"] ?? "");
      const at = new Date(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}Z`);
      const headers = Object.fromEntries(signedNames.filter((n) => !["host", "x-amz-date", "x-amz-content-sha256"].includes(n)).map((n) => [n, String(req.headers[n])]));
      const payloadHash = createHash("sha256").update(bytes).digest("hex");
      const expected = signS3Request({
        method: req.method!, url: `http://${req.headers.host}${req.url}`, headers, payloadHash, accessKeyId: S3_ID, secretAccessKey: S3_SECRET, region: "us-east-1", date: at,
      });
      const signatureValid = payloadHash === req.headers["x-amz-content-sha256"] && expected.headers.authorization === auth;
      received.push({ method: req.method!, path: req.url!, contentType: req.headers["content-type"], bytes, signatureValid });
      res.statusCode = signatureValid ? 200 : 403;
      res.end();
    });
  });
  return { server, received };
}

describe("media through a deployed engine", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Hono;
  let orgId: string;
  let owner: string;
  let s3Endpoint: string;
  const s3 = fakeS3();
  const restoreLog = setLogSink(() => {});
  const originalKey = process.env.ARCHWAY_SECRETS_KEY;
  const env = { VERCEL_ENV: "preview", STOREFRONT_ORIGIN: "https://shop.test", ARCHWAY_STOREFRONT_URL: "https://shop.test", ARCHWAY_MEDIA_DIR: ".data/media-test" };

  const admin = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`/admin/v1/orgs/${orgId}${path}`, {
      method, headers: { authorization: `Bearer ${owner}`, "content-type": "application/json", "idempotency-key": randomUUID() }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as Record<string, any> };
  };
  const upload = () => admin("POST", "/media/upload", { filename: "tee.png", contentType: "image/png", dataBase64: PNG_B64 });
  const storefront = async (query: string) => {
    const res = await app.request(`/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": STOREFRONT_TOKEN }, body: JSON.stringify({ query }),
    });
    return await res.json() as Record<string, any>;
  };

  before(async () => {
    process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
    await new Promise<void>((resolve) => s3.server.listen(0, "127.0.0.1", resolve));
    s3Endpoint = `http://127.0.0.1:${(s3.server.address() as AddressInfo).port}`;
    t = await testDatabase("media_shop");
    ({ orgId } = await seedShop(t.db));
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(STOREFRONT_TOKEN).digest("hex") }).where(eq(shops.orgId, orgId));
    owner = (await createKey(t.db, { orgId, kind: "person", display: "Owner", role: "owner" })).key;
    app = await createShopApp(t.db, { env }) as unknown as Hono;
  });
  after(async () => {
    restoreLog();
    if (originalKey === undefined) delete process.env.ARCHWAY_SECRETS_KEY; else process.env.ARCHWAY_SECRETS_KEY = originalKey;
    s3.server.close();
    await t?.drop();
  });

  test("with no media settings, a deployed engine refuses an upload with 503 and the reason, not a 500", async () => {
    const refused = await upload();
    assert.equal(refused.status, 503);
    assert.match(refused.json.error, /deployed and its media storage is local disk/);
  });

  test("the shop can configure public S3 storage but cannot set a private endpoint", async () => {
    assert.equal((await admin("PATCH", "/settings", { media: { s3Endpoint } })).status, 400);
    const patched = await admin("PATCH", "/settings", { media: {
      storage: "s3", s3Endpoint: "https://storage.example.com", s3Region: "us-east-1", s3Bucket: "shop-media", s3ForcePathStyle: "true", s3PublicUrl: "https://media.shop.test", s3AccessKeyId: S3_ID,
    } });
    assert.equal(patched.status, 200, JSON.stringify(patched.json));
    const half = await upload();
    assert.equal(half.status, 503, "S3 chosen but its secret not yet set");
    assert.match(half.json.error, /media\.s3SecretAccessKey is not set/);

    const secret = await admin("POST", "/settings/secrets", { name: "media.s3SecretAccessKey", value: S3_SECRET });
    assert.equal(secret.status, 200, JSON.stringify(secret.json));
    const read = await admin("GET", "/settings");
    assert.equal(read.json.secrets["media.s3SecretAccessKey"], true);
    assert.deepEqual(read.json.archwayGroups, ["media", "payments", "tax", "subscriptions", "braintree", "adyen", "nmi", "authorizenet", "paypal", "avalara", "anrok", "signifyd", "nofraud", "fraud", "shipping", "zonos", "landedCost"]);
    assert.ok(!JSON.stringify(read.json).includes(S3_SECRET), "the settings read shows only that the secret is set");
  });

  test("deployment-configured local S3 receives the signed upload and exact bytes", async () => {
    await t.db.update(shopSettingsRows).set({ settings: sql`${shopSettingsRows.settings} - 'media.storage'` })
      .where(eq(shopSettingsRows.orgId, orgId));
    invalidateShopSettings(t.db, orgId);
    app = await createShopApp(t.db, { env: {
      ...env,
      ARCHWAY_MEDIA_STORAGE: "s3", ARCHWAY_MEDIA_S3_ENDPOINT: s3Endpoint, ARCHWAY_MEDIA_S3_REGION: "us-east-1",
      ARCHWAY_MEDIA_S3_BUCKET: "shop-media", ARCHWAY_MEDIA_S3_FORCE_PATH_STYLE: "true", ARCHWAY_MEDIA_S3_PUBLIC_URL: "https://media.shop.test",
      ARCHWAY_MEDIA_S3_ACCESS_KEY_ID: S3_ID, ARCHWAY_MEDIA_S3_SECRET_ACCESS_KEY: S3_SECRET,
    } }) as unknown as Hono;
    const stored = await upload();
    assert.equal(stored.status, 201, JSON.stringify(stored.json));
    const put = s3.received.at(-1)!;
    assert.equal(put.method, "PUT");
    assert.ok(put.signatureValid, "the store accepted the SigV4 signature");
    assert.equal(put.path, `/shop-media/${stored.json.key}`);
    assert.equal(put.contentType, "image/png");
    assert.deepEqual(put.bytes, Buffer.from(PNG_B64, "base64"));
    assert.equal(stored.json.url, `https://media.shop.test/${stored.json.key}`);
    const files = await admin("GET", "/files");
    assert.ok(files.json.files.some((f: { url: string }) => f.url === stored.json.url));
  });

  test("the Storefront API resizes that image through the shop's imgproxy, signed with the shop's key and salt", async () => {
    const stored = await upload();
    const [product] = await t.db.select({ id: products.id }).from(products).where(eq(products.orgId, orgId));
    const attached = await admin("PUT", `/products/${product.id}/media`, { media: [{ originalSource: stored.json.url, alt: "Tee" }], replace: true });
    assert.equal(attached.status, 200, JSON.stringify(attached.json));
    const query = `{ product(handle: "tee") { featuredImage { url plain: url(transform: {}) small: url(transform: { maxWidth: 100, maxHeight: 50, crop: TOP, scale: 2, preferredContentType: WEBP }) old: transformedSrc(maxWidth: 100) src } } }`;

    const before = (await storefront(query)).data.product.featuredImage;
    assert.equal(before.url, stored.json.url);
    assert.equal(before.small, stored.json.url, "no transform chosen: the original image, as Shopify's best effort");

    assert.equal((await admin("PATCH", "/settings", { media: { transform: "imgproxy", imgproxyUrl: "https://img.shop.test" } })).status, 200);
    for (const [name, value] of [["media.imgproxyKey", IMGPROXY_KEY], ["media.imgproxySalt", IMGPROXY_SALT]]) {
      assert.equal((await admin("POST", "/settings/secrets", { name, value })).status, 200);
    }
    const image = (await storefront(query)).data.product.featuredImage;
    const source = Buffer.from(stored.json.url).toString("base64url");
    const path = `/rs:fill:200:100:0/g:no/${source}.webp`;
    assert.equal(image.small, `https://img.shop.test/${signImgproxyPath(IMGPROXY_KEY, IMGPROXY_SALT, path)}${path}`);
    assert.equal(image.old, `https://img.shop.test/${signImgproxyPath(IMGPROXY_KEY, IMGPROXY_SALT, `/rs:fit:100:0:0/${source}`)}/rs:fit:100:0:0/${source}`);
    assert.equal(image.url, stored.json.url, "no transform: the stored URL");
    assert.equal(image.plain, stored.json.url);
    assert.equal(image.src, stored.json.url);

    const bad = await storefront(`{ product(handle: "tee") { featuredImage { url(transform: { maxWidth: 6000 }) } } }`);
    assert.equal(bad.errors[0].extensions.code, "BAD_USER_INPUT");
    assert.match(bad.errors[0].message, /maxWidth must be an integer between 1 and 5760/);
  });

  test("the Admin GraphQL API's Image.url(transform:) goes through the same transform: imgproxy, cloudflare with the deployment's options, then none", async () => {
    const adminGraphql = async (query: string) => {
      const res = await app.request(`/admin/api/${API_VERSION}/graphql.json`, {
        method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": owner }, body: JSON.stringify({ query }),
      });
      assert.equal(res.status, 200);
      return await res.json() as Record<string, any>;
    };
    const IMAGE_QUERY = `{ products(first: 20) { nodes { handle media(first: 1) { nodes { ... on MediaImage { image {
      url plain: url(transform: {}) small: url(transform: { maxWidth: 100, maxHeight: 50, crop: TOP, scale: 2, preferredContentType: WEBP }) wide: url(transform: { maxWidth: 300 }) src originalSrc
    } } } } } } }`;
    const image = async () => {
      const answer = await adminGraphql(IMAGE_QUERY);
      assert.equal(answer.errors, undefined, JSON.stringify(answer.errors));
      return answer.data.products.nodes.find((p: { handle: string }) => p.handle === "tee").media.nodes[0].image;
    };

    // The shop's imgproxy, with its key and salt, from the test before.
    const viaImgproxy = await image();
    const stored = viaImgproxy.url as string;
    assert.match(stored, /^https:\/\/media\.shop\.test\//);
    const source = Buffer.from(stored).toString("base64url");
    const fill = `/rs:fill:200:100:0/g:no/${source}.webp`;
    const fit = `/rs:fit:300:0:0/${source}`;
    assert.equal(viaImgproxy.small, `https://img.shop.test/${signImgproxyPath(IMGPROXY_KEY, IMGPROXY_SALT, fill)}${fill}`);
    assert.equal(viaImgproxy.wide, `https://img.shop.test/${signImgproxyPath(IMGPROXY_KEY, IMGPROXY_SALT, fit)}${fit}`, "no type asked: extensionless, imgproxy negotiates AVIF/WebP");
    assert.equal(viaImgproxy.plain, stored);
    assert.equal(viaImgproxy.src, stored);
    assert.equal(viaImgproxy.originalSrc, stored);

    // Cloudflare, with the deployment's auto-format and width snapping on.
    assert.equal((await admin("PATCH", "/settings", { media: { transform: "cloudflare", cloudflareZoneUrl: "https://shop.test" } })).status, 200);
    const saved = { auto: process.env.ARCHWAY_IMAGE_AUTO_FORMAT, snap: process.env.ARCHWAY_IMAGE_SNAP_WIDTHS };
    process.env.ARCHWAY_IMAGE_AUTO_FORMAT = "1";
    process.env.ARCHWAY_IMAGE_SNAP_WIDTHS = "1";
    try {
      const viaCloudflare = await image();
      assert.equal(viaCloudflare.small, `https://shop.test/cdn-cgi/image/width=320,height=160,fit=cover,gravity=top,format=webp/${stored}`, "an asked type stays exact; the width snaps to 320");
      assert.equal(viaCloudflare.wide, `https://shop.test/cdn-cgi/image/width=320,fit=scale-down,format=auto/${stored}`);
      assert.equal(viaCloudflare.url, stored);
    } finally {
      for (const [name, value] of [["ARCHWAY_IMAGE_AUTO_FORMAT", saved.auto], ["ARCHWAY_IMAGE_SNAP_WIDTHS", saved.snap]] as const) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }

    // none: every field answers the stored URL, as Shopify's best effort.
    assert.equal((await admin("PATCH", "/settings", { media: { transform: "none" } })).status, 200);
    const plain = await image();
    assert.deepEqual([plain.small, plain.wide, plain.plain, plain.src], [stored, stored, stored, stored]);

    for (const [transform, message] of [["{ maxWidth: 6000 }", /maxWidth must be an integer between 1 and 5760/], ["{ maxWidth: 100, scale: 4 }", /scale must be an integer between 1 and 3/]] as const) {
      const bad = await adminGraphql(`{ products(first: 1) { nodes { media(first: 1) { nodes { ... on MediaImage { image { url(transform: ${transform}) } } } } } } }`);
      assert.equal(bad.errors?.[0]?.extensions?.code, "BAD_USER_INPUT", JSON.stringify(bad));
      assert.match(bad.errors[0].message, message);
    }
  });
});
