// Read-only smart-collection rule preview for the admin editor: evaluates a draft rule set with the exact same SQL predicate semantics
// as src/catalog/smart-collections.ts without writing to cm__collection_products.
import { eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { validateRuleSet } from "../catalog/smart-collections.ts";
import type { Queryable } from "../db/client.ts";
import { shops } from "../db/schema.ts";
import type { CollectionRuleSet } from "../db/schema.ts";
import { toMinor } from "../format.ts";
import { WriteError } from "./input.ts";

type Rule = CollectionRuleSet["rules"][number];
const SET = ["IS_SET", "IS_NOT_SET"];
const PRODUCT_STATUSES = ["active", "draft", "archived", "unlisted"] as const;
const MAX_PREVIEW = 100;
const DEFAULT_PREVIEW = 50;

function textTest(value: SQL, relation: string, wanted: string): SQL {
  switch (relation) {
    case "EQUALS": return sql`lower(${value}) = lower(${wanted})`;
    case "NOT_EQUALS": return sql`lower(${value}) <> lower(${wanted})`;
    case "STARTS_WITH": return sql`starts_with(lower(${value}), lower(${wanted}))`;
    case "ENDS_WITH": return sql`right(lower(${value}), char_length(lower(${wanted}))) = lower(${wanted})`;
    case "CONTAINS": return sql`strpos(lower(${value}), lower(${wanted})) > 0`;
    default: return sql`strpos(lower(${value}), lower(${wanted})) = 0`;
  }
}

const OPERATOR: Record<string, SQL> = { EQUALS: sql`=`, NOT_EQUALS: sql`<>`, GREATER_THAN: sql`>`, LESS_THAN: sql`<` };
function numberTest(value: SQL, relation: string, wanted: string | number): SQL {
  if (relation === "IS_SET") return sql`${value} is not null`;
  if (relation === "IS_NOT_SET") return sql`${value} is null`;
  return sql`${value} ${OPERATOR[relation]} ${String(wanted)}::numeric`;
}

const SELLABLE = sql`base.cm__variant_sellable(v.org_id, v.id)`;
const someVariant = (test: SQL): SQL =>
  sql`exists (select 1 from base.cm__variants v where v.org_id = p.org_id and v.product_id = p.id and ${test})`;

function ruleTest(orgId: string, currency: string, { column, relation, condition: wanted }: Rule): SQL {
  switch (column) {
    case "TITLE": return textTest(sql`p.title`, relation, wanted);
    case "TYPE":
    case "VENDOR": {
      const value = column === "TYPE" ? sql`p.product_type` : sql`p.vendor`;
      return relation === "IS_SET" ? sql`${value} <> ''` : relation === "IS_NOT_SET" ? sql`${value} = ''` : textTest(value, relation, wanted);
    }
    case "TAG": {
      const negated = relation === "NOT_EQUALS" || relation === "NOT_CONTAINS";
      const found = sql`exists (select 1 from unnest(p.tags) tag where ${textTest(sql`tag`, negated ? relation.slice(4) : relation, wanted)})`;
      return negated ? sql`not ${found}` : found;
    }
    case "VARIANT_TITLE": return someVariant(textTest(sql`v.title`, relation, wanted));
    case "VARIANT_PRICE": return someVariant(numberTest(sql`v.price_minor`, relation, toMinor(Number(wanted), currency)));
    case "VARIANT_COMPARE_AT_PRICE": return someVariant(numberTest(sql`v.compare_at_minor`, relation, SET.includes(relation) ? 0 : toMinor(Number(wanted), currency)));
    case "VARIANT_WEIGHT": return someVariant(numberTest(sql`v.weight_grams`, relation, wanted));
    case "VARIANT_INVENTORY": return someVariant(numberTest(SELLABLE, relation, wanted));
    case "IS_PRICE_REDUCED": {
      const reduced = someVariant(sql`v.compare_at_minor > v.price_minor`);
      return wanted === "true" ? reduced : sql`not ${reduced}`;
    }
    case "PRODUCT_TAXONOMY_NODE_ID": {
      const inside = sql`coalesce(p.category_id in (
        with recursive tree(id) as (
          select id from base.cm__taxonomy_categories where org_id = ${orgId} and id = ${wanted}
          union all
          select c.id from base.cm__taxonomy_categories c join tree on c.org_id = ${orgId} and c.parent_id = tree.id
        ) select id from tree), false)`;
      return relation === "EQUALS" ? inside : sql`not ${inside}`;
    }
    default:
      throw new WriteError(400, `Unknown rule column ${column}`);
  }
}

function compileRuleSet(orgId: string, currency: string, set: CollectionRuleSet): SQL {
  const tests = set.rules.map((r) => sql`(${ruleTest(orgId, currency, r)})`);
  return sql`(${sql.join(tests, set.appliedDisjunctively ? sql` or ` : sql` and `)})`;
}

export type RulePreviewProduct = {
  id: string;
  title: string;
  handle: string;
  status: string;
  imageUrl: string | null;
  minPriceMinor: string | null;
  maxPriceMinor: string | null;
  currency: string;
};

export async function previewCollectionRules(
  db: Queryable,
  orgId: string,
  body: unknown,
): Promise<{ products: RulePreviewProduct[]; totalCount: number }> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new WriteError(400, "body must be an object");
  }
  const raw = body as Record<string, unknown>;
  const ruleSet = validateRuleSet(raw.ruleSet);

  const rawStatus = typeof raw.status === "string" && raw.status.trim() !== "" ? raw.status.trim() : undefined;
  if (rawStatus !== undefined && !(PRODUCT_STATUSES as readonly string[]).includes(rawStatus)) {
    throw new WriteError(400, `status must be one of ${PRODUCT_STATUSES.join(", ")}`);
  }

  let limit = DEFAULT_PREVIEW;
  if (raw.limit !== undefined) {
    if (typeof raw.limit !== "number" || !Number.isInteger(raw.limit) || raw.limit < 1 || raw.limit > MAX_PREVIEW) {
      throw new WriteError(400, `limit must be a whole number from 1 to ${MAX_PREVIEW}`);
    }
    limit = raw.limit;
  }

  const [shop] = await db.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
  const currency = shop?.currency ?? "USD";
  const predicate = compileRuleSet(orgId, currency, ruleSet);
  const statusClause = rawStatus ? sql`and p.status = ${rawStatus}` : sql``;

  const [{ rows: productRows }, { rows: countRows }] = await Promise.all([
    db.execute<{
      id: string;
      title: string;
      handle: string;
      status: string;
      imageUrl: string | null;
      minPriceMinor: string | null;
      maxPriceMinor: string | null;
    }>(sql`
      select
        p.id,
        p.title,
        p.handle,
        p.status,
        (select m.url from base.cm__media m where m.org_id = p.org_id and m.product_id = p.id and m.kind = 'image' order by m.position, m.id limit 1) as "imageUrl",
        (select min(v.price_minor)::text from base.cm__variants v where v.org_id = p.org_id and v.product_id = p.id) as "minPriceMinor",
        (select max(v.price_minor)::text from base.cm__variants v where v.org_id = p.org_id and v.product_id = p.id) as "maxPriceMinor"
      from base.cm__products p
      where p.org_id = ${orgId} ${statusClause} and ${predicate}
      order by lower(p.title) asc, p.id asc
      limit ${limit}
    `),
    db.execute<{ n: number }>(sql`
      select count(*)::int as n
      from base.cm__products p
      where p.org_id = ${orgId} ${statusClause} and ${predicate}
    `),
  ]);

  return {
    products: productRows.map((row) => ({ ...row, currency })),
    totalCount: countRows[0]?.n ?? 0,
  };
}
