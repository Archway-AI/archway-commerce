import { and, eq, sql } from "drizzle-orm";
import { assertKnownKeys, expectedVersion, object, userError, uuid } from "../admin/input.ts";
import { savedSearchScopes } from "../apps/scopes.ts";
import type { Tx } from "../db/client.ts";
import { savedSearches as searches } from "../db/schema.ts";
import { iso } from "../format.ts";

function text(value: unknown, field: "query" | "name") {
  const limit = field === "query" ? 1000 : 255;
  if (typeof value !== "string" || value.includes("\0") || !value.isWellFormed() || value.length > limit || !value.trim()) {
    throw userError(400, ["input", field], `Enter a ${field} between 1 and ${limit} characters.`, "INVALID");
  }
  return field === "name" ? value.trim() : value;
}

// Keep free-form text under one redaction key in both requests and durable replay receipts.
export function searchReceipt(row: typeof searches.$inferSelect) {
  return {
    legacyId: String(row.legacyId), resourceType: row.resourceType, createdAt: iso(row.createdAt),
    savedSearchText: { name: row.name, query: row.query },
  };
}

export async function manageSavedSearch(tx: Tx, orgId: string, raw: unknown) {
  const body = object(raw, "body");
  const { operation, resourceType } = body;
  if (typeof resourceType !== "string" || !savedSearchScopes(resourceType)) {
    throw userError(400, ["input", "resourceType"], "Unsupported search resource.", "INVALID");
  }
  const values = object(body.savedSearchText ?? {}, "savedSearchText");
  assertKnownKeys(values, ["name", "query"]);
  if (operation === "create") {
    assertKnownKeys(body, ["operation", "resourceType", "savedSearchText"]);
    const [row] = await tx.insert(searches).values({
      orgId, resourceType, name: text(values.name, "name"), query: text(values.query, "query"),
    }).returning();
    return { savedSearch: searchReceipt(row!) };
  }
  if (operation !== "update" && operation !== "delete") throw userError(400, ["operation"], "Unknown search action.", "INVALID");
  assertKnownKeys(body, ["operation", "resourceType", "id", "expectedVersion", ...(operation === "update" ? ["savedSearchText"] : [])]);
  // Bind the app-authorized resource and exact version in the same statement as the write.
  const target = and(eq(searches.orgId, orgId), eq(searches.id, uuid(body.id, "id")),
    eq(searches.resourceType, resourceType), eq(searches.version, expectedVersion(body, undefined)));
  if (operation === "delete") {
    const [row] = await tx.delete(searches).where(target).returning({ legacyId: searches.legacyId });
    if (row) return { deletedLegacyId: String(row.legacyId) };
  } else {
    if (values.name == null && values.query == null) throw userError(400, ["input"], "Provide a name or query.", "INVALID");
    const [row] = await tx.update(searches).set({
      ...(values.name != null ? { name: text(values.name, "name") } : {}),
      ...(values.query != null ? { query: text(values.query, "query") } : {}),
      version: sql`${searches.version} + 1`, updatedAt: sql`now()`,
    }).where(target).returning();
    if (row) return { savedSearch: searchReceipt(row) };
  }
  throw userError(409, ["input", "id"], "The saved search changed or no longer exists.", "STALE_OBJECT");
}
