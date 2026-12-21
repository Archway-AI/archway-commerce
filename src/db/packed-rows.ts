// Several small reads in one statement, with every value typed exactly as a plain drizzle select types it.
//
// Each row travels as a text array: every column in its type's own text output (`format('%s', column)`), which is what Postgres sends a
// plain select in the text protocol. `unpackRow` then turns each value back the way that select would: pg's parser for the column's type
// (with drizzle's own exceptions: timestamps, dates and intervals stay text), then the column's mapFromDriverValue. So a bigint stays a
// bigint above 2^53, a numeric keeps its scale ("12.50"), a char(n) keeps its padding, bytea comes back as a Buffer and a timestamp keeps
// its microseconds until drizzle makes it a Date, as it always did.
import { getTableColumns, is, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { PgArray } from "drizzle-orm/pg-core";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import pg from "pg";

export type PackedFields = Record<string, PgColumn>;
/** What a select of `fields` returns for one row. */
export type Unpacked<F extends PackedFields> = { [K in keyof F]: F[K]["_"]["notNull"] extends true ? F[K]["_"]["data"] : F[K]["_"]["data"] | null };

// Type OIDs by the SQL type drizzle declares (the base type, and its array).
const OIDS: Record<string, [base: number, array: number]> = {
  uuid: [2950, 2951], text: [25, 1009], varchar: [1043, 1015], char: [1042, 1014], integer: [23, 1007], smallint: [21, 1005],
  bigint: [20, 1016], numeric: [1700, 1231], boolean: [16, 1000], jsonb: [3802, 3807], json: [114, 199], bytea: [17, 1001],
  "double precision": [701, 1022], real: [700, 1021], "timestamp with time zone": [1184, 1185], timestamp: [1114, 1115], date: [1082, 1182], interval: [1186, 1187],
};
// drizzle's node-postgres session leaves these as text (drizzle-orm/node-postgres/session.js) and maps them itself.
const AS_TEXT = new Set([1184, 1114, 1082, 1186, 1231, 1115, 1185, 1187, 1182]);

function oidOf(column: PgColumn): number {
  const type = column.getSQLType();
  const array = type.endsWith("]");
  const base = (array ? type.slice(0, type.indexOf("[")) : type).replace(/\(.*\)$/, "").trim();
  const oids = OIDS[base];
  if (!oids || (array && is(column, PgArray) && is(column.baseColumn, PgArray))) throw new Error(`packed rows: no parser for ${column.name} (${type})`);
  return oids[array ? 1 : 0];
}

function parserOf(column: PgColumn): (text: string) => unknown {
  const oid = oidOf(column);
  return AS_TEXT.has(oid) ? (text) => text : pg.types.getTypeParser(oid, "text");
}

/** One row of `fields` as a text array (the column order of `fields`). A null stays null. */
export function packRow(fields: PackedFields): SQL<(string | null)[]> {
  const columns = Object.values(fields).map((c) => {
    oidOf(c);
    return sql`case when ${c} is null then null else format('%s', ${c}) end`;
  });
  return sql<(string | null)[]>`array[${sql.join(columns, sql`, `)}]::text[]`;
}

/** Every column of `table`, for packRow and unpackRow (what `db.select().from(table)` returns). */
export const allColumns = <T extends PgTable>(table: T) => getTableColumns(table) as T["_"]["columns"];

/** A packed row back as the select of `fields` would have returned it. */
export function unpackRow<F extends PackedFields>(fields: F, values: readonly (string | null)[]): Unpacked<F> {
  const keys = Object.keys(fields);
  if (values.length !== keys.length) throw new Error(`packed rows: ${values.length} values for ${keys.length} fields`);
  const row: Record<string, unknown> = {};
  keys.forEach((key, i) => {
    const column = fields[key];
    const text = values[i];
    row[key] = text === null ? null : column.mapFromDriverValue(parserOf(column)(text));
  });
  return row as Unpacked<F>;
}
