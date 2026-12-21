// OAuth clients of the Customer Account API: one per storefront. Registering one is an admin action, `cm.customer_account.register_client`.
import { randomBytes, randomUUIDv7 } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import { WriteError } from "../admin/input.ts";
import { customerAccountClients } from "../db/schema.ts";
import { sha256 } from "./crypto.ts";
import { queueCustomerEvent } from "./events.ts";

/** An https address, or http only for this machine. A path and query are allowed; a fragment and credentials are not. */
export function validRedirectUri(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    return (url.protocol === "https:" || (url.protocol === "http:" && local)) && !url.hash && !url.username && !url.password;
  } catch {
    return false;
  }
}

export type ClientInput = { redirectUris: unknown; clientId?: unknown; clientSecret?: unknown; public?: unknown; scopes?: unknown };

/** What a request to register a client comes to once it is checked. A secret the caller chose is kept only as its hash, so a stored request never holds one. */
export type ClientPlan = { clientId: string | null; secretSha256: string | null; public: boolean; redirectUris: string[]; scopes: string[] };

/**
 * The shop's number in `/authentication/{id}`: a stable number made from the last 48 bits of the shop's id. The sign-in server serves a client only under its own
 * shop's number, so the `iss` of an authorization response (RFC 9207) always names the client's shop.
 */
export const shopNumber = (orgId: string): string => BigInt(`0x${orgId.replace(/-/g, "").slice(-12)}`).toString();

/** The scope that opens the Customer Accounts MCP server (/customer/api/mcp). */
export const MCP_SCOPE = "customer-account-mcp-api:full";
/** The UCP scope that lets a platform read the buyer's own orders through Order MCP get_order. */
export const UCP_ORDER_SCOPE = "dev.ucp.shopping.order:read";
/** What a client may be granted. `openid` is always part of it. */
export const ALL_SCOPES = ["openid", "email", "customer-account-api:full", MCP_SCOPE, UCP_ORDER_SCOPE] as const;
/**
 * What a client registered without naming scopes gets. The agent-facing scopes are never in it: an agent reaches a buyer's orders only when the merchant
 * registered that client for the scope on purpose.
 */
export const DEFAULT_SCOPES = ["openid", "email", "customer-account-api:full"] as const;
/** The scope that opens the account API. A token without it is a sign-in and nothing more. */
export const ACCOUNT_SCOPE = "customer-account-api:full";

export function parseScopes(value: unknown): string[] {
  if (value === undefined || value === null) return [...DEFAULT_SCOPES];
  if (!Array.isArray(value) || !value.every((s) => (ALL_SCOPES as readonly string[]).includes(s as string)) || !value.includes("openid")) {
    throw new WriteError(400, `scopes must be a list of ${ALL_SCOPES.join(", ")} that includes openid`);
  }
  return ALL_SCOPES.filter((s) => value.includes(s));
}

export function parseRedirectUris(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 20 || !value.every(validRedirectUri)) {
    throw new WriteError(400, "redirectUris must be a list of 1 to 20 https addresses (http only for localhost)");
  }
  return [...new Set(value as string[])];
}

const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** Reads a stored plan back, and refuses one that planClient would not have made. */
export function checkedPlan(raw: unknown): ClientPlan {
  const plan = (raw ?? {}) as Partial<Record<keyof ClientPlan, unknown>>;
  const redirectUris = parseRedirectUris(plan.redirectUris);
  if (plan.clientId !== null && (typeof plan.clientId !== "string" || !CLIENT_ID.test(plan.clientId))) throw new WriteError(400, "clientId must be 8 to 64 letters, digits, - or _");
  if (plan.secretSha256 !== null && (typeof plan.secretSha256 !== "string" || !/^[0-9a-f]{64}$/.test(plan.secretSha256))) throw new WriteError(400, "the client's secret hash is not a sha-256 hash");
  return { clientId: plan.clientId as string | null, secretSha256: plan.secretSha256 as string | null, public: plan.public === true, redirectUris, scopes: parseScopes(plan.scopes) };
}

/** Checks a request to register a client. `clientId` and `clientSecret` may be given, for a local seed; otherwise they are generated when the client is made. */
export function planClient(input: ClientInput): ClientPlan {
  const redirectUris = parseRedirectUris(input.redirectUris);
  if (input.clientId !== undefined && (typeof input.clientId !== "string" || !CLIENT_ID.test(input.clientId))) throw new WriteError(400, "clientId must be 8 to 64 letters, digits, - or _");
  const isPublic = input.public === true;
  if (!isPublic && input.clientSecret !== undefined && (typeof input.clientSecret !== "string" || input.clientSecret.length < 16 || input.clientSecret.length > 128)) {
    throw new WriteError(400, "clientSecret must be 16 to 128 characters");
  }
  return {
    clientId: (input.clientId as string | undefined) ?? null, public: isPublic, redirectUris, scopes: parseScopes(input.scopes),
    secretSha256: isPublic || input.clientSecret === undefined ? null : sha256(input.clientSecret as string),
  };
}

/**
 * Creates a client and returns its id and, when it was given none and is not public, the secret it generated (shown once; only its hash is kept).
 * A secret the caller chose is not returned.
 */
export async function createClient(tx: Tx, orgId: string, plan: ClientPlan): Promise<{ clientId: string; clientSecret: string | null; redirectUris: string[] }> {
  const clientId = plan.clientId ?? `shp_${randomBytes(16).toString("hex")}`;
  const [existing] = await tx.select({ orgId: customerAccountClients.orgId }).from(customerAccountClients).where(eq(customerAccountClients.clientId, clientId));
  if (existing) throw new WriteError(409, "A client with that id already exists");
  const generated = plan.public || plan.secretSha256 !== null ? null : randomBytes(32).toString("base64url");
  await tx.insert(customerAccountClients).values({
    orgId, id: randomUUIDv7(), clientId, clientSecretSha256: plan.public ? null : (plan.secretSha256 ?? sha256(generated!)), redirectUris: plan.redirectUris,
    scopes: plan.scopes.join(" "),
  });
  await queueCustomerEvent(tx, orgId, "customer_account_clients/create", { client_id: clientId, redirect_uris: plan.redirectUris, public: plan.public, scopes: plan.scopes });
  return { clientId, clientSecret: generated, redirectUris: plan.redirectUris };
}

/** Registers a client outside governance: the local seed and the tests. The secret it returns is the one given or generated. */
export async function registerClient(db: Db, orgId: string, input: ClientInput): Promise<{ clientId: string; clientSecret: string | null; redirectUris: string[] }> {
  const plan = planClient(input);
  const made = await withTx(db, (tx) => createClient(tx, orgId, plan), { orgId });
  return { ...made, clientSecret: plan.public ? null : typeof input.clientSecret === "string" ? input.clientSecret : made.clientSecret };
}

export async function updateClientRedirects(tx: Tx, orgId: string, clientId: string, redirectUris: string[]): Promise<string[]> {
  const updated = await tx.update(customerAccountClients).set({ redirectUris })
    .where(and(eq(customerAccountClients.orgId, orgId), eq(customerAccountClients.clientId, clientId))).returning({ id: customerAccountClients.id });
  if (updated.length === 0) throw new WriteError(404, "client not found");
  await queueCustomerEvent(tx, orgId, "customer_account_clients/update", { client_id: clientId, redirect_uris: redirectUris });
  return redirectUris;
}
