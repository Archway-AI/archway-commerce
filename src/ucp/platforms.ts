// The registry of platforms (agent apps) a shop has approved to sign UCP requests (db/0480_ucp_platforms.sql), and the governed writes that change it.
//
// The shop holds each platform's PUBLIC keys. A signed request names its platform by the profile address in UCP-Agent or meta["ucp-agent"].profile; this
// registry maps that address to keys, so verifying never fetches the platform's own profile (nothing for a stranger to make the server call). A request whose
// profile is not registered is refused with the specification's `profile_not_trusted`. Registering is a governed action (cm.ucp_platform.register) and so is
// revoking one (cm.ucp_platform.revoke); a platform that must change keys is revoked and registered again.
import { randomUUIDv7 } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import type { Db, Tx } from "../db/client.ts";
import { ucpPlatforms } from "../db/schema.ts";
import type { PlatformKey } from "../db/schema.ts";
import { queueEvent } from "../orders/common.ts";
import { publicKeyOf } from "./signature.ts";

const PRIVATE_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"];
const text = (value: unknown, field: string, max: number): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\0\r\n]/.test(value)) throw new WriteError(400, `${field} must be text of 1 to ${max} characters`);
  return value.trim();
};

/** The address a platform names itself by: https, no credentials or fragment, matched exactly later. */
export function parseProfileUrl(value: unknown): string {
  const raw = text(value, "profileUrl", 2048);
  let url: URL;
  try { url = new URL(raw); } catch { throw new WriteError(400, "profileUrl must be an https URL"); }
  if (url.protocol !== "https:" || url.username || url.password || url.hash || !url.hostname.includes(".")) throw new WriteError(400, "profileUrl must be an https URL on a public host, with no credentials and no fragment");
  return raw;
}

/** One public JWK. A key with any private member is refused outright: the shop must never be handed a secret it would then have to protect. */
export function parsePlatformKey(value: unknown, index: number): PlatformKey {
  const at = `keys[${index}]`;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new WriteError(400, `${at} must be a JWK object`);
  const k = value as Record<string, unknown>;
  for (const member of PRIVATE_MEMBERS) if (member in k) throw new WriteError(400, `${at} holds the private member "${member}": register the public key only`);
  const kid = text(k.kid, `${at}.kid`, 128);
  if (k.use !== undefined && k.use !== "sig") throw new WriteError(400, `${at}.use must be "sig" when given`);
  if (k.key_ops !== undefined && (!Array.isArray(k.key_ops) || !k.key_ops.includes("verify"))) throw new WriteError(400, `${at}.key_ops must include "verify" when given`);
  if ((k.kty !== "EC" && k.kty !== "OKP") || (k.crv !== "P-256" && k.crv !== "P-384" && k.crv !== "Ed25519")) throw new WriteError(400, `${at} must be an EC P-256, EC P-384 or OKP Ed25519 key`);
  const key: PlatformKey = { kid, kty: k.kty, crv: k.crv, x: text(k.x, `${at}.x`, 200), ...(k.y !== undefined ? { y: text(k.y, `${at}.y`, 200) } : {}) };
  if (!publicKeyOf(key)) throw new WriteError(400, `${at} is not a valid ${key.crv} public key`);
  return key;
}

export type PlatformPlan = { name: string; profileUrl: string; keys: PlatformKey[] };

export function planPlatform(input: Record<string, unknown>): PlatformPlan {
  const { keys } = input;
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 10) throw new WriteError(400, "keys must be a list of 1 to 10 public keys");
  const parsed = keys.map(parsePlatformKey);
  if (new Set(parsed.map((k) => k.kid)).size !== parsed.length) throw new WriteError(400, "key ids (kid) must be unique");
  return { name: text(input.name, "name", 200), profileUrl: parseProfileUrl(input.profileUrl), keys: parsed };
}

const view = (p: typeof ucpPlatforms.$inferSelect) => ({
  id: p.id, name: p.name, profileUrl: p.profileUrl, status: p.status, keys: p.keys.map(({ kid, kty, crv }) => ({ kid, kty, crv })), createdAt: p.createdAt.toISOString(), revokedAt: p.revokedAt?.toISOString() ?? null,
});

export async function registerPlatform(tx: Tx, orgId: string, plan: PlatformPlan) {
  const [clash] = await tx.select({ id: ucpPlatforms.id }).from(ucpPlatforms)
    .where(and(eq(ucpPlatforms.orgId, orgId), eq(ucpPlatforms.profileUrl, plan.profileUrl), eq(ucpPlatforms.status, "active")));
  if (clash) throw new WriteError(409, "a platform with this profile address is already registered; revoke it first to register new keys");
  // A public key is published, so the same key under a second profile would let the holder of the first profile's private key pass as the second and read
  // that platform's orders. A key may be active under one profile in a shop at a time.
  const active = await tx.select({ keys: ucpPlatforms.keys, profileUrl: ucpPlatforms.profileUrl }).from(ucpPlatforms).where(and(eq(ucpPlatforms.orgId, orgId), eq(ucpPlatforms.status, "active")));
  const fingerprint = (k: PlatformKey) => `${k.kty}|${k.crv}|${k.x}|${k.y ?? ""}`;
  const taken = new Set(active.flatMap((p) => p.keys.map(fingerprint)));
  for (const key of plan.keys) {
    if (taken.has(fingerprint(key))) throw new WriteError(409, `key "${key.kid}" is already active under another platform profile in this shop: each platform needs its own keys`);
  }
  const [row] = await tx.insert(ucpPlatforms).values({ orgId, id: randomUUIDv7(), name: plan.name, profileUrl: plan.profileUrl, keys: plan.keys }).returning();
  await queueEvent(tx, orgId, "ucp_platforms/create", { id: row.id, name: row.name, profile_url: row.profileUrl, key_ids: row.keys.map((k) => k.kid) });
  return view(row);
}

export async function revokePlatform(tx: Tx, orgId: string, id: string) {
  const [row] = await tx.select().from(ucpPlatforms).where(and(eq(ucpPlatforms.orgId, orgId), eq(ucpPlatforms.id, id))).for("update");
  if (!row) throw new WriteError(404, "platform not found");
  if (row.status === "revoked") throw new WriteError(409, "this platform is already revoked");
  const [updated] = await tx.update(ucpPlatforms).set({ status: "revoked", revokedAt: new Date() }).where(and(eq(ucpPlatforms.orgId, orgId), eq(ucpPlatforms.id, id))).returning();
  await queueEvent(tx, orgId, "ucp_platforms/revoke", { id: updated.id, name: updated.name, profile_url: updated.profileUrl });
  return view(updated);
}

export async function listPlatforms(db: Db, orgId: string) {
  return (await db.select().from(ucpPlatforms).where(eq(ucpPlatforms.orgId, orgId)).orderBy(ucpPlatforms.createdAt)).map(view);
}

export type Platform = { id: string; name: string; profileUrl: string; keys: PlatformKey[] };

/** The shop's active platform for this profile address, or null. Another shop's platform is never visible: the query is by this org. */
export async function findPlatform(db: Db, orgId: string, profileUrl: string): Promise<Platform | null> {
  const [row] = await db.select().from(ucpPlatforms).where(and(eq(ucpPlatforms.orgId, orgId), eq(ucpPlatforms.profileUrl, profileUrl), eq(ucpPlatforms.status, "active")));
  return row ? { id: row.id, name: row.name, profileUrl: row.profileUrl, keys: row.keys } : null;
}
