export type LineAttribute = { key: string; value: string };

/**
 * The line attributes a shopper sees, by Shopify's rule: a key that does not start with "_" and a value that is not blank. The others stay on
 * the line, in the order and its webhooks, and are never shown to the shopper.
 */
export function visibleLineAttributes(attributes: readonly LineAttribute[] | null | undefined): LineAttribute[] {
  return (attributes ?? []).filter((a) => a.key !== "" && !a.key.startsWith("_") && a.value.trim() !== "");
}
