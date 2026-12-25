// What the bulk operation actions do when governance lets them run: one transaction each (src/governance/executors.ts hands over the write wrapper).
// The creator's snapshot is taken here, from the requester governance names, never from the request's params: an agent key's scopes from its row,
// an app's from its live installation's grant (cut to the scopes its token held, which the params carry, so an online token never gains its person's
// ceiling back), and whether either may read customers' personal data.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, gt, isNotNull, isNull } from "drizzle-orm";
import { assertKnownKeys, object, uuid, WriteError } from "../admin/input.ts";
import { expand } from "../apps/scopes.ts";
import type { Write } from "../content/executors.ts";
import type { Tx } from "../db/client.ts";
import { pgError } from "../checkout/db-errors.ts";
import { appInstallations, bulkOperations, govKeys, stagedUploads } from "../db/schema.ts";
import { readsPersonalData } from "../governance/pii.ts";
import type { Actor, Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { safeFilename } from "../digital/store.ts";
import { UPLOAD_TTL_MS, activeOperation, appIdOf, cancelOperation, newTokenDigest, operationInProgress, stagedUploadIdOf } from "./store.ts";
import type { BulkType } from "./store.ts";

const body = (p: Params) => object(p.body ?? {}, "body");
const text = (value: unknown, field: string, max: number): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new WriteError(400, `${field} must be text of at most ${max} characters`);
  return value;
};

/** The scopes the requester holds now, and whether it may read personal data with them. Refused for an app that is no longer installed. */
async function snapshot(tx: Tx, orgId: string, requester: Actor, asked: unknown): Promise<{ scopes: string[]; canReadPii: boolean }> {
  if (requester.app) {
    const [installation] = await tx.select({ granted: appInstallations.grantedScopes }).from(appInstallations)
      .where(and(eq(appInstallations.orgId, orgId), eq(appInstallations.id, requester.app.installationId), isNull(appInstallations.uninstalledAt)));
    if (!installation) throw new WriteError(403, "This app is not installed on the shop.");
    const granted = expand(installation.granted);
    const held = Array.isArray(asked) ? new Set(asked.filter((s): s is string => typeof s === "string")) : granted;
    const scopes = [...granted].filter((s) => held.has(s)).sort();
    return { scopes, canReadPii: readsPersonalData(requester, scopes.includes("read_customers") ? ["customer_pii"] : []) };
  }
  const [key] = requester.kind === "agent" ? await tx.select({ scopes: govKeys.scopes }).from(govKeys).where(and(eq(govKeys.orgId, orgId), eq(govKeys.id, requester.id))) : [];
  const scopes = [...(key?.scopes ?? [])].sort();
  return { scopes, canReadPii: readsPersonalData(requester, scopes) };
}

async function create(tx: Tx, orgId: string, requester: Actor, type: BulkType, fields: { query: string; groupObjects: boolean; stagedUploadId?: string; scopes: unknown }) {
  const appId = appIdOf(requester);
  const active = await activeOperation(tx, orgId, appId, type);
  if (active) throw operationInProgress(active);
  const { scopes, canReadPii } = await snapshot(tx, orgId, requester, fields.scopes);
  try {
    // A savepoint, so the transaction is still usable when the active index refuses the row.
    const [row] = await tx.transaction((sp) => sp.insert(bulkOperations).values({
      orgId, id: randomUUIDv7(), appId, type, query: fields.query, groupObjects: fields.groupObjects, stagedUploadId: fields.stagedUploadId ?? null,
      actor: requester as unknown as Record<string, unknown>, actorScopes: scopes, canReadPii,
    }).returning({ id: bulkOperations.id }));
    return { bulkOperation: { id: row.id } };
  } catch (error) {
    // Two submissions raced past the check above: the active index lets one in, and the other answers which one (or, if it has ended since, that one was).
    if (pgError(error)?.code !== "23505") throw error;
    const winner = await activeOperation(tx, orgId, appId, type);
    if (winner) throw operationInProgress(winner);
    const message = `A bulk ${type} operation for this app and shop is already in progress.`;
    throw new WriteError(409, message, [{ field: null, message, code: "OPERATION_IN_PROGRESS" }]);
  }
}

export function bulkOperationExecutors(write: Write): Executors {
  return {
    "cm.bulk_operation.run_query": write(201, async (tx, org, p, _requestId, requester) => {
      const b = body(p);
      assertKnownKeys(b, ["query", "groupObjects", "scopes"]);
      return create(tx, org, requester, "query", { query: text(b.query, "query", 100_000), groupObjects: b.groupObjects === true, scopes: b.scopes });
    }),
    "cm.bulk_operation.run_mutation": write(201, async (tx, org, p, _requestId, requester) => {
      const b = body(p);
      assertKnownKeys(b, ["mutation", "stagedUploadPath", "scopes"]);
      const path = text(b.stagedUploadPath, "stagedUploadPath", 1000);
      const uploadId = stagedUploadIdOf(org, path);
      const appId = appIdOf(requester);
      const [upload] = uploadId ? await tx.select({ id: stagedUploads.id }).from(stagedUploads).where(and(
        eq(stagedUploads.orgId, org), eq(stagedUploads.id, uploadId), isNotNull(stagedUploads.uploadedAt), gt(stagedUploads.expiresAt, new Date()),
        appId ? eq(stagedUploads.appId, appId) : isNull(stagedUploads.appId),
      )) : [];
      if (!upload) throw new WriteError(404, "The staged upload file does not exist.", [{ field: ["stagedUploadPath"], message: "The staged upload file does not exist.", code: "NO_SUCH_FILE" }]);
      return create(tx, org, requester, "mutation", { query: text(b.mutation, "mutation", 100_000), groupObjects: false, stagedUploadId: upload.id, scopes: b.scopes });
    }),
    "cm.bulk_operation.cancel": write(200, async (tx, org, p, _requestId, requester) => {
      const row = await cancelOperation(tx, org, uuid(p.id, "id"), requester);
      return { bulkOperation: { id: row.id, status: row.status } };
    }),
    "cm.staged_upload.create": write(201, async (tx, org, p, _requestId, requester) => {
      const b = body(p);
      assertKnownKeys(b, ["uploads"]);
      if (!Array.isArray(b.uploads) || !b.uploads.length || b.uploads.length > 10) throw new WriteError(400, "uploads must list 1 to 10 files");
      const expiresAt = new Date(Date.now() + UPLOAD_TTL_MS);
      const rows = await tx.insert(stagedUploads).values(b.uploads.map((raw) => {
        const u = object(raw, "upload");
        assertKnownKeys(u, ["filename", "mimeType"]);
        return {
          orgId: org, id: randomUUIDv7(), appId: appIdOf(requester), resource: "BULK_MUTATION_VARIABLES" as const,
          filename: safeFilename(text(u.filename, "filename", 255)), mimeType: text(u.mimeType, "mimeType", 255), uploadTokenSha256: newTokenDigest(), expiresAt,
        };
      })).returning({ id: stagedUploads.id });
      return { stagedUploads: rows.map((r) => ({ id: r.id })) };
    }),
  };
}
