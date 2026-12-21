import { getTableColumns, sql, type SQL } from "drizzle-orm";
import { PgDialect, type PgColumn, type PgTable } from "drizzle-orm/pg-core";
import type { QueryResult, QueryResultRow } from "pg";
import type { Queryable } from "./client.ts";

const dialect = new PgDialect();

type Fields = Record<string, PgColumn>;

/** Select and decode the same ordered columns, without a text-array round trip. */
export function projection(fields: Fields, parent?: string) {
  const selection = Object.entries(fields).map(([key, field]) => ({ path: parent ? [parent, key] : [key], field }));
  return { columns: sql.join(Object.values(fields), sql`, `), selection };
}

/** A fixed insert uses the table's encoders for JSON, arrays and timestamps. Omitted columns keep their database defaults. */
export function insertShape<T extends PgTable, K extends keyof T["$inferInsert"] & string>(table: T, keys: readonly K[]) {
  const fields = getTableColumns(table);
  const names = keys.map(key => sql.identifier(fields[key].name));
  const placeholders = keys.map((_, i) => sql.raw(`$${i + 1}`));
  return {
    statement: sql`insert into ${table} (${sql.join(names, sql`, `)}) values (${sql.join(placeholders, sql`, `)})`,
    bind(row: Pick<T["$inferInsert"], K>) {
      return keys.map(key => row[key] == null ? null : fields[key].mapToDriverValue(row[key])) as [unknown, ...unknown[]];
    },
  };
}

/**
 * Compile a fixed statement once. Use $1, $2, ... for all inputs. The session sends the pg
 * query on this handle's pool or transaction client, including its tenant binding and parsers.
 * PgBouncer transaction pooling keeps the same parameter binding and flat rows, without a name.
 */
export function prepared<Values extends [unknown, ...unknown[]], Row extends QueryResultRow>(name: string, statement: SQL, result?: ReturnType<typeof projection>) {
  const { sql, params } = dialect.sqlToQuery(statement);
  if (params.length) throw new Error(`Unexpected embedded parameter in ${name}`);
  const run = async (db: Queryable, ...values: Values): Promise<Row[]> => {
    const named = process.env.ARCHWAY_PG_PREPARED === "1" && process.env.ARCHWAY_PG_PGBOUNCER_TRANSACTION !== "1";
    if (result) {
      const query = db._.session.prepareQuery<{ execute: Row[]; all: Row[]; values: unknown[][] }>(
        { sql, params: values }, result.selection, named ? name : undefined, true,
      );
      return query.execute();
    }
    const query = db._.session.prepareQuery<{ execute: QueryResult<Row>; all: Row[]; values: unknown[][] }>(
      { sql, params: values }, undefined, named ? name : undefined, false,
    );
    return (await query.execute()).rows;
  };
  // The compiled text, for a plan check (`explain`) in a test.
  return Object.assign(run, { sql });
}
