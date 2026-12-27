import { paramsDigest } from "../governance/canonical.ts";
import { countResult } from "./connections.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { adminGid, derivedLegacyId, parseTypedGid } from "./gids.ts";
import { marketRows, readMarketNode } from "./markets.ts";
import { paginate, type PageArgs } from "./paging.ts";

type Row = Awaited<ReturnType<typeof marketRows>>[number];

function relationships(ctx: AdminGraphqlCtx) {
  return once(ctx, "market:relationships", async () => {
    const rows = await marketRows(ctx);
    const primary = rows.find(row => row.isPrimary);
    const parents = new Map<string, Row>();
    const children: Row[] = [];
    const byId = new Map<string, Row>();
    // ALL contains each SPECIFIED region. A market without conditions stands alone.
    for (const row of rows) {
      byId.set(derivedLegacyId(`${ctx.orgId}:market-relationship:${row.id}`), row);
      if (primary && !row.isPrimary && row.countries.length) {
        parents.set(row.id, primary);
        children.push(row);
      }
    }

    function node(id: string, child: Row) {
      const parent = parents.get(child.id);
      return {
        __typename: "MarketRelationship",
        id: adminGid("MarketRelationship", id),
        childMarket: () => readMarketNode(ctx, child, child.countries),
        parentMarket: () => parent ? readMarketNode(ctx, parent, parent.countries) : null,
      };
    }

    return { primary, children, parents, byId, node };
  });
}

export function marketRelationshipLinks(ctx: AdminGraphqlCtx, marketId: string) {
  async function related(direction: "children" | "parents") {
    const graph = await relationships(ctx);
    if (direction === "children") return graph.primary?.id === marketId ? graph.children : [];
    const parent = graph.parents.get(marketId);
    return parent ? [parent] : [];
  }
  const connection = async (direction: "children" | "parents", args: PageArgs): Promise<unknown> =>
    paginate(`Market:${marketId}:${direction}`, await related(direction), row => String(row.legacyId), args,
      row => readMarketNode(ctx, row, row.countries));
  return {
    childMarkets: (args: PageArgs) => connection("children", args),
    childMarketsCount: async () => countResult((await related("children")).length, {}),
    parentMarkets: (args: PageArgs) => connection("parents", args),
    parentMarketsCount: async () => countResult((await related("parents")).length, {}),
  };
}

export async function resolveMarketRelationshipNode(ctx: AdminGraphqlCtx, rawId: string) {
  const key = parseTypedGid(rawId, "MarketRelationship");
  if (key?.kind !== "legacy") return null;
  const id = String(key.legacyId);
  const graph = await relationships(ctx);
  const child = graph.byId.get(id);
  return child ? graph.node(id, child) : null;
}

export const marketRelationshipQueryResolvers = {
  marketRelationships: async (_: unknown, args: PageArgs, ctx: AdminGraphqlCtx) => {
    const graph = await relationships(ctx);
    return paginate("MarketRelationship", [...graph.byId], ([id]) => id, args, ([id, row]) => graph.node(id, row));
  },
  marketRelationshipsStatus: async (_: unknown, _args: unknown, ctx: AdminGraphqlCtx) => {
    // A synchronous projection has no rebuild job. Use a UUIDv8 of its snapshot as the opaque version.
    const rows = await marketRows(ctx);
    const hash = paramsDigest({ orgId: ctx.orgId, markets: rows.map(row => [row.id, row.isPrimary, row.version, row.countries]) });
    const version = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
    return { version };
  },
};
