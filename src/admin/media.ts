// Media upload and file listing routes for the admin API.
// Uploads validate and store image, video and 3D model payloads through MediaStoragePort (local-disk or Vercel Blob), then record the file via governed `cm.file.create`.
import { desc, eq } from "drizzle-orm";
import type { Hono } from "hono";
import { files } from "../db/schema.ts";
import { actorFor, idempotencyKeyOf, respond } from "../governance/http.ts";
import { readBoundedBytes } from "../http/body.ts";
import { respondError } from "../http/errors.ts";
import { isLoopbackHost } from "../ops/deployment.ts";
import { logger } from "../ops/log.ts";
import { withOrg } from "../db/org-scope.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { recordDenied } from "../governance/ledger.ts";
import { GovernanceError } from "../governance/port.ts";
import { governed } from "../governance/run.ts";
import type { GovRuntime } from "../governance/run.ts";
import { gid } from "../format.ts";
import { object, uuid, WriteError } from "./input.ts";
import type { AdminKit } from "./kit.ts";
import type { MediaStoragePort } from "../storage/port.ts";
import { checkMediaSize, fileKindOf, MAX_UPLOAD_BYTES, uploadContentType } from "../storage/port.ts";

/** The largest upload body: a file of MAX_UPLOAD_BYTES as base64 in JSON (or as multipart), with room for the other fields. */
const MAX_UPLOAD_BODY_BYTES = Math.ceil(MAX_UPLOAD_BYTES / 3) * 4 + 64 * 1024;

const NEEDS_PERSON = "This upload needs a person's approval, and an upload cannot wait for one: ask a person to upload it, or add the image by URL.";

/**
 * A stored path as an address shoppers and browsers can load. Prefers the shop or deployment's configured `publicUrl` (so internal
 * Admin-to-Engine calls over `http://app:4318` still emit the public HTTPS origin); otherwise falls back to the request host, never
 * trusting `X-Forwarded-Host` and allowing `X-Forwarded-Proto` only to upgrade to `https`.
 */
export function absoluteMediaUrl(storedUrl: string, requestUrl: string, forwardedProto: string | undefined, publicUrl?: string): string {
  if (/^https?:\/\//.test(storedUrl)) return storedUrl;
  const rel = storedUrl.startsWith("/") ? storedUrl : `/${storedUrl}`;
  const reqUrl = new URL(requestUrl);
  const configured = publicUrl?.trim();
  if (configured) {
    const parsed = URL.parse(configured);
    if (
      parsed
      && (parsed.protocol === "https:" || parsed.protocol === "http:")
      && !parsed.username
      && !parsed.password
      && (!isLoopbackHost(parsed.hostname) || isLoopbackHost(reqUrl.hostname))
    ) {
      const basePath = parsed.pathname.replace(/\/+$/, "");
      return `${parsed.origin}${basePath}${rel}`;
    }
  }
  const https = reqUrl.protocol === "https:" || forwardedProto?.split(",")[0]?.trim() === "https";
  return `${https ? "https" : "http"}://${reqUrl.host}${rel}`;
}

export function registerMediaRoutes(
  app: Hono,
  kit: AdminKit,
  storageFor: () => MediaStoragePort,
  rt: GovRuntime,
  publicUrlFor?: () => string | undefined,
): void {
  const { org, read } = kit;

  // Lists uploaded files in base.cm__files (newest first) for Content > Files and media pickers.
  app.get(`${org}/files`, read(async (db, orgId) => {
    const rows = await db.select().from(files).where(eq(files.orgId, orgId)).orderBy(desc(files.createdAt)).limit(200);
    return {
      files: rows.map((r) => ({
        id: r.id,
        legacyId: Number(r.legacyId),
        gid: gid(r.kind === "image" ? "MediaImage" : r.kind === "video" ? "Video" : "GenericFile", r.legacyId),
        kind: r.kind,
        url: r.url,
        alt: r.alt,
        mimeType: r.mimeType,
        width: r.width,
        height: r.height,
        sizeBytes: r.sizeBytes === null ? null : Number(r.sizeBytes),
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }));

  // Accepts either multipart/form-data (field `file`, optional `alt`) or JSON `{ filename, contentType, dataBase64, alt? }`.
  app.post(`${org}/media/upload`, async (c) => {
    try {
      const orgId = uuid(c.req.param("orgId"), "orgId");
      const actor = { ...actorFor(rt, c), orgId };
      const ct = (c.req.header("content-type") ?? "").toLowerCase();

      let filename = "upload.png";
      let contentType = "";
      let bytes: Uint8Array;
      let alt: string | null = null;

      const raw = await readBoundedBytes(c.req.raw, MAX_UPLOAD_BODY_BYTES);
      if (raw === null) throw new WriteError(413, `the request body is too large (the limit is ${MAX_UPLOAD_BODY_BYTES} bytes)`);
      if (ct.includes("multipart/form-data")) {
        const form = await new Response(new Uint8Array(raw), { headers: { "content-type": c.req.header("content-type") ?? "" } }).formData();
        const file = form.get("file");
        if (!(file instanceof File)) {
          throw new WriteError(400, "file field is required", [{ field: ["file"], message: "file field is required", code: "INVALID" }]);
        }
        filename = file.name || filename;
        contentType = uploadContentType(filename, file.type);
        checkMediaSize(contentType, file.size);
        bytes = new Uint8Array(await file.arrayBuffer());
        const altRaw = form.get("alt");
        if (typeof altRaw === "string" && altRaw.trim()) alt = altRaw.trim().slice(0, 1000);
      } else {
        const rawText = raw.toString("utf8");
        let parsed: Record<string, unknown>;
        try {
          parsed = object(JSON.parse(rawText || "{}"), "body");
        } catch (err) {
          throw err instanceof WriteError ? err : new WriteError(400, "body must be JSON");
        }
        if (typeof parsed.dataBase64 !== "string" || !parsed.dataBase64.trim()) {
          throw new WriteError(400, "dataBase64 is required", [{ field: ["dataBase64"], message: "dataBase64 is required", code: "INVALID" }]);
        }
        if (typeof parsed.filename === "string" && parsed.filename.trim()) filename = parsed.filename.trim();
        contentType = uploadContentType(filename, typeof parsed.contentType === "string" ? parsed.contentType : "");
        if (typeof parsed.alt === "string" && parsed.alt.trim()) alt = parsed.alt.trim().slice(0, 1000);
        const buf = Buffer.from(parsed.dataBase64, "base64");
        bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      }

      const kind = fileKindOf(contentType) ?? "image";
      // Governance first: a file in storage is served at once, so nothing is stored for an upload that would wait for a person or be refused.
      // A refusal is written to the ledger as submit writes it; a decider that could not be asked refused nothing, so it is a 503 and leaves no receipt.
      const previewParams = { body: { kind, alt } };
      const decision = await rt.gov.preview("cm.file.create", previewParams, actor);
      if (decision.decision === "deny") {
        if (decision.code === "decider_unavailable") throw new GovernanceError(503, decision.code, decision.reason);
        await withOrg(orgId, () => recordDenied(rt.db, rt.gov.mode, orgId, "cm.file.create", actor, paramsDigest(previewParams), decision.reason, decision.code));
        throw new GovernanceError(403, decision.code ?? "denied", decision.reason);
      }
      if (decision.decision !== "allow") throw new WriteError(409, NEEDS_PERSON);

      const storage = storageFor();
      let stored: Awaited<ReturnType<MediaStoragePort["put"]>>;
      try {
        stored = await storage.put({ orgId, filename, contentType, bytes });
      } catch (error) {
        // A write the storage refuses (the validation errors of the port are WriteErrors and pass through) is a deployment problem, not a crash: say what to set.
        if (error instanceof WriteError) throw error;
        logger.error("media.storage_failed", error, { storage: storage.kind });
        throw new WriteError(503, storage.kind === "local"
          ? "Media storage is not configured on this server: it has no writable disk. Set BLOB_READ_WRITE_TOKEN (Vercel Blob), or add the image by URL."
          : "Media storage did not accept the upload. Try again, or add the image by URL.");
      }
      const url = absoluteMediaUrl(stored.url, c.req.url, c.req.header("x-forwarded-proto"), publicUrlFor?.());
      const fileBody = {
        kind,
        url,
        alt,
        mimeType: stored.contentType,
        sizeBytes: stored.sizeBytes,
      };
      // The rules changed to refuse between the first look and the request, or the request failed: the upload will not run, so its file goes too.
      const discard = () => storage.delete?.(stored.key).catch((error) => logger.error("media.cleanup_failed", error, { storage: storage.kind }));
      let outcome: Awaited<ReturnType<typeof governed>>;
      try {
        outcome = await governed(rt, {
          action: "cm.file.create",
          params: { body: fileBody },
          actor,
          idempotencyKey: idempotencyKeyOf(c),
        });
      } catch (error) {
        await discard();
        throw error;
      }
      if (outcome.kind === "executed") {
        const created = outcome.result.body as Record<string, unknown>;
        return c.json(
          { ...created, url, key: stored.key, mimeType: stored.contentType, sizeBytes: stored.sizeBytes, alt },
          outcome.result.status,
          { "x-governance-request": outcome.request.id },
        );
      }
      // A request that can still run (the rules changed to ask a person) needs the file; only one that has ended never will.
      if (outcome.kind === "ended") await discard();
      return respond(c, outcome);
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  });
}

/** The bytes a single `Range: bytes=` header asks for, "unsatisfiable", or null when the whole file is the answer. */
function byteRange(header: string | undefined, size: number): { start: number; end: number } | "unsatisfiable" | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!m || (!m[1] && !m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (m[1] && m[2] && Number(m[2]) < start) return null;
  return start >= size ? "unsatisfiable" : { start, end };
}

/** Public read route for local-disk, in-memory, and proxied S3 adapters: serves uploaded files at GET /media/:orgId/:filename. Safari plays a video only from a server that answers ranges. */
export function registerMediaServeRoute(app: Hono, storageFor: () => MediaStoragePort, scoped = false): void {
  if (!scoped && !storageFor().read) return;
  app.get("/media/:orgId/:filename", async (c) => {
    try {
      const found = await storageFor().read?.(c.req.param("orgId"), c.req.param("filename"));
      if (!found) return c.json({ error: "not found" }, 404, { "cache-control": "no-store" });
      const size = found.bytes.byteLength;
      const range = byteRange(c.req.header("range"), size);
      const headers = {
        "content-type": found.contentType,
        "cache-control": "public, max-age=31536000, immutable",
        "accept-ranges": "bytes",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'",
      };
      if (range === "unsatisfiable") return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${size}` } });
      if (range) {
        return new Response(Buffer.from(found.bytes.subarray(range.start, range.end + 1)), {
          status: 206, headers: { ...headers, "content-range": `bytes ${range.start}-${range.end}/${size}` },
        });
      }
      return new Response(Buffer.from(found.bytes), { status: 200, headers });
    } catch (error) {
      c.header("cache-control", "no-store");
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  });
}
