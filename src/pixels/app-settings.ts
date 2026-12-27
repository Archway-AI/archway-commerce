import { and, eq, isNull, sql } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import type { Queryable } from "../db/client.ts";
import { appInstallations, customPixels } from "../db/schema.ts";

export type PixelSettings = Record<string, unknown>;

// The app token can only set public data consumed by installed code.
export function pixelSettings(raw: unknown): PixelSettings {
  const invalid = (message: string): never => {
    throw new UserError(400, message, { field: "webPixel.settings", code: "INVALID_SETTINGS" });
  };
  let data = raw;
  if (typeof data === "string") {
    if (Buffer.byteLength(data) > 16384) return invalid("Use at most 16 KiB of settings.");
    try { data = JSON.parse(data); }
    catch { return invalid("Settings must be a JSON object."); }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return invalid("Settings must be a JSON object.");
  function validate(value: unknown, depth: number): void {
    if (depth > 12) invalid("Settings may have at most twelve levels.");
    if (typeof value === "string" && (value.includes("\u0000") || !value.isWellFormed())) invalid("Invalid text in settings.");
    if (typeof value === "number" && !Number.isFinite(value)) invalid("Invalid number in settings.");
    if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        if (["__proto__", "constructor", "prototype"].includes(key)) invalid("Unsupported key in settings.");
        validate(key, depth + 1);
        validate(item, depth + 1);
      }
    }
  }
  validate(data, 0);
  if (Buffer.byteLength(JSON.stringify(data)) > 16384) return invalid("Use at most 16 KiB of settings.");
  return data as PixelSettings;
}

export async function installedPixel(db: Queryable, orgId: string, appId: string, lock = false) {
  const t = customPixels;
  const statement = db.select({
    id: t.id, version: t.version, webPixelId: t.webPixelId, settings: t.webPixelSettings,
  }).from(t).where(and(eq(t.orgId, orgId), eq(t.appId, appId), eq(t.kind, "custom")))
    .orderBy(sql`${t.webPixelId} is not null desc`, t.id).limit(2);
  const rows = await (lock ? statement.for("update") : statement);
  // An upgrade may add another source extension. Keep the original binding reachable
  // while refusing to choose between two unconfigured extensions.
  return rows.length === 1 || (rows[0]?.webPixelId && !rows[1]?.webPixelId) ? rows[0] : null;
}

export async function pixelGrant(db: Queryable, orgId: string, appId: string, lock = false) {
  const t = appInstallations;
  const query = db.select({ id: t.id, scopes: t.grantedScopes }).from(t)
    .where(and(eq(t.orgId, orgId), eq(t.appId, appId), isNull(t.uninstalledAt)));
  const [grant] = await (lock ? query.for("share") : query);
  return grant;
}
