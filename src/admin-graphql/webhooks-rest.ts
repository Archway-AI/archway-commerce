// Shopify's REST Admin webhook routes, for apps written before GraphQL: /admin/api/:version/webhooks.json (list, create), webhooks/count.json and
// webhooks/:id.json (read, change, remove). They are the same subscriptions, the same governed actions and the same rules as webhookSubscriptionCreate,
// Update and Delete: each route builds the GraphQL context and calls the resolver, then renders Shopify's REST shape ({ webhook }, { webhooks }, { count })
// and Shopify's error shape (422 { errors: { address: ["..."] } }). An app sees only its own subscriptions. Only these routes of the REST Admin API exist (docs/apps.md).
import { Hono } from "hono";
import type { Context } from "hono";
import type { Db } from "../db/client.ts";
import { resolveTopic, shopifyTopicName } from "../events/shopify/topics.ts";
import { WEBHOOK_API_VERSION } from "../events/webhooks.ts";
import { bindOrg, orgScope } from "../db/org-scope.ts";
import { unsupportedVersion } from "../http/api-version.ts";
import { createAdminGraphqlCtx } from "./context.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { ADMIN_GRAPHQL_UNAUTHORIZED, authenticate, SCOPED_STAFF_REFUSAL } from "./routes.ts";
import { readBoundedText } from "../http/body.ts";
import { MAX_ADMIN_BODY_BYTES } from "../http/query-budget.ts";
import type { AdminGraphqlDeps } from "./routes.ts";

let appsModulePromise: Promise<typeof import("./apps.ts")> | undefined;
const loadApps = () => (appsModulePromise ??= import("./apps.ts"));

type Json = Record<string, any>;
/** Calls a webhook resolver directly; it answers the GraphQL object that the REST shape is rendered from. */
const call = async (resolver: (parent: unknown, args: Json, ctx: AdminGraphqlCtx) => unknown, args: Json, ctx: AdminGraphqlCtx) => (await resolver(null, args, ctx)) as Json;
const FIELD_NAMES: Record<string, string> = { callbackUrl: "address", uri: "address", topic: "topic", format: "format", includeFields: "fields", metafieldNamespaces: "metafield_namespaces", filter: "filter", name: "name", id: "id" };

/** A subscription in Shopify's REST shape. */
/** `reveal`: `mayReadDestination(ctx)`; `showFlag`: `ctx.canReadPii`; the address is null for a reader that may not see it (this route calls the resolvers directly, so the schema's field guard does not run). */
export function restWebhook(node: Json, reveal: boolean, showFlag: boolean): Json {
  const topic = resolveTopic(node.topic) ?? node.topic;
  return {
    id: Number(node.legacyResourceId), address: reveal ? node.uri : null, topic: shopifyTopicName(topic), created_at: node.createdAt, updated_at: node.updatedAt,
    format: String(node.format).toLowerCase(), fields: node.includeFields, metafield_namespaces: node.metafieldNamespaces, api_version: WEBHOOK_API_VERSION,
    admin_graphql_api_id: node.id,
    // Archway's own key (Shopify's webhook has none): whether events are sent with customers' personal data in, shown to a reader who may read it (`ctx.canReadPii`).
    ...(showFlag ? { personal_data: node.personalData === true } : {}),
  };
}

/** Shopify answers 422 with the messages by field name. */
const unprocessable = (userErrors: { field?: string[] | null; message: string }[]) => {
  const errors: Record<string, string[]> = {};
  for (const e of userErrors) {
    const last = e.field?.[e.field.length - 1] ?? "base";
    const name = FIELD_NAMES[last] ?? last;
    // Shopify's message does not repeat the field: { address: ["for this topic has already been taken"] }.
    (errors[name] ??= []).push(e.message.replace(new RegExp(`^${name}\\s+`, "i"), ""));
  }
  return { errors };
};

export function webhookRestRoutes(db: Db, deps: Pick<AdminGraphqlDeps, "shared" | "runtime">): Hono {
  const app = new Hono();
  app.use("*", orgScope());

  const handle = (run: (ctx: AdminGraphqlCtx, c: Context) => Promise<Response>) => async (c: Context) => {
    const unsupported = unsupportedVersion(c);
    if (unsupported) return unsupported;
    c.header("Cache-Control", "no-store");
    const credential = await authenticate(db, deps, c);
    if (!credential) return c.json(ADMIN_GRAPHQL_UNAUTHORIZED, 401);
    if (credential.actor.staffScopes) return c.json({ errors: SCOPED_STAFF_REFUSAL }, 403);
    bindOrg(credential.actor.orgId);
    (c as Context).set("credential", credential);
    const ctx = createAdminGraphqlCtx(db, credential.actor.orgId, credential, deps.runtime, c);
    return run(ctx, c);
  };
  /** The request's `webhook` object; null when there is none, "too large" when the body passes the admin write cap (read no further). */
  const body = async (c: Context): Promise<Json | null | "too large"> => {
    const text = await readBoundedText(c.req.raw, MAX_ADMIN_BODY_BYTES);
    if (text === null) return "too large";
    let parsed: Json | null;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.webhook && typeof parsed.webhook === "object" ? parsed.webhook : null;
  };
  const one = (c: Context) => c.req.param("id")!.replace(/\.json$/, "");
  const notFound = (c: Context) => c.json({ errors: "Not Found" }, 404);
  const listed = async (ctx: AdminGraphqlCtx, c: Context): Promise<Json[]> => {
    const { appQueryResolvers } = await loadApps();
    const topic = c.req.query("topic");
    const address = c.req.query("address");
    const page = await call(appQueryResolvers.webhookSubscriptions, { rest: true, first: 250, topics: topic ? [topic] : undefined, uri: address }, ctx);
    return (page.edges as { node: Json }[]).map((e) => e.node);
  };

  app.get("/admin/api/:version/webhooks.json", handle(async (ctx, c) => {
    const { mayReadDestination } = await loadApps();
    let nodes = await listed(ctx, c);
    const sinceId = Number(c.req.query("since_id") ?? 0);
    if (sinceId) nodes = nodes.filter((n) => Number(n.legacyResourceId) > sinceId);
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 250);
    return c.json({ webhooks: nodes.slice(0, limit).map((n) => restWebhook(n, mayReadDestination(ctx), ctx.canReadPii)) });
  }));

  app.get("/admin/api/:version/webhooks/count.json", handle(async (ctx, c) => c.json({ count: (await listed(ctx, c)).length })));

  app.post("/admin/api/:version/webhooks.json", handle(async (ctx, c) => {
    const { appMutationResolvers } = await loadApps();
    const input = await body(c);
    if (input === "too large") return c.json({ errors: "Request body too large" }, 413);
    if (!input) return c.json({ errors: { webhook: "Required parameter missing or invalid" } }, 400);
    const sent: Json = { uri: input.address, format: typeof input.format === "string" ? input.format.toUpperCase() : undefined, includeFields: input.fields, metafieldNamespaces: input.metafield_namespaces };
    // Shopify's REST create also accepts the topic by its docs name ("orders/create"); the resolver reads either spelling.
    const out = await call(appMutationResolvers.webhookSubscriptionCreate, { topic: input.topic ?? "", webhookSubscription: sent }, ctx);
    if (out.userErrors.length || !out.webhookSubscription) return c.json(unprocessable(out.userErrors), 422);
    return c.json({ webhook: restWebhook(out.webhookSubscription, true, ctx.canReadPii) }, 201);
  }));

  app.get("/admin/api/:version/webhooks/:id", handle(async (ctx, c) => {
    const { appQueryResolvers, mayReadDestination } = await loadApps();
    const node = await call(appQueryResolvers.webhookSubscription, { rest: true, id: one(c) }, ctx);
    return node ? c.json({ webhook: restWebhook(node, mayReadDestination(ctx), ctx.canReadPii) }) : notFound(c);
  }));

  app.put("/admin/api/:version/webhooks/:id", handle(async (ctx, c) => {
    const { appMutationResolvers, appQueryResolvers, mayReadDestination } = await loadApps();
    const input = await body(c);
    if (input === "too large") return c.json({ errors: "Request body too large" }, 413);
    if (!input) return c.json({ errors: { webhook: "Required parameter missing or invalid" } }, 400);
    const sent: Json = {};
    if ("address" in input) sent.uri = input.address;
    if ("fields" in input) sent.includeFields = input.fields;
    if ("metafield_namespaces" in input) sent.metafieldNamespaces = input.metafield_namespaces;
    if (typeof input.format === "string") sent.format = input.format.toUpperCase();
    const current = await call(appQueryResolvers.webhookSubscription, { rest: true, id: one(c) }, ctx);
    if (!current) return notFound(c);
    const out = await call(appMutationResolvers.webhookSubscriptionUpdate, { id: one(c), webhookSubscription: sent }, ctx);
    if (out.userErrors.length || !out.webhookSubscription) return c.json(unprocessable(out.userErrors), 422);
    return c.json({ webhook: restWebhook(out.webhookSubscription, mayReadDestination(ctx), ctx.canReadPii) });
  }));

  app.delete("/admin/api/:version/webhooks/:id", handle(async (ctx, c) => {
    const { appMutationResolvers, appQueryResolvers } = await loadApps();
    const current = await call(appQueryResolvers.webhookSubscription, { rest: true, id: one(c) }, ctx);
    if (!current) return notFound(c);
    const out = await call(appMutationResolvers.webhookSubscriptionDelete, { id: one(c) }, ctx);
    if (out.userErrors.length) return c.json(unprocessable(out.userErrors), 422);
    return c.json({});
  }));

  return app;
}
