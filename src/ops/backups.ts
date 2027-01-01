// Store backups (db/0897): a snapshot is one tenant export (src/ops/tenant-export.ts, so every credential is already left out) bundled into one gzip file
// and kept in the deployment's private storage (`<orgId>/backup/<uuid>`), or, where the storage cannot keep a private file, as text in the row (up to 5 MiB).
// The bundle is NDJSON: a header line with the manifest, then for each table a `{"table","rows"}` line followed by its rows exactly as exported.
// A snapshot is downloaded only through the signed route (src/ops/backups-routes.ts); nothing here names a public URL.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip, gunzipSync } from "node:zlib";
import { and, desc, eq, isNull, lt, sql } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import { mac, safeEqual } from "../customer/crypto.ts";
import type { Db, Tx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { backupSchedules, backupSnapshots, shops } from "../db/schema.ts";
import type { MediaStoragePort } from "../storage/port.ts";
import { exportTenant, EXPORT_FORMAT } from "./tenant-export.ts";
import type { Manifest } from "./tenant-export.ts";
import { logger } from "./log.ts";

export const BACKUP_BUNDLE_FORMAT = "archway.commerce.backup_bundle.v1";
/** The largest bundle kept as text in the snapshot's row, for a storage that cannot keep a private file. */
export const FALLBACK_MAX_BYTES = 5 * 1024 * 1024;
export const MAX_BACKUP_BYTES = 100 * 1024 * 1024;
export const DEFAULT_RETENTION_DAYS = 30;
/** How long a signed download link lives. */
export const LINK_TTL_SECONDS = 15 * 60;
/** A snapshot still pending after this long was interrupted (a restart): it is marked failed. */
const STALE_PENDING_MS = 30 * 60_000;
const DAY = 86_400_000;
/** Snapshots kept per shop beyond retention, so a shop stuck with a daily schedule cannot grow without bound. */
const MAX_SNAPSHOTS = 400;

export type BackupDeps = { storage: MediaStoragePort; secret?: string; publicUrl: string; now?: () => Date; maxBackupBytes?: number };
export type Snapshot = typeof backupSnapshots.$inferSelect;
export type Schedule = typeof backupSchedules.$inferSelect;
export type Cadence = "daily" | "weekly";

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const nextRun = (from: Date, cadence: Cadence) => new Date(from.getTime() + (cadence === "daily" ? 1 : 7) * DAY);

// ---- the signed link --------------------------------------------------------------------------------------------------------------------------

export const backupSignature = (secret: string, orgId: string, snapshotId: string, exp: number, tokenSha256: string): string =>
  mac(secret, "backup-download", `${orgId}:${snapshotId}:${exp}:${tokenSha256}`);

/** Whether `sig` is this snapshot's signature for `exp`, compared in constant time. */
export const backupSignatureValid = (secret: string, snap: Pick<Snapshot, "orgId" | "id" | "downloadTokenSha256">, exp: number, sig: string): boolean =>
  Boolean(snap.downloadTokenSha256) && sig.length > 0 && sig.length <= 128 && safeEqual(sig, backupSignature(secret, snap.orgId, snap.id, exp, snap.downloadTokenSha256!));

export function backupDownloadUrl(publicUrl: string, secret: string, snap: Pick<Snapshot, "orgId" | "id" | "downloadTokenSha256">, now: Date, ttlSeconds = LINK_TTL_SECONDS): string {
  const exp = Math.floor(now.getTime() / 1000) + ttlSeconds;
  return `${publicUrl.replace(/\/+$/, "")}/backups/${snap.orgId}/${snap.id}?exp=${exp}&sig=${backupSignature(secret, snap.orgId, snap.id, exp, snap.downloadTokenSha256 ?? "")}`;
}

// ---- reading ------------------------------------------------------------------------------------------------------------------------------

/** A snapshot as the Admin sees it: never the storage key, the token digest or the bytes. */
export function snapshotView(s: Snapshot, deps: Pick<BackupDeps, "secret" | "publicUrl">, now: Date) {
  const live = s.status === "completed" && (!s.expiresAt || s.expiresAt > now);
  return {
    id: s.id, trigger: s.trigger, status: s.status, format: s.format, tableCount: s.tableCount, rowCount: s.rowCount.toString(), byteSize: s.byteSize.toString(),
    manifestSha256: s.manifestSha256, errorCode: s.errorCode, createdAt: s.createdAt.toISOString(), completedAt: s.completedAt?.toISOString() ?? null,
    expiresAt: s.expiresAt?.toISOString() ?? null,
    downloadUrl: live && deps.secret ? backupDownloadUrl(deps.publicUrl, deps.secret, s, now) : null,
  };
}

export const scheduleView = (s: Schedule | undefined) => ({
  enabled: s?.enabled ?? false, cadence: s?.cadence ?? "weekly", retentionDays: s?.retentionDays ?? DEFAULT_RETENTION_DAYS,
  lastRunAt: s?.lastRunAt?.toISOString() ?? null, nextRunAt: s?.nextRunAt?.toISOString() ?? null,
});

export async function listBackups(db: Db, deps: BackupDeps, orgId: string, limit = 50) {
  const now = (deps.now ?? (() => new Date()))();
  const snapshots = await db.select().from(backupSnapshots).where(eq(backupSnapshots.orgId, orgId)).orderBy(desc(backupSnapshots.createdAt), desc(backupSnapshots.id)).limit(limit);
  const [schedule] = await db.select().from(backupSchedules).where(eq(backupSchedules.orgId, orgId));
  return { snapshots: snapshots.map((s) => snapshotView(s, deps, now)), schedule: scheduleView(schedule), downloads: Boolean(deps.secret) };
}

// ---- the governed writes (executors run these in a transaction) -------------------------------------------------------------------------

/** cm.backup.create: records the snapshot as pending. The export itself runs after the action (completeSnapshot), outside the transaction. */
export async function startSnapshot(tx: Tx, orgId: string, trigger: "manual" | "scheduled", createdBy: string | null, now = new Date()): Promise<Snapshot> {
  // A snapshot interrupted by a restart never finishes its row: it is failed so it does not sit pending for ever.
  await tx.update(backupSnapshots).set({ status: "failed", errorCode: "interrupted", completedAt: now })
    .where(and(eq(backupSnapshots.orgId, orgId), eq(backupSnapshots.status, "pending"), lt(backupSnapshots.createdAt, new Date(now.getTime() - STALE_PENDING_MS))));
  const [row] = await tx.insert(backupSnapshots).values({ orgId, id: randomUUID(), trigger, status: "pending", createdBy, createdAt: now }).returning();
  return row;
}

/** cm.backup.schedule_set */
export async function setSchedule(tx: Tx, orgId: string, input: { enabled: boolean; cadence: Cadence; retentionDays: number }, now = new Date()): Promise<Schedule> {
  const nextRunAt = input.enabled ? nextRun(now, input.cadence) : null;
  const [row] = await tx.insert(backupSchedules).values({ orgId, ...input, nextRunAt, updatedAt: now })
    .onConflictDoUpdate({ target: backupSchedules.orgId, set: { ...input, nextRunAt, updatedAt: now } }).returning();
  return row;
}

export function parseSchedule(body: Record<string, unknown>): { enabled: boolean; cadence: Cadence; retentionDays: number } {
  const allowed = ["enabled", "cadence", "retentionDays"];
  const extra = Object.keys(body).find((k) => !allowed.includes(k));
  if (extra) throw new WriteError(400, `${extra} is not a backup schedule field`);
  if (typeof body.enabled !== "boolean") throw new WriteError(400, "enabled must be true or false");
  if (body.cadence !== "daily" && body.cadence !== "weekly") throw new WriteError(400, "cadence must be daily or weekly");
  const days = body.retentionDays ?? DEFAULT_RETENTION_DAYS;
  if (typeof days !== "number" || !Number.isSafeInteger(days) || days < 7 || days > 365) throw new WriteError(400, "retentionDays must be a whole number from 7 to 365");
  return { enabled: body.enabled, cadence: body.cadence, retentionDays: days };
}

// ---- making the snapshot -----------------------------------------------------------------------------------------------------------------

class BackupTooLarge extends Error {
  readonly code = "backup_too_large";
  constructor(maxBytes: number) {
    super(`Backup bundle exceeded ${maxBytes} bytes`);
  }
}

async function bundleExport(dir: string, bundlePath: string, maxBytes: number): Promise<{ byteSize: number; manifestBytes: Buffer; manifest: Manifest }> {
  const manifestBytes = await readFile(join(dir, "manifest.json"));
  const manifest = JSON.parse(manifestBytes.toString("utf8")) as Manifest;
  async function* ndjsonChunks(): AsyncGenerator<Buffer | string> {
    yield JSON.stringify({ format: BACKUP_BUNDLE_FORMAT, export: EXPORT_FORMAT, manifest }) + "\n";
    for (const t of manifest.tables) {
      yield JSON.stringify({ table: t.name, rows: t.rowCount, sha256: t.sha256 }) + "\n";
      for await (const chunk of createReadStream(join(dir, t.file))) {
        yield chunk as Buffer;
      }
    }
  }
  let byteSize = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      byteSize += buf.byteLength;
      if (byteSize > maxBytes) {
        callback(new BackupTooLarge(maxBytes));
        return;
      }
      callback(null, buf);
    },
  });
  await pipeline(Readable.from(ndjsonChunks()), createGzip({ level: 6 }), meter, createWriteStream(bundlePath, { mode: 0o600 }));
  return { byteSize, manifestBytes, manifest };
}

/** Runs the export for a pending snapshot and stores it. Idempotent: only the call that claims the pending row does the work. Never throws for an export failure: the row says `failed`. */
export async function completeSnapshot(db: Db, deps: BackupDeps, orgId: string, snapshotId: string, retentionDays?: number): Promise<Snapshot> {
  const now = deps.now ?? (() => new Date());
  // `running` in error_code is the claim: of two callers for one pending row, only the one whose update returns the row does the export.
  const claimed = (await withOrg(orgId, () => db.update(backupSnapshots).set({ errorCode: "running" })
    .where(and(eq(backupSnapshots.orgId, orgId), eq(backupSnapshots.id, snapshotId), eq(backupSnapshots.status, "pending"), isNull(backupSnapshots.errorCode)))
    .returning({ id: backupSnapshots.id }))).length;
  const current = async () => (await withOrg(orgId, () => db.select().from(backupSnapshots).where(and(eq(backupSnapshots.orgId, orgId), eq(backupSnapshots.id, snapshotId)))))[0];
  if (!claimed) return (await current())!;
  const fail = async (code: string) => withOrg(orgId, () => db.update(backupSnapshots).set({ status: "failed", errorCode: code, completedAt: now() })
    .where(and(eq(backupSnapshots.orgId, orgId), eq(backupSnapshots.id, snapshotId), eq(backupSnapshots.status, "pending"))));

  const tmp = await mkdtemp(join(tmpdir(), "archway-backup-"));
  let key: string | undefined;
  try {
    const { manifest } = await exportTenant(db, { orgId, outDir: join(tmp, "export"), now });
    const bundlePath = join(tmp, "bundle.ndjson.gz");
    const maxBytes = deps.maxBackupBytes ?? MAX_BACKUP_BYTES;
    const { byteSize, manifestBytes } = await bundleExport(join(tmp, "export"), bundlePath, maxBytes);
    let content: string | null = null;
    if (deps.storage.putPrivate) {
      const bundle = await readFile(bundlePath);
      ({ key } = await deps.storage.putPrivate({ orgId, bytes: bundle, contentType: "application/gzip", namespace: "backup" }));
    } else if (byteSize <= FALLBACK_MAX_BYTES) {
      const bundle = await readFile(bundlePath);
      content = bundle.toString("base64");
    } else {
      await fail("too_large_for_database");
      return (await current())!;
    }
    const completedAt = now();
    const days = retentionDays ?? (await withOrg(orgId, () => db.select({ d: backupSchedules.retentionDays }).from(backupSchedules).where(eq(backupSchedules.orgId, orgId))))[0]?.d ?? DEFAULT_RETENTION_DAYS;
    const done = await withOrg(orgId, () => db.update(backupSnapshots).set({
      status: "completed", format: manifest.format, tableCount: manifest.tables.length, rowCount: BigInt(manifest.tables.reduce((n, t) => n + t.rowCount, 0)),
      byteSize: BigInt(byteSize), manifestSha256: sha256(manifestBytes), storageKey: key ?? null, contentFallback: content,
      // The token only binds signed links to this row: replacing its digest revokes every link made so far.
      downloadTokenSha256: sha256(randomBytes(32)), errorCode: null, completedAt, expiresAt: new Date(completedAt.getTime() + days * DAY),
    }).where(and(eq(backupSnapshots.orgId, orgId), eq(backupSnapshots.id, snapshotId), eq(backupSnapshots.status, "pending"))).returning());
    if (!done.length) throw new Error("the snapshot row changed while it was being made");
    return done[0];
  } catch (error) {
    logger.error("backup.failed", error, { orgId });
    if (key) await deps.storage.deletePrivate?.(key).catch(() => {});
    await fail(error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "export_failed");
    return (await current())!;
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/** Reads a completed snapshot's bundle back (the download route and tests). */
export async function readSnapshotBytes(deps: Pick<BackupDeps, "storage">, snap: Pick<Snapshot, "storageKey" | "contentFallback">): Promise<Buffer | null> {
  if (snap.storageKey) {
    const bytes = await deps.storage.readPrivate?.(snap.storageKey);
    return bytes ? Buffer.from(bytes) : null;
  }
  return snap.contentFallback ? Buffer.from(snap.contentFallback, "base64") : null;
}

/** The bundle's lines, for a restore tool or a test. */
export const unbundle = (gz: Uint8Array): string[] => gunzipSync(gz).toString("utf8").split("\n").filter(Boolean);

// ---- retention and the schedule ----------------------------------------------------------------------------------------------------------

/** Removes a shop's expired snapshots (and their private objects), and the oldest beyond the cap. Returns how many went. */
export async function pruneSnapshots(db: Db, deps: BackupDeps, orgId: string, now = new Date()): Promise<number> {
  return withOrg(orgId, async () => {
    const old = await db.select({ id: backupSnapshots.id, key: backupSnapshots.storageKey }).from(backupSnapshots).where(and(eq(backupSnapshots.orgId, orgId), lt(backupSnapshots.expiresAt, now)));
    const surplus = await db.select({ id: backupSnapshots.id, key: backupSnapshots.storageKey }).from(backupSnapshots).where(eq(backupSnapshots.orgId, orgId))
      .orderBy(desc(backupSnapshots.createdAt), desc(backupSnapshots.id)).offset(MAX_SNAPSHOTS);
    const gone = new Map([...old, ...surplus].map((r) => [r.id, r.key]));
    for (const [id, key] of gone) {
      if (key) await deps.storage.deletePrivate?.(key).catch((error) => logger.error("backup.cleanup_failed", error));
      await db.delete(backupSnapshots).where(and(eq(backupSnapshots.orgId, orgId), eq(backupSnapshots.id, id)));
    }
    return gone.size;
  });
}

/**
 * The scheduled run (POST/GET /internal/cron/store-backups, hourly): for every shop whose schedule is on and due, makes one snapshot and moves the schedule on;
 * every shop's expired snapshots are pruned. `onlyOrgId` limits it to one shop (a single-shop deployment). The schedule row is claimed first with one
 * conditional update, so two ticks that overlap make one snapshot, and a slow or failing export is not retried in a tight loop by the next tick.
 * A shop's failure is logged and does not stop the others. Past `deadline` no new shop is started: `deferred` counts them, and the next tick carries on.
 */
export async function runDueBackups(db: Db, deps: BackupDeps, opts: { onlyOrgId?: string; deadline?: number } = {}): Promise<{ made: number; failed: number; pruned: number; deferred: number }> {
  const now = (deps.now ?? (() => new Date()))();
  const deadline = opts.deadline ?? Infinity;
  const directory = await db.select({ orgId: shops.orgId }).from(shops)
    .where(opts.onlyOrgId ? and(sql`${shops.disabledAt} is null`, eq(shops.orgId, opts.onlyOrgId)) : sql`${shops.disabledAt} is null`).orderBy(shops.orgId);
  let made = 0, failed = 0, pruned = 0, deferred = 0;
  for (const { orgId } of directory) {
    if (Date.now() >= deadline) { deferred++; continue; }
    try {
      pruned += await pruneSnapshots(db, deps, orgId, now);
      const due = await withOrg(orgId, async () => (await db.select({ cadence: backupSchedules.cadence, nextRunAt: backupSchedules.nextRunAt }).from(backupSchedules)
        .where(and(eq(backupSchedules.orgId, orgId), eq(backupSchedules.enabled, true), sql`${backupSchedules.nextRunAt} <= ${now}`)))[0]);
      if (!due) continue;
      // The claim: only the tick whose update still sees the same due next run gets the row back.
      const [claimed] = await withOrg(orgId, () => db.update(backupSchedules).set({ lastRunAt: now, nextRunAt: nextRun(now, due.cadence) })
        .where(and(eq(backupSchedules.orgId, orgId), eq(backupSchedules.enabled, true), eq(backupSchedules.nextRunAt, due.nextRunAt!)))
        .returning({ retentionDays: backupSchedules.retentionDays }));
      if (!claimed) continue;
      const snap = await withOrg(orgId, () => db.transaction((tx) => startSnapshot(tx, orgId, "scheduled", null, now)));
      const done = await completeSnapshot(db, deps, orgId, snap.id, claimed.retentionDays);
      if (done.status === "completed") made++; else failed++;
    } catch (error) {
      failed++;
      logger.error("backup.scheduled_failed", error, { orgId });
    }
  }
  return { made, failed, pruned, deferred };
}
