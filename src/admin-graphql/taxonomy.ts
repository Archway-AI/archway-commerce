import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { tickBatch } from "../catalog/loaders.ts";
import { categoryIdOf } from "../catalog/taxonomy.ts";
import { taxonomyAttributes as attributes, taxonomyCategories as categories } from "../db/schema.ts";
import { gid, inboundGid } from "../format.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { paginate, paginateInSql, type PageArgs } from "./paging.ts";

type Category = typeof categories.$inferSelect;
type Attribute = typeof attributes.$inferSelect;
type Value = Attribute["values"][number];
type CategoryArgs = PageArgs & {
  search?: string | null;
  childrenOf?: string | null;
  siblingsOf?: string | null;
  descendantsOf?: string | null;
};

const categoryGid = (id: string) => gid("TaxonomyCategory", id);

// Products, node lookups and pages can all ask for the same paths and choice lists in one request.
function read<T>(ctx: AdminGraphqlCtx, kind: string, id: string, load: (ids: string[]) => Promise<Map<string, T>>) {
  return once(ctx, `taxonomy:${kind}:${id}`, async () => {
    const batch = await once(ctx, `taxonomy:${kind}`, async () => tickBatch(load));
    return batch(id);
  });
}

function attributeById(ctx: AdminGraphqlCtx, id: string) {
  return read(ctx, "attribute", id, async ids => {
    const rows = await ctx.db.select().from(attributes).where(and(eq(attributes.orgId, ctx.orgId), inArray(attributes.id, ids)));
    return new Map(rows.map(row => [row.id, row]));
  });
}

function valueNode(value: Value) {
  return { __typename: "TaxonomyValue", id: gid("TaxonomyValue", value.id), name: value.name };
}

function choiceNode(ctx: AdminGraphqlCtx, { id, name }: Pick<Attribute, "id" | "name">) {
  return {
    __typename: "TaxonomyChoiceListAttribute", id: gid("TaxonomyAttribute", id), name,
    values: async (args: PageArgs) => {
      const attribute = await attributeById(ctx, id);
      if (!attribute) throw new Error("Missing taxonomy attribute for category.");
      return paginate(`TaxonomyValue:${id}`, attribute.values, v => v.id, args, valueNode);
    },
  };
}

async function pathToRoot(ctx: AdminGraphqlCtx, id: string) {
  const path = await read(ctx, "path", id, async ids => {
    const { rows } = await ctx.db.execute<{ leaf: string; ids: string[]; names: string[] }>(sql`
      with recursive paths(leaf, parent_id, ids, names) as (
        select id, parent_id, array[id], array[name] from ${categories}
        where org_id = ${ctx.orgId} and id = any(${sql.param(ids)}::text[])
        union all
        select p.leaf, c.parent_id, p.ids || c.id, p.names || c.name
        from paths p join ${categories} c on c.org_id = ${ctx.orgId} and c.id = p.parent_id
        where not (c.id = any(p.ids))
      )
      select leaf, ids, names from paths where parent_id is null
    `);
    return new Map(rows.map(row => [row.leaf, row]));
  });
  if (!path) throw new Error("Taxonomy category has no path to a root.");
  return path;
}

function children(ctx: AdminGraphqlCtx, id: string) {
  return read(ctx, "children", id, async ids => {
    const groups = new Map(ids.map(parent => [parent, [] as string[]]));
    const rows = await ctx.db.select({ id: categories.id, parent: categories.parentId }).from(categories)
      .where(and(eq(categories.orgId, ctx.orgId), eq(categories.isArchived, false), inArray(categories.parentId, ids)))
      .orderBy(categories.name, categories.id);
    for (const row of rows) if (row.parent) groups.get(row.parent)!.push(categoryGid(row.id));
    return groups;
  });
}

function categoryNode(ctx: AdminGraphqlCtx, row: Category) {
  const path = () => pathToRoot(ctx, row.id);
  return {
    __typename: "TaxonomyCategory", id: categoryGid(row.id), name: row.name, isArchived: row.isArchived,
    isRoot: row.parentId === null, parentId: row.parentId ? categoryGid(row.parentId) : null,
    childrenIds: () => children(ctx, row.id),
    isLeaf: async () => (await children(ctx, row.id))!.length === 0,
    level: async () => (await path()).ids.length - 1,
    ancestorIds: async () => (await path()).ids.slice(1).map(categoryGid),
    fullName: async () => [...(await path()).names].reverse().join(" > "),
    // One master attribute may appear more than once under different handles and labels.
    attributes: (args: PageArgs) => paginate(`TaxonomyCategoryAttribute:${row.id}`, row.attributes,
      attribute => attribute.handle, args, attribute => choiceNode(ctx, attribute)),
  };
}

export async function taxonomyCategoryById(ctx: AdminGraphqlCtx, id: string) {
  const row = await read(ctx, "category", id, async ids => {
    const rows = await ctx.db.select().from(categories).where(and(eq(categories.orgId, ctx.orgId), inArray(categories.id, ids)));
    return new Map(rows.map(row => [row.id, row]));
  });
  return row ? categoryNode(ctx, row) : null;
}

export async function resolveTaxonomyNode(ctx: AdminGraphqlCtx, rawId: string) {
  const match = /^gid:\/\/shopify\/Taxonomy(Category|Attribute|Value)\/([A-Za-z0-9-]+)$/.exec(inboundGid(rawId));
  if (!match) return null;
  const [, kind, id] = match;
  if (kind === "Category") return taxonomyCategoryById(ctx, id);
  if (kind === "Attribute") {
    const attribute = await attributeById(ctx, id);
    return attribute ? choiceNode(ctx, attribute) : null;
  }
  const value = await read(ctx, "value", id, async ids => {
    const { rows } = await ctx.db.execute<Value>(sql`
      select wanted.id, item->>'name' as name from unnest(${sql.param(ids)}::text[]) wanted(id)
      join ${attributes} a on a.org_id = ${ctx.orgId} and a."values" @> jsonb_build_array(jsonb_build_object('id', wanted.id))
      cross join lateral jsonb_array_elements(a."values") item where item->>'id' = wanted.id
    `);
    return new Map(rows.map(row => [row.id, row]));
  });
  return value ? valueNode(value) : null;
}

function categoryFilterId(raw?: string | null) {
  if (raw == null) return;
  const id = categoryIdOf(raw);
  if (id === raw) throw new GraphQLError("Expected a TaxonomyCategory ID.", { extensions: { code: "BAD_USER_INPUT" } });
  return id;
}

export function taxonomyNode(ctx: AdminGraphqlCtx) {
  return {
    categories: (args: CategoryArgs) => {
      const search = args.search?.trim();
      const parent = categoryFilterId(args.childrenOf);
      const sibling = categoryFilterId(args.siblingsOf);
      const ancestor = categoryFilterId(args.descendantsOf);
      const scope = and(eq(categories.orgId, ctx.orgId), eq(categories.isArchived, false))!;
      const filter = and(
        !search && !parent && !sibling && !ancestor ? isNull(categories.parentId) : undefined,
        search ? sql`strpos(lower(${categories.name}), lower(${search})) > 0` : undefined,
        parent ? eq(categories.parentId, parent) : undefined,
        sibling ? sql`exists (select 1 from ${categories} s where s.org_id = ${ctx.orgId} and s.id = ${sibling}
          and s.id <> ${categories.id} and s.parent_id is not distinct from ${categories.parentId})` : undefined,
        ancestor ? sql`${categories.id} in (
          with recursive descendants(id) as (
            select id from ${categories} where org_id = ${ctx.orgId} and parent_id = ${ancestor} and not is_archived
            union
            select c.id from ${categories} c join descendants d on c.parent_id = d.id
            where c.org_id = ${ctx.orgId} and not c.is_archived
          ) select id from descendants where id <> ${ancestor}
        )` : undefined,
      );
      return paginateInSql(ctx.db, categories, "TaxonomyCategory", scope, filter,
        { columns: [categories.name, categories.id], textIdPattern: /^[A-Za-z0-9-]+$/ }, args, row => categoryNode(ctx, row));
    },
  };
}
