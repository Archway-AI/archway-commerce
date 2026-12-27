// The database side of sign-in: customers, one-time codes, authorization codes and tokens. Secrets (codes and tokens) are stored as
// hashes only. Every function takes a Db or Tx and decides nothing about HTTP.
import { randomInt, randomUUID, randomUUIDv7 } from "node:crypto";
import { and, count, desc, eq, gt, isNull, ne, or, sql } from "drizzle-orm";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import { allocateLegacyIdsInTx } from "../db/shop-counters.ts";
import { withOrg } from "../db/org-scope.ts";
import { customerClientOrg, customerTokenOrg } from "../db/preorg.ts";
import { authCodes, carts, customerAccountClients, customerTokens, customers, loginCodes, orders } from "../db/schema.ts";
import { customerPayload, queueCustomerEvent } from "./events.ts";
import { mac, randomToken, sha256 } from "./crypto.ts";

export type Customer = typeof customers.$inferSelect;

export const LOGIN_CODE_TTL_MS = 10 * 60_000;
export const LOGIN_CODE_MAX_ATTEMPTS = 5;
/** At most this many codes per address in `LOGIN_CODE_WINDOW_MS`: a mailbox cannot be flooded through this form. */
export const LOGIN_CODES_PER_WINDOW = 5;
export const LOGIN_CODE_WINDOW_MS = 10 * 60_000;
export const AUTH_CODE_TTL_MS = 60_000;
export const ACCESS_TTL_SECONDS = 3600;
export const REFRESH_TTL_MS = 90 * 24 * 3600_000;

export const normalizeEmail = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@<>,;"()[\]\\]+@[^\s@<>,;"()[\]\\]+\.[^\s@<>,;"()[\]\\]+$/.test(email) ? email : null;
};

/** Takes the next Shopify-style legacy id from the shop's counters (src/db/shop-counters.ts). Holds the counter row until the transaction ends. */
export async function allocateLegacyId(tx: Tx, orgId: string): Promise<bigint> {
  const ids = await allocateLegacyIdsInTx(tx, orgId, 1);
  if (!ids) throw new Error(`Shop ${orgId} does not exist`);
  return ids[0];
}

export async function findClient(db: Queryable, clientId: string) {
  const orgId = await customerClientOrg(db, clientId);
  if (!orgId) return undefined;
  const [client] = await withOrg(orgId, () => db.select().from(customerAccountClients)
    .where(and(eq(customerAccountClients.orgId, orgId), eq(customerAccountClients.clientId, clientId))));
  return client;
}

// ---- customers ----------------------------------------------------------------------------------------

/**
 * Signs `email` in after its code was proven: the customer row for that address is found or made, and its email is marked verified.
 * A guest who paid before has that row already, so their orders (which point at it) are the account's orders from this moment.
 */
export async function signInCustomer(tx: Tx, orgId: string, email: string, now: Date): Promise<{ customer: Customer; created: boolean; linkedOrders: number }> {
  // Verification changes no key. Both lookups must coexist with holders.ts FOR KEY SHARE,
  // especially after a lost insert when we hold the counters a draft completion needs.
  let [customer] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.email, email))).for("no key update");
  let created = false;
  if (!customer) {
    // Another writer may make this address's customer at the same moment: a sign-in, or a paid order, which takes its legacy ids from a block
    // preallocated before its transaction and so is not serialized with this one by the counter row (src/db/shop-counters.ts). The insert
    // yields to the row that won (waiting for its commit) and the sign-in takes that row.
    const legacyId = await allocateLegacyId(tx, orgId);
    [customer] = await tx.insert(customers).values({ orgId, id: randomUUIDv7(), legacyId, email, createdAt: now, updatedAt: now })
      .onConflictDoNothing({ target: [customers.orgId, customers.email] }).returning();
    if (customer) {
      created = true;
      await queueCustomerEvent(tx, orgId, "customers/create", customerPayload(customer));
    } else {
      [customer] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.email, email))).for("no key update");
      // The winner no longer holds the address (an erasure or an email change committed in between): the same sign-in sent again makes it afresh.
      if (!customer) throw new Error(`The customer for this address changed while signing in to shop ${orgId}; try again`);
    }
  }
  const [linked] = await tx.select({ n: count() }).from(orders).where(and(eq(orders.orgId, orgId), eq(orders.customerId, customer.id)));
  const linkedOrders = Number(linked?.n ?? 0);
  if (!customer.emailVerifiedAt) {
    [customer] = await tx.update(customers).set({ emailVerifiedAt: now, updatedAt: now, version: sql`${customers.version} + 1` })
      .where(and(eq(customers.orgId, orgId), eq(customers.id, customer.id))).returning();
    await queueCustomerEvent(tx, orgId, "customers/enable", { ...customerPayload(customer), linked_orders: linkedOrders });
  }
  return { customer, created, linkedOrders };
}

// ---- one-time codes -----------------------------------------------------------------------------------

export class TooManyCodes extends Error {}

/** A new six-digit code for `email`. Earlier unused codes for it stop working. Throws TooManyCodes past the window's limit. */
export async function issueLoginCode(db: Db, secret: string, orgId: string, email: string, now: Date): Promise<string> {
  return withTx(db, async (tx) => {
    // One lock per address: concurrent requests count and insert one after another.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`login-code:${orgId}:${email}`}, 0))`);
    const since = new Date(now.getTime() - LOGIN_CODE_WINDOW_MS);
    const [recent] = await tx.select({ n: count() }).from(loginCodes)
      .where(and(eq(loginCodes.orgId, orgId), eq(loginCodes.email, email), gt(loginCodes.createdAt, since)));
    if (Number(recent?.n ?? 0) >= LOGIN_CODES_PER_WINDOW) throw new TooManyCodes();
    await tx.update(loginCodes).set({ consumedAt: now })
      .where(and(eq(loginCodes.orgId, orgId), eq(loginCodes.email, email), isNull(loginCodes.consumedAt)));
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    await tx.insert(loginCodes).values({
      orgId, id: randomUUIDv7(), email, codeSha256: mac(secret, "login-code", `${email}:${code}`),
      expiresAt: new Date(now.getTime() + LOGIN_CODE_TTL_MS), createdAt: now,
    });
    return code;
  }, { orgId });
}

export type CodeResult = "ok" | "wrong" | "expired";

/** Checks a typed code. A wrong guess counts against the code; the fifth wrong guess (or the clock) retires it. */
export async function checkLoginCode(db: Db, secret: string, orgId: string, email: string, code: string, now: Date): Promise<CodeResult> {
  return withTx(db, async (tx) => {
    const [row] = await tx.select().from(loginCodes)
      .where(and(eq(loginCodes.orgId, orgId), eq(loginCodes.email, email), isNull(loginCodes.consumedAt)))
      .orderBy(desc(loginCodes.createdAt)).limit(1).for("update");
    if (!row || row.expiresAt <= now || row.attempts >= LOGIN_CODE_MAX_ATTEMPTS) return "expired";
    if (mac(secret, "login-code", `${email}:${code}`) !== row.codeSha256) {
      const attempts = row.attempts + 1;
      await tx.update(loginCodes).set({ attempts, ...(attempts >= LOGIN_CODE_MAX_ATTEMPTS ? { consumedAt: now } : {}) })
        .where(and(eq(loginCodes.orgId, orgId), eq(loginCodes.id, row.id)));
      return "wrong";
    }
    await tx.update(loginCodes).set({ consumedAt: now }).where(and(eq(loginCodes.orgId, orgId), eq(loginCodes.id, row.id)));
    return "ok";
  }, { orgId });
}

// ---- authorization codes and tokens -------------------------------------------------------------------

export type AuthRequest = { clientId: string; redirectUri: string; codeChallenge: string; nonce: string | null; scope: string };

export async function createAuthCode(tx: Tx, orgId: string, customerId: string, request: AuthRequest, now: Date): Promise<string> {
  const code = randomToken("shac");
  await tx.insert(authCodes).values({
    orgId, id: randomUUIDv7(), codeSha256: sha256(code), clientId: request.clientId, customerId, redirectUri: request.redirectUri,
    codeChallenge: request.codeChallenge, nonce: request.nonce, scope: request.scope, expiresAt: new Date(now.getTime() + AUTH_CODE_TTL_MS), createdAt: now,
  });
  return code;
}

/**
 * Marks the code used and returns its row, or null when it is unknown to shop `orgId`, used, expired, or was issued to another client or redirect
 * URI. Another shop's code is unknown here and stays unspent.
 */
export async function consumeAuthCode(tx: Tx, orgId: string, code: string, clientId: string, redirectUri: string, now: Date) {
  const [row] = await tx.select().from(authCodes).where(and(eq(authCodes.orgId, orgId), eq(authCodes.codeSha256, sha256(code)))).for("update");
  if (!row || row.consumedAt || row.expiresAt <= now) return null;
  // Presenting a code once, to the wrong client, still spends it: a leaked code is worth one try.
  await tx.update(authCodes).set({ consumedAt: now }).where(and(eq(authCodes.orgId, row.orgId), eq(authCodes.id, row.id)));
  return row.clientId === clientId && row.redirectUri === redirectUri ? row : null;
}

export type IssuedTokens = { accessToken: string; refreshToken: string; expiresIn: number; sessionId: string; orgId: string; customerId: string; scope: string };

export async function issueTokens(tx: Tx, orgId: string, customerId: string, clientId: string, now: Date, scope: string, sessionId: string = randomUUID()): Promise<IssuedTokens> {
  const accessToken = randomToken("shcat");
  const refreshToken = randomToken("shcrt");
  await tx.insert(customerTokens).values({
    orgId, id: randomUUIDv7(), sessionId, customerId, clientId, scope, accessSha256: sha256(accessToken), refreshSha256: sha256(refreshToken),
    accessExpiresAt: new Date(now.getTime() + ACCESS_TTL_SECONDS * 1000), refreshExpiresAt: new Date(now.getTime() + REFRESH_TTL_MS), createdAt: now,
  });
  return { accessToken, refreshToken, expiresIn: ACCESS_TTL_SECONDS, sessionId, orgId, customerId, scope };
}

/**
 * Trades a refresh token for a new pair and retires the old one. A token that was already traded in is a replay: the whole session is
 * revoked (the holder of the old token and the holder of the new one cannot both be the shopper) and nothing is issued.
 */
export async function refreshTokens(db: Db, refreshToken: string, clientId: string, now: Date, orgId?: string): Promise<IssuedTokens | null> {
  let replayed: { orgId: string; sessionId: string } | null = null;
  const issued = await withTx(db, async (tx) => {
    const [row] = await tx.select().from(customerTokens).where(eq(customerTokens.refreshSha256, sha256(refreshToken))).for("update");
    if (!row || row.clientId !== clientId) return null;
    if (row.revokedAt) {
      replayed = { orgId: row.orgId, sessionId: row.sessionId };
      return null;
    }
    if (row.refreshExpiresAt <= now) return null;
    const [customer] = await tx.select({ redactedAt: customers.redactedAt }).from(customers).where(and(eq(customers.orgId, row.orgId), eq(customers.id, row.customerId)));
    if (!customer || customer.redactedAt) return null;
    await tx.update(customerTokens).set({ revokedAt: now }).where(and(eq(customerTokens.orgId, row.orgId), eq(customerTokens.id, row.id)));
    return issueTokens(tx, row.orgId, row.customerId, row.clientId, now, row.scope, row.sessionId);
  }, orgId ? { orgId } : undefined);
  const replay = replayed as { orgId: string; sessionId: string } | null;
  if (replay) await withTx(db, (tx) => revokeSession(tx, replay.orgId, replay.sessionId, now), { orgId: replay.orgId });
  return issued;
}

export async function revokeSession(db: Queryable, orgId: string, sessionId: string, now: Date) {
  await db.update(customerTokens).set({ revokedAt: now })
    .where(and(eq(customerTokens.orgId, orgId), eq(customerTokens.sessionId, sessionId), isNull(customerTokens.revokedAt)));
  await db.update(carts).set({
    verifiedCustomerId: null, verifiedSessionId: null, billingAddress: null, useStoreCredit: false,
    updatedAt: now, version: sql`${carts.version} + 1`,
  }).where(and(eq(carts.orgId, orgId), eq(carts.verifiedSessionId, sessionId), ne(carts.status, "completed")));
}

/** The session a client's access or refresh token belongs to, or null when the token is unknown or was issued to another client or shop. */
export async function sessionOfToken(db: Queryable, orgId: string, clientId: string, token: string): Promise<string | null> {
  const hash = sha256(token);
  const [row] = await db.select({ sessionId: customerTokens.sessionId }).from(customerTokens)
    .where(and(eq(customerTokens.orgId, orgId), eq(customerTokens.clientId, clientId), isNull(customerTokens.revokedAt), or(eq(customerTokens.accessSha256, hash), eq(customerTokens.refreshSha256, hash)))).limit(1);
  return row?.sessionId ?? null;
}

export type Principal = { orgId: string; customerId: string; clientId: string; sessionId: string; scope: string };

/** The customer an access token belongs to, or null when it is unknown, revoked, expired, or its customer was redacted. */
export async function principalOf(db: Queryable, accessToken: string, now: Date, asked?: string): Promise<(Principal & { email: string }) | null> {
  const orgId = asked ?? await customerTokenOrg(db, sha256(accessToken));
  if (!orgId) return null;
  const [row] = await withOrg(orgId, () => db.select({
    orgId: customerTokens.orgId, customerId: customerTokens.customerId, clientId: customerTokens.clientId, sessionId: customerTokens.sessionId, scope: customerTokens.scope,
    email: customers.email, revokedAt: customerTokens.revokedAt, expiresAt: customerTokens.accessExpiresAt, redactedAt: customers.redactedAt,
  }).from(customerTokens).innerJoin(customers, and(eq(customers.orgId, customerTokens.orgId), eq(customers.id, customerTokens.customerId)))
    .where(and(eq(customerTokens.accessSha256, sha256(accessToken)), eq(customerTokens.orgId, orgId))));
  if (!row || row.revokedAt || row.expiresAt <= now || row.redactedAt) return null;
  return { orgId: row.orgId, customerId: row.customerId, clientId: row.clientId, sessionId: row.sessionId, scope: row.scope, email: row.email };
}

/** Verifies a customer access token for one shop; returns its principal only when it belongs to `orgId`. */
export async function verifiedCustomerSession(db: Queryable, orgId: string, accessToken: string, now: Date): Promise<(Principal & { email: string }) | null> {
  return principalOf(db, accessToken, now, orgId);
}
