import { and, or, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { isUuid, legacyIdFromString } from "./gids.ts";
import { parseSearchQuery, searchId } from "./search.ts";
import type { CompareOp, SearchExpr } from "./search.ts";

export function searchInSql(
  query: string | null | undefined,
  field: (field: string, op: CompareOp, value: string, prefix: boolean) => SQL | undefined,
  term: (value: string, prefix: boolean) => SQL | undefined,
): SQL | undefined {
  const compile = (expr: SearchExpr): SQL => {
    switch (expr.kind) {
      case "and": return sql`(${compile(expr.left)} and ${compile(expr.right)})`;
      case "or": return sql`(${compile(expr.left)} or ${compile(expr.right)})`;
      case "not": return sql`not (${compile(expr.expr)})`;
      case "field": return sql`coalesce(${field(expr.field, expr.op, expr.value, expr.prefix) ?? sql`false`}, false)`;
      case "term": return sql`coalesce(${term(expr.value, expr.prefix) ?? sql`false`}, false)`;
    }
  };

  const expr = parseSearchQuery(query);
  return expr ? compile(expr) : undefined;
}

export function textMatches(column: SQLWrapper, value: string, prefix: boolean, exact = false): SQL {
  const needle = value.toLowerCase();
  const text = sql`lower(${column})`;
  const match = prefix
    ? sql`starts_with(${text}, ${needle}) or exists (
        select 1 from regexp_split_to_table(${text}, '[[:space:]]+') as word
        where starts_with(word, ${needle})
      )`
    : exact ? sql`${text} = ${needle}` : sql`strpos(${text}, ${needle}) > 0`;
  return sql`(nullif(${column}, '') is not null and (${match}))`;
}

export function tagMatches(column: SQLWrapper, value: string, prefix: boolean): SQL {
  const needle = value.toLowerCase();
  return sql`exists (
    select 1 from unnest(${column}) as tag
    where ${prefix ? sql`starts_with(lower(tag), ${needle})` : sql`lower(tag) = ${needle}`}
  )`;
}

export function idMatches(legacyId: SQLWrapper, id: SQLWrapper, raw: string, type: string, op: CompareOp = "="): SQL {
  const suffix = searchId(raw, type);
  const number = legacyIdFromString(suffix);
  if (number !== null) return sql`${legacyId} ${sql.raw(op)} ${number.toString()}`;
  if (op !== "=") return sql`false`;
  return isUuid(suffix) ? sql`${id} = ${suffix}` : sql`false`;
}

export function boolMatches(column: SQLWrapper, raw: string): SQL {
  switch (raw.toLowerCase()) {
    case "true": case "1": case "yes": return sql`${column} is true`;
    case "false": case "0": case "no": return sql`${column} is false`;
    default: return sql`false`;
  }
}

export function numberMatches(column: SQLWrapper, op: CompareOp, raw: string): SQL {
  const number = Number(raw);
  return Number.isFinite(number) ? sql`(${column})::double precision ${sql.raw(op)} ${number}` : sql`false`;
}

export function dateMatches(column: SQLWrapper, op: CompareOp, raw: string): SQL | undefined {
  const bareDay = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const date = new Date(bareDay ? `${raw}T00:00:00.000Z` : raw);
  // UTC conversion can move even a year-one input into year zero, which PostgreSQL rejects.
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) return undefined;
  const start = sql`${date.toISOString()}::timestamptz`;
  const end = sql`${start} + ${bareDay ? sql`interval '24 hours'` : sql`interval '1 millisecond'`}`;
  switch (op) {
    case "=": return and(sql`${column} >= ${start}`, sql`${column} < ${end}`);
    case ">": return sql`${column} >= ${end}`;
    case ">=": return sql`${column} >= ${start}`;
    case "<": return sql`${column} < ${start}`;
    case "<=": return sql`${column} < ${end}`;
  }
}

export function anyTextMatches(columns: SQLWrapper[], value: string, prefix: boolean): SQL | undefined {
  return or(...columns.map((column) => textMatches(column, value, prefix)));
}
