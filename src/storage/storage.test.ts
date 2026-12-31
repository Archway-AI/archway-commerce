// Contract tests for MediaStoragePort: verifies memory, local-disk, Vercel Blob, S3-compatible and Cloudinary (via recording fake fetch) against the same contract.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { WriteError } from "../admin/input.ts";
import { cloudinaryStorage, signCloudinaryParams } from "./cloudinary.ts";
import { localDiskStorage } from "./local.ts";
import { memoryStorage } from "./memory.ts";
import { MAX_MEDIA_BYTES } from "./port.ts";
import type { MediaStoragePort } from "./port.ts";
import { s3Storage, signS3Request } from "./s3.ts";
import { vercelBlobStorage } from "./vercel-blob.ts";

const ORG_ID = "00000000-0000-4000-8000-0000000000a1";
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);

function runContract(name: string, make: () => Promise<{ port: MediaStoragePort; cleanup?: () => Promise<void> }>) {
  describe(`MediaStoragePort contract (${name})`, () => {
    test("stores an image, returns a URL and size, and rejects unsupported types or empty/oversized files", async () => {
      const { port, cleanup } = await make();
      try {
        const stored = await port.put({ orgId: ORG_ID, filename: "hero.png", contentType: "image/png", bytes: PNG_BYTES });
        assert.equal(stored.sizeBytes, PNG_BYTES.byteLength);
        assert.equal(stored.contentType, "image/png");
        assert.ok(stored.key.startsWith(`${ORG_ID}/`));
        assert.ok(stored.key.endsWith(".png"));
        assert.ok(stored.url.includes(".png"));

        if (port.read) {
          const filename = stored.key.split("/")[1];
          const readBack = await port.read(ORG_ID, filename);
          assert.ok(readBack);
          assert.equal(readBack.contentType, "image/png");
          assert.deepEqual(readBack.bytes, PNG_BYTES);
          assert.equal(await port.read(ORG_ID, "../etc/passwd"), null, "path traversal returns null");
          assert.equal(await port.read("not-a-uuid", filename), null);
        }

        await assert.rejects(
          () => port.put({ orgId: ORG_ID, filename: "evil.svg", contentType: "image/svg+xml", bytes: new Uint8Array([60, 115, 118, 103, 62]) }),
          (e: unknown) => e instanceof WriteError && e.status === 400,
        );
        await assert.rejects(
          () => port.put({ orgId: ORG_ID, filename: "empty.png", contentType: "image/png", bytes: new Uint8Array(0) }),
          (e: unknown) => e instanceof WriteError && e.status === 400,
        );
        await assert.rejects(
          () => port.put({ orgId: ORG_ID, filename: "huge.png", contentType: "image/png", bytes: new Uint8Array(MAX_MEDIA_BYTES + 1) }),
          (e: unknown) => e instanceof WriteError && e.status === 400,
        );

        if (port.delete) {
          await port.delete(stored.key);
          if (port.read) {
            const filename = stored.key.split("/")[1];
            assert.equal(await port.read(ORG_ID, filename), null);
          }
        }
      } finally {
        await cleanup?.();
      }
    });
  });
}

for (const [name, make] of [
  ["memory", async () => ({ port: memoryStorage() })],
  ["local-disk", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "archway-private-test-"));
    return { port: localDiskStorage({ dir, publicBaseUrl: "http://127.0.0.1:4755" }), cleanup: () => rm(dir, { recursive: true, force: true }) };
  }],
] as const) {
  test(`private files (${name}) are kept under digital by default and under bulk when asked, and only a well-formed private key reads back`, async () => {
    const { port, cleanup } = await (make as () => Promise<{ port: MediaStoragePort; cleanup?: () => Promise<void> }>)();
    try {
      const bytes = new TextEncoder().encode('{"id":"gid://shopify/Product/1"}\n');
      const digital = await port.putPrivate!({ orgId: ORG_ID, bytes, contentType: "application/pdf" });
      const bulk = await port.putPrivate!({ orgId: ORG_ID, bytes, contentType: "application/jsonl", namespace: "bulk" });
      assert.match(digital.key, new RegExp(`^${ORG_ID}/digital/[0-9a-f-]{36}$`));
      assert.match(bulk.key, new RegExp(`^${ORG_ID}/bulk/[0-9a-f-]{36}$`));
      assert.deepEqual(await port.readPrivate!(bulk.key), bytes);
      assert.deepEqual(await port.readPrivate!(digital.key), bytes);
      assert.equal(await port.readPrivate!(bulk.key.replace("/bulk/", "/other/")), null);
      assert.equal(await port.readPrivate!(`../${bulk.key}`), null);
    } finally {
      await cleanup?.();
    }
  });
}

runContract("memory", async () => ({ port: memoryStorage({ publicBaseUrl: "http://127.0.0.1:4755" }) }));

runContract("local-disk", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "archway-media-test-"));
  return {
    port: localDiskStorage({ dir, publicBaseUrl: "http://127.0.0.1:4755" }),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
});

runContract("vercel-blob (stub fetch)", async () => {
  const seen: { url: string; method: string; auth: string | null }[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    seen.push({ url, method: init?.method ?? "GET", auth: headers.get("authorization") });
    if ((init?.method ?? "GET") === "PUT") {
      const key = new URL(url).pathname.replace(/^\/+/, "");
      return new Response(JSON.stringify({ url: `https://public.blob.vercel-storage.com/${key}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return {
    port: vercelBlobStorage({ token: "vercel_blob_rw_test_token", fetchImpl: fakeFetch }),
    cleanup: async () => {
      assert.ok(seen.some((r) => r.method === "PUT" && r.auth === "Bearer vercel_blob_rw_test_token"));
    },
  };
});

const S3_KEY_ID = "AKIATESTKEY0000EXAMPLE";
const S3_SECRET = "s3-test-secret-do-not-leak/0123456789abcdef";
const CLD_KEY = "123456789012345";
const CLD_SECRET = "cloudinary-test-secret-do-not-leak";
const FIXED_NOW = () => new Date("2026-12-07T10:20:30.123Z");

type RecordedRequest = { method: string; url: string; headers: Record<string, string>; body: Uint8Array };

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function fakeS3(opts: { secret?: string; failWith?: number } = {}) {
  const requests: RecordedRequest[] = [];
  const objects = new Map<string, Uint8Array>();
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = requestUrl(input);
    const method = init?.method ?? "GET";
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const body = init?.body ? new Uint8Array(init.body as Buffer) : new Uint8Array(0);
    requests.push({ method, url, headers, body });
    if (opts.failWith) return new Response("<Error><Code>Boom</Code></Error>", { status: opts.failWith });

    const auth = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/.exec(
      headers.authorization ?? "",
    );
    if (!auth) return new Response("bad authorization", { status: 400 });
    const [, keyId, , region, signedHeaders, signature] = auth;
    if (keyId !== S3_KEY_ID) return new Response("bad key", { status: 403 });
    if (headers["x-amz-content-sha256"] !== sha256Hex(body)) return new Response("bad payload hash", { status: 400 });
    const signedNames = signedHeaders.split(";").filter((n) => n !== "host");
    const recomputed = signS3Request({
      method,
      url,
      headers: Object.fromEntries(signedNames.map((n) => [n, headers[n]])),
      payloadHash: headers["x-amz-content-sha256"],
      accessKeyId: keyId,
      secretAccessKey: opts.secret ?? S3_SECRET,
      region,
      date: new Date(headers["x-amz-date"].replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z")),
    });
    if (recomputed.signature !== signature || recomputed.signedHeaders !== signedHeaders) return new Response("SignatureDoesNotMatch", { status: 403 });
    if (method === "PUT") objects.set(url, body);
    if (method === "DELETE") objects.delete(url);
    if (method === "GET") {
      const found = objects.get(url);
      if (!found) return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      return new Response(Buffer.from(found), { status: 200, headers: { "content-type": "text/html" } });
    }
    return new Response(null, { status: method === "PUT" ? 200 : 204 });
  };
  return { fetchImpl, requests, objects };
}

type RecordedForm = { method: string; url: string; fields: Record<string, string>; file: { type: string; bytes: Uint8Array } | null };

function fakeCloudinary(opts: { failWith?: number; secureUrl?: unknown } = {}) {
  const requests: RecordedForm[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = requestUrl(input);
    const form = init?.body as FormData;
    const fields: Record<string, string> = {};
    let file: RecordedForm["file"] = null;
    for (const [name, value] of form.entries()) {
      if (typeof value === "string") fields[name] = value;
      else file = { type: value.type, bytes: new Uint8Array(await value.arrayBuffer()) };
    }
    requests.push({ method: init?.method ?? "GET", url, fields, file });
    if (opts.failWith) return new Response(JSON.stringify({ error: { message: "nope" } }), { status: opts.failWith });
    if (fields.api_key !== CLD_KEY || fields.signature !== signCloudinaryParams(fields, CLD_SECRET)) {
      return new Response(JSON.stringify({ error: { message: "Invalid Signature" } }), { status: 401 });
    }
    if (url.endsWith("/image/destroy")) return Response.json({ result: "ok" });
    const secureUrl = "secureUrl" in opts ? opts.secureUrl : `https://res.cloudinary.com/demo/image/upload/v1/${fields.public_id}.png`;
    return Response.json({ public_id: fields.public_id, secure_url: secureUrl });
  };
  return { fetchImpl, requests };
}

const s3Config = { region: "us-east-1", bucket: "media-bucket", accessKeyId: S3_KEY_ID, secretAccessKey: S3_SECRET, now: FIXED_NOW };

test("S3 refuses nonpublic endpoint literals without sending a request", async () => {
  let requests = 0;
  const fetchImpl: typeof fetch = async () => {
    requests++;
    return new Response(null, { status: 200 });
  };
  for (const host of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "[::1]"]) {
    const port = s3Storage({ ...s3Config, endpoint: `https://${host}`, forcePathStyle: true, fetchImpl });
    await assert.rejects(() => putPng(port), /S3 storage endpoint must be public/);
  }
  assert.equal(requests, 0);
});

test("S3 requests never follow redirects or include a reply body in errors", async () => {
  let redirect: RequestRedirect | undefined;
  const fetchImpl: typeof fetch = async (_input, init) => {
    redirect = init?.redirect;
    return new Response("provider response body", { status: 307, headers: { location: "https://elsewhere.example/" } });
  };
  const port = s3Storage({ ...s3Config, fetchImpl });
  await assert.rejects(() => putPng(port), { message: "S3 storage upload failed (307)" });
  assert.equal(redirect, "manual");
});
const cloudinaryConfig = { cloudName: "demo", apiKey: CLD_KEY, apiSecret: CLD_SECRET, now: FIXED_NOW };
const putPng = (port: MediaStoragePort) => port.put({ orgId: ORG_ID, filename: "hero.png", contentType: "image/png", bytes: PNG_BYTES });

function assertNoSecret(haystack: string, secret: string) {
  assert.ok(!haystack.includes(secret), "secret must never appear in a request");
  assert.ok(!haystack.includes(encodeURIComponent(secret)), "encoded secret must never appear in a request");
}

test("S3 refuses plaintext http endpoints unless allowPrivateEndpoint is enabled", async () => {
  let requests = 0;
  const fetchImpl: typeof fetch = async () => {
    requests++;
    return new Response(null, { status: 200 });
  };
  const port = s3Storage({ ...s3Config, endpoint: "http://s3.example.com:9000", forcePathStyle: true, fetchImpl });
  await assert.rejects(() => putPng(port), /S3 storage endpoint must use https/);
  assert.equal(requests, 0);

  // Also refused when using the default pinnedFetch transport.
  const defaultTransportPort = s3Storage({ ...s3Config, endpoint: "http://s3.example.com:9000", forcePathStyle: true });
  await assert.rejects(() => putPng(defaultTransportPort), (e: unknown) => e instanceof WriteError && e.status === 502);
});

runContract("s3 (stub fetch)", async () => {
  const fake = fakeS3();
  return {
    port: s3Storage({ ...s3Config, endpoint: "https://s3.example.com:9000", forcePathStyle: true, fetchImpl: fake.fetchImpl }),
    cleanup: async () => {
      assert.deepEqual(
        fake.requests.map((r) => r.method),
        ["PUT", "DELETE"],
      );
      assert.equal(fake.objects.size, 0, "delete removed the object");
    },
  };
});

runContract("cloudinary (stub fetch)", async () => {
  const fake = fakeCloudinary();
  return {
    port: cloudinaryStorage({ ...cloudinaryConfig, folder: "shop", fetchImpl: fake.fetchImpl }),
    cleanup: async () => {
      assert.deepEqual(
        fake.requests.map((r) => r.url.split("/").slice(-2).join("/")),
        ["image/upload", "image/destroy"],
      );
    },
  };
});

describe("S3 adapter request shapes", () => {
  test("path-style PUT goes to <endpoint>/<bucket>/<key> with a SigV4 Authorization header the fake can verify", async () => {
    const fake = fakeS3();
    const port = s3Storage({ ...s3Config, endpoint: "https://s3.example.com:9000", forcePathStyle: true, fetchImpl: fake.fetchImpl });
    const stored = await putPng(port);
    const [req] = fake.requests;
    assert.equal(req.method, "PUT");
    assert.equal(req.url, `https://s3.example.com:9000/media-bucket/${stored.key}`);
    assert.equal(stored.url, req.url);
    assert.equal(req.headers["content-type"], "image/png");
    assert.equal(req.headers["x-amz-content-sha256"], sha256Hex(PNG_BYTES));
    assert.equal(req.headers["x-amz-date"], "20261207T102030Z");
    assert.deepEqual(req.body, PNG_BYTES);
    assert.match(
      req.headers.authorization,
      new RegExp(`^AWS4-HMAC-SHA256 Credential=${S3_KEY_ID}/20261207/us-east-1/s3/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$`),
    );
    assert.equal(fake.objects.get(req.url)?.byteLength, PNG_BYTES.byteLength, "fake accepted the signature");
  });

  test("virtual-hosted style uses <bucket>.<endpoint host>, and defaults to the AWS regional endpoint", async () => {
    const fake = fakeS3();
    const stored = await putPng(s3Storage({ ...s3Config, region: "eu-west-2", fetchImpl: fake.fetchImpl }));
    assert.equal(fake.requests[0].url, `https://media-bucket.s3.eu-west-2.amazonaws.com/${stored.key}`);
    assert.match(fake.requests[0].headers.authorization, /Credential=[^/]+\/20261207\/eu-west-2\/s3\/aws4_request/);
    assert.equal(fake.objects.size, 1);
  });

  test("R2 style: region auto, custom endpoint, public base URL replaces the object URL", async () => {
    const fake = fakeS3();
    const port = s3Storage({
      ...s3Config,
      region: "auto",
      endpoint: "https://acct123.r2.cloudflarestorage.com",
      forcePathStyle: true,
      publicBaseUrl: "https://cdn.example.com/media/",
      fetchImpl: fake.fetchImpl,
    });
    const stored = await putPng(port);
    assert.equal(fake.requests[0].url, `https://acct123.r2.cloudflarestorage.com/media-bucket/${stored.key}`);
    assert.equal(stored.url, `https://cdn.example.com/media/${stored.key}`);
    assert.match(fake.requests[0].headers.authorization, /\/auto\/s3\/aws4_request/);
  });

  test("DELETE is signed, carries the empty-body hash, and rejects keys outside <orgId>/<uuid>.<ext>", async () => {
    const fake = fakeS3();
    const port = s3Storage({ ...s3Config, forcePathStyle: true, fetchImpl: fake.fetchImpl });
    const stored = await putPng(port);
    await port.delete?.(stored.key);
    const del = fake.requests[1];
    assert.equal(del.method, "DELETE");
    assert.equal(del.headers["x-amz-content-sha256"], sha256Hex(""));
    assert.equal(fake.objects.size, 0);
    for (const bad of ["../x.png", `${ORG_ID}/../x.png`, `${ORG_ID}/a/b.png`, "plain.png"]) {
      await assert.rejects(() => port.delete?.(bad) ?? Promise.resolve(), (e: unknown) => e instanceof WriteError && e.status === 400);
    }
    assert.equal(fake.requests.length, 2, "invalid keys never reach the network");
  });

  test("a fake holding a different secret rejects the signature, and the adapter reports 502", async () => {
    const fake = fakeS3({ secret: "some-other-secret" });
    await assert.rejects(() => putPng(s3Storage({ ...s3Config, fetchImpl: fake.fetchImpl })), (e: unknown) => e instanceof WriteError && e.status === 502);
  });

  test("upstream 4xx and 5xx, and network errors, become WriteError 502", async () => {
    for (const status of [400, 403, 500, 503]) {
      const fake = fakeS3({ failWith: status });
      const port = s3Storage({ ...s3Config, fetchImpl: fake.fetchImpl });
      await assert.rejects(() => putPng(port), (e: unknown) => e instanceof WriteError && e.status === 502 && e.message.includes(`(${status})`));
      await assert.rejects(() => port.delete?.(`${ORG_ID}/${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}.png`) ?? Promise.resolve(), (e: unknown) => e instanceof WriteError && e.status === 502);
    }
    const down: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };
    await assert.rejects(() => putPng(s3Storage({ ...s3Config, fetchImpl: down })), (e: unknown) => e instanceof WriteError && e.status === 502);
  });

  test("the secret access key never appears in the URL, headers or body", async () => {
    const fake = fakeS3();
    const port = s3Storage({ ...s3Config, forcePathStyle: true, publicBaseUrl: "https://cdn.example.com", fetchImpl: fake.fetchImpl });
    const stored = await putPng(port);
    await port.delete?.(stored.key);
    assert.equal(fake.requests.length, 2);
    for (const req of fake.requests) {
      assertNoSecret(`${req.method} ${req.url} ${JSON.stringify(req.headers)} ${Buffer.from(req.body).toString("latin1")}`, S3_SECRET);
    }
  });

  test("privateBucket routes private objects separately from public media while defaulting to bucket when unset", async () => {
    const fake = fakeS3();
    const port = s3Storage({
      ...s3Config,
      endpoint: "https://s3.example.com",
      bucket: "public-media",
      privateBucket: "private-vault",
      forcePathStyle: true,
      publicBaseUrl: "https://cdn.example.com/media/",
      fetchImpl: fake.fetchImpl,
    });
    assert.deepEqual(port.origins, ["https://cdn.example.com"]);
    const stored = await putPng(port);
    assert.equal(fake.requests[0].url, `https://s3.example.com/public-media/${stored.key}`);
    const secretBytes = new TextEncoder().encode("backup-archive");
    const priv = await port.putPrivate!({ orgId: ORG_ID, bytes: secretBytes, contentType: "application/gzip", namespace: "backup" });
    assert.equal(fake.requests[1].url, `https://s3.example.com/private-vault/${priv.key}`);
    assert.deepEqual(await port.readPrivate!(priv.key), secretBytes);
    assert.equal(fake.requests[2].url, `https://s3.example.com/private-vault/${priv.key}`);
    await port.deletePrivate!(priv.key);
    assert.equal(fake.requests[3].url, `https://s3.example.com/private-vault/${priv.key}`);
    assert.equal(await port.readPrivate!(priv.key), null);
  });

  test("proxyPublicReads stores in a private bucket, returns /media/<key>, serves validated public files, and blocks private keys", async () => {
    const fake = fakeS3();
    const port = s3Storage({
      ...s3Config,
      endpoint: "https://s3.example.com",
      forcePathStyle: true,
      proxyPublicReads: true,
      fetchImpl: fake.fetchImpl,
    });
    const stored = await putPng(port);
    assert.equal(stored.url, `/media/${stored.key}`);
    assert.equal(typeof port.read, "function");
    const filename = stored.key.split("/")[1]!;
    const readBack = await port.read!(ORG_ID, filename);
    assert.ok(readBack);
    assert.deepEqual(readBack.bytes, PNG_BYTES);
    assert.equal(readBack.contentType, "image/png", "content-type comes from validated extension, never upstream response headers");

    // Private objects and traversal paths are rejected locally before any S3 request.
    const priv = await port.putPrivate!({ orgId: ORG_ID, bytes: new Uint8Array([1, 2, 3]), contentType: "application/octet-stream", namespace: "digital" });
    const countBeforeBad = fake.requests.length;
    assert.equal(await port.read!(ORG_ID, "../etc/passwd"), null);
    assert.equal(await port.read!(ORG_ID, priv.key.slice(ORG_ID.length + 1)), null);
    assert.equal(await port.read!("not-a-uuid", filename), null);
    assert.equal(fake.requests.length, countBeforeBad, "invalid paths never touch S3");

    await port.delete!(stored.key);
    assert.equal(await port.read!(ORG_ID, filename), null, "404 maps to null");

    const failing = s3Storage({ ...s3Config, endpoint: "https://s3.example.com", forcePathStyle: true, proxyPublicReads: true, fetchImpl: fakeS3({ failWith: 503 }).fetchImpl });
    await assert.rejects(() => failing.read!(ORG_ID, filename), (e: unknown) => e instanceof WriteError && e.status === 502 && e.message.includes("(503)"));
  });

  test("publicBaseUrl omits CSP-unsafe hostnames from origins", () => {
    const unsafe = s3Storage({ ...s3Config, publicBaseUrl: "https://a.example;sandbox/media", fetchImpl: fakeS3().fetchImpl });
    assert.equal(unsafe.origins, undefined);
  });

  test("default pinnedFetch reads >16 KiB public and private objects intact without 4 KiB truncation", async () => {
    const objects = new Map<string, Buffer>();
    const server = createServer((req, res) => {
      const key = req.url ?? "/";
      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          objects.set(key, Buffer.concat(chunks));
          res.writeHead(200).end();
        });
        return;
      }
      if (req.method === "GET") {
        const found = objects.get(key);
        if (!found) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(found.byteLength) });
        res.end(found);
        return;
      }
      if (req.method === "DELETE") {
        objects.delete(key);
        res.writeHead(204).end();
        return;
      }
      res.writeHead(405).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port: listenPort } = server.address() as AddressInfo;
    try {
      const storage = s3Storage({
        ...s3Config,
        endpoint: `http://127.0.0.1:${listenPort}`,
        forcePathStyle: true,
        proxyPublicReads: true,
        allowPrivateEndpoint: true,
      });

      // Public media read > 16 KiB (valid PNG header + 24 KiB payload)
      const largePng = Buffer.concat([PNG_BYTES, randomBytes(24 * 1024)]);
      const stored = await storage.put({ orgId: ORG_ID, filename: "large.png", contentType: "image/png", bytes: largePng });
      const filename = stored.key.split("/")[1]!;
      const readPublic = await storage.read!(ORG_ID, filename);
      assert.ok(readPublic);
      assert.equal(readPublic.bytes.byteLength, largePng.byteLength);
      assert.deepEqual(Buffer.from(readPublic.bytes), largePng);

      // Private object read > 16 KiB (48 KiB binary download)
      const largePrivate = randomBytes(48 * 1024);
      const priv = await storage.putPrivate!({ orgId: ORG_ID, bytes: largePrivate, contentType: "application/octet-stream", namespace: "digital" });
      const readPriv = await storage.readPrivate!(priv.key);
      assert.ok(readPriv);
      assert.equal(readPriv.byteLength, largePrivate.byteLength);
      assert.deepEqual(Buffer.from(readPriv), largePrivate);

      // Oversized response past maxResponseBytes fails cleanly instead of returning a truncated prefix
      const capped = s3Storage({
        ...s3Config,
        endpoint: `http://127.0.0.1:${listenPort}`,
        forcePathStyle: true,
        allowPrivateEndpoint: true,
        maxResponseBytes: 8 * 1024,
      });
      await assert.rejects(() => capped.readPrivate!(priv.key), (e: unknown) => e instanceof WriteError && e.status === 502);
    } finally {
      server.close();
    }
  });
});

describe("Cloudinary adapter request shapes", () => {
  test("upload is a signed multipart POST with api_key, timestamp, public_id, signature and the file", async () => {
    const fake = fakeCloudinary();
    const port = cloudinaryStorage({ ...cloudinaryConfig, folder: "/shop/media/", fetchImpl: fake.fetchImpl });
    const stored = await putPng(port);
    const [req] = fake.requests;
    const uuid = stored.key.split("/")[1].replace(/\.png$/, "");
    assert.equal(req.method, "POST");
    assert.equal(req.url, "https://api.cloudinary.com/v1_1/demo/image/upload");
    assert.deepEqual(Object.keys(req.fields).sort(), ["api_key", "public_id", "signature", "timestamp"]);
    assert.equal(req.fields.api_key, CLD_KEY);
    assert.equal(req.fields.timestamp, String(Math.floor(FIXED_NOW().getTime() / 1000)));
    assert.equal(req.fields.public_id, `shop/media/${ORG_ID}/${uuid}`);
    assert.match(req.fields.signature, /^[0-9a-f]{40}$/);
    assert.equal(
      req.fields.signature,
      createHash("sha1").update(`public_id=${req.fields.public_id}&timestamp=${req.fields.timestamp}${CLD_SECRET}`).digest("hex"),
    );
    assert.equal(req.file?.type, "image/png");
    assert.deepEqual(req.file?.bytes, PNG_BYTES);
    assert.equal(stored.key, `${ORG_ID}/${uuid}.png`);
    assert.equal(stored.url, `https://res.cloudinary.com/demo/image/upload/v1/shop/media/${ORG_ID}/${uuid}.png`);
  });

  test("public_id has no folder prefix when folder is unset, and destroy derives it from the key", async () => {
    const fake = fakeCloudinary();
    const port = cloudinaryStorage({ ...cloudinaryConfig, fetchImpl: fake.fetchImpl });
    const stored = await putPng(port);
    await port.delete?.(stored.key);
    const [up, del] = fake.requests;
    assert.equal(up.fields.public_id, stored.key.replace(/\.png$/, ""));
    assert.equal(del.url, "https://api.cloudinary.com/v1_1/demo/image/destroy");
    assert.deepEqual(Object.keys(del.fields).sort(), ["api_key", "public_id", "signature", "timestamp"]);
    assert.equal(del.fields.public_id, up.fields.public_id);
    assert.equal(del.file, null);
    assert.equal(del.fields.signature, signCloudinaryParams(del.fields, CLD_SECRET));
  });

  test("a failure reports the provider's status only, never any text of its reply", async () => {
    const reply = "Invalid api_key akid-from-the-reply; account acme-prod; internal trace 9f8e7d";
    const fetchImpl = (async () => new Response(JSON.stringify({ error: { message: reply } }), { status: 401 })) as typeof fetch;
    const port = cloudinaryStorage({ ...cloudinaryConfig, fetchImpl });
    await assert.rejects(() => putPng(port), { message: "Cloudinary upload failed (401)" });
    await assert.rejects(() => port.delete?.(`${ORG_ID}/${randomUUID()}.png`) ?? Promise.resolve(), { message: "Cloudinary delete failed (401)" });
  });

  test("delete rejects keys outside <orgId>/<uuid>.<ext> before any request", async () => {
    const fake = fakeCloudinary();
    const port = cloudinaryStorage({ ...cloudinaryConfig, fetchImpl: fake.fetchImpl });
    for (const bad of ["../x.png", `${ORG_ID}/a/b.png`, "plain.png"]) {
      await assert.rejects(() => port.delete?.(bad) ?? Promise.resolve(), (e: unknown) => e instanceof WriteError && e.status === 400);
    }
    assert.equal(fake.requests.length, 0);
  });

  test("a wrong API secret is rejected by the fake and reported as 502", async () => {
    const fake = fakeCloudinary();
    const port = cloudinaryStorage({ ...cloudinaryConfig, apiSecret: "wrong-secret", fetchImpl: fake.fetchImpl });
    await assert.rejects(() => putPng(port), (e: unknown) => e instanceof WriteError && e.status === 502);
  });

  test("upstream 4xx and 5xx, network errors, and a missing or non-https secure_url become WriteError 502", async () => {
    for (const status of [400, 401, 500, 503]) {
      const fake = fakeCloudinary({ failWith: status });
      const port = cloudinaryStorage({ ...cloudinaryConfig, fetchImpl: fake.fetchImpl });
      await assert.rejects(() => putPng(port), (e: unknown) => e instanceof WriteError && e.status === 502 && e.message.includes(`(${status})`));
      await assert.rejects(() => port.delete?.(`${ORG_ID}/${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}.png`) ?? Promise.resolve(), (e: unknown) => e instanceof WriteError && e.status === 502);
    }
    for (const secureUrl of [undefined, null, 42, "", "http://res.cloudinary.com/demo/x.png", "//res.cloudinary.com/x.png"]) {
      const fake = fakeCloudinary({ secureUrl });
      await assert.rejects(() => putPng(cloudinaryStorage({ ...cloudinaryConfig, fetchImpl: fake.fetchImpl })), (e: unknown) => e instanceof WriteError && e.status === 502);
    }
    const down: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };
    await assert.rejects(() => putPng(cloudinaryStorage({ ...cloudinaryConfig, fetchImpl: down })), (e: unknown) => e instanceof WriteError && e.status === 502);
  });

  test("the API secret never appears in the URL, headers or form", async () => {
    const fake = fakeCloudinary();
    const port = cloudinaryStorage({ ...cloudinaryConfig, folder: "shop", fetchImpl: fake.fetchImpl });
    const stored = await putPng(port);
    await port.delete?.(stored.key);
    assert.equal(fake.requests.length, 2);
    for (const req of fake.requests) {
      assertNoSecret(`${req.method} ${req.url} ${JSON.stringify(req.fields)} ${Buffer.from(req.file?.bytes ?? []).toString("latin1")}`, CLD_SECRET);
    }
  });
});
