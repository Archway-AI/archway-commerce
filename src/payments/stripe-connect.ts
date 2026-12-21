import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomUUIDv7, timingSafeEqual } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { Hono } from "hono";
import type Stripe from "stripe";
import { stripeConnectOAuth } from "../checkout/stripe.ts";
import { assertKnownKeys, uuid, WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { pgError } from "../checkout/db-errors.ts";
import { stripeConnectAccount } from "../db/preorg.ts";
import { withTx, type Tx } from "../db/client.ts";
import {
  outbox, paymentAccounts as accounts, paymentMerchantAccounts as merchants, shopDomains,
  shops, stripeConnectStates as states,
} from "../db/schema.ts";
import { credentialOf, SHARED_TOKEN_ID } from "../governance/auth.ts";
import { personOnly } from "../governance/person-only.ts";
import type { Params } from "../governance/port.ts";
import type { ExecCtx, Executors } from "../governance/run.ts";
import { enqueueConnectDomains } from "./connect-domains.ts";
import { invalidatePaymentRoutes } from "./events.ts";
import { connectConfig } from "./stripe-connect-config.ts";
export { connectConfig, connectEnabled } from "./stripe-connect-config.ts";

type Config = ReturnType<typeof connectConfig>;
type Capabilities = Pick<Stripe.Account, "id" | "charges_enabled" | "payouts_enabled" | "details_submitted">;
export type ConnectOAuth = {
  token(input: { grant_type: "authorization_code"; code: string }): Promise<{ stripe_user_id?: string; livemode?: boolean }>;
  retrieve(id: string, opts: { stripeAccount: string }): Promise<Capabilities>;
  deauthorize(input: { client_id: string; stripe_user_id: string }): Promise<{ stripe_user_id: string }>;
};
export type ConnectOptions = { env?: NodeJS.ProcessEnv; oauth?: (secretKey: string) => ConnectOAuth };
const context = new AsyncLocalStorage<ConnectOptions & { code?: string; actorId: string }>();
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const matches = (stored: string, digest: unknown) =>
  typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest) && /^[a-f0-9]{64}$/.test(stored)
  && timingSafeEqual(Buffer.from(stored), Buffer.from(digest));

function oauth({ secretKey }: Config): ConnectOAuth {
  const factory = context.getStore()?.oauth;
  return (factory ?? stripeConnectOAuth)(secretKey);
}

function mode(params: Params) {
  if (typeof params.live !== "boolean") throw new WriteError(400, "live must be a boolean");
  return params.live;
}

function config(ctx: ExecCtx, live: boolean) {
  if (ctx.requester.id === SHARED_TOKEN_ID || ctx.requester.app || ctx.requester.orgId !== ctx.orgId) {
    throw new WriteError(403, "Stripe Connect requires a personal shop key");
  }
  return connectConfig(live, context.getStore()?.env);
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
  const cfg = config(ctx, live);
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
  const url = new URL("https://connect.stripe.com/oauth/authorize");
  url.search = new URLSearchParams({ response_type: "code", scope: "read_write", client_id: cfg.clientId, redirect_uri: cfg.redirectUri, state }).toString();
  return { status: 200 as const, body: { expiresAt }, once: { authorizeUrl: url.href, state, nonce } };
}

async function consume(ctx: ExecCtx, params: Params, live: boolean, cfg: Config) {
  const { orgId } = ctx;
  const invalid = new WriteError(409, "Stripe Connect authorization expired or invalid. Start again.");
  const input = context.getStore();
  if (!input?.code || input.actorId !== ctx.requester.id || !matches(hash(input.code), params.codeSha256)) throw invalid;
  await withTx(ctx.db, async tx => {
    const origin = await checkOrigin(tx, orgId, cfg, params.returnOrigin);
    if (typeof params.stateSha256 !== "string") throw invalid;
    const [row] = await tx.select().from(states).where(and(
      eq(states.orgId, orgId), eq(states.stateSha256, params.stateSha256), isNull(states.consumedAt),
      gt(states.expiresAt, sql`clock_timestamp()`),
    )).for("update");
    if (!row || row.actorKeyId !== ctx.requester.id || row.live !== live || row.returnOrigin !== origin ||
      !matches(row.stateSha256, params.stateSha256) || !matches(row.nonceSha256, params.nonceSha256)) throw invalid;
    await tx.update(states).set({ consumedAt: sql`now()` }).where(and(eq(states.orgId, orgId), eq(states.id, row.id)));
  });
  return input.code;
}

async function exchange(cfg: Config, live: boolean, code: string) {
  try {
    const port = oauth(cfg);
    const { stripe_user_id: id, livemode } = await port.token({ grant_type: "authorization_code", code });
    if (livemode === live && id && /^acct_[A-Za-z0-9]+$/.test(id)) {
      const account = await port.retrieve(id, { stripeAccount: id });
      if (account.id === id && [account.charges_enabled, account.payouts_enabled, account.details_submitted].every(v => typeof v === "boolean")) {
        return account;
      }
    }
  } catch {
    throw new WriteError(502, "Stripe authorization could not be verified. Start again.");
  }
  throw new WriteError(409, "Unexpected Stripe account or mode");
}

async function requireBackfill(tx: Tx, orgId: string) {
  const { rows } = await tx.execute(sql`
    select exists (
      select from base.cm__orders where org_id = ${orgId} and (provider_account_id is null or merchant_account_id is null)
        and (payment_provider = 'stripe' or (payment_provider is null and not manual_payment and source is distinct from 'shopify'
          and (stripe_payment_intent_id is not null or stripe_invoice_id is not null or stripe_charge_id is not null
            or stripe_checkout_session_id !~ '^(manual[:_]|free_|gift_|draft_|shopify:|synthetic[:_])')))
      union all
      select from base.cm__checkouts where org_id = ${orgId} and (provider_account_id is null or merchant_account_id is null)
        and (payment_provider = 'stripe' or (payment_provider is null and stripe_session_id !~ '^(free_|manual_|shopify:|gift_|invoice:)'))
    ) as gaps,
    (select count(*) from pg_catalog.pg_index
      where indexrelid in (to_regclass('base.cm__provider_sale_payment_once'), to_regclass('base.cm__provider_sale_session_once'))
        and indrelid = 'base.cm__payment_transactions'::regclass and indisvalid and indisready and indisunique) = 2 as ready
  `);
  if (rows[0]?.gaps || !rows[0]?.ready) throw new WriteError(409, "Reconcile Stripe history and sale indexes before switching");
}

const stripeRows = (orgId: string, live: boolean) =>
  and(eq(accounts.orgId, orgId), eq(accounts.paymentProvider, "stripe"), eq(accounts.live, live));
const byId = (orgId: string, id: string) => and(eq(accounts.orgId, orgId), eq(accounts.id, id));

async function attach(tx: Tx, ctx: ExecCtx, live: boolean, verified: Capabilities) {
  const { orgId } = ctx;
  const merchantRef = verified.id;
  const [shop] = await tx.select().from(shops).where(eq(shops.orgId, orgId)).for("update");
  const rows = await tx.select().from(accounts).where(stripeRows(orgId, live)).for("update");
  const reserved = rows.find(row => row.merchantRef === merchantRef);
  const active = rows.find(row => !row.retiredAt);
  const conflict = new WriteError(409, "Stripe account or routing conflict");
  config(ctx, live);
  if (!verified.charges_enabled || !shop || shop.disabledAt || (reserved && (reserved.authMode !== "connect_standard" || !reserved.retiredAt || active))) throw conflict;
  if (active) {
    if (!live || active.authMode !== "byok" || shop.stripeAccountId !== active.merchantRef) throw conflict;
    const [child] = await tx.select().from(merchants).where(and(eq(merchants.orgId, orgId),
      eq(merchants.providerAccountId, active.id), eq(merchants.externalRef, active.merchantRef), eq(merchants.active, true))).for("update");
    if (!child) throw conflict;
  }
  if (shop.stripeAccountId && !active && shop.stripeAccountId !== merchantRef) {
    const [previous] = await tx.select().from(accounts).where(and(eq(accounts.orgId, orgId), eq(accounts.paymentProvider, "stripe"),
      eq(accounts.merchantRef, shop.stripeAccountId))).for("update");
    if (!previous || (!previous.retiredAt && (!live || previous.live))) throw conflict;
  }
  await requireBackfill(tx, orgId);
  if (active) {
    await tx.update(accounts).set({ accepting: false, retiredAt: sql`now()`, updatedAt: sql`now()` }).where(byId(orgId, active.id));
  }
  const accountId = reserved?.id ?? randomUUIDv7();
  const flags = {
    accepting: false, retiredAt: null, chargesEnabled: verified.charges_enabled, payoutsEnabled: verified.payouts_enabled,
    detailsSubmitted: verified.details_submitted, capabilitiesSyncedAt: sql`now()`, updatedAt: sql`now()`,
  };
  if (reserved) {
    await tx.update(accounts).set(flags).where(byId(orgId, accountId));
    const children = await tx.update(merchants).set({ active: true }).where(and(
      eq(merchants.orgId, orgId), eq(merchants.providerAccountId, accountId), eq(merchants.externalRef, merchantRef),
    )).returning({ id: merchants.id });
    if (children.length !== 1) throw conflict;
  } else {
    await tx.insert(accounts).values({ orgId, id: accountId, paymentProvider: "stripe", merchantRef, authMode: "connect_standard", live, ...flags });
    await tx.insert(merchants).values({ orgId, id: randomUUIDv7(), paymentProvider: "stripe", providerAccountId: accountId, externalRef: merchantRef, isDefault: true });
  }
  const primary = shop.defaultPaymentProvider === null || shop.defaultPaymentProvider === "stripe";
  await tx.update(shops).set({
    stripeAccountId: merchantRef, defaultPaymentProvider: primary ? "stripe" : undefined,
    defaultPaymentAccountId: primary ? accountId : undefined,
    walletPaymentAccountId: shop.walletPaymentProvider === "stripe" ? accountId : undefined,
  }).where(eq(shops.orgId, orgId));
  config(ctx, live);
  const accepting = verified.charges_enabled;
  await tx.update(accounts).set({ accepting }).where(byId(orgId, accountId));
  const body = { accountId, merchantRef, live, accepting };
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "payments/account_connected", payload: body });
  await enqueueConnectDomains(tx, orgId);
  return body;
}

async function complete(ctx: ExecCtx, params: Params) {
  const live = mode(params);
  const cfg = config(ctx, live);
  const account = await exchange(cfg, live, await consume(ctx, params, live, cfg));
  try {
    const body = await withTx(ctx.db, tx => attach(tx, ctx, live, account));
    invalidatePaymentRoutes(ctx.orgId);
    return { status: 200 as const, body };
  } catch (error) {
    const duplicate = pgError(error)?.code === "23505";
    if (duplicate || error instanceof WriteError) {
      try {
        const binding = await stripeConnectAccount(ctx.db, account.id, live);
        if (binding?.authMode !== "connect_standard" || binding.retiredAt) {
          await oauth(cfg).deauthorize({ client_id: cfg.clientId, stripe_user_id: account.id });
        }
      } catch {
        throw new WriteError(409, "Stripe connection refused. Check and revoke any unused grant in Stripe.");
      }
    }
    if (duplicate) throw new WriteError(409, "Stripe account already reserved");
    throw error;
  }
}

async function verify(ctx: ExecCtx, params: Params) {
  const { orgId } = ctx;
  const live = mode(params);
  const cfg = config(ctx, live);
  const accountId = uuid(params.accountId, "accountId");
  const filter = and(stripeRows(orgId, live), eq(accounts.id, accountId), eq(accounts.authMode, "connect_standard"), isNull(accounts.retiredAt));
  const [row] = await ctx.db.select({ merchantRef: accounts.merchantRef, version: sql<string>`xmin::text` }).from(accounts).where(filter);
  if (!row) throw new WriteError(409, "Connection changed");
  const { merchantRef } = row;
  let flags: Capabilities;
  try {
    flags = await oauth(cfg).retrieve(merchantRef, { stripeAccount: merchantRef });
    if (flags.id !== merchantRef || ![flags.charges_enabled, flags.payouts_enabled, flags.details_submitted].every(v => typeof v === "boolean")) {
      throw new Error();
    }
  } catch {
    throw new WriteError(502, "Stripe account status could not be verified");
  }
  const accepting = flags.charges_enabled;
  await withTx(ctx.db, async tx => {
    config(ctx, live);
    const changed = await tx.update(accounts).set({
      accepting, chargesEnabled: accepting, payoutsEnabled: flags.payouts_enabled, detailsSubmitted: flags.details_submitted,
      capabilitiesSyncedAt: sql`now()`, updatedAt: sql`now()`,
    }).where(and(filter, eq(accounts.merchantRef, merchantRef), sql`xmin::text = ${row.version}`)).returning({ id: accounts.id });
    if (!changed.length) throw new WriteError(409, "Connection changed. Verify again.");
    if (accepting) await enqueueConnectDomains(tx, orgId);
  });
  invalidatePaymentRoutes(orgId);
  return { status: 200 as const, body: { accountId, live, accepting } };
}

async function disconnect(ctx: ExecCtx, params: Params) {
  const { orgId } = ctx;
  const live = mode(params);
  const cfg = config(ctx, live);
  const id = uuid(params.accountId, "accountId");
  const filter = and(stripeRows(orgId, live), eq(accounts.id, id), eq(accounts.authMode, "connect_standard"), isNull(accounts.retiredAt));
  const account = await withTx(ctx.db, async tx => {
    const [row] = await tx.select().from(accounts).where(filter).for("update");
    if (!row || (row.lastDisconnectedAt?.toISOString() ?? null) !== params.previousDisconnect) throw new WriteError(409, "Connection changed");
    await tx.update(accounts).set({ accepting: false, updatedAt: sql`now()` }).where(filter);
    return row;
  });
  invalidatePaymentRoutes(orgId);
  try {
    const result = await oauth(cfg).deauthorize({ client_id: cfg.clientId, stripe_user_id: account.merchantRef });
    if (result.stripe_user_id !== account.merchantRef) throw new Error();
  } catch (error) {
    if (!(error instanceof Error && /already deauthorized|not connected to (?:this|your) application/i.test(error.message))) {
      throw Object.assign(new WriteError(503, "Stripe disconnect unconfirmed. Payments suspended. Retry disconnect."), { outcomeUnknown: true });
    }
  }
  const payload = { accountId: id, merchantRef: account.merchantRef, live };
  await withTx(ctx.db, async tx => {
    const [row] = await tx.select().from(accounts).where(filter).for("update");
    if (!row || row.lastDisconnectedAt?.getTime() !== account.lastDisconnectedAt?.getTime()) return;
    await tx.update(accounts).set({
      accepting: false, retiredAt: sql`now()`, lastDisconnectedAt: sql`now()`, updatedAt: sql`now()`,
    }).where(filter);
    await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "payments/account_disconnected", payload });
  });
  invalidatePaymentRoutes(orgId);
  return { status: 200 as const, body: { ...payload, warning: "Pending authorizations and historical refunds or disputes may require renewed access." } };
}

export const connectExecutors: Executors = {
  "cm.payments.stripe_connect.start": personOnly("start Stripe Connect", start),
  "cm.payments.stripe_connect.complete": personOnly("complete Stripe Connect", complete),
  "cm.payments.stripe_connect.verify": personOnly("verify Stripe status", verify),
  "cm.payments.stripe_connect.disconnect": personOnly("disconnect Stripe", disconnect),
};

export function registerConnectRoutes(app: Hono, kit: AdminKit, options: ConnectOptions = {}) {
  const path = `${kit.org}/payments/stripe-connect`;
  app.use(`${path}/*`, async (c, next) => {
    const { actor, sharedToken } = credentialOf(c);
    if (sharedToken || actor.app || actor.kind !== "person") return c.json({ error: "A personal shop key is required" }, 403);
    if (!c.req.header("Idempotency-Key")) return c.json({ error: "Idempotency-Key is required" }, 400);
    return context.run({ ...options, actorId: actor.id }, next);
  });
  app.post(`${path}/start`, kit.write("cm.payments.stripe_connect.start", async (_, body) => {
    assertKnownKeys(body, ["live", "returnOrigin"]);
    return { live: mode(body), returnOrigin: parseOrigin(body.returnOrigin).origin };
  }));
  app.post(`${path}/complete`, kit.write("cm.payments.stripe_connect.complete", async (_, body) => {
    assertKnownKeys(body, ["live", "returnOrigin", "state", "nonce", "code"]);
    const { state, nonce, code, returnOrigin } = body;
    const input = context.getStore();
    if (!input || typeof state !== "string" || !state || typeof nonce !== "string" || !nonce || typeof code !== "string" || !code) {
      throw new WriteError(400, "state, nonce and code are required");
    }
    input.code = code;
    return { live: mode(body), returnOrigin: parseOrigin(returnOrigin).origin, stateSha256: hash(state), nonceSha256: hash(nonce), codeSha256: hash(code) };
  }, { action: "cm.payments.stripe_connect.complete", matches: () => false }));
  async function activeConnection(orgId: string, body: Params) {
    assertKnownKeys(body, ["live", "accountId"]);
    const live = mode(body);
    const [account] = await kit.db.select().from(accounts).where(and(stripeRows(orgId, live), isNull(accounts.retiredAt), eq(accounts.authMode, "connect_standard")));
    if (!account || (body.accountId !== undefined && account.id !== body.accountId)) throw new WriteError(409, "No matching Stripe connection");
    return { live, account };
  }
  app.post(`${path}/verify`, kit.write("cm.payments.stripe_connect.verify", async (orgId, body) => {
    const { live, account } = await activeConnection(orgId, body);
    return { live, accountId: account.id };
  }));
  app.post(`${path}/disconnect`, kit.write("cm.payments.stripe_connect.disconnect", async (orgId, body) => {
    const { live, account } = await activeConnection(orgId, body);
    return { live, accountId: account.id, previousDisconnect: account.lastDisconnectedAt?.toISOString() ?? null };
  }, {
    action: "cm.payments.stripe_connect.disconnect",
    matches: (stored, body) => Object.keys(body).every(key => key === "live" || key === "accountId") &&
      stored.live === body.live && (body.accountId === undefined || stored.accountId === body.accountId),
  }));
}
