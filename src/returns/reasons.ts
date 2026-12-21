// Shopify's ReturnReasonDefinition (Customer Account API): the reason a customer picks for a returned item. Its id is
// gid://shopify/ReturnReasonDefinition/<handle>; the handle is the reason in kebab case. A ReturnReason of UNKNOWN has no definition.
import { inboundGid } from "../format.ts";
import type { ReturnReason } from "../db/schema.ts";

const DEFINITIONS: readonly { reason: ReturnReason; handle: string; name: string }[] = [
  { reason: "color", handle: "color", name: "Color" },
  { reason: "defective", handle: "defective", name: "Defective" },
  { reason: "not_as_described", handle: "not-as-described", name: "Not as described" },
  { reason: "other", handle: "other", name: "Other" },
  { reason: "size_too_large", handle: "size-too-large", name: "Size was too large" },
  { reason: "size_too_small", handle: "size-too-small", name: "Size was too small" },
  { reason: "style", handle: "style", name: "Style" },
  { reason: "unwanted", handle: "unwanted", name: "Unwanted" },
  { reason: "wrong_item", handle: "wrong-item", name: "Wrong item" },
];
const PREFIX = "gid://shopify/ReturnReasonDefinition/";

/** The definition of a reason, as the API shows it; null for `unknown`. */
export function reasonDefinitionOf(reason: ReturnReason) {
  const d = DEFINITIONS.find((x) => x.reason === reason);
  return d ? { id: `${PREFIX}${d.handle}`, handle: d.handle, name: d.name, deleted: false } : null;
}

/** The reason a returnReasonDefinitionId names (its gid, or the bare handle); null when it names none. */
export function reasonOfDefinitionId(id: string): ReturnReason | null {
  const normalized = inboundGid(id);
  const handle = normalized.startsWith(PREFIX) ? normalized.slice(PREFIX.length) : normalized;
  return DEFINITIONS.find((x) => x.handle === handle)?.reason ?? null;
}

/** Every definition a shop offers: the standard Shopify reasons. A client reads them from LineItem.suggestedReturnReasonDefinitions. */
export const allReasonDefinitions = () => DEFINITIONS.map((d) => reasonDefinitionOf(d.reason)!);
