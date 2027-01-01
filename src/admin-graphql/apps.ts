// The app fields of the Admin GraphQL API: the installation a token belongs to, and the webhook subscriptions it made (Shopify's currentAppInstallation,
// webhookSubscriptions, webhookSubscriptionCreate, Update and Delete, appUninstall). An app sees and changes only its own subscriptions; a staff or agent key,
// which has no installation, sees only the shop's own, never an app's. Every write is a governed action: cm.app.webhook_subscribe, cm.app.webhook_update, cm.app.webhook_unsubscribe and
// cm.app.uninstall for an app, cm.webhook.subscribe, cm.webhook.update and cm.webhook.unsubscribe for anyone else.
import { and, asc, eq } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { appGid, asPlatformApp, installationGid } from "../apps/store.ts";
import { scopeDef } from "../apps/scopes.ts";
import { appInstallations, apps, platformApps, webhookSubscriptions } from "../db/schema.ts";
import { resolveTopic, SHOPIFY_ENUM } from "../events/shopify/topics.ts";
import { topicEnum } from "../events/catalogue.ts";
import { WEBHOOK_API_VERSION, findSubscription, findVisibleSubscription, refuseDestinationChange, SubscriptionInvalid, subscriptionView, visibleTo } from "../events/webhooks.ts";
import { personalFilter } from "../governance/pii.ts";
import { countResult, type CountArgs } from "./connections.ts";
import { evalSearch, matchDate, matchId, matchText, parseSearchQuery } from "./search.ts";
import { once } from "./context.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, runGoverned } from "./mutations.ts";
import { paginate } from "./paging.ts";
import type { PageArgs } from "./paging.ts";
import { shopNode } from "./queries.ts";

type Resolver = (parent: unknown, args: any, ctx: AdminGraphqlCtx) => unknown;

const scopeNodes = (handles: readonly string[]) => handles.map((handle) => ({ handle, description: scopeDef(handle)?.note ?? handle }));

async function installationNode(ctx: AdminGraphqlCtx) {
  const grant = ctx.credential.app;
  if (!grant) return null;
  const [row] = await ctx.db.select({ i: appInstallations, a: apps }).from(appInstallations)
    .innerJoin(apps, and(eq(apps.orgId, appInstallations.orgId), eq(apps.id, appInstallations.appId)))
    .where(and(eq(appInstallations.orgId, ctx.orgId), eq(appInstallations.id, grant.installationId)));
  if (!row) return null;
  const shop = await shopNode(ctx);
  const launchUrl = row.a.appUrl ?? `https://${String((shop as { myshopifyDomain?: string }).myshopifyDomain ?? "")}/admin`;
  const installation: Record<string, unknown> = {
    id: installationGid(row.i), accessScopes: scopeNodes(row.i.grantedScopes), launchUrl, uninstallUrl: null, createdAt: row.i.installedAt.toISOString(),
  };
  installation.app = {
    // The app's own client id: a platform app's (GR-19) is the platform's, never the shop row's internal `plat_...` one (the token resolves it).
    id: appGid(row.a), apiKey: grant.clientId, title: row.a.title, handle: row.a.handle, developerName: row.a.developerName, embedded: false,
    requestedAccessScopes: scopeNodes(row.a.requestedScopes), installation,
  };
  return installation;
}

/** The owning app is visible through the contract. Only an installation's own token
 * can follow the installation link or see its grant. */
export function contractApp(ctx: AdminGraphqlCtx, id: string | null) {
  if (!id) return null;
  return once(ctx, `contract-app:${id}`, async () => {
    if (ctx.credential.app) {
      if (ctx.credential.app.appId !== id) return null;
      return (await installationNode(ctx))?.app ?? null;
    }
    const [row] = await ctx.db.select({ app: apps, platform: platformApps }).from(apps)
      .leftJoin(platformApps, eq(platformApps.id, apps.platformAppId))
      .where(and(eq(apps.orgId, ctx.orgId), eq(apps.id, id)));
    if (!row || (row.app.platformAppId && !row.platform)) return null;
    const app = row.platform ? asPlatformApp(row.app, row.platform) : row.app;
    return {
      id: appGid(app), apiKey: app.clientId, title: app.title, handle: app.handle,
      developerName: app.developerName, embedded: false, requestedAccessScopes: scopeNodes(app.requestedScopes), installation: null,
    };
  });
}

type Row = typeof webhookSubscriptions.$inferSelect;
/** The node as the resolvers build it, address and filter in. Who may see them is decided by the schema, by field (src/admin-graphql/schema.ts, WebhookSubscription.uri, .callbackUrl, .filter and WebhookHttpEndpoint.callbackUrl). */
const subscriptionNode = (r: Row) => {
  const view = subscriptionView(r, true);
  return {
    apiVersion: { handle: WEBHOOK_API_VERSION, displayName: WEBHOOK_API_VERSION, supported: true },
    metafields: r.metafields,
    id: view.id, legacyResourceId: String(r.legacyId), topic: view.topic, format: view.format, includeFields: view.includeFields, metafieldNamespaces: view.metafieldNamespaces,
    endpoint: view.endpoint, callbackUrl: r.callbackUrl, uri: r.callbackUrl, filter: r.filter, name: r.name, createdAt: view.createdAt, updatedAt: view.updatedAt,
    // Not a field of Shopify's schema, so GraphQL never shows it; the REST routes (webhooks-rest.ts) read it from the node.
    personalData: r.personalData,
  };
};

const ENUM_VALUES = new Set(SHOPIFY_ENUM.map(([value]) => value));
// GraphQL can represent only its enum. REST also accepts app-owned Archway topics by name.
function representable(row: Row, rest = false) {
  return (rest && row.installationId !== null) || ENUM_VALUES.has(topicEnum(row.topic));
}

async function visibleSubscriptions(ctx: AdminGraphqlCtx, rest: boolean): Promise<Row[]> {
  const rows = await ctx.db.select().from(webhookSubscriptions).where(eq(webhookSubscriptions.orgId, ctx.orgId)).orderBy(asc(webhookSubscriptions.legacyId));
  return rows.filter((r) => visibleTo(r, ctx.credential.app?.installationId) && representable(r, rest));
}

/** An app reads its own subscriptions whole (it made them, and each is visible only to it); a staff or agent key sees the address and filter only with the right to read personal data. */
export const mayReadDestination = (ctx: AdminGraphqlCtx): boolean => ctx.canReadPii || ctx.credential.app !== undefined;

type SubscriptionInputArgs = { uri?: string | null; format?: string | null; includeFields?: string[] | null; metafieldNamespaces?: string[] | null; metafields?: { namespace?: string | null; key: string }[] | null; filter?: string | null; name?: string | null };

async function matchingSubscriptions(ctx: AdminGraphqlCtx, query?: string | null, rest = false) {
  const expression = parseSearchQuery(query);
  const canSeeAddress = mayReadDestination(ctx);
  const rows = await visibleSubscriptions(ctx, rest);
  return rows.filter((row) => evalSearch(expression, row, (r, field, op, value, prefix) => {
    switch (field) {
      case "topic": return matchText(r.topic, value, prefix, true) || matchText(topicEnum(r.topic), value, prefix, true);
      case "endpoint": return canSeeAddress && matchText(r.callbackUrl, value, prefix, true);
      case "id": return matchId(r.legacyId, r.id, value, "WebhookSubscription", op);
      case "created_at": return matchDate(r.createdAt, op, value);
      case "updated_at": return matchDate(r.updatedAt, op, value);
      default: return false;
    }
  }, (r, value, prefix) => matchText(r.topic, value, prefix) || (canSeeAddress && matchText(r.callbackUrl, value, prefix))));
}

export const appQueryResolvers: Record<string, Resolver> = {
  currentAppInstallation: (_p, _a, ctx) => installationNode(ctx),

  webhookSubscriptionsCount: async (_p, args: CountArgs, ctx) => {
    const matches = await matchingSubscriptions(ctx, args.query);
    return countResult(matches.length, args);
  },

  webhookSubscriptions: async (_p, args: PageArgs & { rest?: boolean; query?: string | null; sortKey?: "CREATED_AT" | "ID" | null; topics?: string[] | null; uri?: string | null; format?: string | null }, ctx) => {
    let rows = await matchingSubscriptions(ctx, args.query, args.rest);
    if (args.format) rows = rows.filter(r => r.format === args.format);
    if (args.sortKey !== "ID") rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    if (args.topics?.length) { const want = new Set<string | undefined>(args.topics.map((t) => resolveTopic(t))); rows = rows.filter((r) => want.has(r.topic)); }
    // A search by address is a read of the address: for a reader who may not see it, it matches nothing (the same rule as the email filters, personalFilter in governance/pii.ts).
    if (args.uri) { const uri = personalFilter(mayReadDestination(ctx), args.uri); rows = rows.filter((r) => uri !== undefined && r.callbackUrl === uri); }
    return paginate("WebhookSubscription", rows, (r) => String(r.legacyId), args, subscriptionNode);
  },

  webhookSubscription: async (_p, { id, rest }: { id: string; rest?: boolean }, ctx) => {
    const row = await findVisibleSubscription(ctx.db, ctx.orgId, id, ctx.credential.app?.installationId);
    return row && representable(row, rest) ? subscriptionNode(row) : null;
  },
};

const APP_UNINSTALL_ERROR_CODES = new Set([
  "APP_NOT_FOUND",
  "APP_NOT_INSTALLED",
  "USER_PERMISSIONS_INSUFFICIENT",
  "APP_UNINSTALL_ERROR",
]);

function appUninstallErrorCode(code: string): string {
  if (APP_UNINSTALL_ERROR_CODES.has(code)) return code;
  if (code === "NOT_FOUND") return "APP_NOT_FOUND";
  if (code === "NOT_INSTALLED") return "APP_NOT_INSTALLED";
  if (code === "ACCESS_DENIED") return "USER_PERMISSIONS_INSUFFICIENT";
  return "APP_UNINSTALL_ERROR";
}

export const appMutationResolvers: Record<string, Resolver> = {
  webhookSubscriptionCreate: async (_p, args: { topic: string; webhookSubscription: SubscriptionInputArgs }, ctx) => {
    const input = args.webhookSubscription;
    const body = {
      topic: args.topic,
      webhookSubscription: {
        callbackUrl: input.uri ?? undefined, format: input.format ?? undefined,
        includeFields: input.includeFields ?? undefined, metafieldNamespaces: input.metafieldNamespaces ?? undefined, metafields: input.metafields ?? undefined,
        filter: input.filter ?? undefined, name: input.name ?? undefined,
      },
    };
    const app = ctx.credential.app;
    const ran = app
      ? await runGoverned(ctx, "cm.app.webhook_subscribe", { installationId: app.installationId, body }, { field: ["webhookSubscription"] })
      : await runGoverned(ctx, "cm.webhook.subscribe", { body }, { field: ["webhookSubscription"] });
    if (!ran.ok) return { webhookSubscription: null, userErrors: ran.userErrors };
    const created = (ran.result.body as { webhookSubscription: ReturnType<typeof subscriptionView> }).webhookSubscription;
    const row = await findSubscription(ctx.db, ctx.orgId, created.uuid);
    return { webhookSubscription: row ? subscriptionNode(row) : null, userErrors: [] };
  },

  webhookSubscriptionUpdate: async (_p, args: { id: string; webhookSubscription: SubscriptionInputArgs }, ctx) => {
    const app = ctx.credential.app;
    const row = await findVisibleSubscription(ctx.db, ctx.orgId, args.id, app?.installationId);
    if (!row) {
      return { webhookSubscription: null, userErrors: [{ field: ["id"], message: "Webhook subscription does not exist", code: "NOT_FOUND" }] };
    }
    const input = args.webhookSubscription;
    // Only what the caller sent changes: an omitted field stays, a null one clears (as Shopify's update does).
    const sent: Record<string, unknown> = {};
    if (input.uri !== undefined) sent.callbackUrl = input.uri;
    if (input.includeFields !== undefined) sent.includeFields = input.includeFields;
    if (input.metafieldNamespaces !== undefined) sent.metafieldNamespaces = input.metafieldNamespaces;
    if (input.metafields !== undefined) sent.metafields = input.metafields;
    if (input.filter !== undefined) sent.filter = input.filter;
    if (input.name !== undefined) sent.name = input.name;
    if (input.format !== undefined && input.format !== null) sent.format = input.format;
    const body = { webhookSubscription: sent };
    // Refused here, before governance holds it for an approval that would change where a person's data goes (the action checks again when it runs).
    if (!app) {
      try { refuseDestinationChange(row, sent, ctx.canReadPii); } catch (e) {
        if (e instanceof SubscriptionInvalid) return { webhookSubscription: null, userErrors: e.userErrors ?? [] };
        throw e;
      }
    }
    const ran = app
      ? await runGoverned(ctx, "cm.app.webhook_update", { installationId: app.installationId, id: row.id, body }, { field: ["webhookSubscription"] })
      : await runGoverned(ctx, "cm.webhook.update", { id: row.id, body }, { field: ["webhookSubscription"] });
    if (!ran.ok) return { webhookSubscription: null, userErrors: ran.userErrors };
    const updated = await findSubscription(ctx.db, ctx.orgId, row.id);
    return { webhookSubscription: updated ? subscriptionNode(updated) : null, userErrors: [] };
  },

  webhookSubscriptionDelete: async (_p, { id, rest }: { id: string; rest?: boolean }, ctx) => {
    const app = ctx.credential.app;
    const action = app ? "cm.app.webhook_unsubscribe" : "cm.webhook.unsubscribe";
    const prior = await findPriorGovRequest(ctx, action);
    if (prior && (!app || prior.installationId === app.installationId)) {
      const parsed = parseTypedGid(id, "WebhookSubscription");
      const trimmed = id.trim();
      const matchesPrior = prior.webhookId === id
        || prior.deletedId === id
        || (parsed?.kind === "uuid" && prior.id === parsed.id)
        || (parsed?.kind === "legacy" && prior.deletedId === adminGid("WebhookSubscription", parsed.legacyId))
        || (typeof prior.id === "string" && prior.id.toLowerCase() === trimmed.toLowerCase())
        || (/^\d+$/.test(trimmed) && prior.deletedId === adminGid("WebhookSubscription", trimmed));
      if (matchesPrior) {
        const ran = await runGoverned(ctx, action, prior, { field: ["id"] });
        if (!ran.ok) return { deletedWebhookSubscriptionId: null, userErrors: ran.userErrors };
        return { deletedWebhookSubscriptionId: (ran.result.body as { deletedWebhookSubscriptionId: string }).deletedWebhookSubscriptionId, userErrors: [] };
      }
    }
    const row = await findVisibleSubscription(ctx.db, ctx.orgId, id, app?.installationId);
    if (!row || (rest && !representable(row, true))) {
      return { deletedWebhookSubscriptionId: null, userErrors: [{ field: ["id"], message: "Webhook subscription does not exist", code: "NOT_FOUND" }] };
    }
    const deletedId = adminGid("WebhookSubscription", row.legacyId);
    const params = app
      ? { installationId: app.installationId, id: row.id, webhookId: id, deletedId }
      : { id: row.id, webhookId: id, deletedId };
    const ran = await runGoverned(ctx, action, params, { field: ["id"] });
    if (!ran.ok) return { deletedWebhookSubscriptionId: null, userErrors: ran.userErrors };
    return { deletedWebhookSubscriptionId: (ran.result.body as { deletedWebhookSubscriptionId: string }).deletedWebhookSubscriptionId, userErrors: [] };
  },

  appUninstall: async (_p, _a, ctx) => {
    const app = ctx.credential.app;
    if (!app) throw new GraphQLError("appUninstall is for an app's own access token", { extensions: { code: "ACCESS_DENIED", documentation: "https://shopify.dev/api/usage/access-scopes" } });
    const [row] = await ctx.db.select().from(apps).where(and(eq(apps.orgId, ctx.orgId), eq(apps.id, app.appId)));
    const ran = await runGoverned(ctx, "cm.app.uninstall", { id: app.appId }, { field: [] });
    if (!ran.ok) {
      return {
        app: null,
        userErrors: ran.userErrors.map((e) => ({ ...e, code: appUninstallErrorCode(e.code) })),
      };
    }
    return { app: row ? { id: appGid(row), apiKey: app.clientId, title: row.title, handle: row.handle, developerName: row.developerName, embedded: false, requestedAccessScopes: scopeNodes(row.requestedScopes), installation: null } : null, userErrors: [] };
  },
};

