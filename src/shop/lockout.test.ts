import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CONFIGURED, lockoutShop } from "./lockout-test-support.ts";
import { SECRET_FIELDS } from "./settings.ts";

const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("a bad stored setting never locks the admin", () => {
  const { call, store, stillAnswers, restartApp, setPlainSecrets, checkHostileSettings } = lockoutShop();

  test("a region with a space, written through the settings API, is refused with a 400 and the shop keeps answering", async () => {
    for (const region of ["us east", "a:b", "127.0.0.1/x", "x@y", "UPPER", "a".repeat(64)]) {
      const refused = await call("PATCH", "/settings", { media: { storage: "s3", s3Region: region, s3Bucket: "shop-media", s3AccessKeyId: "AKIDTEST" } });
      assert.equal(refused.status, 400, `${JSON.stringify(region)}: ${JSON.stringify(refused.json)}`);
      assert.match(JSON.stringify(refused.json), /"s3Region"/, "the refusal names the field");
      assert.equal((await call("GET", "/products")).status, 200);
    }
    for (const region of ["us-east-1", "auto", "eu-west-2", "cn-north-1", "us-gov-west-1"]) {
      const accepted = await call("PATCH", "/settings", { media: { storage: "s3", s3Region: region, s3Bucket: "shop-media", s3AccessKeyId: "AKIDTEST" } });
      assert.equal(accepted.status, 200, `${region}: ${JSON.stringify(accepted.json)}`);
    }
    assert.equal((await call("PATCH", "/settings", { media: { storage: null, s3Region: null, s3Bucket: null, s3AccessKeyId: null } })).status, 200);
  });

  test("a bucket that is not an S3 bucket name is refused at write time", async () => {
    for (const bucket of ["b", "ab", "UPPER-case", "a_b", "a b", "127.0.0.1:9/x", "x@host", "-abc", "abc-", ".abc", "a..b", "192.168.0.1", "a".repeat(64), "bad/\\"]) {
      const refused = await call("PATCH", "/settings", { media: { s3Bucket: bucket } });
      assert.equal(refused.status, 400, `${JSON.stringify(bucket)}: ${JSON.stringify(refused.json)}`);
      assert.match(JSON.stringify(refused.json), /"s3Bucket"/);
    }
    for (const bucket of ["shop-media", "my.bucket.name", "abc", "a".repeat(63), "1.2.3.x", "123abc"]) {
      const accepted = await call("PATCH", "/settings", { media: { s3Bucket: bucket } });
      assert.equal(accepted.status, 200, `${bucket}: ${JSON.stringify(accepted.json)}`);
    }
    assert.equal((await call("PATCH", "/settings", { media: { s3Bucket: null } })).status, 200);
  });

  test("a region already in the row (it was written before the check existed) leaves the products, the settings and the fixing PATCH answering; an upload says why it is refused", async () => {
    await store({ "media.storage": "s3", "media.s3Region": "us east", "media.s3Bucket": "shop-media", "media.s3AccessKeyId": "AKIDTEST" });
    for (const restart of [false, true]) {
      if (restart) await restartApp();
      assert.equal((await call("GET", "/products")).status, 200, "GET /products");
      assert.equal((await call("GET", "/orders")).status, 200, "GET /orders");
      const read = await call("GET", "/settings");
      assert.equal(read.status, 200, "GET /settings");
      assert.equal(read.json.settings.media.s3Region, "us east", "the settings page shows the bad value so the merchant can correct it");
      const upload = await call("POST", "/media/upload", { filename: "p.png", contentType: "image/png", dataBase64: PNG_B64 });
      assert.equal(upload.status, 503, JSON.stringify(upload.json));
      assert.match(String(upload.json.error ?? JSON.stringify(upload.json)), /media\.s3Region/);
      const test = await call("POST", "/settings-pages/media/test-connection", {});
      assert.notEqual(test.status, 500, "Test connection answers with the reason");
    }
    const fix = await call("PATCH", "/settings", { media: { s3Region: "us-east-1" } });
    assert.equal(fix.status, 200, JSON.stringify(fix.json));
    assert.equal((await call("GET", "/settings")).json.settings.media.s3Region, "us-east-1");
  });

  test("a bad endpoint, bucket or public URL already in the row does the same", async () => {
    for (const bad of [{ "media.s3Endpoint": "not a url" }, { "media.s3Endpoint": "http://" }, { "media.s3Bucket": "bad bucket/\\" }, { "media.s3PublicUrl": "%%" }] as Record<string, string>[]) {
      await store({ "media.storage": "s3", "media.s3Region": "us-east-1", "media.s3Bucket": "shop-media", "media.s3AccessKeyId": "AKIDTEST", ...bad });
      const [name] = Object.keys(bad);
      const got = await stillAnswers({ media: { [name.slice("media.".length)]: null } });
      assert.deepEqual(got, { products: 200, settings: 200, fix: 200 }, name);
    }
  });

  test("a hostile value in any one setting, stored in the row, leaves the admin answering", async () => {
    await checkHostileSettings();
  });

  test("a hostile secret value leaves the admin answering", async () => {
    await setPlainSecrets();
    await store(CONFIGURED);
    let applied = 0;
    for (const name of SECRET_FIELDS) {
      const set = await call("POST", "/settings/secrets", { name, value: "a b é :: %%" });
      if (set.status !== 200) continue;
      applied++;
      const got = await stillAnswers({ media: { storage: null } });
      assert.deepEqual(got, { products: 200, settings: 200, fix: 200 }, name);
    }
    assert.ok(applied >= 10, `${applied} secrets took a hostile value`);
  });
});
