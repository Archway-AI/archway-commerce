// Smart collections: a rule set (Shopify's shape) compiled to one SQL predicate over `base.cm__products p`, and the writes that keep
// cm__collection_products equal to what the predicate selects. Everything runs inside the caller's transaction. A collection with
// no rule set is manual and is never touched here. The values in a rule are always query parameters.
import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { queueEvent } from "../admin/events.ts";
import { WriteError } from "../admin/input.ts";
import type { Tx } from "../db/client.ts";
import { collections, shops } from "../db/schema.ts";
import type { CollectionRuleSet } from "../db/schema.ts";
import { categoryIdOf } from "./taxonomy.ts";
import { toMinor } from "../format.ts";

type Rule = CollectionRuleSet["rules"][number];
const MAX_RULES = 60;
const MAX_TEXT = 255;
const MAX_NUMBER = 15;

const TEXT = ["EQUALS", "NOT_EQUALS", "STARTS_WITH", "ENDS_WITH", "CONTAINS", "NOT_CONTAINS"];
const NUMBER = ["EQUALS", "NOT_EQUALS", "GREATER_THAN", "LESS_THAN"];
const SET = ["IS_SET", "IS_NOT_SET"];

/** What each column takes. `kind` picks how its condition is read and how the predicate is built. */
const COLUMNS = {
  TAG: { kind: "text", relations: TEXT },
  TITLE: { kind: "text", relations: TEXT },
  TYPE: { kind: "text", relations: [...TEXT, ...SET] },
  VENDOR: { kind: "text", relations: [...TEXT, ...SET] },
  VARIANT_TITLE: { kind: "text", relations: TEXT },
  VARIANT_PRICE: { kind: "number", relations: NUMBER },
  VARIANT_COMPARE_AT_PRICE: { kind: "number", relations: [...NUMBER, ...SET] },
  VARIANT_WEIGHT: { kind: "number", relations: [...NUMBER, ...SET] },
  VARIANT_INVENTORY: { kind: "number", relations: NUMBER },
  IS_PRICE_REDUCED: { kind: "boolean", relations: ["EQUALS"] },
  PRODUCT_TAXONOMY_NODE_ID: { kind: "category", relations: ["EQUALS", "NOT_EQUALS"] },
} as const;
type Column = keyof typeof COLUMNS;

const bad = (message: string): never => { throw new WriteError(400, message); };

function condition(column: Column, relation: string, value: unknown, at: string): string {
  if (SET.includes(relation)) {
    if (value !== undefined && value !== null && value !== "") bad(`${at}.condition must be empty for ${relation}`);
    return "";
  }
  if (typeof value !== "string" || value.includes("\0")) return bad(`${at}.condition must be text`);
  switch (COLUMNS[column].kind) {
    case "text":
      if (!value.trim() || value.length > MAX_TEXT) bad(`${at}.condition must be 1 to ${MAX_TEXT} characters`);
      return value;
    case "number": {
      const text = value.trim();
      const signed = column === "VARIANT_INVENTORY" ? "-?" : "";
      if (!new RegExp(`^${signed}\\d+(\\.\\d+)?$`).test(text) || text.length > MAX_NUMBER) bad(`${at}.condition must be a number`);
      return text;
    }
    case "boolean":
      if (value !== "true" && value !== "false") bad(`${at}.condition must be true or false`);
      return value;
    case "category": {
      const id = categoryIdOf(value.trim());
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) bad(`${at}.condition must be a taxonomy category id such as aa-1-2`);
      return id;
    }
  }
}

/** The rule set as it is stored, or a 400 naming what is wrong. A category gid becomes the bare id; IS_SET and IS_NOT_SET carry no condition. */
export function validateRuleSet(input: unknown): CollectionRuleSet {
  if (!input || typeof input !== "object" || Array.isArray(input)) return bad("ruleSet must be an object or null");
  const { appliedDisjunctively, rules } = input as Record<string, unknown>;
  if (typeof appliedDisjunctively !== "boolean") bad("ruleSet.appliedDisjunctively must be true or false");
  if (!Array.isArray(rules) || rules.length < 1 || rules.length > MAX_RULES) bad(`ruleSet.rules must hold 1 to ${MAX_RULES} rules`);
  return {
    appliedDisjunctively: appliedDisjunctively as boolean,
    rules: (rules as unknown[]).map((raw, i): Rule => {
      const at = `ruleSet.rules[${i}]`;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) bad(`${at} must be an object`);
      const { column, relation, condition: value } = raw as Record<string, unknown>;
      if (typeof column !== "string" || !Object.hasOwn(COLUMNS, column)) bad(`${at}.column must be one of ${Object.keys(COLUMNS).join(", ")}`);
      const spec = COLUMNS[column as Column];
      if (typeof relation !== "string" || !(spec.relations as readonly string[]).includes(relation)) {
        bad(`${at}.relation for ${column} must be one of ${spec.relations.join(", ")}`);
      }
      return { column: column as string, relation: relation as string, condition: condition(column as Column, relation as string, value, at) };
    }),
  };
}

// ---- the predicate -----------------------------------------------------------------------------

/** Text compare, case-insensitive; `value` is a column or expression and `wanted` a parameter. No LIKE, so % and _ are plain characters. */
function textTest(value: SQL, relation: string, wanted: string): SQL {
  switch (relation) {
    case "EQUALS": return sql`lower(${value}) = lower(${wanted})`;
    case "NOT_EQUALS": return sql`lower(${value}) <> lower(${wanted})`;
    case "STARTS_WITH": return sql`starts_with(lower(${value}), lower(${wanted}))`;
    case "ENDS_WITH": return sql`right(lower(${value}), char_length(lower(${wanted}))) = lower(${wanted})`;
    case "CONTAINS": return sql`strpos(lower(${value}), lower(${wanted})) > 0`;
    default: return sql`strpos(lower(${value}), lower(${wanted})) = 0`; // NOT_CONTAINS
  }
}

const OPERATOR: Record<string, SQL> = { EQUALS: sql`=`, NOT_EQUALS: sql`<>`, GREATER_THAN: sql`>`, LESS_THAN: sql`<` };
function numberTest(value: SQL, relation: string, wanted: string | number): SQL {
  if (relation === "IS_SET") return sql`${value} is not null`;
  if (relation === "IS_NOT_SET") return sql`${value} is null`;
  return sql`${value} ${OPERATOR[relation]} ${String(wanted)}::numeric`;
}

// The storefront's own availability: on hand, less committed and reserved, summed over the active locations (VARIANT_AVAILABLE in port.ts).
const SELLABLE = sql`base.cm__variant_sellable(v.org_id, v.id)`;

/** True when one of the product's own variants passes `test`. */
const someVariant = (test: SQL): SQL => sql`exists (select 1 from base.cm__variants v where v.org_id = p.org_id and v.product_id = p.id and ${test})`;

function ruleTest(orgId: string, currency: string, { column, relation, condition: wanted }: Rule): SQL {
  switch (column as Column) {
    case "TITLE": return textTest(sql`p.title`, relation, wanted);
    case "TYPE": case "VENDOR": {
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
  }
}

/** One predicate over `base.cm__products p` (of `orgId`, whose shop currency is `currency`). Rules are joined with OR when applied disjunctively, else AND. */
function compile(orgId: string, currency: string, set: CollectionRuleSet): SQL {
  const tests = set.rules.map((r) => sql`(${ruleTest(orgId, currency, r)})`);
  return sql`(${sql.join(tests, set.appliedDisjunctively ? sql` or ` : sql` and `)})`;
}

// ---- membership --------------------------------------------------------------------------------

type Smart = { id: string; ruleSet: CollectionRuleSet; currency: string };

/**
 * Makes the collection's membership equal to the predicate, for `productIds` only or (null) for every product, in one statement.
 * New members go after the highest position there is. Returns whether a row was inserted or deleted.
 */
async function reconcile(tx: Tx, orgId: string, { id, ruleSet, currency }: Smart, productIds: string[] | null): Promise<boolean> {
  const only = (column: SQL) => productIds ? sql`and ${column} in (${sql.join(productIds.map((p) => sql`${p}`), sql`, `)})` : sql``;
  const members = sql`base.cm__collection_products`;
  const { rows } = await tx.execute<{ changed: number }>(sql`
    with want as (
      select p.id, p.legacy_id from base.cm__products p
      where p.org_id = ${orgId} ${only(sql`p.id`)} and ${compile(orgId, currency, ruleSet)}
    ), gone as (
      delete from ${members} cp
      where cp.org_id = ${orgId} and cp.collection_id = ${id} ${only(sql`cp.product_id`)} and cp.product_id not in (select id from want)
      returning 1
    ), fresh as (
      insert into ${members} (org_id, collection_id, product_id, position)
      select ${orgId}, ${id}, w.id,
        (select coalesce(max(position), -1) from ${members} where org_id = ${orgId} and collection_id = ${id}) + row_number() over (order by w.legacy_id)
      from want w
      where not exists (select 1 from ${members} x where x.org_id = ${orgId} and x.collection_id = ${id} and x.product_id = w.id)
      on conflict do nothing
      returning 1
    )
    select ((select count(*) from gone) + (select count(*) from fresh))::int as changed`);
  if (!rows[0].changed) return false;
  const [row] = await tx.update(collections).set({ updatedAt: sql`now()` })
    .where(and(eq(collections.orgId, orgId), eq(collections.id, id))).returning();
  await queueEvent(tx, orgId, "collections/update", "Collection", row);
  return true;
}

/** Recomputes one collection's membership. A manual collection is left alone (false). Returns true when membership changed. */
export async function syncCollection(tx: Tx, orgId: string, collectionId: string): Promise<boolean> {
  const [row] = await tx.select({ ruleSet: collections.ruleSet }).from(collections)
    .where(and(eq(collections.orgId, orgId), eq(collections.id, collectionId))).for("no key update");
  if (!row?.ruleSet) return false;
  const [shop] = await tx.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
  return reconcile(tx, orgId, { id: collectionId, ruleSet: row.ruleSet, currency: shop.currency }, null);
}

async function smartCollections(tx: Tx, orgId: string): Promise<Smart[]> {
  const rows = await tx.select({ id: collections.id, ruleSet: collections.ruleSet, currency: shops.currency }).from(collections)
    .innerJoin(shops, eq(shops.orgId, collections.orgId))
    .where(and(eq(collections.orgId, orgId), isNotNull(collections.ruleSet))).orderBy(collections.legacyId);
  return rows.map((r) => ({ id: r.id, ruleSet: r.ruleSet!, currency: r.currency }));
}

/** Re-evaluates these products against every smart collection: one statement per smart collection. Returns the ids of the collections that changed. */
export async function syncProducts(tx: Tx, orgId: string, productIds: string[]): Promise<string[]> {
  if (!productIds.length) return [];
  const changed: string[] = [];
  for (const smart of await smartCollections(tx, orgId)) if (await reconcile(tx, orgId, smart, productIds)) changed.push(smart.id);
  return changed;
}

/** Recomputes every smart collection of the shop. Returns the ids of the collections that changed. */
export async function syncAll(tx: Tx, orgId: string): Promise<string[]> {
  const changed: string[] = [];
  for (const smart of await smartCollections(tx, orgId)) if (await reconcile(tx, orgId, smart, null)) changed.push(smart.id);
  return changed;
}
