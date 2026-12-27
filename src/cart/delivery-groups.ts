// A cart's delivery groups as the Storefront API shows them (CartDeliveryGroup), and the shopper's picks (cartSelectedDeliveryOptionsUpdate).
// A cart that ships in one group keeps the group id it always had, and its options are every rate the engine offered (pickup included). A cart
// whose lines sit in two or more shipping profiles has one group per profile (src/fulfillment/multi-profile.ts), each with its own rates.
import type { DeliverySelection } from "../db/schema.ts";
import { PROFILES_ZONE_ID } from "../fulfillment/multi-profile.ts";
import { deliveryGroupGid } from "../functions/apply.ts";
import type { CartPricing } from "./pricing.ts";

/** The selection key of a cart that ships in one group. */
export const ONE_GROUP = "shipping";

/** Price an explicit checkout choice without mutating the buyer's saved selections. */
export function withShippingOption(picks: DeliverySelection | null, id?: string | null): DeliverySelection | null {
  return id && id !== picks?.[ONE_GROUP] ? { ...picks, [ONE_GROUP]: id } : picks;
}

export type CartGroup = {
  id: string;
  key: string;
  /** The lines this group ships; null: every shipped line. */
  lineIds: string[] | null;
  options: { id: string; title: string; kind: string; amountMinor: bigint }[];
  /** The rate the shopper picked via cartSelectedDeliveryOptionsUpdate, or null before a valid pick. */
  selectedId: string | null;
  /** The rate charged by default (picked rate, or cheapest/engine default) for checkout pricing and discount weights. */
  chargedId: string | null;
};

export function cartDeliveryGroups(token: string, pricing: CartPricing, selection: DeliverySelection | null): CartGroup[] {
  if (pricing.deliveryGroups) {
    return pricing.deliveryGroups.map((g) => ({
      id: deliveryGroupGid(`${token}-${g.key}`),
      key: g.key,
      lineIds: g.lineIds,
      options: g.options,
      selectedId: g.options.find((o) => o.id === selection?.[g.key])?.id ?? null,
      chargedId: g.selectedId,
    }));
  }
  const ship = pricing.engine.shipping;
  const options = ship.options.map((o) => ({ id: o.id, title: o.title, kind: o.kind, amountMinor: o.discountedMinor }));
  const selectedId = options.find((o) => o.id === selection?.[ONE_GROUP])?.id ?? null;
  return [{ id: deliveryGroupGid(token), key: ONE_GROUP, lineIds: null, options, selectedId, chargedId: selectedId ?? ship.selectedId }];
}

type Pick = { deliveryGroupId: string; deliveryOptionHandle: string };
type PickError = { code: "INVALID_DELIVERY_GROUP" | "INVALID_DELIVERY_OPTION"; field: string[]; message: string };

/** The selection after `picks`, checked against the groups the cart has now; the first pick naming no group or no option of its group is refused. */
export function applyPicks(groups: CartGroup[], current: DeliverySelection | null, picks: readonly Pick[]): { selection: DeliverySelection } | { error: PickError } {
  // A whole-order method and split shipment picks are mutually exclusive.
  const next: DeliverySelection = { ...current };
  if (picks.length && !groups.some(g => g.key === ONE_GROUP)) delete next[ONE_GROUP];
  for (const [i, pick] of picks.entries()) {
    const group = groups.find((g) => g.id === pick.deliveryGroupId);
    if (!group) return { error: { code: "INVALID_DELIVERY_GROUP", field: ["selectedDeliveryOptions", String(i), "deliveryGroupId"], message: "The delivery group does not exist." } };
    if (!group.options.some((o) => o.id === pick.deliveryOptionHandle)) {
      return { error: { code: "INVALID_DELIVERY_OPTION", field: ["selectedDeliveryOptions", String(i), "deliveryOptionHandle"], message: "The delivery option is not offered for this delivery group." } };
    }
    next[group.key] = pick.deliveryOptionHandle;
  }
  return { selection: next };
}

/** What the picked shipping costs, once the shopper has picked: what the engine charges for it. Null before any valid pick. */
export function pickedShippingMinor(pricing: CartPricing, selection: DeliverySelection | null): bigint | null {
  if (!selection || !Object.keys(selection).length) return null;
  const ship = pricing.engine.shipping;
  if (!ship.required || !ship.covered) return null;
  if (pricing.deliveryGroups) {
    if (!pricing.deliveryGroups.some((g) => g.options.some((o) => o.id === selection[g.key]))) return null;
    const id = ship.options.find((o) => o.id.startsWith(`${PROFILES_ZONE_ID}:`))?.id;
    return ship.options.find((o) => o.id === id)?.discountedMinor ?? null;
  }
  return ship.options.find((o) => o.id === selection[ONE_GROUP])?.discountedMinor ?? null;
}

/**
 * The page's picks as the checkout link carries them (`shipping_rates`): `group:rate` pairs joined by commas, each part URI-encoded. Anything
 * else is no pick at all; a pick no shipment offers is ignored when the checkout is priced.
 */
export function parseShipmentRates(raw: string | undefined): DeliverySelection | null {
  if (!raw || raw.length > 4096) return null;
  const pairs = raw.split(",").map((pair) => pair.split(":"));
  if (pairs.length > 50 || pairs.some((pair) => pair.length !== 2 || !pair[0] || !pair[1])) return null;
  try {
    return Object.fromEntries(pairs.map(([group, rate]) => [decodeURIComponent(group), decodeURIComponent(rate)]));
  } catch {
    return null;
  }
}
