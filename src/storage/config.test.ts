// The one resolution point for a shop's media storage and image transform: the shop's choice, else the deployment's, and a clear 503
// instead of a lost upload when the choice cannot work.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { WriteError } from "../admin/input.ts";
import { setLogSink } from "../ops/log.ts";
import { imageDeliveryFor, imageTransformFor, mediaOriginsOf, mediaStorageFor, mediaStorageStatus } from "./config.ts";
import { CANONICAL_WIDTHS } from "./transform.ts";

const ORG_ID = "00000000-0000-4000-8000-0000000000a1";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEPLOYED = { VERCEL_ENV: "preview" };
const S3 = { storage: "s3", s3Region: "auto", s3Bucket: "media", s3AccessKeyId: "id", s3SecretAccessKey: "secret" };

const refusal = async (port: ReturnType<typeof mediaStorageFor>) => {
  const error = await port.put({ orgId: ORG_ID, filename: "a.png", contentType: "image/png", bytes: PNG }).then(() => undefined, (e: unknown) => e);
  assert.ok(error instanceof WriteError, "the upload is refused");
  return error;
};

describe("media storage", () => {
  test("the deployment's default: Vercel Blob when its token is set, else local disk, else what ARCHWAY_MEDIA_STORAGE names", () => {
    assert.equal(mediaStorageFor({}, {}).kind, "local");
    assert.equal(mediaStorageFor({}, { BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_stub" }).kind, "vercel_blob");
    assert.equal(mediaStorageFor({}, {
      ARCHWAY_MEDIA_STORAGE: "s3", ARCHWAY_MEDIA_S3_REGION: "auto", ARCHWAY_MEDIA_S3_BUCKET: "b", ARCHWAY_MEDIA_S3_ACCESS_KEY_ID: "i", ARCHWAY_MEDIA_S3_SECRET_ACCESS_KEY: "s",
    }).kind, "s3");
  });

  test("a shop's own choice wins over the deployment's, with the shop's own credentials", () => {
    assert.equal(mediaStorageFor(S3, { BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_stub" }).kind, "s3");
    assert.equal(mediaStorageFor({ storage: "cloudinary", cloudinaryCloudName: "c", cloudinaryApiKey: "k", cloudinaryApiSecret: "s" }, {}).kind, "cloudinary");
    assert.equal(mediaStorageFor({ storage: "vercel_blob", blobToken: "vercel_blob_rw_shop" }, {}).kind, "vercel_blob");
  });

  test("a choice without its credentials refuses uploads with 503 naming the missing settings, never borrowing the deployment's", async () => {
    const error = await refusal(mediaStorageFor({ storage: "s3", s3Region: "auto" }, { ARCHWAY_MEDIA_S3_BUCKET: "deployment-bucket" }));
    assert.equal(error.status, 503);
    assert.match(error.message, /media\.s3Bucket, media\.s3AccessKeyId, media\.s3SecretAccessKey are not set/);
  });

  test("a value the adapter cannot use (it was stored before it was checked) never throws: uploads are refused with 503, naming the settings and not the value", async () => {
    for (const bad of [{ s3Region: "us east" }, { s3Region: "a:b" }, { s3Endpoint: "not a url" }, { s3Endpoint: "http://" }]) {
      const port = mediaStorageFor({ ...S3, ...bad }, DEPLOYED);
      assert.equal(port.kind, "local", JSON.stringify(bad));
      const error = await refusal(port);
      assert.equal(error.status, 503);
      assert.match(error.message, /media\.s3Region, media\.s3Bucket and media\.s3Endpoint/);
      for (const value of Object.values(bad)) assert.ok(!error.message.includes(value), "the stored value is not echoed");
    }
  });

  test("local disk on a deployed engine refuses uploads with 503 and says why; on a developer's machine it stores", async () => {
    const logged: string[] = [];
    const restore = setLogSink((line) => logged.push(line));
    try {
      for (const env of [DEPLOYED, { VERCEL_ENV: "production" }, { NODE_ENV: "production" }, { ARCHWAY_ENV: "staging" }]) {
        const error = await refusal(mediaStorageFor({}, env));
        assert.equal(error.status, 503, JSON.stringify(env));
        assert.match(error.message, /deployed and its media storage is local disk/);
      }
      assert.equal(mediaStorageFor({ storage: "local" }, DEPLOYED).kind, "local", "the shop's local choice is refused the same way");
      await refusal(mediaStorageFor({ storage: "local" }, DEPLOYED));
      assert.ok(logged.some((line) => line.includes("config.media_storage_local")), "the deployment check reports it");
    } finally {
      restore();
    }
    assert.equal(mediaStorageFor(S3, DEPLOYED).kind, "s3", "lasting storage is fine when deployed");
  });

  test("an unknown storage from the environment refuses uploads rather than guessing", async () => {
    const error = await refusal(mediaStorageFor({}, { ARCHWAY_MEDIA_STORAGE: "ftp" }));
    assert.equal(error.status, 503);
  });

  test("mediaStorageStatus reports the same readiness problem as upload enforcement", () => {
    const missingBlob = mediaStorageStatus({ storage: "vercel_blob" }, DEPLOYED);
    assert.equal(missingBlob.kind, "vercel_blob");
    assert.match(missingBlob.problem ?? "", /media\.blobToken is not set/);

    const missingS3 = mediaStorageStatus({ storage: "s3", s3Region: "auto" }, { ARCHWAY_MEDIA_S3_BUCKET: "deployment-bucket" });
    assert.equal(missingS3.kind, "s3");
    assert.match(missingS3.problem ?? "", /media\.s3Bucket, media\.s3AccessKeyId, media\.s3SecretAccessKey are not set/);

    const badS3 = mediaStorageStatus({ ...S3, s3Region: "us east" }, DEPLOYED);
    assert.match(badS3.problem ?? "", /media\.s3Region, media\.s3Bucket and media\.s3Endpoint/);

    const localDeployed = mediaStorageStatus({}, DEPLOYED);
    assert.equal(localDeployed.kind, "local");
    assert.match(localDeployed.problem ?? "", /local disk/);

    assert.deepEqual(mediaStorageStatus({ storage: "vercel_blob", blobToken: "vercel_blob_rw_shop" }, DEPLOYED), { kind: "vercel_blob", problem: null });
    assert.deepEqual(mediaStorageStatus(S3, DEPLOYED), { kind: "s3", problem: null });
    assert.deepEqual(mediaStorageStatus({}, {}), { kind: "local", problem: null });
  });

  test("deployment S3 supports ARCHWAY_MEDIA_S3_PROXY and exposes s3PublicUrl origin without leaking deployment flags to shop S3", () => {
    const baseS3Env = {
      ARCHWAY_MEDIA_STORAGE: "s3",
      ARCHWAY_MEDIA_S3_REGION: "nyc3",
      ARCHWAY_MEDIA_S3_BUCKET: "media-bucket",
      ARCHWAY_MEDIA_S3_ENDPOINT: "https://nyc3.digitaloceanspaces.com",
      ARCHWAY_MEDIA_S3_FORCE_PATH_STYLE: "true",
      ARCHWAY_MEDIA_S3_ACCESS_KEY_ID: "id",
      ARCHWAY_MEDIA_S3_SECRET_ACCESS_KEY: "secret",
    };
    const proxied = mediaStorageFor({}, { ...baseS3Env, ARCHWAY_MEDIA_S3_PROXY: "true", ARCHWAY_MEDIA_S3_PRIVATE_BUCKET: "vault-bucket" });
    assert.equal(proxied.kind, "s3");
    assert.equal(typeof proxied.read, "function");

    const direct = mediaStorageFor({}, { ...baseS3Env, ARCHWAY_MEDIA_S3_PUBLIC_URL: "https://media.shop.example/assets" });
    assert.equal(direct.read, undefined);
    assert.deepEqual(mediaOriginsOf(direct), ["https://media.shop.example"]);

    const shopOwned = mediaStorageFor(S3, { ...baseS3Env, ARCHWAY_MEDIA_S3_PROXY: "true" });
    assert.equal(shopOwned.read, undefined, "shop S3 never borrows deployment proxy mode");
  });
});

describe("image transform", () => {
  const SRC = "https://cdn.shop.example/products/tee.jpg";
  const resize = { width: 300 };

  test("none by default: the stored URL comes back", () => {
    assert.equal(imageTransformFor({}, {}).kind, "none");
    assert.equal(imageTransformFor({}, {}).url(SRC, resize), SRC);
  });

  test("the deployment's default, and a shop's own choice over it", () => {
    const env = { ARCHWAY_IMAGE_TRANSFORM: "cloudflare", ARCHWAY_IMAGE_CLOUDFLARE_ZONE_URL: "https://cdn.shop.example" };
    assert.equal(imageTransformFor({}, env).kind, "cloudflare");
    const shop = imageTransformFor({ transform: "imgproxy", imgproxyUrl: "https://img.shop.example" }, env);
    assert.equal(shop.kind, "imgproxy");
    assert.ok(shop.url(SRC, resize).startsWith("https://img.shop.example/"));
    assert.equal(imageTransformFor({ transform: "cloudinary", cloudinaryCloudName: "demo" }, {}).kind, "cloudinary");
  });

  test("a choice that cannot build URLs answers the original image, as Shopify's best effort does", () => {
    assert.equal(imageTransformFor({ transform: "imgproxy" }, {}).kind, "none");
    assert.equal(imageTransformFor({}, { ARCHWAY_IMAGE_TRANSFORM: "thumbor" }).kind, "none");
  });

  test("delivery options are off unless the deployment turns them on", () => {
    assert.deepEqual(imageDeliveryFor({}), {});
    assert.deepEqual(imageDeliveryFor({ ARCHWAY_IMAGE_AUTO_FORMAT: "0", ARCHWAY_IMAGE_SNAP_WIDTHS: "false" }), {});
    assert.deepEqual(imageDeliveryFor({ ARCHWAY_IMAGE_AUTO_FORMAT: "garbage", ARCHWAY_IMAGE_SNAP_WIDTHS: "320,abc" }), {});
    assert.deepEqual(imageDeliveryFor({ ARCHWAY_IMAGE_AUTO_FORMAT: " true ", ARCHWAY_IMAGE_SNAP_WIDTHS: "1" }), { autoFormat: true, snapWidths: CANONICAL_WIDTHS });
    assert.deepEqual(imageDeliveryFor({ ARCHWAY_IMAGE_SNAP_WIDTHS: "1280, 320,640,320,9000,0" }), { snapWidths: [320, 640, 1280] }, "a list: sorted, deduplicated, 1..5760");
  });

  test("the deployment's delivery options apply to a shop's own transform too", () => {
    const env = { ARCHWAY_IMAGE_AUTO_FORMAT: "1", ARCHWAY_IMAGE_SNAP_WIDTHS: "1" };
    const shop = imageTransformFor({ transform: "cloudflare", cloudflareZoneUrl: "https://cdn.shop.example" }, env);
    assert.equal(shop.url(SRC, resize), `https://cdn.shop.example/cdn-cgi/image/width=320,fit=scale-down,format=auto/products/tee.jpg`, "same origin: sent as a path");
    assert.equal(imageTransformFor({ transform: "cloudflare", cloudflareZoneUrl: "https://cdn.shop.example" }, {}).url(SRC, resize), `https://cdn.shop.example/cdn-cgi/image/width=300,fit=scale-down/products/tee.jpg`);
    assert.equal(imageTransformFor({ transform: "cloudinary", cloudinaryCloudName: "demo" }, env).url(SRC, resize), `https://res.cloudinary.com/demo/image/fetch/c_limit,f_auto,q_auto,w_320/${encodeURIComponent(SRC)}`);
  });
});
