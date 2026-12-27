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
  const ship = pricing.engine.shipping;
  const split = pricing.deliveryGroups;
  const combined = (id: string) => id.startsWith(`${PROFILES_ZONE_ID}:`);
  const splitSelected = ship.selectedId != null && combined(ship.selectedId);
  const groups: CartGroup[] = split
    ? split.map((g) => ({
      id: deliveryGroupGid(`${token}-${g.key}`),
      key: g.key,
      lineIds: g.lineIds,
      options: g.options,
      selectedId: splitSelected ? g.options.find((o) => o.id === selection?.[g.key])?.id ?? null : null,
      chargedId: splitSelected ? g.selectedId : null,
    }))
    : [];
  // Whole-order local delivery and pickup can replace all shipments together.
  // The combined charge itself is represented by the split groups above.
  const options = ship.options.filter(o => !split || !combined(o.id))
    .map((o) => ({ id: o.id, title: o.title, kind: o.kind, amountMinor: o.discountedMinor }));
  if (!split || options.length) {
    const selectedId = options.find((o) => o.id === selection?.[ONE_GROUP])?.id ?? null;
    groups.push({ id: deliveryGroupGid(token), key: ONE_GROUP, lineIds: null, options, selectedId, chargedId: split && splitSelected ? null : ship.selectedId });
  }
  return groups;
}

type Pick = { deliveryGroupId: string; deliveryOptionHandle: string };
type PickError = { code: "INVALID_DELIVERY_GROUP" | "INVALID_DELIVERY_OPTION"; field: string[]; message: string };

/** The selection after `picks`, checked against the groups the cart has now; the first pick naming no group or no option of its group is refused. */
export function applyPicks(groups: CartGroup[], current: DeliverySelection | null, picks: readonly Pick[]): { selection: DeliverySelection } | { error: PickError } {
  // A whole-order method and split shipment picks are mutually exclusive.
  let next: DeliverySelection = { ...current };
  let whole: boolean | undefined;
  for (const [i, pick] of picks.entries()) {
    const group = groups.find((g) => g.id === pick.deliveryGroupId);
    if (!group) return { error: { code: "INVALID_DELIVERY_GROUP", field: ["selectedDeliveryOptions", String(i), "deliveryGroupId"], message: "The delivery group does not exist." } };
    const isWhole = group.key === ONE_GROUP;
    if ((whole !== undefined && whole !== isWhole) || !group.options.some((o) => o.id === pick.deliveryOptionHandle)) {
      return { error: { code: "INVALID_DELIVERY_OPTION", field: ["selectedDeliveryOptions", String(i), "deliveryOptionHandle"], message: "The delivery option is not offered for this delivery group." } };
    }
    whole = isWhole;
    if (isWhole) next = {};
    else delete next[ONE_GROUP];
    next[group.key] = pick.deliveryOptionHandle;
  }
  return { selection: next };
}

/** What the picked shipping costs, once the shopper has picked: what the engine charges for it. Null before any valid pick. */
export function pickedShippingMinor(pricing: CartPricing, selection: DeliverySelection | null): bigint | null {
  if (!selection || !Object.keys(selection).length) return null;
  const ship = pricing.engine.shipping;
  if (!ship.required || !ship.covered) return null;
  const chosen = ship.options.find(o => o.id === ship.selectedId);
  if (!chosen) return null;
  if (chosen.id === selection[ONE_GROUP]) return chosen.discountedMinor;
  const pickedProfile = chosen.id.startsWith(`${PROFILES_ZONE_ID}:`) &&
    pricing.deliveryGroups?.some(g => g.selectedId === selection[g.key]);
  return pickedProfile ? chosen.discountedMinor : null;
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
