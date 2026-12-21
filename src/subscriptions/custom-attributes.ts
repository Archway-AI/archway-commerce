// A subscription contract's own custom attributes (db/0789): Shopify's SubscriptionContract.customAttributes, and the attributes of each renewal order
// (the order webhook's note_attributes). A contract made at checkout starts with its origin order's; a contract made before 0789 holds none of its own
// (NULL) and reads its origin order's, so it renews as it did.
import { and, eq } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { orders } from "../db/schema.ts";
import type { Attribute, subscriptionContracts } from "../db/schema.ts";

/**
 * The keys only the Shopify importer writes on an order (src/importer): what the order was called and tagged on Shopify, and whether its prices held
 * tax (src/events/shopify/orders.ts reads `taxes_included` to say so). They describe that one order, so a contract does not take them on.
 */
const ORDER_ONLY_KEYS = new Set(["shopify_order_name", "shopify_tags", "taxes_included"]);

/** Whether a key is one only the importer writes on an order: the Admin API refuses it on a contract (src/admin-graphql/subscription-drafts.ts). */
export const isOrderOnlyKey = (key: string) => ORDER_ONLY_KEYS.has(key);

/** An order's attributes as a contract takes them on, and a contract's as it shows and renews them: without the order-only keys. */
export const contractAttributesOf = (attributes: readonly Attribute[]): Attribute[] =>
  attributes.filter((a) => !ORDER_ONLY_KEYS.has(a.key)).map((a) => ({ key: a.key, value: a.value }));

type ContractAttributesRow = Pick<typeof subscriptionContracts.$inferSelect, "orgId" | "originOrderId" | "customAttributes">;

/**
 * The contract's attributes: its own, or, on a contract made before 0789, its origin order's. `origin` is that order when the caller holds it.
 * An order-only key is never among them, however a row came to hold one: a renewal that carried `taxes_included` would tell webhook subscribers its
 * tax-exclusive prices include tax, and `shopify_order_name` would export it under an imported order's name.
 */
export async function contractAttributes(db: Db | Tx, c: ContractAttributesRow, origin?: { attributes: Attribute[] } | null): Promise<Attribute[]> {
  if (c.customAttributes) return contractAttributesOf(c.customAttributes);
  if (origin) return contractAttributesOf(origin.attributes);
  if (!c.originOrderId) return [];
  const [row] = await db.select({ attributes: orders.attributes }).from(orders).where(and(eq(orders.orgId, c.orgId), eq(orders.id, c.originOrderId)));
  return row ? contractAttributesOf(row.attributes) : [];
}
