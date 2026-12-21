import { randomUUIDv7 } from "node:crypto";
import type { Context } from "hono";
import type { Db } from "../db/client.ts";
import { bindOrg } from "../db/org-scope.ts";
import { consentRecords, type ConsentCategories } from "../db/schema.ts";
import { readBoundedText } from "../http/body.ts";
import { respondError } from "../http/errors.ts";
import { requestPublicOrigin } from "../http/request-origin.ts";
import { resolveDeploymentShop } from "../shop/resolve.ts";
import { BatchError, MAX_CONSENT_BYTES, MAX_AGE_MS, MAX_SKEW_MS } from "./validate.ts";

function invalid(field: string): never {
  throw new BatchError(400, `invalid consent record field: ${field}`);
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(field);
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string, max: number) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || !value.isWellFormed() || [...value].length > max) invalid(field);
  return value;
}

function categories(value: unknown, field: string): ConsentCategories {
  const flags = object(value, field);
  const { analytics, marketing, preferences, sale_of_data } = flags;
  if (Object.keys(flags).length !== 4 || typeof analytics !== "boolean" || typeof marketing !== "boolean"
    || typeof preferences !== "boolean" || typeof sale_of_data !== "boolean") invalid(field);
  return { analytics, marketing, preferences, sale_of_data };
}

function occurredAt(value: unknown, now: Date) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) invalid("occurred_at");
  let time: number;
  try { time = Temporal.Instant.from(value).epochMilliseconds; } catch { invalid("occurred_at"); }
  if (time < now.getTime() - MAX_AGE_MS || time > now.getTime() + MAX_SKEW_MS) invalid("occurred_at");
  return new Date(time);
}

function parseRecord(raw: Record<string, unknown>, now: Date) {
  const optional = (key: string, max: number) => raw[key] == null ? null : text(raw[key], key, max);
  function oneOf<const T extends string>(key: string, allowed: readonly T[]): T {
    return allowed.find((v) => raw[key] === v) ?? invalid(key);
  }
  const requestId = text(raw.request_id, "request_id", 36);
  if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(requestId)) invalid("request_id");
  if (typeof raw.gpc !== "boolean") invalid("gpc");
  const library = object(raw.library, "library");
  if (Object.keys(library).length !== 2) invalid("library");
  return {
    requestId, schema: oneOf("schema", ["archway.consent_record.v1"]), occurredAt: occurredAt(raw.occurred_at, now),
    shop: optional("shop", 255), tenant: optional("tenant", 255), clientId: optional("client_id", 128), customerId: optional("customer_id", 128),
    action: oneOf("action", ["accept_all", "reject_all", "custom", "withdraw", "load", "gpc"]),
    source: oneOf("source", ["banner", "api", "cookie", "default"]),
    categories: categories(raw.categories, "categories"), choice: raw.choice === null ? null : categories(raw.choice, "choice"),
    consentScope: oneOf("consent_scope", ["marketing", "analytics", "unknown", "denied"]),
    region: optional("region", 16), regionRule: text(raw.region_rule, "region_rule", 64),
    consentModel: oneOf("consent_model", ["opt-in", "opt-out"]), policyRevision: text(raw.policy_revision, "policy_revision", 64),
    gpc: raw.gpc, library: { name: text(library.name, "library.name", 64), version: text(library.version, "library.version", 64) },
  };
}

export async function recordConsent(c: Context, db: Db, now: Date, deploymentOrg?: string) {
  c.header("Cache-Control", "no-store");
  try {
    const body = await readBoundedText(c.req.raw, MAX_CONSENT_BYTES);
    if (body === null) throw new BatchError(413, "the body is too large");
    let value: unknown;
    try { value = JSON.parse(body); } catch { throw new BatchError(400, "the body must be JSON"); }
    const raw = object(value, "body");
    const token = c.req.header("X-Shopify-Storefront-Access-Token") ?? c.req.header("Shopify-Storefront-Private-Token") ?? raw.token;
    if (token !== undefined && typeof token !== "string") throw new BatchError(401, "invalid storefront access token");
    const orgId = await resolveDeploymentShop(db, { token, hostname: new URL(c.req.url).hostname, orgId: deploymentOrg });
    if (!orgId) throw new BatchError(401, "unknown shop");
    bindOrg(orgId);
    // Only org_id is server-verified. The beacon's customer_id, shop and tenant are client claims.
    const record = parseRecord(raw, now);
    const rows = await db.insert(consentRecords).values({ orgId, id: randomUUIDv7(), ...record })
      .onConflictDoNothing({ target: [consentRecords.orgId, consentRecords.requestId] }).returning({ id: consentRecords.id });
    // A retry may be the first response the browser receives.
    if (record.categories.analytics === false) {
      const secure = requestPublicOrigin(c.req.raw).startsWith("https://") ? "; Secure" : "";
      for (const name of ["_archway_cid", "_archway_cid_server", "archway_cid"]) {
        c.header("Set-Cookie", `${name}=; Path=/; Max-Age=0; SameSite=Lax${secure}`, { append: true });
      }
    }
    return c.json({ accepted: rows.length, duplicate: 1 - rows.length }, 202);
  } catch (error) {
    const refused = respondError(c, error);
    if (refused) return refused;
    throw error;
  }
}
