// Shopify-style cursor connections for the Admin GraphQL API (first/after/last/before/reverse).
import { and, asc, desc, eq, getTableColumns, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { GraphQLError } from "graphql";
import type { Db } from "../db/client.ts";
import { isUuid, legacyIdFromString } from "./gids.ts";

export type PageArgs = {
  first?: number | null;
  after?: string | null;
  last?: number | null;
  before?: string | null;
  reverse?: boolean | null;
};

export type Connection<T> = {
  edges: { cursor: string; node: T }[];
  nodes: T[];
  pageInfo: {
    hasNextPage: boolean;
    hasPreviousPage: boolean;
    startCursor: string | null;
    endCursor: string | null;
  };
};

export const ADMIN_DEFAULT_PAGE_SIZE = 50;
export const ADMIN_MAX_PAGE_SIZE = 250;

export function encodeAdminCursor(kind: string, key: string): string {
  return Buffer.from(JSON.stringify({ k: kind, i: key })).toString("base64url");
}

export function decodeAdminCursor(cursor: string | null | undefined): { k: string; i: string } | null {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { k?: unknown; i?: unknown };
    if (typeof parsed?.k === "string" && typeof parsed?.i === "string") return { k: parsed.k, i: parsed.i };
    return null;
  } catch {
    return null;
  }
}

export function emptyConnection<T>(): Connection<T> {
  return {
    edges: [],
    nodes: [],
    pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
  };
}

export function checkBound(name: "first" | "last", n: number | null | undefined) {
  if (n == null) return;
  if (!Number.isInteger(n) || n < 0 || n > ADMIN_MAX_PAGE_SIZE) {
    throw new GraphQLError(`Argument '${name}' must be between 0 and ${ADMIN_MAX_PAGE_SIZE}.`, {
      extensions: { code: "BAD_USER_INPUT" },
    });
  }
}

/** Shopify's cap on an input array, and its words for one over it. */
export function checkInputSize(argumentName: string, size: number) {
  if (size > ADMIN_MAX_PAGE_SIZE) {
    throw new GraphQLError(`The input array size of ${size} is greater than the maximum allowed of ${ADMIN_MAX_PAGE_SIZE}.`, {
      extensions: { code: "MAX_INPUT_SIZE_EXCEEDED", argumentName },
    });
  }
}

export function cursorKey(kind: string, raw: string): string {
  const decoded = decodeAdminCursor(raw);
  if (!decoded || decoded.k !== kind) {
    throw new GraphQLError("Invalid cursor.", { extensions: { code: "BAD_USER_INPUT" } });
  }
  return decoded.i;
}

export function connection<T, N>(kind: string, items: readonly T[], keyOf: (item: T) => string, map: (item: T) => N, hasNextPage: boolean, hasPreviousPage: boolean): Connection<N> {
  const edges = items.map((item) => ({
    cursor: encodeAdminCursor(kind, keyOf(item)),
    node: map(item),
  }));
  return {
    edges,
    nodes: edges.map((e) => e.node),
    pageInfo: {
      hasNextPage,
      hasPreviousPage,
      startCursor: edges[0]?.cursor ?? null,
      endCursor: edges[edges.length - 1]?.cursor ?? null,
    },
  };
}

type ConnectionTable = PgTable & ({ legacyId: PgColumn } | { id: PgColumn });

export type PageSort = {
  // End the tuple with a shop-unique column to give rows with the same sort value a stable order.
  columns: [SQLWrapper, ...SQLWrapper[]];
  descending?: boolean;
  /** For connections with a text primary key instead of a UUID or numeric legacy ID. */
  textIdPattern?: RegExp;
};

export async function paginateInSql<T extends ConnectionTable, N>(
  db: Db, table: T, kind: string, scope: SQL, filter: SQL | undefined, sort: PageSort, args: PageArgs, map: (row: T["$inferSelect"]) => N,
  // A list can replace large or private values with lighter expressions of the same type.
  projection?: { [K in keyof T["$inferSelect"]]?: SQL<T["$inferSelect"][K]> },
): Promise<Connection<N>> {
  checkBound("first", args.first);
  checkBound("last", args.last);

  const source: ConnectionTable = table;
  const sortValues = sort.columns.map((column) => sql`(${column})::text`);
  const anchor = async (raw: string | null | undefined) => {
    if (!raw) return undefined;
    const key = cursorKey(kind, raw);
    const id = "legacyId" in table ? legacyIdFromString(key)
      : (sort.textIdPattern?.test(key) ?? isUuid(key)) ? key : null;
    if (id === null) return undefined;
    const [row] = await db.select({ key: sql<string[]>`array[${sql.join(sortValues, sql`, `)}]` }).from(source)
      // By the caller's scope (the shop, and for an app token the window it may read), not by the query's filter: a row that has left the query since the page was
      // served still marks the place, and a row the caller may never read marks none (a cursor is unsigned, so it can name any row).
      .where(and(scope, eq("legacyId" in table ? table.legacyId : table.id, id)));
    return row?.key;
  };
  const [after, before] = await Promise.all([anchor(args.after), anchor(args.before)]);
  const descending = Boolean(sort.descending) !== Boolean(args.reverse);
  const tuple = (values: SQLWrapper[]) => sql`(${sql.join(values, sql`, `)})`;
  const seek = (key: string[] | undefined, lessThan: boolean) => key && sql`
    ${tuple(sort.columns)} ${lessThan ? sql`<` : sql`>`} ${tuple(key.map((value) => sql`${value}`))}
  `;

  const fromEnd = args.first == null && args.last != null;
  const size = args.first ?? args.last ?? ADMIN_DEFAULT_PAGE_SIZE;
  const order = descending !== fromEnd ? desc : asc;
  const page = projection ? db.select({ ...getTableColumns(source), ...projection }).from(source) : db.select().from(source);
  // A search predicate can narrow the caller’s authorized rows, never replace that scope.
  page.where(and(and(scope, filter), seek(after, descending), seek(before, !descending)));
  page.orderBy(...sort.columns.map(order));
  page.limit(size + 1);
  let items = await page as T["$inferSelect"][];

  const more = items.length > size;
  if (more) items = items.slice(0, size);
  if (fromEnd) items.reverse();
  let hasPreviousPage = Boolean(after) || (fromEnd && more);
  const hasNextPage = Boolean(before) || (!fromEnd && more);
  if (!fromEnd && args.last != null && items.length > args.last) {
    items = items.slice(items.length - args.last);
    hasPreviousPage = true;
  }

  return connection(kind, items, (row) => String("legacyId" in table ? row.legacyId : row.id), map, hasNextPage, hasPreviousPage);
}

/** Slices an already-ordered list with Relay/Shopify cursor pagination. Validates first/last bounds. */
export function paginate<T, N = T>(
  kind: string,
  all: readonly T[],
  keyOf: (item: T) => string,
  args: PageArgs = {},
  map: (item: T) => N = (x) => x as unknown as N,
): Connection<N> {
  checkBound("first", args.first);
  checkBound("last", args.last);

  const list = args.reverse ? [...all].reverse() : [...all];
  const findCursor = (raw: string): number => {
    const key = cursorKey(kind, raw);
    return list.findIndex((item) => keyOf(item) === key);
  };

  let start = 0;
  let end = list.length;
  if (args.after) {
    const idx = findCursor(args.after);
    if (idx >= 0) start = idx + 1;
  }
  if (args.before) {
    const idx = findCursor(args.before);
    if (idx >= 0) end = idx;
  }

  let items = list.slice(start, end);
  let hasNextPage = end < list.length;
  let hasPreviousPage = start > 0;

  const first = args.first ?? (args.last == null ? ADMIN_DEFAULT_PAGE_SIZE : null);
  if (first != null && items.length > first) {
    items = items.slice(0, first);
    hasNextPage = true;
  }
  if (args.last != null && items.length > args.last) {
    items = items.slice(items.length - args.last);
    hasPreviousPage = true;
  }

  return connection(kind, items, keyOf, map, hasNextPage, hasPreviousPage);
}
