// Digital downloads, over HTTP.
//   Admin (under /admin/v1/orgs/:orgId): a variant's files (GET, POST attach, DELETE) and an order's grants (GET, POST revoke, POST reissue).
//   Buyer: GET /downloads/:orgId/:grantId?sig=... streams the file when the grant is live.
// Attach and delete are governed (`cm.digital_asset.attach`, `.delete`, level 2); revoke and reissue are `cm.digital_grant.revoke`, `.reissue`.
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import type { Hono as HonoApp } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import { assertKnownKeys, object, uuid, WriteError } from "../admin/input.ts";
import { bindOrg, orgScope, withOrg } from "../db/org-scope.ts";
import type { Db } from "../db/client.ts";
import { digitalAssets, orders, variants } from "../db/schema.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { actorFor, governedRoute, idempotencyKeyOf, respond } from "../governance/http.ts";
import { recordDenied } from "../governance/ledger.ts";
import { GovernanceError } from "../governance/port.ts";
import type { GovRuntime } from "../governance/run.ts";
import { readBoundedBytes } from "../http/body.ts";
import { respondError } from "../http/errors.ts";
import { logger } from "../ops/log.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import { clientOf } from "../customer/http.ts";
import { MAX_DIGITAL_BYTES } from "../storage/port.ts";
import type { MediaStoragePort } from "../storage/port.ts";
import { assetView, attachmentHeader, claimDownload, downloadUrl, listAssets, listGrants, releaseDownload, safeFilename, servedType } from "./store.ts";

export type DigitalDeps = { secret?: string; publicUrl: string };

const MAX_BODY_BYTES = Math.ceil(MAX_DIGITAL_BYTES / 3) * 4 + 64 * 1024;
const TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;
const NEEDS_PERSON = "This upload needs a person's approval, and an upload cannot wait for one: ask a person to attach the file.";

function limit(value: unknown, field: string, min: number, max: number): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new WriteError(400, `${field} must be a whole number from ${min} to ${max}`, [{ field: [field], message: `${field} must be a whole number from ${min} to ${max}`, code: "INVALID" }]);
  }
  return value;
}

/** The file of an attach request: multipart (`file`, `maxDownloads`, `linkTtlDays`) or JSON `{ filename, contentType?, dataBase64, maxDownloads?, linkTtlDays? }`. */
async function readAttachment(req: Request): Promise<{ filename: string; contentType: string; bytes: Uint8Array; maxDownloads: number | null; linkTtlDays: number | null }> {
  const raw = await readBoundedBytes(req, MAX_BODY_BYTES);
  if (raw === null) throw new WriteError(413, `the request body is too large (the limit is ${MAX_BODY_BYTES} bytes)`);
  const ct = (req.headers.get("content-type") ?? "").toLowerCase();
  let filename: string, declared = "", bytes: Uint8Array, maxRaw: unknown, ttlRaw: unknown;
  if (ct.includes("multipart/form-data")) {
    const form = await new Response(new Uint8Array(raw), { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData();
    const file = form.get("file");
    if (!(file instanceof File)) throw new WriteError(400, "file field is required", [{ field: ["file"], message: "file field is required", code: "INVALID" }]);
    filename = file.name;
    declared = file.type;
    bytes = new Uint8Array(await file.arrayBuffer());
    const num = (name: string) => { const v = form.get(name); return typeof v === "string" && v.trim() !== "" ? Number(v) : undefined; };
    maxRaw = num("maxDownloads");
    ttlRaw = num("linkTtlDays");
  } else {
    let parsed: Record<string, unknown>;
    try { parsed = object(JSON.parse(raw.toString("utf8") || "{}"), "body"); } catch (error) { throw error instanceof WriteError ? error : new WriteError(400, "body must be JSON"); }
    assertKnownKeys(parsed, ["filename", "contentType", "dataBase64", "maxDownloads", "linkTtlDays"]);
    if (typeof parsed.dataBase64 !== "string" || !parsed.dataBase64.trim()) throw new WriteError(400, "dataBase64 is required", [{ field: ["dataBase64"], message: "dataBase64 is required", code: "INVALID" }]);
    if (typeof parsed.filename !== "string" || !parsed.filename.trim()) throw new WriteError(400, "filename is required", [{ field: ["filename"], message: "filename is required", code: "INVALID" }]);
    filename = parsed.filename;
    declared = typeof parsed.contentType === "string" ? parsed.contentType : "";
    const buf = Buffer.from(parsed.dataBase64, "base64");
    bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    maxRaw = parsed.maxDownloads;
    ttlRaw = parsed.linkTtlDays;
  }
  if (bytes.byteLength === 0) throw new WriteError(400, "File must not be empty", [{ field: ["file"], message: "File must not be empty", code: "INVALID" }]);
  if (bytes.byteLength > MAX_DIGITAL_BYTES) throw new WriteError(400, `File exceeds maximum size of ${MAX_DIGITAL_BYTES / 1048576} MiB`, [{ field: ["file"], message: "File is too big", code: "TOO_BIG" }]);
  const type = declared.split(";")[0].trim().toLowerCase();
  return {
    filename: safeFilename(filename), contentType: TYPE_RE.test(type) ? type : "application/octet-stream", bytes,
    maxDownloads: limit(maxRaw, "maxDownloads", 1, 1_000_000), linkTtlDays: ttlRaw === undefined ? 30 : limit(ttlRaw, "linkTtlDays", 1, 3650),
  };
}

export function registerDigitalRoutes(app: HonoApp, kit: AdminKit, storageFor: () => MediaStoragePort, depsFor: () => DigitalDeps, rt: GovRuntime): void {
  const { org, read, write, id } = kit;

  app.get(`${org}/variants/:variantId/digital-assets`, read(async (db, orgId, c) => {
    const variantId = id(c, "variantId");
    const [variant] = await db.select({ id: variants.id }).from(variants).where(and(eq(variants.orgId, orgId), eq(variants.id, variantId)));
    if (!variant) throw new WriteError(404, "variant not found");
    return { digitalAssets: (await listAssets(db, orgId, variantId)).map(assetView) };
  }));

  app.post(`${org}/variants/:variantId/digital-assets`, governedRoute(rt, ["cm.digital_asset.attach"], async (c, run) => {
    try {
      const orgId = uuid(c.req.param("orgId"), "orgId");
      const variantId = uuid(c.req.param("variantId"), "variantId");
      const actor = { ...actorFor(rt, c), orgId };
      const file = await readAttachment(c.req.raw);
      const [variant] = await withOrg(orgId, () => rt.db.select({ id: variants.id }).from(variants).where(and(eq(variants.orgId, orgId), eq(variants.id, variantId))));
      if (!variant) throw new WriteError(404, "variant not found");
      // Governance first: nothing is stored for an upload that would wait for a person or be refused.
      const previewParams = { body: { variantId, filename: file.filename, maxDownloads: file.maxDownloads, linkTtlDays: file.linkTtlDays } };
      const decision = await rt.gov.preview("cm.digital_asset.attach", previewParams, actor);
      if (decision.decision === "deny") {
        if (decision.code === "decider_unavailable") throw new GovernanceError(503, decision.code, decision.reason);
        await withOrg(orgId, () => recordDenied(rt.db, rt.gov.mode, orgId, "cm.digital_asset.attach", actor, paramsDigest(previewParams), decision.reason, decision.code));
        throw new GovernanceError(403, decision.code ?? "denied", decision.reason);
      }
      if (decision.decision !== "allow") throw new WriteError(409, NEEDS_PERSON);

      const storage = storageFor();
      if (!storage.putPrivate) throw new WriteError(503, `Media storage "${storage.kind}" cannot keep a file private. Digital downloads need local disk, S3-compatible storage or memory (docs/media.md).`);
      let key: string;
      try {
        ({ key } = await storage.putPrivate({ orgId, bytes: file.bytes, contentType: file.contentType }));
      } catch (error) {
        if (error instanceof WriteError) throw error;
        logger.error("digital.storage_failed", error, { storage: storage.kind });
        throw new WriteError(503, "Media storage did not accept the file. Try again.");
      }
      const discard = () => storage.deletePrivate?.(key).catch((error) => logger.error("digital.cleanup_failed", error, { storage: storage.kind }));
      let outcome: Awaited<ReturnType<typeof run>>;
      try {
        outcome = await run({
          action: "cm.digital_asset.attach",
          params: { body: {
            variantId, filename: file.filename, contentType: file.contentType, byteSize: file.bytes.byteLength, storageKey: key,
            sha256: createHash("sha256").update(file.bytes).digest("hex"), maxDownloads: file.maxDownloads, linkTtlDays: file.linkTtlDays,
          } },
          actor, idempotencyKey: idempotencyKeyOf(c),
        });
      } catch (error) {
        await discard();
        throw error;
      }
      if (outcome.kind === "ended") await discard();
      return respond(c, outcome);
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  }));

  app.delete(`${org}/variants/:variantId/digital-assets/:assetId`, governedRoute(rt, ["cm.digital_asset.delete"], async (c, run) => {
    try {
      const orgId = uuid(c.req.param("orgId"), "orgId");
      const variantId = uuid(c.req.param("variantId"), "variantId");
      const assetId = uuid(c.req.param("assetId"), "assetId");
      const actor = { ...actorFor(rt, c), orgId };
      const [asset] = await withOrg(orgId, () => rt.db.select().from(digitalAssets).where(and(eq(digitalAssets.orgId, orgId), eq(digitalAssets.id, assetId), eq(digitalAssets.variantId, variantId))));
      if (!asset) throw new WriteError(404, "digital asset not found");
      const outcome = await run({ action: "cm.digital_asset.delete", params: { id: assetId, variantId }, actor, idempotencyKey: idempotencyKeyOf(c) });
      // The row (and the grants that name it) is gone: the bytes go too. A failure here leaves an unreachable private object, never a download.
      if (outcome.kind === "executed") await storageFor().deletePrivate?.(asset.storageKey).catch((error) => logger.error("digital.cleanup_failed", error));
      return respond(c, outcome);
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  }));

  // An order's grants, each with the link a buyer is given (only when the deployment has a signing secret).
  app.get(`${org}/orders/:orderId/digital-grants`, read(async (db, orgId, c) => {
    const orderId = id(c, "orderId");
    const [order] = await db.select({ id: orders.id }).from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId)));
    if (!order) throw new WriteError(404, "order not found");
    const { secret, publicUrl } = depsFor();
    const now = new Date();
    return {
      digitalGrants: (await listGrants(db, orgId, orderId)).map((g) => ({
        id: g.id, orderId: g.orderId, orderLineId: g.orderLineId, assetId: g.assetId, filename: g.filename, contentType: g.contentType, byteSize: g.byteSize,
        productTitle: g.productTitle, variantTitle: g.variantTitle, downloadCount: g.downloadCount, maxDownloads: g.maxDownloads,
        expiresAt: g.expiresAt?.toISOString() ?? null, revokedAt: g.revokedAt?.toISOString() ?? null, lastDownloadedAt: g.lastDownloadedAt?.toISOString() ?? null,
        status: g.revokedAt ? "revoked" : g.expiresAt && g.expiresAt <= now ? "expired" : g.maxDownloads !== null && g.downloadCount >= g.maxDownloads ? "exhausted" : "active",
        downloadUrl: secret && !g.revokedAt ? downloadUrl(publicUrl, secret, g) : null,
      })),
    };
  }));

  const planGrant = async (_o: string, body: Record<string, unknown>, c: import("hono").Context) => {
    assertKnownKeys(body, ["grantId"]);
    return { orderId: id(c, "orderId"), ...(body.grantId === undefined ? {} : { grantId: uuid(body.grantId, "grantId") }) };
  };
  app.post(`${org}/orders/:orderId/digital-grants/revoke`, write("cm.digital_grant.revoke", planGrant));
  app.post(`${org}/orders/:orderId/digital-grants/reissue`, write("cm.digital_grant.reissue", planGrant));
}

const GONE_PAGE = (title: string, text: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body><main><h1>${title}</h1><p>${text}</p></main></body></html>`;
const GONE_TEXT: Record<string, [string, string]> = {
  revoked: ["This download is no longer available", "The link was withdrawn. Contact the shop if you think this is a mistake."],
  expired: ["This download link has expired", "Contact the shop and quote your order number to get a new link."],
  exhausted: ["This download has reached its limit", "The file was downloaded as many times as the shop allows. Contact the shop for a new link."],
  order: ["This download is not available for this order", "The order was cancelled, refunded or is under review. Contact the shop if you think this is a mistake."],
};

/** GET /downloads/:orgId/:grantId?sig=... : the buyer's download. Nothing is cached, framed or sniffed; every failure of the signature is the same 404. */
export function digitalDownloadRoutes(db: Db, depsFor: () => DigitalDeps, storageFor: () => MediaStoragePort, limiter = makeLimiter): Hono {
  const app = new Hono();
  app.use("*", orgScope());
  const bad = limiter({ name: "digital-download", max: 30, windowMs: 10 * 60_000, now: () => Date.now() });
  const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  const headers = {
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
  };
  const html = (c: import("hono").Context, status: 404 | 410 | 429 | 503, [title, text]: [string, string]) => c.html(GONE_PAGE(title, text), status, headers);

  app.get("/downloads/:orgId/:grantId", async (c) => {
    const orgId = c.req.param("orgId").toLowerCase();
    const grantId = c.req.param("grantId").toLowerCase();
    const client = clientOf(c);
    if (client && (await bad.retryAfterSeconds(client)) > 0) return html(c, 429, ["Too many attempts", "Wait a few minutes and try again."]);
    const { secret } = depsFor();
    if (!secret) return html(c, 503, ["Downloads are not available", "This shop has not finished setting up downloads."]);
    const refuse = async () => {
      if (client) await bad.fail(client);
      return html(c, 404, ["We could not find that download", "This link is not valid. Use the link on your order page or in your order email."]);
    };
    if (!UUID.test(orgId) || !UUID.test(grantId)) return await refuse();
    bindOrg(orgId);
    const claim = await claimDownload(db, orgId, grantId, secret, c.req.query("sig") ?? "");
    if (claim.kind === "not_found") return await refuse();
    if (claim.kind === "gone") return html(c, 410, GONE_TEXT[claim.why]);
    const storage = storageFor();
    let bytes: Uint8Array | null = null;
    try { bytes = (await storage.readPrivate?.(claim.asset.storageKey)) ?? null; } catch (error) { logger.error("digital.read_failed", error, { storage: storage.kind }); }
    if (!bytes) {
      await releaseDownload(db, orgId, grantId);
      return html(c, 503, ["This file is not available right now", "Try again in a few minutes. This attempt was not counted."]);
    }
    return new Response(Buffer.from(bytes), {
      status: 200,
      headers: {
        ...headers, "Content-Type": servedType(claim.asset.contentType), "Content-Length": String(bytes.byteLength),
        "Content-Disposition": attachmentHeader(claim.asset.filename),
      },
    });
  });
  return app;
}
