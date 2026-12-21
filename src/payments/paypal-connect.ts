import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomUUIDv7, timingSafeEqual } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { assertKnownKeys, uuid, WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { pgError } from "../checkout/db-errors.ts";
import { withTx, type Tx } from "../db/client.ts";
import {
  outbox, paymentAccounts as accounts, paymentMerchantAccounts as merchants, shopDomains,
  shops, paypalConnectStates as states,
} from "../db/schema.ts";
import { credentialOf, SHARED_TOKEN_ID } from "../governance/auth.ts";
import { personOnly } from "../governance/person-only.ts";
import { isOwnerPerson, type Params } from "../governance/port.ts";
import type { ExecCtx, Executors } from "../governance/run.ts";
import { requireSaleIndexes } from "./accounts.ts";
import { PayPalClient, type Integration } from "./paypal-client.ts";
import { invalidatePaymentRoutes } from "./events.ts";
import { paypalConnectConfig, paypalPartnerConfig } from "./paypal-connect-config.ts";
export { paypalConnectConfig, paypalConnectEnabled } from "./paypal-connect-config.ts";

type Config = ReturnType<typeof paypalConnectConfig>;
export type PayPalConnectOptions = { env?: NodeJS.ProcessEnv; fetch?: typeof fetch };
const context = new AsyncLocalStorage<PayPalConnectOptions & { actorId: string; state?: string; nonce?: string }>();
const call = { retries: 1, timeoutMs: 10_000 } as const;
type Partner = NonNullable<ReturnType<typeof paypalPartnerConfig>>;
function client(cfg: Partner) {
  const { env, fetch } = context.getStore() ?? {};
  return new PayPalClient({ ...cfg, env, fetch });
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const matches = (stored: string, digest: unknown) =>
  typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest) && /^[a-f0-9]{64}$/.test(stored)
  && timingSafeEqual(Buffer.from(stored), Buffer.from(digest));

function mode(params: Params) {
  if (typeof params.live !== "boolean") throw new WriteError(400, "live must be a boolean");
  return params.live;
}

function ownerEnv(ctx: ExecCtx) {
  if (ctx.requester.id === SHARED_TOKEN_ID || !isOwnerPerson(ctx.requester) || ctx.requester.orgId !== ctx.orgId) {
    throw new WriteError(403, "PayPal Connect requires a personal shop key");
  }
  return context.getStore()?.env;
}

function existingSellerConfig(ctx: ExecCtx, live: boolean) {
  const cfg = paypalPartnerConfig(live, ownerEnv(ctx));
  if (!cfg) throw new WriteError(503, "PayPal Connect is unavailable in this mode");
  return cfg;
}

function parseOrigin(origin: unknown) {
  const parsed = typeof origin === "string" && URL.parse(origin);
  if (!parsed || parsed.protocol !== "https:" || parsed.origin !== origin) throw new WriteError(400, "Invalid return origin");
  return parsed;
}

async function checkOrigin(tx: Tx, orgId: string, cfg: Config, origin: unknown) {
  const parsed = parseOrigin(origin);
  const env = context.getStore()?.env ?? process.env;
  if (origin === (env.ARCHWAY_ADMIN_ORIGIN || new URL(cfg.redirectUri).origin)) return parsed.origin;
  const [domain] = await tx.select().from(shopDomains).where(and(
    eq(shopDomains.orgId, orgId), eq(shopDomains.host, parsed.host), eq(shopDomains.verified, true),
  )).for("share");
  if (!domain) throw new WriteError(403, "Unverified return origin");
  return parsed.origin;
}

async function start(ctx: ExecCtx, params: Params) {
  const live = mode(params);
  const cfg = paypalConnectConfig(live, ownerEnv(ctx));
  const state = randomBytes(32).toString("base64url");
  const nonce = randomBytes(32).toString("base64url");
  const { orgId } = ctx;
  const expiresAt = await withTx(ctx.db, async tx => {
    const returnOrigin = await checkOrigin(tx, orgId, cfg, params.returnOrigin);
    const [row] = await tx.insert(states).values({
      orgId, id: ctx.requestId, actorKeyId: ctx.requester.id, stateSha256: hash(state), nonceSha256: hash(nonce),
      live, returnOrigin, expiresAt: sql`now() + interval '15 minutes'`,
    }).returning({ expiresAt: states.expiresAt });
    await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "payments/account_connection_started", payload: { live, requestId: ctx.requestId } });
    return row.expiresAt.toISOString();
  });
  const redirect = new URL(cfg.redirectUri);
  redirect.searchParams.set("state", state);
  const result = await client(cfg).createPartnerReferral({
    tracking_id: ctx.requestId,
    operations: [{
      operation: "API_INTEGRATION",
      api_integration_preference: {
        rest_api_integration: {
          integration_method: "PAYPAL", integration_type: "THIRD_PARTY",
          third_party_details: { features: ["PAYMENT", "REFUND", "ACCESS_MERCHANT_INFORMATION"] },
        },
      },
    }],
    products: ["PPCP"], legal_consents: [{ type: "SHARE_DATA_CONSENT", granted: true }],
    partner_config_override: { return_url: redirect.href },
  }, ctx.requestId, call);
  const action = result.ok && result.value.links.find(link => link?.rel === "action_url")?.href;
  const url = action && URL.parse(action);
  if (!url || url.username || url.password || url.origin !== (live ? "https://www.paypal.com" : "https://www.sandbox.paypal.com")) {
    throw new WriteError(502, "Could not create a PayPal referral");
  }
  return { status: 200 as const, body: { expiresAt }, once: { authorizeUrl: url.href, state, nonce } };
}

async function consume(ctx: ExecCtx, params: Params, live: boolean, cfg: Config) {
  const { orgId } = ctx;
  const invalid = new WriteError(409, "PayPal Connect authorization expired or invalid. Start again.");
  const input = context.getStore();
  if (!input?.state || !input.nonce || input.actorId !== ctx.requester.id ||
    !matches(hash(input.state), params.stateSha256) || !matches(hash(input.nonce), params.nonceSha256)) throw invalid;
  return withTx(ctx.db, async tx => {
    const origin = await checkOrigin(tx, orgId, cfg, params.returnOrigin);
    if (typeof params.stateSha256 !== "string" || typeof params.nonceSha256 !== "string") throw invalid;
    const [row] = await tx.update(states).set({ consumedAt: sql`clock_timestamp()` }).where(and(
      eq(states.orgId, orgId), eq(states.stateSha256, params.stateSha256), eq(states.nonceSha256, params.nonceSha256),
      eq(states.actorKeyId, ctx.requester.id), eq(states.live, live), eq(states.returnOrigin, origin),
      isNull(states.consumedAt), gt(states.expiresAt, sql`clock_timestamp()`),
    )).returning({ id: states.id });
    if (!row) throw invalid;
    return row.id;
  });
}

function capabilities(cfg: Partner, status: Integration) {
  const consent = Array.isArray(status.oauth_integrations) && status.oauth_integrations.some(entry =>
    Array.isArray(entry?.oauth_third_party) && entry.oauth_third_party.some(grant =>
      grant?.partner_client_id === cfg.clientId && Array.isArray(grant.scopes) &&
      grant.scopes.includes("https://uri.paypal.com/services/payments/payment/authcapture") &&
      grant.scopes.includes("https://uri.paypal.com/services/payments/refund")));
  const subscribed = Array.isArray(status.products) && status.products.some(p =>
    (p?.name === "PPCP" || p?.name === "PPCP_CUSTOM") && p.vetting_status === "SUBSCRIBED");
  const detailsSubmitted = status.primary_email_confirmed && subscribed;
  const accepting = consent && detailsSubmitted && status.payments_receivable;
  return { accepting, chargesEnabled: accepting, detailsSubmitted, capabilitiesSyncedAt: sql`now()`, updatedAt: sql`now()` };
}

const paypalRows = (orgId: string, live: boolean) =>
  and(eq(accounts.orgId, orgId), eq(accounts.paymentProvider, "paypal"), eq(accounts.live, live));
const byId = (orgId: string, id: string) => and(eq(accounts.orgId, orgId), eq(accounts.id, id));

async function attach(tx: Tx, ctx: ExecCtx, cfg: Config, verified: Integration) {
  const { orgId } = ctx;
  const { live } = cfg;
  const merchantRef = verified.merchant_id;
  const [shop] = await tx.select().from(shops).where(eq(shops.orgId, orgId)).for("update");
  const rows = await tx.select().from(accounts).where(paypalRows(orgId, live)).for("update");
  const reserved = rows.find(row => row.merchantRef === merchantRef);
  const conflict = new WriteError(409, "PayPal account or routing conflict");
  paypalConnectConfig(live, ownerEnv(ctx));
  const flags = capabilities(cfg, verified);
  if (!flags.accepting || !shop || shop.disabledAt || (reserved && reserved.authMode !== "oauth_partner") ||
    rows.some(row => !row.retiredAt)) throw conflict;
  await requireSaleIndexes(tx, "paypal");
  const accountId = reserved?.id ?? randomUUIDv7();
  if (reserved) {
    await tx.update(accounts).set({ ...flags, retiredAt: null }).where(byId(orgId, accountId));
    const children = await tx.update(merchants).set({ active: true }).where(and(
      eq(merchants.orgId, orgId), eq(merchants.providerAccountId, accountId), eq(merchants.externalRef, merchantRef),
    )).returning({ id: merchants.id });
    if (children.length !== 1) throw conflict;
  } else {
    await tx.insert(accounts).values({ orgId, id: accountId, paymentProvider: "paypal", merchantRef, authMode: "oauth_partner", live, ...flags });
    await tx.insert(merchants).values({ orgId, id: randomUUIDv7(), paymentProvider: "paypal", providerAccountId: accountId, externalRef: merchantRef, isDefault: true });
  }
  const primary = live && (shop.defaultPaymentProvider === null || shop.defaultPaymentProvider === "paypal");
  const wallet = live && (shop.walletPaymentProvider === "paypal" || (!primary && !shop.walletPaymentProvider));
  if (primary || wallet) await tx.update(shops).set({
    defaultPaymentProvider: primary ? "paypal" : undefined,
    defaultPaymentAccountId: primary ? accountId : undefined,
    walletPaymentProvider: wallet ? "paypal" : undefined,
    walletPaymentAccountId: wallet ? accountId : undefined,
  }).where(eq(shops.orgId, orgId));
  const body = { accountId, merchantRef, live, accepting: flags.accepting };
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "payments/account_connected", payload: body });
  return body;
}

async function complete(ctx: ExecCtx, params: Params) {
  const live = mode(params);
  const cfg = paypalConnectConfig(live, ownerEnv(ctx));
  const tracking = await consume(ctx, params, live, cfg);
  if (typeof params.merchantId !== "string") throw new WriteError(400, "Invalid seller");
  const api = client(cfg);
  const seller = await api.sellerByTrackingId(cfg.partnerMerchantId, tracking, call);
  if (!seller.ok || seller.value.merchant_id !== params.merchantId) throw new WriteError(409, "PayPal referral did not match");
  const result = await api.getMerchantIntegrationStatus(cfg.partnerMerchantId, seller.value.merchant_id, call);
  if (!result.ok || result.value.tracking_id !== tracking) throw new WriteError(409, "PayPal seller could not be verified");
  try {
    const body = await withTx(ctx.db, tx => attach(tx, ctx, cfg, result.value));
    invalidatePaymentRoutes(ctx.orgId);
    return { status: 200 as const, body };
  } catch (error) {
    if (pgError(error)?.code === "23505") throw new WriteError(409, "PayPal account already reserved");
    throw error;
  }
}

async function verify(ctx: ExecCtx, params: Params) {
  const { orgId } = ctx;
  const live = mode(params);
  const cfg = existingSellerConfig(ctx, live);
  const accountId = uuid(params.accountId, "accountId");
  const filter = and(paypalRows(orgId, live), eq(accounts.id, accountId), eq(accounts.authMode, "oauth_partner"), isNull(accounts.retiredAt));
  const [row] = await ctx.db.select({ merchantRef: accounts.merchantRef, version: sql<string>`xmin::text` }).from(accounts).where(filter);
  if (!row) throw new WriteError(409, "Connection changed");
  const { merchantRef } = row;
  const result = await client(cfg).getMerchantIntegrationStatus(cfg.partnerMerchantId, merchantRef, call);
  if (!result.ok && result.error.kind === "retryable") throw new WriteError(502, "Could not verify PayPal status");
  const flags = result.ok ? capabilities(cfg, result.value) : {
    accepting: false, chargesEnabled: false, detailsSubmitted: false, capabilitiesSyncedAt: sql`now()`, updatedAt: sql`now()`,
  };
  const changed = await ctx.db.update(accounts).set(flags)
    .where(and(filter, eq(accounts.merchantRef, merchantRef), sql`xmin::text = ${row.version}`)).returning({ id: accounts.id });
  if (!changed.length) throw new WriteError(409, "Connection changed. Verify again.");
  invalidatePaymentRoutes(orgId);
  return { status: 200 as const, body: { accountId, live, accepting: flags.accepting } };
}

async function disconnect(ctx: ExecCtx, params: Params) {
  const { orgId } = ctx;
  const live = mode(params);
  existingSellerConfig(ctx, live);
  const id = uuid(params.accountId, "accountId");
  const filter = and(paypalRows(orgId, live), eq(accounts.id, id), eq(accounts.authMode, "oauth_partner"), isNull(accounts.retiredAt));
  const body = await withTx(ctx.db, async tx => {
    const [row] = await tx.select().from(accounts).where(filter).for("update");
    if (!row || (row.lastDisconnectedAt?.toISOString() ?? null) !== params.previousDisconnect) throw new WriteError(409, "Connection changed");
    await tx.update(accounts).set({
      accepting: false, chargesEnabled: false, retiredAt: sql`now()`, lastDisconnectedAt: sql`now()`, updatedAt: sql`now()`,
    }).where(filter);
    const payload = { accountId: id, merchantRef: row.merchantRef, live };
    await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "payments/account_disconnected", payload });
    return payload;
  });
  invalidatePaymentRoutes(orgId);
  return { status: 200 as const, body };
}

export const paypalConnectExecutors: Executors = {
  "cm.payments.paypal_connect.start": personOnly("start PayPal Connect", start),
  "cm.payments.paypal_connect.complete": personOnly("complete PayPal Connect", complete),
  "cm.payments.paypal_connect.verify": personOnly("verify PayPal status", verify),
  "cm.payments.paypal_connect.disconnect": personOnly("disconnect PayPal", disconnect),
};

export function registerPayPalConnectRoutes(app: Hono, kit: AdminKit, options: PayPalConnectOptions = {}) {
  const path = `${kit.org}/payments/paypal-connect`;
  app.use(`${path}/*`, async (c, next) => {
    const { actor, sharedToken } = credentialOf(c);
    if (sharedToken || !isOwnerPerson(actor)) return c.json({ error: "A personal shop key is required" }, 403);
    if (!c.req.header("Idempotency-Key")) return c.json({ error: "Idempotency-Key is required" }, 400);
    return context.run({ ...options, actorId: actor.id }, next);
  });
  app.post(`${path}/start`, kit.write("cm.payments.paypal_connect.start", async (_, body) => {
    assertKnownKeys(body, ["live", "returnOrigin"]);
    return { live: mode(body), returnOrigin: parseOrigin(body.returnOrigin).origin };
  }));
  app.post(`${path}/complete`, kit.write("cm.payments.paypal_connect.complete", async (_, body) => {
    assertKnownKeys(body, ["live", "returnOrigin", "state", "nonce", "merchantId"]);
    const { state, nonce, merchantId, returnOrigin } = body;
    const input = context.getStore();
    if (!input || typeof state !== "string" || !state || typeof nonce !== "string" || !nonce ||
      typeof merchantId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(merchantId)) {
      throw new WriteError(400, "state, nonce and merchantId are required");
    }
    input.state = state;
    input.nonce = nonce;
    return { live: mode(body), returnOrigin: parseOrigin(returnOrigin).origin, stateSha256: hash(state), nonceSha256: hash(nonce), merchantId };
  }, { action: "cm.payments.paypal_connect.complete", matches: () => false }));
  async function activeConnection(orgId: string, body: Params) {
    assertKnownKeys(body, ["live", "accountId"]);
    const live = mode(body);
    const [account] = await kit.db.select().from(accounts).where(and(paypalRows(orgId, live), isNull(accounts.retiredAt), eq(accounts.authMode, "oauth_partner")));
    if (!account || (body.accountId !== undefined && account.id !== body.accountId)) throw new WriteError(409, "No matching PayPal connection");
    return { live, account };
  }
  app.post(`${path}/verify`, kit.write("cm.payments.paypal_connect.verify", async (orgId, body) => {
    const { live, account } = await activeConnection(orgId, body);
    return { live, accountId: account.id };
  }));
  app.post(`${path}/disconnect`, kit.write("cm.payments.paypal_connect.disconnect", async (orgId, body) => {
    const { live, account } = await activeConnection(orgId, body);
    return { live, accountId: account.id, previousDisconnect: account.lastDisconnectedAt?.toISOString() ?? null };
  }, {
    action: "cm.payments.paypal_connect.disconnect",
    matches: (stored, body) => Object.keys(body).every(key => key === "live" || key === "accountId") &&
      stored.live === body.live && (body.accountId === undefined || stored.accountId === body.accountId),
  }));
}
