// Test helpers for the governed admin API: a key whose text a test chooses, so a test can keep one bearer constant for a shop's owner.
import { createHash, randomUUIDv7 } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { govKeys } from "../db/schema.ts";
import { hashKey } from "./keys.ts";

/** A well-formed key (`cmk_` and 43 characters) that depends only on `name`. */
export const testKey = (name: string): string => `cmk_${createHash("sha256").update(name).digest("base64url")}`;

/** Makes `key` the owner's (or staff member's) key of `orgId`. Calling it again for another org moves the key there. */
export async function seedKey(db: Db, orgId: string, key: string, role: "owner" | "staff" = "owner"): Promise<void> {
  const id = randomUUIDv7();
  await db.insert(govKeys).values({ orgId, id, principalId: id, kind: "person", role, display: `test ${role}`, keySha256: hashKey(key) })
    .onConflictDoUpdate({ target: govKeys.keySha256, set: { orgId, id, principalId: id, role, revokedAt: null, expiresAt: null, createdAt: sql`now()` } });
}
