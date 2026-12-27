// Bulk operations (db/0894): Shopify's BulkOperation and the staged uploads a bulk mutation reads.
//
// An operation moves through one table of states. `created` waits for the worker; the worker's claim makes it `running`; it ends `completed`,
// `failed` or `canceled`. A cancel ends a `created` operation at once and asks a `running` one to stop (`canceling`): the worker sees that
// between pages or lines and ends it `canceled`, keeping what it had read as partial data. `expired` is never stored: a finished operation
// whose seven-day link has passed reads as EXPIRED.
//
// A result link is `/bulk-operations/:orgId/:opId/result.jsonl?exp=<unix>&sig=<mac>` (`&partial=1` for partial data). The mac is HMAC-SHA256 over
// the org, the operation, which file, the expiry and the operation's `download_token_sha256`, the digest of a random nonce kept nowhere else, as
// digital download links are (src/digital/store.ts). A staged upload's link signs its own `upload_token_sha256` the same way.
import { createHash, randomBytes, randomUUIDv7 } from "node:crypto";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import { mac, safeEqual } from "../customer/crypto.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { bulkOperations, outbox, stagedUploads } from "../db/schema.ts";
import type { BulkOperationStatus } from "../db/schema.ts";
import { gid, iso } from "../format.ts";
import type { Actor } from "../governance/port.ts";

export type BulkOperationRow = typeof bulkOperations.$inferSelect;
export type StagedUploadRow = typeof stagedUploads.$inferSelect;
export type BulkType = BulkOperationRow["type"];
/** Where links are signed and what they start with: the deployment's signing secret and public address (the digital download deps). */
export type BulkSigning = { secret?: string; publicUrl: string };

export const FINISH_TOPIC = "bulk_operations/finish";
export const ACTIVE_STATUSES = ["created", "running", "canceling"] as const satisfies readonly BulkOperationStatus[];
/** How long a result link lives after the operation ends (Shopify: seven days). */
export const RESULT_TTL_MS = 7 * 24 * 3600 * 1000;
/** How long a staged upload link takes a file. */
export const UPLOAD_TTL_MS = 24 * 3600 * 1000;
/** The largest JSONL a staged upload takes. */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
/** The largest file kept in the database when the storage adapter cannot keep a file private. */
export const MAX_FALLBACK_BYTES = 5 * 1024 * 1024;

/** What a cancel does to each state: the next state, or null when the operation has already ended. */
const CANCEL: Readonly<Record<BulkOperationStatus, BulkOperationStatus | null>> = {
  created: "canceled", running: "canceling", canceling: "canceling", canceled: null, completed: null, failed: null, expired: null,
};
export const isActive = (status: BulkOperationStatus): boolean => (ACTIVE_STATUSES as readonly string[]).includes(status);

export const operationGid = (row: Pick<BulkOperationRow, "legacyId">): string => gid("BulkOperation", row.legacyId!);
/** The app an actor stands for, or null for a staff or agent key. */
export const appIdOf = (actor: Pick<Actor, "app">): string | null => actor.app?.appId ?? null;
/** The digest stored for a new link: random, so it names nothing. */
export const newTokenDigest = (): string => createHash("sha256").update(randomBytes(32)).digest("hex");

/** A finished operation whose link has passed reads as expired. */
export function shownStatus(row: Pick<BulkOperationRow, "status" | "urlExpiresAt">, now = new Date()): BulkOperationStatus {
  return row.status === "completed" && row.urlExpiresAt !== null && row.urlExpiresAt <= now ? "expired" : row.status;
}

// ---- signed links -------------------------------------------------------------------------------------------------------------------------

const base = (publicUrl: string) => publicUrl.replace(/\/+$/, "");
const resultMac = (secret: string, orgId: string, id: string, partial: boolean, exp: number, token: string) =>
  mac(secret, "bulk-operation-result", `${orgId}:${id}:${partial ? "partial" : "result"}:${exp}:${token}`);
const uploadMac = (secret: string, orgId: string, id: string, exp: number, token: string) => mac(secret, "bulk-staged-upload", `${orgId}:${id}:${exp}:${token}`);
const validSig = (sig: string, expected: string) => sig.length > 0 && sig.length <= 128 && safeEqual(sig, expected);

type Linkable = Pick<BulkOperationRow, "orgId" | "id" | "downloadTokenSha256" | "urlExpiresAt" | "storageKey" | "resultFallback" | "partialStorageKey" | "partialFallback">;

/** The signed link of an operation's result (or partial data), or null when it has none or the deployment signs nothing. */
export function bulkResultUrl(signing: BulkSigning, row: Linkable, partial: boolean): string | null {
  const has = partial ? row.partialStorageKey !== null || row.partialFallback !== null : row.storageKey !== null || row.resultFallback !== null;
  if (!signing.secret || !has || !row.downloadTokenSha256 || !row.urlExpiresAt) return null;
  const exp = Math.floor(row.urlExpiresAt.getTime() / 1000);
  const sig = resultMac(signing.secret, row.orgId, row.id, partial, exp, row.downloadTokenSha256);
  return `${base(signing.publicUrl)}/bulk-operations/${row.orgId}/${row.id}/result.jsonl?exp=${exp}${partial ? "&partial=1" : ""}&sig=${sig}`;
}

/** Whether a result link is genuine: forged (any part changed) or genuine but past its expiry. */
export function checkResultLink(secret: string, row: Linkable, partial: boolean, exp: number, sig: string, now = Date.now()): "ok" | "forged" | "expired" {
  if (!row.downloadTokenSha256 || !Number.isSafeInteger(exp)) return "forged";
  if (!validSig(sig, resultMac(secret, row.orgId, row.id, partial, exp, row.downloadTokenSha256))) return "forged";
  return exp * 1000 <= now || (row.urlExpiresAt !== null && row.urlExpiresAt.getTime() <= now) ? "expired" : "ok";
}

/** The path a bulk mutation names its file by: Shopify's `tmp/<shop>/bulk/<upload>/<filename>`. */
export const stagedUploadPath = (row: Pick<StagedUploadRow, "orgId" | "id" | "filename">): string => `tmp/${row.orgId}/bulk/${row.id}/${row.filename}`;
const STAGED_PATH = /^tmp\/([0-9a-f-]{36})\/bulk\/([0-9a-f-]{36})\/[^/]+$/;
/** The upload a staged path names, when it is this shop's. */
export function stagedUploadIdOf(orgId: string, path: string): string | null {
  const m = STAGED_PATH.exec(path);
  return m && m[1] === orgId.toLowerCase() ? m[2] : null;
}

export function stagedUploadUrl(signing: BulkSigning, row: Pick<StagedUploadRow, "orgId" | "id" | "uploadTokenSha256" | "expiresAt">): string | null {
  if (!signing.secret) return null;
  const exp = Math.floor(row.expiresAt.getTime() / 1000);
  return `${base(signing.publicUrl)}/bulk-operations/${row.orgId}/uploads/${row.id}?exp=${exp}&sig=${uploadMac(signing.secret, row.orgId, row.id, exp, row.uploadTokenSha256)}`;
}

export function checkUploadLink(secret: string, row: Pick<StagedUploadRow, "orgId" | "id" | "uploadTokenSha256" | "expiresAt">, exp: number, sig: string, now = Date.now()): "ok" | "forged" | "expired" {
  if (!Number.isSafeInteger(exp) || exp !== Math.floor(row.expiresAt.getTime() / 1000)) return "forged";
  if (!validSig(sig, uploadMac(secret, row.orgId, row.id, exp, row.uploadTokenSha256))) return "forged";
  return exp * 1000 <= now ? "expired" : "ok";
}

// ---- reads --------------------------------------------------------------------------------------------------------------------------------

/** Who reads an operation through Admin GraphQL: an app sees its own; a staff or agent key sees the shop's (no app). */
export type Reader = { appId: string | null };

export function operationScope(orgId: string, reader: Reader) {
  return and(eq(bulkOperations.orgId, orgId),
    reader.appId ? eq(bulkOperations.appId, reader.appId) : isNull(bulkOperations.appId))!;
}

export async function findOperation(db: Queryable, orgId: string, reader: Reader, ref: { legacyId: bigint } | { id: string }): Promise<BulkOperationRow | null> {
  const [row] = await db.select().from(bulkOperations).where(and(
    operationScope(orgId, reader),
    "legacyId" in ref ? eq(bulkOperations.legacyId, ref.legacyId) : eq(bulkOperations.id, ref.id),
  ));
  return row ?? null;
}

/** The reader's newest operation of `type` (Shopify's currentBulkOperation). */
export async function currentOperation(db: Queryable, orgId: string, reader: Reader, type: BulkType): Promise<BulkOperationRow | null> {
  const [row] = await db.select().from(bulkOperations).where(and(
    operationScope(orgId, reader), eq(bulkOperations.type, type),
  )).orderBy(desc(bulkOperations.createdAt), desc(bulkOperations.legacyId)).limit(1);
  return row ?? null;
}

export async function activeOperation(db: Queryable, orgId: string, appId: string | null, type: BulkType): Promise<BulkOperationRow | null> {
  const [row] = await db.select().from(bulkOperations).where(and(
    eq(bulkOperations.orgId, orgId), eq(bulkOperations.type, type), inArray(bulkOperations.status, [...ACTIVE_STATUSES]),
    appId ? eq(bulkOperations.appId, appId) : isNull(bulkOperations.appId),
  ));
  return row ?? null;
}

/** The shop's operations, newest first, for the admin. No link is listed: a link is given only to the caller that ran the operation. */
export async function listOperations(db: Queryable, orgId: string, limit: number, showQuery: boolean, now = new Date()) {
  const rows = await db.select().from(bulkOperations).where(eq(bulkOperations.orgId, orgId))
    .orderBy(desc(bulkOperations.createdAt), desc(bulkOperations.legacyId)).limit(limit);
  return rows.map((r) => operationView(r, now, showQuery));
}

/** An operation as the admin API shows it, with no links. */
export function operationView(r: BulkOperationRow, now: Date, showQuery: boolean) {
  return {
    id: r.id, gid: operationGid(r), type: r.type, status: shownStatus(r, now), errorCode: r.errorCode, query: showQuery ? r.query : "",
    objectCount: r.objectCount, rootObjectCount: r.rootObjectCount, fileSize: r.fileSize, appId: r.appId,
    createdAt: r.createdAt.toISOString(), startedAt: r.startedAt?.toISOString() ?? null, completedAt: r.completedAt?.toISOString() ?? null,
  };
}

// ---- writes -------------------------------------------------------------------------------------------------------------------------------

/** Queues Shopify's bulk_operations/finish for an operation that just ended, to the app that ran it (or the shop's subscribers for a key's). */
export async function queueFinish(tx: Queryable, row: BulkOperationRow): Promise<void> {
  await tx.insert(outbox).values({
    orgId: row.orgId, id: randomUUIDv7(), topic: FINISH_TOPIC,
    payload: {
      admin_graphql_api_id: operationGid(row), completed_at: row.completedAt ? iso(row.completedAt) : null, created_at: iso(row.createdAt),
      error_code: row.errorCode, status: row.status, type: row.type,
    },
    ...(installationOf(row) ? { audienceInstallationId: installationOf(row)! } : {}),
  });
}

const installationOf = (row: Pick<BulkOperationRow, "actor">): string | null => (row.actor as Actor).app?.installationId ?? null;

export function operationInProgress(row: BulkOperationRow): WriteError {
  const message = `A bulk ${row.type} operation for this app and shop is already in progress: ${operationGid(row)}.`;
  return new WriteError(409, message, [{ field: null, message, code: "OPERATION_IN_PROGRESS" }]);
}

/**
 * Cancels an operation under its row lock: a created one ends now (with its finish webhook), a running one is asked to stop. An app cancels only its
 * own; a staff or agent key any of the shop's. Throws 404 for an operation the requester may not see and 409 for one that has ended.
 */
export async function cancelOperation(tx: Tx, orgId: string, id: string, requester: Actor): Promise<BulkOperationRow> {
  const [row] = await tx.select().from(bulkOperations).where(and(eq(bulkOperations.orgId, orgId), eq(bulkOperations.id, id))).for("update");
  if (!row || (requester.app && row.appId !== requester.app.appId)) throw new WriteError(404, "Bulk operation does not exist");
  const next = CANCEL[row.status];
  if (!next) throw new WriteError(409, `A bulk operation cannot be canceled when it is ${row.status}`);
  if (next === row.status) return row;
  const ended = next === "canceled";
  const [updated] = await tx.update(bulkOperations).set({ status: next, ...(ended ? { completedAt: sql`now()`, leaseUntil: null } : {}) })
    .where(and(eq(bulkOperations.orgId, orgId), eq(bulkOperations.id, id))).returning();
  if (ended) await queueFinish(tx, updated);
  return updated;
}
