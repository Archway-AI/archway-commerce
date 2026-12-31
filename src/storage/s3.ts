// S3-compatible adapter behind MediaStoragePort (AWS S3, Cloudflare R2, SeaweedFS, Garage, MinIO, Backblaze B2). Signs PUT/DELETE with
// AWS Signature Version 4 using node:crypto and an injectable fetch, so contract tests run offline against a fake.
import { createHash, createHmac } from "node:crypto";
import { WriteError } from "../admin/input.ts";
import { isPublicHost, pinnedFetch } from "../events/egress.ts";
import { isPrivateKey, isSafeStoredPath, mimeForExtension, newPrivateKey, prepareMediaUpload } from "./port.ts";
import type { MediaStoragePort, PutMediaInput, PutPrivateInput, ReadMediaResult, StoredMedia } from "./port.ts";

export type S3StorageOptions = {
  endpoint?: string;
  region: string;
  bucket: string;
  /** Optional separate bucket for private objects (`digital`, `bulk`, `backup`). Defaults to `bucket`. */
  privateBucket?: string;
  forcePathStyle?: boolean;
  publicBaseUrl?: string;
  /**
   * Serve public media objects through the engine's `GET /media/:orgId/:filename` route so the backing bucket can remain private.
   * Only validated `<orgId>/<uuid>.<ext>` media files are readable; private namespaces (`digital`, `bulk`, `backup`) are refused.
   */
  proxyPublicReads?: boolean;
  accessKeyId: string;
  secretAccessKey: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** Private endpoints can only be selected in deployment configuration. */
  allowPrivateEndpoint?: boolean;
  /** Maximum response size in bytes when using the default pinnedFetch transport. Defaults to 64 MiB. */
  maxResponseBytes?: number;
  /** Wall-clock request timeout in milliseconds when using the default pinnedFetch transport. Defaults to 60s. */
  timeoutMs?: number;
};

/** Covers media uploads (up to 25 MiB video), digital downloads (up to 50 MiB), bulk operations, and store backups. */
export const S3_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
export const S3_TIMEOUT_MS = 60_000;

export type SigV4Input = {
  method: string;
  url: string | URL;
  headers?: Record<string, string>;
  payloadHash: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  service?: string;
  date: Date;
};

export type SigV4Result = {
  headers: Record<string, string>;
  signedHeaders: string;
  signature: string;
};

const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Uint8Array, data: string) => createHmac("sha256", key).update(data).digest();

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function canonicalPath(url: URL): string {
  return url.pathname
    .split("/")
    .map((segment) => encodeRfc3986(decodeURIComponent(segment)))
    .join("/");
}

function canonicalQuery(url: URL): string {
  return [...url.searchParams.entries()]
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort(([ak, av], [bk, bv]) => (ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
}

export function signS3Request(input: SigV4Input): SigV4Result {
  const url = new URL(input.url);
  const service = input.service ?? "s3";
  const amzDate = input.date.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);

  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.headers ?? {})) headers[name.toLowerCase()] = value.trim().replace(/\s+/g, " ");
  headers.host = url.host;
  headers["x-amz-content-sha256"] = input.payloadHash;
  headers["x-amz-date"] = amzDate;

  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(";");
  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalPath(url),
    canonicalQuery(url),
    names.map((n) => `${n}:${headers[n]}\n`).join(""),
    signedHeaders,
    input.payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${input.region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${input.secretAccessKey}`, dateStamp), input.region), service), "aws4_request");
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");

  headers.authorization = `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { headers, signedHeaders, signature };
}

export function s3Storage(opts: S3StorageOptions): MediaStoragePort {
  const accessKeyId = opts.accessKeyId.trim();
  const secretAccessKey = opts.secretAccessKey.trim();
  const region = opts.region.trim();
  const bucket = opts.bucket.trim();
  const privateBucket = opts.privateBucket?.trim() || bucket;
  if (!accessKeyId || !secretAccessKey) throw new Error("S3 adapter requires accessKeyId and secretAccessKey");
  if (!region || !bucket) throw new Error("S3 adapter requires region and bucket");
  const endpoint = new URL(opts.endpoint?.trim() || `https://s3.${region}.amazonaws.com`);
  const publicBaseUrl = opts.publicBaseUrl?.trim().replace(/\/+$/, "");
  const publicOrigin = (() => {
    if (!publicBaseUrl) return undefined;
    const parsed = URL.parse(publicBaseUrl);
    if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) return undefined;
    // Reject non-RFC hostname characters (e.g. `;`, `*`, `'`) so a shop's s3PublicUrl can never inject CSP directives into origins.
    if (!/^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:]+\])$/i.test(parsed.hostname)) return undefined;
    return parsed.origin;
  })();
  const allowPrivate = opts.allowPrivateEndpoint ?? false;
  const doFetch =
    opts.fetchImpl ??
    pinnedFetch({
      allowInsecure: allowPrivate,
      allowHttp: allowPrivate,
      timeoutMs: opts.timeoutMs ?? S3_TIMEOUT_MS,
      maxResponseBytes: opts.maxResponseBytes ?? S3_MAX_RESPONSE_BYTES,
    });
  const now = opts.now ?? (() => new Date());

  function objectUrl(key: string, targetBucket = bucket): string {
    const encodedKey = key.split("/").map(encodeRfc3986).join("/");
    if (opts.forcePathStyle) return `${endpoint.origin}${endpoint.pathname.replace(/\/+$/, "")}/${encodeRfc3986(targetBucket)}/${encodedKey}`;
    return `${endpoint.protocol}//${targetBucket}.${endpoint.host}/${encodedKey}`;
  }

  async function send(method: "PUT" | "DELETE" | "GET", url: string, headers: Record<string, string>, body: Uint8Array | undefined): Promise<Response> {
    const target = URL.parse(url);
    if (!target || !["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || target.username || target.password) {
      throw new WriteError(502, "Invalid S3 storage endpoint");
    }
    if (!allowPrivate && endpoint.protocol !== "https:") {
      throw new WriteError(502, "S3 storage endpoint must use https");
    }
    if (!allowPrivate && (!isPublicHost(endpoint.hostname) || !isPublicHost(target.hostname))) {
      throw new WriteError(502, "S3 storage endpoint must be public");
    }
    const signed = signS3Request({
      method,
      url,
      headers,
      payloadHash: sha256Hex(body ?? ""),
      accessKeyId,
      secretAccessKey,
      region,
      date: now(),
    });
    const { host: _host, ...sendHeaders } = signed.headers;
    try {
      return await doFetch(url, { method, headers: sendHeaders, body: body ? Buffer.from(body) : undefined, redirect: "manual" });
    } catch {
      throw new WriteError(502, `S3 storage ${method} request failed`);
    }
  }

  function failure(action: string, res: Response): WriteError {
    return new WriteError(502, `S3 storage ${action} failed (${res.status})`);
  }

  const read = opts.proxyPublicReads
    ? async (orgId: string, filename: string): Promise<ReadMediaResult | null> => {
        if (!isSafeStoredPath(orgId, filename)) return null;
        const contentType = mimeForExtension(filename);
        if (!contentType) return null;
        const key = `${orgId.toLowerCase()}/${filename}`;
        const res = await send("GET", objectUrl(key, bucket), {}, undefined);
        if (res.status === 404) return null;
        if (!res.ok) throw failure("download", res);
        return { bytes: new Uint8Array(await res.arrayBuffer()), contentType };
      }
    : undefined;

  return {
    kind: "s3",
    ...(publicOrigin ? { origins: [publicOrigin] } : {}),
    ...(read ? { read } : {}),
    async put(input: PutMediaInput): Promise<StoredMedia> {
      const { key, contentType } = prepareMediaUpload(input);
      const url = objectUrl(key, bucket);
      const res = await send("PUT", url, { "content-type": contentType }, input.bytes);
      if (!res.ok) throw failure("upload", res);
      return {
        key,
        url: publicBaseUrl ? `${publicBaseUrl}/${key}` : opts.proxyPublicReads ? `/media/${key}` : url,
        sizeBytes: input.bytes.byteLength,
        contentType,
      };
    },
    async putPrivate(input: PutPrivateInput) {
      const key = newPrivateKey(input.orgId, input.namespace);
      const res = await send("PUT", objectUrl(key, privateBucket), { "content-type": "application/octet-stream" }, input.bytes);
      if (!res.ok) throw failure("upload", res);
      return { key };
    },
    async readPrivate(key: string): Promise<Uint8Array | null> {
      if (!isPrivateKey(key)) return null;
      const res = await send("GET", objectUrl(key, privateBucket), {}, undefined);
      if (res.status === 404) return null;
      if (!res.ok) throw failure("download", res);
      return new Uint8Array(await res.arrayBuffer());
    },
    async deletePrivate(key: string): Promise<void> {
      if (!isPrivateKey(key)) return;
      const res = await send("DELETE", objectUrl(key, privateBucket), {}, undefined);
      if (!res.ok && res.status !== 404) throw failure("delete", res);
    },
    async delete(key: string): Promise<void> {
      const [orgId, filename, ...rest] = key.split("/");
      if (rest.length > 0 || !isSafeStoredPath(orgId, filename ?? "")) throw new WriteError(400, "Invalid media key");
      const res = await send("DELETE", objectUrl(key, bucket), {}, undefined);
      if (!res.ok && res.status !== 404) throw failure("delete", res);
    },
  };
}
