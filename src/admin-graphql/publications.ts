import { and, eq, inArray, not, or } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { UserError } from "../admin/input.ts";
import { liveFrom } from "../catalog/port.ts";
import { channelDirectory, parseChannelUpdate, parseProductChannels, publicationStates } from "../channels/channels.ts";
import { excludedFromChannel } from "../channels/visibility.ts";
import { collections, products } from "../db/schema.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { catalogSnapshot } from "./catalog-lifecycle.ts";
import { countResult, productPage, resourceCount, type CountArgs, type SearchPageArgs } from "./connections.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { adminGid, derivedLegacyId, parseAdminGid, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import { paginate, paginateInSql, type PageArgs } from "./paging.ts";
import { collectionNode, findCollectionByGid, findProductByGid, productNode, shopNode } from "./queries.ts";

type Channel = { handle: string; name: string; id: string | null; autoPublish: boolean; settings?: Record<string, unknown> };
type Catalog = { catalogType?: string | null };
type Id = { id: string };
type Destination = { publicationId?: string | null; publishDate?: string | null };
type Request = Id & { input: Destination[] };

// Each sales channel has one publication. Its handle survives the first write to a built-in.
function key(ctx: AdminGraphqlCtx, channel: Channel) {
  return derivedLegacyId(`${ctx.orgId}:channel:${channel.handle}`);
}

async function directory(ctx: AdminGraphqlCtx, args: Catalog = {}) {
  if (args.catalogType && args.catalogType !== "NONE") return [];
  return once(ctx, "channel-directory", () => channelDirectory(ctx.db, ctx.orgId));
}

async function destination(ctx: AdminGraphqlCtx, type: "Channel" | "Publication", raw?: string | null) {
  const gid = parseAdminGid(raw);
  if (!gid || gid.type !== type) return null;
  const channels = await directory(ctx);
  return channels.find(c => key(ctx, c) === gid.id) ?? null;
}

function published(channel: Channel) {
  return and(eq(products.status, "active"), liveFrom(products.publishedAt), not(excludedFromChannel(channel.handle, products, channel.handle !== "online_store")))!;
}

function includedCollection(channel: Channel) {
  return and(liveFrom(collections.publishedAt), not(excludedFromChannel(channel.handle, collections, channel.handle !== "online_store", "collection")));
}

function publicationProducts(ctx: AdminGraphqlCtx, channel: Channel, included = false) {
  return (args: SearchPageArgs & { savedSearchId?: string | null }) => {
    if (args.savedSearchId != null) throw new GraphQLError("Saved searches are unavailable for publication products.", { extensions: { code: "BAD_USER_INPUT" } });
    const filter = included ? not(excludedFromChannel(channel.handle, products)) : published(channel);
    return productPage(ctx, args, row => productNode(ctx, row), filter);
  };
}

function sharedFields(ctx: AdminGraphqlCtx, channel: Channel) {
  return {
    supportsFuturePublishing: false,
    products: publicationProducts(ctx, channel),
    collections: (args: PageArgs) => {
      const scope = eq(collections.orgId, ctx.orgId);
      return paginateInSql(ctx.db, collections, "Collection", scope, and(scope, includedCollection(channel)),
        { columns: [collections.legacyId] }, args, row => collectionNode(ctx, row));
    },
    hasCollection: async ({ id }: Id) => {
      const row = await findCollectionByGid(ctx, id);
      if (!row) return false;
      const [found] = await ctx.db.select({ id: collections.id }).from(collections)
        .where(and(eq(collections.orgId, ctx.orgId), eq(collections.id, row.id), includedCollection(channel)));
      return !!found;
    },
  };
}

function channelNode(ctx: AdminGraphqlCtx, channel: Channel) {
  return {
    __typename: "Channel", id: adminGid("Channel", key(ctx, channel)), handle: channel.handle, name: channel.name,
    accountId: typeof channel.settings?.accountId === "string" ? channel.settings.accountId : null,
    accountName: typeof channel.settings?.accountName === "string" ? channel.settings.accountName : null,
    productsCount: (args: CountArgs) => resourceCount(ctx, "products", args, published(channel)),
    ...sharedFields(ctx, channel),
  };
}

function publicationNode(ctx: AdminGraphqlCtx, channel: Channel) {
  const included = () => not(excludedFromChannel(channel.handle, products));
  return {
    __typename: "Publication", id: adminGid("Publication", key(ctx, channel)), autoPublish: channel.autoPublish,
    channels: (args: PageArgs) => paginate("Channel", [channel], c => key(ctx, c), args, c => channelNode(ctx, c)),
    includedProducts: publicationProducts(ctx, channel, true),
    includedProductsCount: (args: CountArgs) => resourceCount(ctx, "products", args, included()),
    ...sharedFields(ctx, channel),
  };
}

export function publishableFields(ctx: AdminGraphqlCtx, type: "product" | "collection", id: string) {
  // Sibling resolvers share one read of the page's publication overrides.
  const states = () => once(ctx, `publications:${type}:${id}`, async () => {
    const batch = `publication-overrides:${type}`;
    const load = await once(ctx, batch, async () => {
      const ids: string[] = [];
      let pending: ReturnType<typeof publicationStates> | undefined;
      return async (resourceId: string) => {
        ids.push(resourceId);
        pending ??= Promise.resolve().then(async () => {
          ctx.memo.delete(batch);
          return publicationStates(ctx.db, ctx.orgId, type, ids, await directory(ctx));
        });
        return (await pending)(resourceId);
      };
    });
    return load(id);
  });
  // This engine has immediate assignments only, without scheduled releases or feedback errors.
  const count = async () => countResult((await states()).filter(c => c.published).length, { limit: null });
  return {
    publishedOnPublication: async ({ publicationId }: { publicationId: string }) => {
      const gid = parseAdminGid(publicationId);
      return gid?.type === "Publication" && (await states()).some(c => key(ctx, c) === gid.id && c.published);
    },
    availablePublicationsCount: count,
    resourcePublicationsCount: count,
    unpublishedPublications: async (args: PageArgs) => paginate("Publication", (await states()).filter(c => !c.published),
      c => key(ctx, c), args, c => publicationNode(ctx, c)),
  };
}

async function publication(ctx: AdminGraphqlCtx, id: string) {
  const found = await destination(ctx, "Publication", id);
  return found && publicationNode(ctx, found);
}

async function channel(ctx: AdminGraphqlCtx, id: string) {
  const found = await destination(ctx, "Channel", id);
  return found && channelNode(ctx, found);
}

export function resolvePublicationNode(ctx: AdminGraphqlCtx, rawId: string) {
  return parseAdminGid(rawId)?.type === "Channel" ? channel(ctx, rawId) : publication(ctx, rawId);
}

export const publicationQueryResolvers = {
  channel: (_: unknown, { id }: Id, ctx: AdminGraphqlCtx) => channel(ctx, id),
  channelByHandle: async (_: unknown, { handle }: { handle: string }, ctx: AdminGraphqlCtx) => {
    const found = (await directory(ctx)).find(c => c.handle === handle);
    return found ? channelNode(ctx, found) : null;
  },
  channels: async (_: unknown, args: PageArgs, ctx: AdminGraphqlCtx) =>
    paginate("Channel", await directory(ctx), c => key(ctx, c), args, c => channelNode(ctx, c)),
  publication: (_: unknown, { id }: Id, ctx: AdminGraphqlCtx) => publication(ctx, id),
  publications: async (_: unknown, args: Catalog & PageArgs, ctx: AdminGraphqlCtx) =>
    paginate("Publication", await directory(ctx, args), c => key(ctx, c), args, c => publicationNode(ctx, c)),
  publicationsCount: async (_: unknown, args: Catalog & CountArgs, ctx: AdminGraphqlCtx) => countResult((await directory(ctx, args)).length, args),
  publishedProductsCount: async (_: unknown, args: { publicationId: string } & CountArgs, ctx: AdminGraphqlCtx) => {
    const found = await destination(ctx, "Publication", args.publicationId);
    return found && resourceCount(ctx, "products", args, published(found));
  },
};

async function plan(ctx: AdminGraphqlCtx, args: Request, publish: boolean) {
  const type = parseAdminGid(args.id)?.type;
  const product = type === "Product" && await findProductByGid(ctx, args.id);
  const collection = type === "Collection" && await findCollectionByGid(ctx, args.id);
  const resource = product ? { productId: product.id } : collection ? { collectionId: collection.id } : null;
  if (!resource) throw new UserError(404, "Product or collection not found.", { field: "id" });
  if (!args.input.length || args.input.length > 50) throw new UserError(400, "Choose 1 to 50 publications.", { field: "input" });
  const byId = new Map((await directory(ctx)).map(c => [key(ctx, c), c.id ?? c.handle]));
  const channels = args.input.map(({ publicationId, publishDate }, index) => {
    const path = ["input", String(index)];
    if (publishDate != null) throw new UserError(400, "Scheduled publishing is unavailable.", { field: [...path, "publishDate"] });
    const gid = parseAdminGid(publicationId);
    const channel = gid?.type === "Publication" && byId.get(gid.id);
    if (!channel) throw new UserError(400, "Unknown or duplicate publication.", { field: [...path, "publicationId"] });
    byId.delete(gid.id);
    return { channel, published: publish };
  });
  return { ...resource, body: { channels: parseProductChannels({ channels }) } };
}

function mutation(publish: boolean) {
  return async (_: unknown, args: Request, ctx: AdminGraphqlCtx) => {
    const shop = () => shopNode(ctx);
    try {
      const action = "cm.channel.publish";
      const graphqlDigest = paramsDigest({ publish, args });
      const prior = await findPriorGovRequest(ctx, action);
      if (prior && prior.graphqlDigest !== graphqlDigest) throw new UserError(409, "The idempotency key was used with different parameters.", { field: "input" });
      const params = prior ?? { ...await plan(ctx, args, publish), graphqlDigest };
      const result = await runGoverned(ctx, action, params, { field: ["input"] });
      if (!result.ok) return { shop, userErrors: result.userErrors };
      ctx.memo.clear();
      return {
        shop, userErrors: [],
        publishable: async () => {
          if ("productId" in params) {
            const row = await findProductByGid(ctx, adminGid("Product", String(params.productId)));
            return row && productNode(ctx, row);
          }
          const row = await findCollectionByGid(ctx, adminGid("Collection", String(params.collectionId)));
          return row && collectionNode(ctx, row);
        },
      };
    } catch (error) {
      const errors = mapWriteError(error, ["input"]);
      if (!errors) throw error;
      return { shop, userErrors: errors };
    }
  };
}

type AccountChange = Id & { input: { accountName?: string | null; accountId?: string | null } };
type PublicationChange = Id & { input: { publishablesToAdd?: string[] | null; publishablesToRemove?: string[] | null } };
const ACCOUNT_CODES = new Set(["PENDING_APPROVAL", "GOVERNANCE_DENIED", "INVALID", "NOT_FOUND"]);
const PUBLICATION_CODES = new Set([
  "PENDING_APPROVAL", "GOVERNANCE_DENIED", "INVALID", "PUBLICATION_NOT_FOUND",
  "INVALID_PUBLISHABLE_ID", "UNSUPPORTED_PUBLISHABLE_TYPE", "PUBLICATION_UPDATE_LIMIT_EXCEEDED",
]);

async function planProducts(ctx: AdminGraphqlCtx, { input }: PublicationChange) {
  const add = input.publishablesToAdd ?? [];
  const remove = input.publishablesToRemove ?? [];
  const ids = [...add, ...remove];
  if (!ids.length || ids.length > 50) throw new UserError(400, "Give 1 to 50 products in total.", {
    field: ["input"], code: ids.length ? "PUBLICATION_UPDATE_LIMIT_EXCEEDED" : "INVALID",
  });
  const keys = ids.map((id, index) => {
    const key = parseTypedGid(id, "Product");
    if (!key) throw new UserError(400, "Give a product ID.", {
      field: ["input", index < add.length ? "publishablesToAdd" : "publishablesToRemove", String(index < add.length ? index : index - add.length)],
      code: "UNSUPPORTED_PUBLISHABLE_TYPE",
    });
    return key;
  });
  const rows = await ctx.db.select({ id: products.id, legacy: products.legacyId }).from(products).where(and(
    eq(products.orgId, ctx.orgId), or(
      inArray(products.id, keys.flatMap(k => k.kind === "uuid" ? [k.id] : [])),
      inArray(products.legacyId, keys.flatMap(k => k.kind === "legacy" ? [k.legacyId] : [])),
    ),
  ));
  if (rows.length !== ids.length) {
    throw new UserError(400, "Give distinct products from this shop.", { field: ["input"], code: "INVALID_PUBLISHABLE_ID" });
  }
  const byLegacy = new Map(rows.map(row => [row.legacy, row.id]));
  const resolved = keys.map(k => k.kind === "uuid" ? k.id : byLegacy.get(k.legacyId)!);
  return { resourceType: "product", publish: resolved.slice(0, add.length), unpublish: resolved.slice(add.length) };
}

export const publicationMutationResolvers = {
  async channelUpdate(_: unknown, args: AccountChange, ctx: AdminGraphqlCtx) {
    const action = "cm.channel.update";
    const field = ["input"];
    try {
      const params = await catalogSnapshot(ctx, action, args, async () => {
        const found = await destination(ctx, "Channel", args.id);
        if (!found) throw new UserError(404, "Channel not found.", { field: ["id"], code: "NOT_FOUND" });
        const { account } = parseChannelUpdate(args.input);
        return { id: found.id ?? found.handle, body: account };
      });
      const result = await runGoverned(ctx, action, params, { field, allowedCodes: ACCOUNT_CODES });
      if (!result.ok) return { channel: null, userErrors: result.userErrors };
      ctx.memo.clear();
      return { channel: await channel(ctx, args.id), userErrors: [] };
    } catch (error) {
      const userErrors = mapWriteError(error, field, ACCOUNT_CODES);
      if (!userErrors) throw error;
      return { channel: null, userErrors };
    }
  },

  async publicationUpdate(_: unknown, args: PublicationChange, ctx: AdminGraphqlCtx) {
    const action = "cm.channel.publish";
    const field = ["input"];
    try {
      const params = await catalogSnapshot(ctx, action, args, async () => {
        const found = await destination(ctx, "Publication", args.id);
        if (!found) throw new UserError(404, "Publication not found.", { field: ["id"], code: "PUBLICATION_NOT_FOUND" });
        return { id: found.id ?? found.handle, body: await planProducts(ctx, args) };
      });
      const result = await runGoverned(ctx, action, params, { field, allowedCodes: PUBLICATION_CODES });
      if (!result.ok) return { publication: null, userErrors: result.userErrors };
      ctx.memo.clear();
      return { publication: await publication(ctx, args.id), userErrors: [] };
    } catch (error) {
      const userErrors = mapWriteError(error, field, PUBLICATION_CODES);
      if (!userErrors) throw error;
      return { publication: null, userErrors };
    }
  },

  publishablePublish: mutation(true),
  publishableUnpublish: mutation(false),
};
