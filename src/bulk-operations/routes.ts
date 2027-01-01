// Bulk operations over HTTP.
//   Signed (no key; the link is the capability): POST /bulk-operations/:orgId/uploads/:uploadId takes a staged upload's one file;
//   GET /bulk-operations/:orgId/:opId/result.jsonl serves an operation's result (`partial=1`: its partial data). A forged link is 403, an expired one 410.
//   Admin (under /admin/v1/orgs/:orgId), for a staff or agent key (an app asks through the Admin GraphQL API): GET /bulk-operations lists the
//   shop's operations, newest first, with no links; GET /bulk-operations/:id reads a key's operation, with its links only for the key that ran it;
//   POST /bulk-operations/queries and /bulk-operations/mutations submit one; POST /bulk-operations/staged-uploads makes upload links; POST
//   /bulk-operations/:id/cancel cancels one.
//   Scheduler: /internal/cron/bulk-operations runs the worker.
import { and, eq, inArray, isNull } from "drizzle-orm";
import { Hono } from "hono";
import type { Hono as HonoApp } from "hono";
import { assertKnownKeys, object, WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { bindOrg, orgScope } from "../db/org-scope.ts";
import type { Db } from "../db/client.ts";
import { bulkOperations, stagedUploads } from "../db/schema.ts";
import { credentialOf } from "../governance/auth.ts";
import type { Actor } from "../governance/port.ts";
import { actorFor, governedRoute, idempotencyKeyOf, respond } from "../governance/http.ts";
import { mayReadPersonalData } from "../governance/pii.ts";
import type { GovRuntime } from "../governance/run.ts";
import { respondError } from "../http/errors.ts";
import { readBoundedBytes } from "../http/body.ts";
import { hasBearer } from "../http/bearer.ts";
import { logger } from "../ops/log.ts";
import { queueSchedule, runShopSchedule, shopCronDeadline } from "../ops/shop-schedule.ts";
import type { ShopCronBindings } from "../ops/shop-schedule.ts";
import type { MediaStoragePort } from "../storage/port.ts";
import { checkBulkMutation, planBulkQuery } from "./inner.ts";
import {
  MAX_FALLBACK_BYTES, MAX_UPLOAD_BYTES, bulkResultUrl, checkResultLink, checkUploadLink, findOperation, listOperations, operationView, stagedUploadPath,
  stagedUploadUrl,
} from "./store.ts";
import type { BulkSigning } from "./store.ts";
import type { BulkBatchResult } from "./worker.ts";

let schemaModulePromise: Promise<typeof import("../admin-graphql/schema.ts")> | undefined;
const loadAdminGraphqlSchema = async () => (await (schemaModulePromise ??= import("../admin-graphql/schema.ts"))).adminGraphqlSchema();

let workerModulePromise: Promise<typeof import("./worker.ts")> | undefined;
const loadWorker = () => (workerModulePromise ??= import("./worker.ts"));

export const BULK_CRON_PATH = "/internal/cron/bulk-operations";
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SAFE_HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" } as const;

export function registerBulkOperationAdminRoutes(app: HonoApp, kit: AdminKit, rt: GovRuntime, signingFor: () => BulkSigning): void {
  const { db, org, read, write, id, readBody } = kit;
  // A shop's history: no link (a link goes only to the caller that ran the operation), and the query text only to a reader of personal data.
  app.get(`${org}/bulk-operations`, read(async (db, orgId, c) => {
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 250);
    return { bulkOperations: await listOperations(db, orgId, limit, mayReadPersonalData(credentialOf(c))) };
  }));
  // One operation a staff or agent key ran. Its links go to the key that ran it, and only while that key may read what the file holds.
  app.get(`${org}/bulk-operations/:id`, read(async (db, orgId, c) => {
    const credential = credentialOf(c);
    const row = await findOperation(db, orgId, { appId: null }, { id: id(c, "id") });
    if (!row) throw new WriteError(404, "bulk operation not found");
    const now = new Date();
    const view = operationView(row, now, mayReadPersonalData(credential) || (row.actor as Actor).id === credential.actor.id);
    const links = (row.actor as Actor).id === credential.actor.id && view.status !== "expired" && (mayReadPersonalData(credential) || !row.canReadPii);
    return {
      bulkOperation: {
        ...view,
        url: links && row.status === "completed" ? bulkResultUrl(signingFor(), row, false) : null,
        partialDataUrl: links && row.status !== "completed" ? bulkResultUrl(signingFor(), row, true) : null,
      },
    };
  }));
  // The same checks as bulkOperationRunQuery and bulkOperationRunMutation, before anything is asked.
  app.post(`${org}/bulk-operations/queries`, write("cm.bulk_operation.run_query", async (_orgId, body) => {
    assertKnownKeys(body, ["query", "groupObjects"]);
    if (typeof body.query !== "string") throw new WriteError(400, "query is required");
    const planned = planBulkQuery(await loadAdminGraphqlSchema(), body.query);
    if (!planned.ok) throw new WriteError(400, planned.refusal.message, [{ field: ["query"], message: planned.refusal.message, code: planned.refusal.code }]);
    return { body: { query: body.query, groupObjects: body.groupObjects === true } };
  }));
  app.post(`${org}/bulk-operations/mutations`, write("cm.bulk_operation.run_mutation", async (_orgId, body) => {
    assertKnownKeys(body, ["mutation", "stagedUploadPath"]);
    if (typeof body.mutation !== "string") throw new WriteError(400, "mutation is required");
    if (typeof body.stagedUploadPath !== "string") throw new WriteError(400, "stagedUploadPath is required");
    const checked = checkBulkMutation(await loadAdminGraphqlSchema(), body.mutation);
    if (!checked.ok) throw new WriteError(400, checked.refusal.message, [{ field: ["mutation"], message: checked.refusal.message, code: checked.refusal.code }]);
    return { body: { mutation: body.mutation, stagedUploadPath: body.stagedUploadPath } };
  }));
  // The links are made when the answer is sent, never kept in the ledger: a replay of the same request gets the same links again.
  app.post(`${org}/bulk-operations/staged-uploads`, governedRoute(rt, ["cm.staged_upload.create"], async (c, run) => {
    try {
      const orgId = id(c, "orgId");
      const signing = signingFor();
      if (!signing.secret) throw new WriteError(503, "Staged uploads need the deployment's signing secret (ARCHWAY_CUSTOMER_SECRET).");
      const body = await readBody(c);
      assertKnownKeys(body, ["uploads"]);
      const out = await run({ action: "cm.staged_upload.create", params: { body }, actor: { ...actorFor(rt, c), orgId }, idempotencyKey: idempotencyKeyOf(c) });
      const answer = respond(c, out);
      if (out.kind !== "executed" || answer.status !== 201) return answer;
      const { stagedUploads: made } = object(await answer.json(), "result") as { stagedUploads: { id: string }[] };
      const rows = made.length ? await db.select().from(stagedUploads).where(and(
        eq(stagedUploads.orgId, orgId), inArray(stagedUploads.id, made.map((u) => u.id)), isNull(stagedUploads.appId),
      )) : [];
      const byId = new Map(rows.map((r) => [r.id, r]));
      return c.json({
        stagedUploads: made.flatMap((u) => {
          const row = byId.get(u.id);
          return row ? [{ id: row.id, url: stagedUploadUrl(signing, row), stagedUploadPath: stagedUploadPath(row), expiresAt: row.expiresAt.toISOString(), fileField: "file" }] : [];
        }),
      }, 201);
    } catch (error) {
      const refused = respondError(c, error);
      if (!refused) throw error;
      return refused;
    }
  }));
  app.post(`${org}/bulk-operations/:id/cancel`, write("cm.bulk_operation.cancel", async (_orgId, body, c) => {
    assertKnownKeys(body, []);
    return { id: id(c, "id") };
  }));
}

/** The signed upload and download routes. Every refusal of a link says nothing about what it names. */
export function bulkOperationFileRoutes(db: Db, signingFor: () => BulkSigning, storageFor: () => MediaStoragePort): Hono {
  const app = new Hono();
  app.use("*", orgScope());

  app.post("/bulk-operations/:orgId/uploads/:uploadId", async (c) => {
    const orgId = c.req.param("orgId").toLowerCase();
    const uploadId = c.req.param("uploadId").toLowerCase();
    const { secret } = signingFor();
    if (!secret) return c.json({ error: "Staged uploads are not set up on this server." }, 503, SAFE_HEADERS);
    if (!UUID.test(orgId) || !UUID.test(uploadId)) return c.json({ error: "forbidden" }, 403, SAFE_HEADERS);
    bindOrg(orgId);
    const [upload] = await db.select().from(stagedUploads).where(and(eq(stagedUploads.orgId, orgId), eq(stagedUploads.id, uploadId)));
    const link = upload ? checkUploadLink(secret, upload, Number(c.req.query("exp")), c.req.query("sig") ?? "") : "forged";
    if (link === "forged") return c.json({ error: "forbidden" }, 403, SAFE_HEADERS);
    if (link === "expired") return c.json({ error: "This upload link has expired." }, 410, SAFE_HEADERS);
    if (upload!.uploadedAt) return c.json({ error: "This staged upload already has its file." }, 409, SAFE_HEADERS);

    const raw = await readBoundedBytes(c.req.raw, MAX_UPLOAD_BYTES + 64 * 1024);
    if (raw === null) return c.json({ error: `The file is larger than ${MAX_UPLOAD_BYTES} bytes.` }, 413, SAFE_HEADERS);
    let bytes: Uint8Array;
    try {
      const form = await new Response(new Uint8Array(raw), { headers: { "content-type": c.req.header("content-type") ?? "" } }).formData();
      const file = form.get("file");
      if (!(file instanceof File)) return c.json({ error: "The form needs a file field." }, 400, SAFE_HEADERS);
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch {
      return c.json({ error: "The body must be multipart/form-data with a file field." }, 400, SAFE_HEADERS);
    }
    if (bytes.byteLength > MAX_UPLOAD_BYTES) return c.json({ error: `The file is larger than ${MAX_UPLOAD_BYTES} bytes.` }, 413, SAFE_HEADERS);

    const storage = storageFor();
    let storageKey: string | null = null;
    let contentFallback: string | null = null;
    if (storage.putPrivate) {
      try {
        ({ key: storageKey } = await storage.putPrivate({ orgId, bytes, contentType: "application/jsonl", namespace: "bulk" }));
      } catch (error) {
        logger.error("bulk_operation.upload_failed", error, { storage: storage.kind });
        return c.json({ error: "Storage did not accept the file. Try again." }, 503, SAFE_HEADERS);
      }
    } else if (bytes.byteLength <= MAX_FALLBACK_BYTES) contentFallback = Buffer.from(bytes).toString("utf8");
    else return c.json({ error: `Without private file storage a staged upload holds at most ${MAX_FALLBACK_BYTES} bytes.` }, 413, SAFE_HEADERS);

    // One file per link: a second upload (or two at once) finds the row taken.
    const taken = await db.update(stagedUploads).set({ storageKey, contentFallback, byteSize: bytes.byteLength, uploadedAt: new Date() })
      .where(and(eq(stagedUploads.orgId, orgId), eq(stagedUploads.id, uploadId), isNull(stagedUploads.uploadedAt))).returning({ id: stagedUploads.id });
    if (!taken.length) {
      if (storageKey) await storage.deletePrivate?.(storageKey).catch(() => {});
      return c.json({ error: "This staged upload already has its file." }, 409, SAFE_HEADERS);
    }
    return c.json({ stagedUploadPath: stagedUploadPath(upload!) }, 201, SAFE_HEADERS);
  });

  app.get("/bulk-operations/:orgId/:opId/result.jsonl", async (c) => {
    const orgId = c.req.param("orgId").toLowerCase();
    const opId = c.req.param("opId").toLowerCase();
    const { secret } = signingFor();
    if (!secret) return c.json({ error: "Bulk operation results are not set up on this server." }, 503, SAFE_HEADERS);
    if (!UUID.test(orgId) || !UUID.test(opId)) return c.json({ error: "forbidden" }, 403, SAFE_HEADERS);
    bindOrg(orgId);
    const partial = c.req.query("partial") === "1";
    const [op] = await db.select().from(bulkOperations).where(and(eq(bulkOperations.orgId, orgId), eq(bulkOperations.id, opId)));
    const link = op ? checkResultLink(secret, op, partial, Number(c.req.query("exp")), c.req.query("sig") ?? "") : "forged";
    if (link === "forged") return c.json({ error: "forbidden" }, 403, SAFE_HEADERS);
    if (link === "expired") return c.json({ error: "This link has expired." }, 410, SAFE_HEADERS);
    const key = partial ? op!.partialStorageKey : op!.storageKey;
    let body: Uint8Array | string | null = partial ? op!.partialFallback : op!.resultFallback;
    if (key) {
      const storage = storageFor();
      try { body = (await storage.readPrivate?.(key)) ?? null; } catch (error) { logger.error("bulk_operation.read_failed", error, { storage: storage.kind }); body = null; }
    }
    if (body === null) return c.json({ error: "This file is not available right now." }, 503, SAFE_HEADERS);
    const bytes = typeof body === "string" ? Buffer.from(body) : Buffer.from(body);
    return new Response(bytes, { status: 200, headers: { ...SAFE_HEADERS, "Content-Type": "application/jsonl", "Content-Length": String(bytes.byteLength) } });
  });
  return app;
}

/** The scheduler's route: the served shop's operations, or every shop's in turn. */
export function bulkOperationCronRoutes(runtime: GovRuntime, storageFor: () => MediaStoragePort, secret: string | undefined, org: () => string | undefined): Hono<{ Bindings: ShopCronBindings }> {
  const app = new Hono<{ Bindings: ShopCronBindings }>();
  app.on(["GET", "POST"], BULK_CRON_PATH, async (c) => {
    if (!secret) return c.json({ error: "CRON_SECRET is not set" }, 503);
    if (!hasBearer(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    c.header("Cache-Control", "no-store");
    const { runBulkOperationsBatch } = await loadWorker();
    const deps = { runtime, storage: storageFor(), deadline: c.env?.[shopCronDeadline] };
    const onlyOrgId = org();
    if (onlyOrgId) return c.json(await runBulkOperationsBatch(runtime.db, { ...deps, orgId: onlyOrgId }));
    const totals: BulkBatchResult = { processed: 0, completed: 0, canceled: 0, failed: 0 };
    const batch = await runShopSchedule(queueSchedule(runtime.db, BULK_CRON_PATH), (orgId, deadline) => runBulkOperationsBatch(runtime.db, { ...deps, orgId, deadline }));
    for (const attempt of batch.attempts) {
      if ("error" in attempt) continue;
      for (const k of Object.keys(totals) as (keyof BulkBatchResult)[]) totals[k] += attempt.value[k];
    }
    return c.json(totals);
  });
  return app;
}
