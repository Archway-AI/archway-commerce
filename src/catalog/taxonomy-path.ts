import { sql, type SQLWrapper } from "drizzle-orm";
import { taxonomyCategories } from "../db/schema.ts";

/** Render a product assignment and a selectable category with the same shop-scoped path. */
export function categoryFullName(org: SQLWrapper, categoryId: SQLWrapper) {
  return sql<string | null>`(
    with recursive path(id, name, parent_id, seen) as (
      select tc.id, tc.name, tc.parent_id, array[tc.id]
      from ${taxonomyCategories} tc
      where tc.org_id = ${org} and tc.id = ${categoryId}
      union all
      select parent.id, parent.name, parent.parent_id, path.seen || parent.id
      from ${taxonomyCategories} parent
      join path on parent.org_id = ${org} and parent.id = path.parent_id
      where not parent.id = any(path.seen)
    )
    select string_agg(name, ' > ' order by cardinality(seen) desc) from path
  )`;
}
