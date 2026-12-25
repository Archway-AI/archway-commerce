// GET /inventory/items: the read behind the admin's inventory screens. One row per inventory item (a tracked or untracked variant that is not a bundle)
// with its levels at each active location, or at the one named by `locationId`, and the totals of those levels. Pages are cut by item id: `after` is the
// last `inventoryItemId` of the previous page and `pageInfo.nextCursor` is the one to send next. Quantities are as docs/inventory-states.md says:
// `onHand` is Shopify's total, `available` the sellable pool less committed and reserved, `unavailable` the four states.
import { and, eq, inArray, sql } from "drizzle-orm";
import { uuid, WriteError } from "../admin/input.ts";
import type { Db } from "../db/client.ts";
import { inventoryLevels, locations } from "../db/schema.ts";
import { PRODUCT_STILL_URL, stillUrl } from "../catalog/media-view.ts";
import { levelView } from "./ops.ts";

type View = ReturnType<typeof levelView>;
type Counts = Pick<View, "available" | "committed" | "reserved" | "onHand" | "incoming" | "unavailable">;

const flag = (value: string | undefined, name: string) => {
  if (value === undefined) return undefined;
  if (value !== "true" && value !== "false") throw new WriteError(400, `${name} must be true or false`);
  return value === "true";
};

const counts = (v: Counts): Counts => ({ available: v.available, committed: v.committed, reserved: v.reserved, onHand: v.onHand, incoming: v.incoming, unavailable: v.unavailable });

const sumOf = (levels: Counts[]): Counts => levels.reduce((t, l) => ({
  available: t.available + l.available, committed: t.committed + l.committed, reserved: t.reserved + l.reserved, onHand: t.onHand + l.onHand, incoming: t.incoming + l.incoming,
  unavailable: {
    damaged: t.unavailable.damaged + l.unavailable.damaged, qualityControl: t.unavailable.qualityControl + l.unavailable.qualityControl,
    safetyStock: t.unavailable.safetyStock + l.unavailable.safetyStock, other: t.unavailable.other + l.unavailable.other, total: t.unavailable.total + l.unavailable.total,
  },
}), { available: 0, committed: 0, reserved: 0, onHand: 0, incoming: 0, unavailable: { damaged: 0, qualityControl: 0, safetyStock: 0, other: 0, total: 0 } });

export async function readItems(db: Db, orgId: string, query: Record<string, string>) {
  const limit = query.limit === undefined ? 50 : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new WriteError(400, "limit must be a whole number of at least 1");
  const rawIds = query.ids?.trim();
  const ids = rawIds ? [...new Set(rawIds.split(",").map((s) => s.trim()).filter(Boolean))] : undefined;
  if (ids && ids.length > 250) throw new WriteError(400, "Select at most 250 inventory items");
  const selection = ids?.map((id) => uuid(id, "ids"));
  const take = selection ? selection.length : Math.min(limit, 250);
  const locationId = query.locationId ? uuid(query.locationId, "locationId") : undefined;
  const after = query.after ? uuid(query.after, "after") : undefined;
  const lowStock = flag(query.lowStock, "lowStock") === true;
  const tracked = flag(query.tracked, "tracked");
  const includeUnstocked = flag(query.includeUnstocked, "includeUnstocked") === true;
  const q = query.q?.trim() ? `%${query.q.trim().replace(/[\\%_]/g, "\\$&")}%` : undefined;

  // The levels that count for a request: the named location's, or every active location's.
  const scope = locationId ? sql`i.location_id = ${locationId}` : sql`l.active`;
  const levelsIn = (extra = sql``) => sql`select 1 from base.cm__inventory_levels i join base.cm__locations l on l.org_id = i.org_id and l.id = i.location_id
    where i.org_id = v.org_id and i.variant_id = v.id and ${scope} ${extra}`;
  const { rows } = selection && selection.length === 0
    ? { rows: [] as { id: string; productId: string; productTitle: string; variantTitle: string; sku: string | null; tracked: boolean; imageUrl: string | null }[] }
    : await db.execute<{ id: string; productId: string; productTitle: string; variantTitle: string; sku: string | null; tracked: boolean; imageUrl: string | null }>(sql`
    select v.id, p.id as "productId", p.title as "productTitle", v.title as "variantTitle", v.sku, v.inventory_tracked as tracked, coalesce(${stillUrl(sql`vm`)}, ${PRODUCT_STILL_URL}) as "imageUrl"
    from base.cm__variants v
    join base.cm__products p on p.org_id = v.org_id and p.id = v.product_id
    left join base.cm__media vm on vm.org_id = v.org_id and vm.id = v.media_id
    where v.org_id = ${orgId}
      and not exists (select 1 from base.cm__bundle_components b where b.org_id = v.org_id and b.bundle_variant_id = v.id)
      ${selection ? sql`and v.id = any(${sql.param(selection)}::uuid[])` : sql``}
      ${after ? sql`and v.id > ${after}` : sql``}
      ${tracked === undefined ? sql`` : sql`and v.inventory_tracked = ${tracked}`}
      ${q ? sql`and (p.title ilike ${q} or v.title ilike ${q} or v.sku ilike ${q})` : sql``}
      ${includeUnstocked ? sql`` : sql`and exists (${levelsIn()})`}
      ${lowStock ? sql`and exists (${levelsIn(sql`and i.low_stock_threshold is not null and i.on_hand - i.committed - i.reserved <= i.low_stock_threshold`)})` : sql``}
    order by v.id limit ${selection ? take : take + 1}`);
  const page = selection ? rows : rows.slice(0, take);

  const levelRows = page.length ? await db.select({ level: inventoryLevels, locationName: locations.name }).from(inventoryLevels)
    .innerJoin(locations, and(eq(locations.orgId, inventoryLevels.orgId), eq(locations.id, inventoryLevels.locationId)))
    .where(and(eq(inventoryLevels.orgId, orgId), inArray(inventoryLevels.variantId, page.map((r) => r.id)), locationId ? eq(inventoryLevels.locationId, locationId) : eq(locations.active, true)))
    .orderBy(locations.name, locations.id) : [];
  const byItem = new Map<string, { locationName: string; view: View }[]>();
  for (const { level, locationName } of levelRows) byItem.set(level.variantId, [...(byItem.get(level.variantId) ?? []), { locationName, view: levelView(level) }]);

  return {
    items: page.map((r) => {
      const levels = (byItem.get(r.id) ?? []).map(({ locationName, view }) => ({
        locationId: view.locationId, locationName, ...counts(view), lowStockThreshold: view.lowStockThreshold, version: view.version,
      }));
      return {
        inventoryItemId: r.id, productId: r.productId, productTitle: r.productTitle, variantTitle: r.variantTitle, sku: r.sku, imageUrl: r.imageUrl, tracked: r.tracked,
        levels, totals: sumOf(levels),
      };
    }),
    pageInfo: { nextCursor: rows.length > take ? page[page.length - 1].id : null },
  };
}
