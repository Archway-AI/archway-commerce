// Staff preferences: a small JSON store per staff principal, which holds the admin's saved views (key `views.orders`, `views.products`, ...).
// The principal comes from the credential (the person a key stands for, shared by all that person's keys and agents), never from the path, so a
// person reads and writes only their own. Writes are governed (cm.staff_preference.set, .delete: level 2) and queue `staff_preferences/set|delete`.
//   GET    /preferences                 { preferences: [{ key, value, version, updatedAt }] }
//   GET    /preferences/:key            one, 404 when unset
//   PUT    /preferences/:key {value, expectedVersion?}   set it (creates at version 1); a stale expectedVersion is a 409
//   DELETE /preferences/:key            remove it
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Hono } from "hono";
import type { Write } from "../content/executors.ts";
import type { Tx } from "../db/client.ts";
import { outbox, staffPreferences } from "../db/schema.ts";
import { credentialOf } from "../governance/auth.ts";
import { principalIdOf } from "../governance/port.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { WriteError } from "./input.ts";
import type { AdminKit } from "./kit.ts";

const KEY = /^[a-z][a-z0-9_.:-]{0,63}$/;
export const MAX_VALUE_BYTES = 64 * 1024;

export function preferenceKey(value: unknown): string {
  if (typeof value !== "string" || !KEY.test(value)) throw new WriteError(400, "key must start with a lowercase letter and use lowercase letters, digits and . _ : - (at most 64 characters)");
  return value;
}

export function preferenceValue(value: unknown): unknown {
  if (value === undefined) throw new WriteError(400, "value is required");
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_VALUE_BYTES) throw new WriteError(400, `value is larger than ${MAX_VALUE_BYTES / 1024} KiB`);
  return value;
}

const present = (r: typeof staffPreferences.$inferSelect) => ({ key: r.key, value: r.value, version: r.version, updatedAt: r.updatedAt });
const emit = (tx: Tx, orgId: string, topic: string, payload: Record<string, unknown>) => tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic, payload });

export async function setPreference(tx: Tx, orgId: string, principalId: string, key: string, value: unknown, expectedVersion: number | undefined) {
  const t = staffPreferences;
  const [current] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.principalId, principalId), eq(t.key, key))).for("update");
  if (expectedVersion !== undefined && expectedVersion !== (current?.version ?? 0)) throw new WriteError(409, `preference ${key} is at version ${current?.version ?? 0}, not ${expectedVersion}`);
  const [row] = current
    ? await tx.update(t).set({ value, version: current.version + 1, updatedAt: sql`now()` }).where(and(eq(t.orgId, orgId), eq(t.principalId, principalId), eq(t.key, key))).returning()
    : await tx.insert(t).values({ orgId, principalId, key, value }).returning();
  await emit(tx, orgId, "staff_preferences/set", { principal_id: principalId, key, version: row.version });
  return present(row);
}

export async function deletePreference(tx: Tx, orgId: string, principalId: string, key: string) {
  const t = staffPreferences;
  const gone = await tx.delete(t).where(and(eq(t.orgId, orgId), eq(t.principalId, principalId), eq(t.key, key))).returning({ key: t.key });
  if (gone.length) await emit(tx, orgId, "staff_preferences/delete", { principal_id: principalId, key });
  return { key, deleted: gone.length > 0 };
}

export const preferenceExecutors = (write: Write): Executors => ({
  "cm.staff_preference.set": write(200, (tx, org, p: Params) => setPreference(tx, org, p.principalId as string, preferenceKey(p.key), preferenceValue(p.value), p.expectedVersion as number | undefined)),
  "cm.staff_preference.delete": write(200, (tx, org, p: Params) => deletePreference(tx, org, p.principalId as string, preferenceKey(p.key))),
});

export function registerPreferenceRoutes(app: Hono, kit: AdminKit): void {
  const { db, org, write, read } = kit;
  const principal = (c: Parameters<typeof credentialOf>[0]): string => {
    const { actor, sharedToken } = credentialOf(c);
    if (sharedToken) throw new WriteError(403, "preferences belong to a person: the shared admin token stands for no one");
    return principalIdOf(actor);
  };
  const t = staffPreferences;
  app.get(`${org}/preferences`, read(async (_db, orgId, c) => {
    const rows = await db.select().from(t).where(and(eq(t.orgId, orgId), eq(t.principalId, principal(c)))).orderBy(asc(t.key));
    return { preferences: rows.map(present) };
  }));
  app.get(`${org}/preferences/:key`, read(async (_db, orgId, c) => {
    const [row] = await db.select().from(t).where(and(eq(t.orgId, orgId), eq(t.principalId, principal(c)), eq(t.key, preferenceKey(c.req.param("key")))));
    if (!row) throw new WriteError(404, "Preference not set");
    return present(row);
  }));
  app.put(`${org}/preferences/:key`, write("cm.staff_preference.set", async (_orgId, body, c) => {
    const key = preferenceKey(c.req.param("key"));
    const expected = body.expectedVersion;
    if (expected !== undefined && (!Number.isInteger(expected) || (expected as number) < 0)) throw new WriteError(400, "expectedVersion must be a whole number");
    return { principalId: principal(c), key, value: preferenceValue(body.value), ...(expected === undefined ? {} : { expectedVersion: expected }) };
  }));
  app.delete(`${org}/preferences/:key`, write("cm.staff_preference.delete", async (_orgId, _body, c) => ({ principalId: principal(c), key: preferenceKey(c.req.param("key")) })));
}
