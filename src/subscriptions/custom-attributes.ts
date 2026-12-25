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

/** Exact leading-underscore single-use checkout/session/order/fulfillment binding or token keys stripped by default. */
const EPHEMERAL_EXACT_KEYS = /^_(?:checkout|fulfillment|order|session)_(?:binding|token)$/;

/**
 * Whether a checkout line attribute key is single-use / checkout-ephemeral and must NOT be carried
 * onto recurring subscription contract lines or renewal orders:
 *   - leading-underscore keys starting with `_ephemeral_` or `_once_`;
 *   - leading-underscore keys ending in `_nonce`;
 *   - leading-underscore single-use binding/token keys (`_checkout_binding`, `_checkout_token`,
 *     `_fulfillment_binding`, `_fulfillment_token`, `_order_binding`, `_order_token`,
 *     `_session_binding`, `_session_token`);
 *   - any extra merchant-configured key from `subscriptions.nonRecurringLineAttributeKeys`.
 * Matching trims outer whitespace and compares case-insensitively so casing or padding variations cannot bypass it.
 */
export function isEphemeralLineAttributeKey(key: string, extraExcludedKeys?: readonly string[]): boolean {
  const normalized = key.trim().toLowerCase();
  if (!normalized) return false;
  if (extraExcludedKeys?.some((k) => k.trim().toLowerCase() === normalized)) return true;
  if (!normalized.startsWith("_")) return false;
  return (
    normalized.startsWith("_ephemeral_")
    || normalized.startsWith("_once_")
    || normalized.endsWith("_nonce")
    || EPHEMERAL_EXACT_KEYS.test(normalized)
  );
}

/** Filters checkout line attributes down to durable attributes safe to carry onto recurring contract lines and renewals. */
export const recurringLineAttributesOf = (
  attributes: readonly Attribute[] | null | undefined,
  extraExcludedKeys?: readonly string[],
): Attribute[] =>
  (attributes ?? [])
    .filter((a) => !isEphemeralLineAttributeKey(a.key, extraExcludedKeys))
    .map((a) => ({ key: a.key, value: a.value }));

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
