// The bulk operation worker (/internal/cron/bulk-operations): claims one operation at a time (FOR UPDATE SKIP LOCKED, with a lease) and runs it
// through the Admin GraphQL schema as its creator, with the scopes and the right to read personal data the creator had when it was submitted.
//
// A query writes Shopify's JSONL: each node of the root connection on its own line, followed by the nodes of its nested connections, each with
// `__parentId`. A mutation runs once per line of its staged upload, with that line as its variables, and writes `{ data, errors, __lineNumber }`.
// Each line's governed writes take the idempotency key `bulk:<operation>:<line>`, so a worker that dies mid-run and is re-claimed (the lease runs
// out) runs every line again and governance answers the lines that ran from their first run. Between pages and lines the worker records its count,
// renews its lease and reads the status: a `canceling` operation stops there and keeps what it wrote as partial data.
//
// Each claim draws a new `lease_token`. A heartbeat and the final write both match it, so a worker whose lease ran out (and whose operation another
// worker took) stops at its next checkpoint and ends nothing: no status, no file, no finish webhook. A cancel asked for after the last checkpoint
// still wins: the operation ends `canceled`, its data kept as partial data.
//
// The creator's snapshot is a ceiling, never a grant: the worker runs with the snapshot cut to what the creator holds now (an app's live grant and,
// for an online token, its person's role; an agent key's live scopes), so a scope narrowed or a key revoked after submission reaches the run.
import { createWriteStream, mkdtempSync } from "node:fs";
import type { WriteStream } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execute, validate } from "graphql";
import type { DocumentNode, ExecutionResult, GraphQLSchema } from "graphql";
import type { Context as HonoContext } from "hono";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { createAdminGraphqlCtx } from "../admin-graphql/context.ts";
import type { Db } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { expand, userCeiling } from "../apps/scopes.ts";
import { appInstallations, bulkOperations, govKeys, stagedUploads } from "../db/schema.ts";
import type { BulkOperationErrorCode } from "../db/schema.ts";
import { SHARED_TOKEN_ID } from "../governance/auth.ts";
import { personById } from "../governance/keys.ts";
import { readsPersonalData } from "../governance/pii.ts";
import type { Credential } from "../governance/auth.ts";
import type { Actor } from "../governance/port.ts";
import type { Scope } from "../governance/staff-roles.ts";
import type { GovRuntime } from "../governance/run.ts";
import { logger } from "../ops/log.ts";
import type { MediaStoragePort } from "../storage/port.ts";
import { PARENT_ID, checkBulkMutation, childPage, planBulkQuery, rootPage } from "./inner.ts";
import type { QueryPlan } from "./inner.ts";
import { MAX_FALLBACK_BYTES, RESULT_TTL_MS, newTokenDigest, queueFinish } from "./store.ts";
import type { BulkOperationRow } from "./store.ts";

export type BulkWorkerDeps = {
  runtime: GovRuntime;
  storage: MediaStoragePort;
  /** Only this shop's operations (a hosted shop's dispatch, and the tests). */
  orgId?: string;
  /** Nodes per page of each connection (Shopify's largest, 250, by default). */
  pageSize?: number;
  /** Stop claiming new operations and halt running loops after this time (ms since the epoch). */
  deadline?: number;
  /** Most operations one call runs. */
  limit?: number;
  maxOutputBytes?: number;
  now?: () => number;
};
export type BulkBatchResult = { processed: number; completed: number; canceled: number; failed: number };

/** How long a claim holds an operation without a sign of life; each page and line renews it. */
export const LEASE_MS = 5 * 60_000;
export const MAX_BULK_OUTPUT_BYTES = 50 * 1024 * 1024;
const DEFAULT_PAGE_SIZE = 250;

let schemaModulePromise: Promise<typeof import("../admin-graphql/schema.ts")> | undefined;
const loadSchemaModule = () => (schemaModulePromise ??= import("../admin-graphql/schema.ts"));

type Json = Record<string, unknown>;
type Ending = { status: "completed" | "canceled" | "failed"; errorCode?: BulkOperationErrorCode };
/** This worker no longer holds the operation: its lease ran out and another worker claimed it. */
class LeaseLost extends Error {}
class OutputLimitExceeded extends Error {}
class Stopped extends Error {
  readonly ending: Ending;
  constructor(ending: Ending) {
    super(ending.status);
    this.ending = ending;
  }
}

export async function runBulkOperationsBatch(db: Db, deps: BulkWorkerDeps): Promise<BulkBatchResult> {
  const run = async () => {
    const result: BulkBatchResult = { processed: 0, completed: 0, canceled: 0, failed: 0 };
    const now = deps.now ?? Date.now;
    const deadline = deps.deadline ?? now() + 50_000;
    while (result.processed < (deps.limit ?? 20) && now() < deadline) {
      const op = await claim(db, deps.orgId);
      if (!op) break;
      result.processed++;
      const ending = await runOne(db, deps, op, deadline, now);
      if (ending) result[ending]++;
    }
    return result;
  };
  return deps.orgId ? withOrg(deps.orgId, run) : run();
}

/** The oldest active operation nobody holds (never claimed, or its lease ran out), now leased to this worker and started again from nothing. */
async function claim(db: Db, orgId: string | undefined): Promise<BulkOperationRow | null> {
  const { rows } = await db.execute<{ org_id: string; id: string }>(sql`
    update base.cm__bulk_operations o
       set status = case when o.status = 'canceling' then 'canceling' else 'running' end,
           lease_until = now() + ${`${LEASE_MS} milliseconds`}::interval, started_at = coalesce(o.started_at, now()),
           object_count = 0, root_object_count = 0, completed_at = null, lease_token = gen_random_uuid()
     where (o.org_id, o.id) = (
       select c.org_id, c.id from base.cm__bulk_operations c
        where c.status in ('created', 'running', 'canceling') and (c.lease_until is null or c.lease_until < now())
          ${orgId ? sql`and c.org_id = ${orgId}` : sql``}
        order by c.created_at, c.id
        limit 1 for update skip locked)
    returning o.org_id, o.id`);
  if (!rows[0]) return null;
  const [op] = await db.select().from(bulkOperations).where(and(eq(bulkOperations.orgId, rows[0].org_id), eq(bulkOperations.id, rows[0].id)));
  return op ?? null;
}

/** Runs a claimed operation to its end; null when the claim was lost on the way (the new holder ends it). */
async function runOne(db: Db, deps: BulkWorkerDeps, op: BulkOperationRow, deadline: number, now: () => number): Promise<Ending["status"] | null> {
  const maxBytes = deps.maxOutputBytes ?? MAX_BULK_OUTPUT_BYTES;
  const out = new Output(maxBytes);
  try {
    let ending: Ending;
    try {
      if (op.status === "canceling") throw new Stopped({ status: "canceled" });
      const credential = await credentialOf(db, op);
      if (!credential) throw new Stopped({ status: "failed", errorCode: "ACCESS_DENIED" });
      const actor = credential.actor;
      const { adminFieldResolver, adminGraphqlSchema } = await loadSchemaModule();
      const schema = await adminGraphqlSchema();
      const exec = (document: DocumentNode, variables: Json = {}, idempotencyKey?: string) => {
        const ctx = createAdminGraphqlCtx(db, op.orgId, credential, deps.runtime, bulkHono(credential, idempotencyKey));
        ctx.canReadPii = op.canReadPii && readsPersonalData(actor, credential.scopes);
        return Promise.resolve(execute({ schema, document, variableValues: variables, contextValue: ctx, fieldResolver: adminFieldResolver })) as Promise<ExecutionResult>;
      };
      const checkpoint = () => heartbeat(db, op, out);
      const checkDeadline = () => {
        if (now() >= deadline) throw new Stopped({ status: "failed", errorCode: "TIMEOUT" });
      };
      if (op.type === "query") await runQuery(schema, op, deps.pageSize ?? DEFAULT_PAGE_SIZE, exec, out, checkpoint, checkDeadline);
      else await runMutation(db, deps.storage, schema, op, exec, out, checkpoint, checkDeadline);
      ending = { status: "completed" };
    } catch (error) {
      if (error instanceof LeaseLost) return null;
      if (error instanceof OutputLimitExceeded) {
        logger.warn("bulk_operation.output_limit_exceeded", { orgId: op.orgId, id: op.id, bytes: out.bytes, maxBytes });
        ending = { status: "failed", errorCode: "INTERNAL_SERVER_ERROR" };
      } else if (error instanceof Stopped) ending = error.ending;
      else {
        logger.error("bulk_operation.failed", error, { orgId: op.orgId, id: op.id });
        ending = { status: "failed", errorCode: "INTERNAL_SERVER_ERROR" };
      }
    }
    return await finish(db, deps.storage, op, out, ending);
  } finally {
    await out.cleanup();
  }
}

class Output {
  count = 0;
  bytes = 0;
  roots = 0;
  readonly #maxBytes: number;
  #dir: string | null = null;
  #filePath: string | null = null;
  #stream: WriteStream | null = null;
  #streamError: Error | null = null;
  #closed = false;

  constructor(maxBytes: number = MAX_BULK_OUTPUT_BYTES) {
    this.#maxBytes = maxBytes;
  }

  #ensureStream(): WriteStream {
    if (this.#stream) return this.#stream;
    this.#dir = mkdtempSync(join(tmpdir(), "archway-bulk-"));
    this.#filePath = join(this.#dir, "result.jsonl");
    const stream = createWriteStream(this.#filePath, { encoding: "utf8", mode: 0o600 });
    stream.on("error", (err) => {
      this.#streamError ??= err;
    });
    this.#stream = stream;
    return stream;
  }

  async push(value: unknown, root: boolean): Promise<void> {
    const line = `${JSON.stringify(value)}\n`;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (this.bytes + lineBytes > this.#maxBytes) {
      throw new OutputLimitExceeded(`Bulk operation output exceeded ${this.#maxBytes} bytes`);
    }
    const stream = this.#ensureStream();
    if (this.#streamError) throw this.#streamError;
    const ok = stream.write(line);
    this.count++;
    this.bytes += lineBytes;
    if (root) this.roots++;
    if (!ok) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = () => { cleanup(); resolve(); };
        const onError = (err: Error) => { cleanup(); reject(err); };
        const onClose = () => { cleanup(); reject(this.#streamError ?? new Error("Bulk output stream closed unexpectedly")); };
        const cleanup = () => {
          stream.off("drain", onDrain);
          stream.off("error", onError);
          stream.off("close", onClose);
        };
        stream.once("drain", onDrain);
        stream.once("error", onError);
        stream.once("close", onClose);
      });
    }
  }

  async close(): Promise<void> {
    const stream = this.#stream;
    if (!stream || this.#closed) return;
    this.#closed = true;
    if (this.#streamError) {
      if (!stream.destroyed) stream.destroy();
      throw this.#streamError;
    }
    if (stream.closed) return;
    await new Promise<void>((resolve, reject) => {
      const onClose = () => { cleanup(); if (this.#streamError) reject(this.#streamError); else resolve(); };
      const onError = (err: Error) => { cleanup(); reject(err); };
      const cleanup = () => {
        stream.off("close", onClose);
        stream.off("error", onError);
      };
      stream.once("close", onClose);
      stream.once("error", onError);
      stream.end();
    });
  }

  async readBytes(): Promise<Buffer> {
    await this.close();
    if (!this.#filePath) return Buffer.alloc(0);
    return readFile(this.#filePath);
  }

  async readText(): Promise<string> {
    await this.close();
    if (!this.#filePath) return "";
    return readFile(this.#filePath, "utf8");
  }

  async cleanup(): Promise<void> {
    const stream = this.#stream;
    if (stream && !stream.closed) {
      await new Promise<void>((resolve) => {
        stream.once("close", () => resolve());
        stream.destroy();
      });
    }
    this.#closed = true;
    if (this.#dir) {
      const dir = this.#dir;
      this.#dir = null;
      this.#filePath = null;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/** The operation's row while this worker still holds its claim. */
const held = (op: BulkOperationRow) => and(
  eq(bulkOperations.orgId, op.orgId), eq(bulkOperations.id, op.id), eq(bulkOperations.leaseToken, op.leaseToken!), inArray(bulkOperations.status, ["running", "canceling"]),
);

/** Records the count, renews the lease and reads the status: a cancel asked for stops the run here, and a claim another worker took ends it silently. */
async function heartbeat(db: Db, op: BulkOperationRow, out: Output): Promise<void> {
  const [row] = await db.update(bulkOperations)
    .set({ objectCount: out.count, rootObjectCount: out.roots, leaseUntil: sql`now() + ${`${LEASE_MS} milliseconds`}::interval` })
    .where(held(op)).returning({ status: bulkOperations.status });
  if (!row) throw new LeaseLost();
  if (row.status === "canceling") throw new Stopped({ status: "canceled" });
}

type Exec = (document: DocumentNode, variables?: Json, idempotencyKey?: string) => Promise<ExecutionResult>;

/** A page's answer, or the run's end: a field the creator may no longer read is ACCESS_DENIED, anything else an internal error. */
function pageData(result: ExecutionResult): Json {
  if (result.errors?.length) {
    const denied = result.errors.some((e) => e.extensions?.code === "ACCESS_DENIED");
    if (!denied) logger.warn("bulk_operation.page_errors", { message: result.errors[0].message });
    throw new Stopped({ status: "failed", errorCode: denied ? "ACCESS_DENIED" : "INTERNAL_SERVER_ERROR" });
  }
  return (result.data ?? {}) as Json;
}

type Page = { edges: { node: Json }[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };

async function runQuery(
  schema: GraphQLSchema,
  op: BulkOperationRow,
  size: number,
  exec: Exec,
  out: Output,
  checkpoint: () => Promise<void>,
  checkDeadline: () => void,
): Promise<void> {
  const planned = planBulkQuery(schema, op.query);
  if (!planned.ok) throw new Stopped({ status: "failed", errorCode: "INTERNAL_SERVER_ERROR" });
  const plan: QueryPlan = planned.value;
  let after: string | null = null;
  for (;;) {
    checkDeadline();
    const page = pageData(await exec(rootPage(plan, size, after)))[plan.root.key] as Page;
    for (const { node } of page.edges) {
      const parentId = String(node.id ?? node[PARENT_ID] ?? "");
      const line: Json = { ...node };
      delete line[PARENT_ID];
      for (const child of plan.children) delete line[child.key];
      await out.push(line, true);
      for (const child of plan.children) {
        let conn = node[child.key] as Page;
        for (;;) {
          for (const edge of conn.edges) await out.push({ ...edge.node, __parentId: parentId }, false);
          if (!conn.pageInfo.hasNextPage || !conn.pageInfo.endCursor) break;
          await checkpoint();
          checkDeadline();
          const next = pageData(await exec(childPage(plan, child, parentId, size, conn.pageInfo.endCursor))).node as Json | null;
          if (!next) break;
          conn = next[child.key] as Page;
        }
      }
    }
    await checkpoint();
    if (!page.pageInfo.hasNextPage || !page.pageInfo.endCursor) return;
    after = page.pageInfo.endCursor;
  }
}

async function runMutation(
  db: Db,
  storage: MediaStoragePort,
  schema: GraphQLSchema,
  op: BulkOperationRow,
  exec: Exec,
  out: Output,
  checkpoint: () => Promise<void>,
  checkDeadline: () => void,
): Promise<void> {
  const checked = checkBulkMutation(schema, op.query);
  if (!checked.ok || validate(schema, checked.value).length) throw new Stopped({ status: "failed", errorCode: "INTERNAL_SERVER_ERROR" });
  const [upload] = op.stagedUploadId
    ? await db.select().from(stagedUploads).where(and(eq(stagedUploads.orgId, op.orgId), eq(stagedUploads.id, op.stagedUploadId)))
    : [];
  const bytes = upload?.storageKey ? await storage.readPrivate?.(upload.storageKey) : null;
  const text = bytes ? Buffer.from(bytes).toString("utf8") : upload?.contentFallback ?? null;
  if (text === null) throw new Stopped({ status: "failed", errorCode: "INTERNAL_SERVER_ERROR" });
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const [n, raw] of lines.entries()) {
    checkDeadline();
    let variables: Json | null = null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) variables = parsed as Json;
    } catch { /* answered below */ }
    if (!variables) await out.push({ data: null, errors: [{ message: "The line is not a JSON object of variables." }], __lineNumber: n }, true);
    else {
      const result = await exec(checked.value, variables, `bulk:${op.id}:${n}`);
      await out.push({ data: result.data ?? null, ...(result.errors?.length ? { errors: result.errors.map((e) => ({ message: e.message, ...(e.path ? { path: e.path } : {}) })) } : {}), __lineNumber: n }, true);
    }
    await checkpoint();
  }
}

/**
 * The operation's creator as it may act now, never beyond what it held at submission: its actor, the snapshot's scopes cut to its live ones, and the
 * right to read personal data only when it had it then and has it still. Null when it may no longer act (an uninstalled app, a revoked key, an
 * online token's person who lost their key).
 */
async function credentialOf(db: Db, op: BulkOperationRow): Promise<Credential | null> {
  const actor = op.actor as Actor;
  if (actor.app) {
    const [live] = await db.select({ granted: appInstallations.grantedScopes }).from(appInstallations)
      .where(and(eq(appInstallations.orgId, op.orgId), eq(appInstallations.id, actor.app.installationId), isNull(appInstallations.uninstalledAt)));
    if (!live) return null;
    let now = expand(live.granted);
    if (actor.app.userKeyId) {
      const person = await personById(db, op.orgId, actor.app.userKeyId);
      if (!person) return null;
      now = userCeiling(person.role, now);
    }
    const scopes = new Set(op.actorScopes.filter((s) => now.has(s)));
    const canReadPii = op.canReadPii && scopes.has("read_customers");
    return {
      actor, sharedToken: false, scopes: canReadPii ? ["customer_pii"] : [],
      app: { orgId: op.orgId, appId: actor.app.appId, installationId: actor.app.installationId, title: actor.app.title, clientId: actor.app.clientId, scopes, granted: [...scopes], tokenKind: actor.app.userKeyId ? "online" : "offline", installedByKey: actor.onBehalfOf ?? null },
    };
  }
  if (actor.id === SHARED_TOKEN_ID) return { actor, sharedToken: true, sharedWrites: true, scopes: [] };
  const [key] = await db.select({ scopes: govKeys.scopes }).from(govKeys)
    .where(and(eq(govKeys.orgId, op.orgId), eq(govKeys.id, actor.id), isNull(govKeys.revokedAt), sql`(${govKeys.expiresAt} is null or ${govKeys.expiresAt} > now())`));
  if (!key) return null;
  const scopes = op.actorScopes.filter((s) => (key.scopes ?? []).includes(s)) as Scope[];
  return { actor, sharedToken: false, scopes };
}

/** The Hono context the Admin GraphQL resolvers read: the credential, and the idempotency key of a bulk mutation's line. Nothing is answered through it. */
function bulkHono(credential: Credential, idempotencyKey?: string): HonoContext {
  return {
    req: { header: (name: string) => (name.toLowerCase() === "idempotency-key" ? idempotencyKey : undefined) },
    header: () => {},
    get: (name: string) => (name === "credential" ? credential : undefined),
    set: () => {},
  } as unknown as HonoContext;
}

/** Stores what the run wrote (the result, or partial data for a canceled or failed run) and ends the operation with its finish webhook. */
async function finish(db: Db, storage: MediaStoragePort, op: BulkOperationRow, out: Output, ending: Ending): Promise<Ending["status"] | null> {
  const keep = ending.errorCode !== "ACCESS_DENIED" && (ending.status === "completed" || out.count > 0);
  let stored: { key: string | null; fallback: string | null } = { key: null, fallback: null };
  if (keep) {
    try {
      stored = storage.putPrivate
        ? { key: (await storage.putPrivate({ orgId: op.orgId, bytes: await out.readBytes(), contentType: "application/jsonl", namespace: "bulk" })).key, fallback: null }
        : out.bytes <= MAX_FALLBACK_BYTES ? { key: null, fallback: await out.readText() } : stored;
    } catch (error) {
      logger.error("bulk_operation.storage_failed", error, { storage: storage.kind });
    }
    if (stored.key === null && stored.fallback === null && ending.status === "completed") ending = { status: "failed", errorCode: "INTERNAL_SERVER_ERROR" };
  }
  const has = stored.key !== null || stored.fallback !== null;
  const ended = await withTx(db, async (tx) => {
    const [now] = await tx.select({ status: bulkOperations.status }).from(bulkOperations).where(held(op)).for("update");
    if (!now) return null;
    // A cancel asked for after the last checkpoint wins over a run that completed: what it wrote is kept as partial data.
    if (now.status === "canceling" && ending.status === "completed") ending = { status: "canceled" };
    const partial = ending.status !== "completed";
    const [row] = await tx.update(bulkOperations).set({
      status: ending.status, errorCode: ending.errorCode ?? null, objectCount: out.count, rootObjectCount: out.roots,
      fileSize: has && !partial ? out.bytes : null, leaseUntil: null, completedAt: sql`now()`,
      storageKey: partial ? null : stored.key, resultFallback: partial ? null : stored.fallback,
      partialStorageKey: partial ? stored.key : null, partialFallback: partial ? stored.fallback : null,
      downloadTokenSha256: has ? newTokenDigest() : null, urlExpiresAt: has ? sql`now() + ${`${RESULT_TTL_MS} milliseconds`}::interval` : null,
      leaseToken: null,
    }).where(held(op)).returning();
    await queueFinish(tx, row);
    return ending.status;
  }, { orgId: op.orgId });
  // The claim was lost while the file was stored: the new holder ends the operation, and this run's file is named by nothing.
  if (!ended) {
    if (stored.key) await storage.deletePrivate?.(stored.key).catch(() => {});
    return null;
  }
  // A re-claimed run wrote a new file: the one before it is no longer named by anything.
  for (const old of [op.storageKey, op.partialStorageKey]) if (old) await storage.deletePrivate?.(old).catch(() => {});
  return ended;
}
