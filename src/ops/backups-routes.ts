// Store backups over HTTP.
//   Admin (under /admin/v1/orgs/:orgId, owner-only): GET /backups (snapshots and the schedule, each snapshot with a short-lived signed link),
//   POST /backups (cm.backup.create: makes a snapshot now), PUT /backups/schedule (cm.backup.schedule_set).
//   GET /backups/:orgId/:snapshotId?exp=&sig= streams the bundle. The signature covers the org, snapshot, expiry and the snapshot's token digest:
//   a forged or altered link is 403, a genuine one past its expiry (or a snapshot past retention) is 410. Nothing is cached, framed or sniffed.
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import type { Context, Hono as HonoApp } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import { uuid } from "../admin/input.ts";
import { clientOf } from "../customer/http.ts";
import type { Db } from "../db/client.ts";
import { bindOrg, orgScope, withOrg } from "../db/org-scope.ts";
import { backupSnapshots } from "../db/schema.ts";
import { credentialOf } from "../governance/auth.ts";
import { actorFor, governedRoute, idempotencyKeyOf, respond } from "../governance/http.ts";
import { isOwnerPerson } from "../governance/port.ts";
import type { GovRuntime } from "../governance/run.ts";
import { respondError } from "../http/errors.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import { backupSignatureValid, completeSnapshot, listBackups, parseSchedule, readSnapshotBytes, snapshotView } from "./backups.ts";
import type { BackupDeps } from "./backups.ts";
import { logger } from "./log.ts";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function registerBackupRoutes(app: HonoApp, kit: AdminKit, depsFor: () => BackupDeps, rt: GovRuntime): void {
  const { org, read, write } = kit;
  const owner = async (c: Context, next: () => Promise<void>) => {
    const { actor, sharedToken } = credentialOf(c);
    if ((!sharedToken && !isOwnerPerson(actor)) || actor.orgId?.toLowerCase() !== c.req.param("orgId")?.toLowerCase()) {
      return c.json({ error: "Backups are the owner's: use an owner's key" }, 403);
    }
    return next();
  };
  app.get(`${org}/backups`, owner, read((db, orgId) => listBackups(db, depsFor(), orgId)));

  // The governed action records the snapshot as pending; the export then runs here, outside its transaction, and the answer is the finished snapshot.
  app.post(`${org}/backups`, governedRoute(rt, ["cm.backup.create"], async (c, run) => {
    try {
      const orgId = uuid(c.req.param("orgId"), "orgId");
      const actor = { ...actorFor(rt, c), orgId };
      const outcome = await run({ action: "cm.backup.create", params: {}, actor, idempotencyKey: idempotencyKeyOf(c) });
      if (outcome.kind !== "executed") return respond(c, outcome);
      const deps = depsFor();
      const snapshotId = (outcome.result.body as { snapshot: { id: string } }).snapshot.id;
      // A replay of the same request finds the snapshot already made: completeSnapshot only works on a pending one.
      const snap = await completeSnapshot(rt.db, deps, orgId, snapshotId);
      c.header("x-governance-request", outcome.request.id);
      return c.json({ snapshot: snapshotView(snap, deps, (deps.now ?? (() => new Date()))()) }, snap.status === "failed" ? 500 : outcome.result.status);
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  }));

  app.put(`${org}/backups/schedule`, write("cm.backup.schedule_set", async (_orgId, body) => ({ body: { ...parseSchedule(body) } })));
}

const GONE = (title: string, text: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body><main><h1>${title}</h1><p>${text}</p></main></body></html>`;

/** GET /backups/:orgId/:snapshotId?exp=&sig= : the owner's download. */
export function backupDownloadRoutes(db: Db, depsFor: () => BackupDeps, limiter = makeLimiter): Hono {
  const app = new Hono();
  app.use("*", orgScope());
  const bad = limiter({ name: "backup-download", max: 20, windowMs: 10 * 60_000, now: () => Date.now() });
  const headers = {
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
  };
  const page = (c: Context, status: 403 | 410 | 429 | 503, title: string, text: string) => c.html(GONE(title, text), status, headers);

  app.get("/backups/:orgId/:snapshotId", async (c) => {
    const orgId = c.req.param("orgId").toLowerCase();
    const snapshotId = c.req.param("snapshotId").toLowerCase();
    const client = clientOf(c);
    if (client && (await bad.retryAfterSeconds(client)) > 0) return page(c, 429, "Too many attempts", "Wait a few minutes and try again.");
    const deps = depsFor();
    if (!deps.secret) return page(c, 503, "Backups are not available", "This deployment has no signing secret for backup links.");
    const forbidden = async () => {
      if (client) await bad.fail(client);
      return page(c, 403, "This link is not valid", "Open the backups page in Admin and use a new link.");
    };
    const expText = c.req.query("exp") ?? "";
    const exp = /^\d{1,12}$/.test(expText) ? Number(expText) : NaN;
    if (!UUID.test(orgId) || !UUID.test(snapshotId) || !Number.isSafeInteger(exp)) return await forbidden();
    bindOrg(orgId);
    const [snap] = await withOrg(orgId, () => db.select().from(backupSnapshots).where(and(eq(backupSnapshots.orgId, orgId), eq(backupSnapshots.id, snapshotId))));
    // The signature is checked before anything about the snapshot is told, so a stranger learns nothing about one they cannot name.
    if (!snap || !backupSignatureValid(deps.secret, snap, exp, c.req.query("sig") ?? "")) return await forbidden();
    const now = (deps.now ?? (() => new Date()))();
    if (exp * 1000 <= now.getTime()) return page(c, 410, "This link has expired", "Open the backups page in Admin and use a new link.");
    if (snap.status !== "completed" || (snap.expiresAt && snap.expiresAt <= now)) return page(c, 410, "This backup is no longer available", "It was removed after its retention period.");
    let bytes: Buffer | null = null;
    try { bytes = await readSnapshotBytes(deps, snap); } catch (error) { logger.error("backup.read_failed", error, { storage: deps.storage.kind }); }
    if (!bytes) return page(c, 503, "This backup is not available right now", "Try again in a few minutes.");
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        ...headers, "Content-Type": "application/gzip", "Content-Length": String(bytes.byteLength),
        "Content-Disposition": `attachment; filename="archway-backup-${snap.createdAt.toISOString().slice(0, 10)}-${snap.id.slice(0, 8)}.ndjson.gz"`,
      },
    });
  });
  return app;
}
