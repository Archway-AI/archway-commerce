// Paging for the admin list reads. One shape for every list: `first` (or `limit`) rows after the row whose id is `after` (or `cursor`), in id order,
// and `pageInfo: { hasNextPage, nextCursor }`, where `nextCursor` is the last id shown. Ids are UUIDv7, so id order is creation order, and the
// primary key (org_id, id) serves every page: the query filters by org first, then walks the key from the cursor.
import type { Context } from "hono";
import { uuid, WriteError } from "./input.ts";

export const MAX_PAGE = 100;
export const DEFAULT_PAGE = 50;

/** `first`/`after` are Shopify's names; `limit`/`cursor` are what the first lists took and keep working. Asking for both with different values is a mistake worth refusing. */
export function pageArgs(c: Context, max = MAX_PAGE): { limit: number; after: string | undefined } {
  const after = either(c, "after", "cursor");
  return { limit: limitArg(c, max), after: after === undefined ? undefined : uuid(after, "after") };
}

/** `first` (or `limit`) alone, for a list whose cursor is not a row id. */
export function limitArg(c: Context, max = MAX_PAGE): number {
  const raw = either(c, "first", "limit");
  const limit = raw === undefined ? Math.min(DEFAULT_PAGE, max) : Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > max) throw new WriteError(400, `first must be a whole number from 1 to ${max}`);
  return limit;
}

/** The value of one of two names for the same parameter. */
export function either(c: Context, a: string, b: string): string | undefined {
  const x = c.req.query(a), y = c.req.query(b);
  if (x !== undefined && y !== undefined && x !== y) throw new WriteError(400, `${a} and ${b} name the same thing; send one`);
  return x ?? y;
}

/** Existing list routes keep their original response when the caller omits pagination. */
export function optionalPageArgs(c: Context) {
  return ["first", "limit", "after", "cursor"].some((key) => c.req.query(key) !== undefined) ? pageArgs(c) : undefined;
}

/** Rows fetched as `limit + 1`: the extra one only says there is a next page. */
export function pageOf<T extends { id: string }>(rows: T[], limit: number) {
  const more = rows.length > limit;
  const items = more ? rows.slice(0, limit) : rows;
  return { items, pageInfo: { hasNextPage: more, nextCursor: more ? items[items.length - 1].id : null } };
}
