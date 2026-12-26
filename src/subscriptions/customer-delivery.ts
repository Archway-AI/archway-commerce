// Buyer shipping quotes and the governed choice. The Customer Account input names a delivery kind, not a rate ID.
// Expose one shipping option: the rate the Rust cart engine selects for this contract's lines and destination.
import { and, eq, inArray } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import { priceCart } from "../cart/pricing.ts";
import { configuredShippingCountries, shippingDestinations } from "../checkout/shipping-countries.ts";
import { validateAddress, type AddressInput } from "../customer/addresses.ts";
import { seal, unseal } from "../customer/crypto.ts";
import type { Tx } from "../db/client.ts";
import { orders, subscriptionContracts as contracts, variants } from "../db/schema.ts";
import { money } from "../format.ts";
import { shippingKindOf } from "../fulfillment/local-delivery.ts";
import { DELIVERY_CUSTOMIZATION_TARGET, DELIVERY_DISCOUNT_TARGET } from "../functions/targets.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { subscriptionCustomerId } from "../governance/person-only.ts";
import type { Actor, Params } from "../governance/port.ts";
import { mailingAddress, type MailingAddress } from "../orders/address.ts";
import { loadPricingInputs } from "../pricing/load.ts";
import { currentShopSettings } from "../shop/settings.ts";
import { checkMitEdit, contractShipping, queueContractEvent, summarize, type ContractRow } from "./contracts.ts";
import { destinationProblems } from "./destination.ts";
import { renewalDiscount } from "./discounts.ts";
import { requireActiveCustomer, requireMitMethod } from "./mit-consent.ts";

const TOKEN = "subscription-shipping";
const QUOTE_TTL = 15 * 60_000;
export const STALE_QUOTE = "The delivery options have changed or expired. Please fetch them again.";

function addressProblem(a: MailingAddress): string | undefined {
  const [issue] = validateAddress({
    address1: a.address1, address2: a.address2, city: a.city, company: a.company, countryCode: a.countryCode,
    firstName: a.firstName, lastName: a.lastName, phoneNumber: a.phone, zip: a.zip, zoneCode: a.provinceCode,
  }, { requireZone: true });
  return issue?.message ?? (!a.city ? "City is required" : undefined);
}

export function shippingAddress(input: AddressInput | null | undefined): { address: MailingAddress | null } | { error: string } {
  if (input == null) return { address: null };
  const address = mailingAddress({ ...input, provinceCode: input.zoneCode, phone: input.phoneNumber });
  if (!address) return { error: "A shipping address is required" };
  const error = addressProblem(address);
  return error ? { error } : { address };
}

async function quoteShipping(tx: Tx, c: ContractRow, supplied: MailingAddress | null, now: Date) {
  if (c.billingEngine !== "archway_mit" || !["active", "paused"].includes(c.status)) {
    throw new WriteError(409, "Delivery changes are unavailable for this subscription");
  }
  if (!c.lines.some(l => l.requiresShipping)) throw new WriteError(409, "This subscription has no items to ship");
  const { orgId } = c;
  const [origin] = c.originOrderId ? await tx.select({ shippingMethod: orders.shippingMethod, shippingAddress: orders.shippingAddress, marketId: orders.marketId })
    .from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, c.originOrderId))) : [];
  const current = contractShipping(c, origin);
  const method = current.originMethod;
  if (method && (method.kind === "local_delivery" || shippingKindOf({ id: method.rateId ?? "", kind: method.kind ?? "flat" }) !== "shipping")) {
    throw new WriteError(409, "Pickup and local delivery cannot be changed here");
  }
  const address = supplied ?? current.address;
  if (!address?.countryCode) throw new WriteError(422, "A shipping address is required");
  const problem = addressProblem(address) ?? (await destinationProblems(tx, orgId, c, address))[0];
  if (problem) throw new WriteError(422, problem);

  const settings = await currentShopSettings(tx, orgId, "shipping");
  const { rateProvider } = settings.shipping;
  if (rateProvider && rateProvider !== "none") throw new WriteError(409, "Live shipping rates cannot be applied to renewals here");
  const ids = c.lines.map(l => l.variantId);
  const inputs = await loadPricingInputs(tx, orgId, {
    buyerEmail: null, buyerCountry: address.countryCode,
    deliveryAddress: { countryCode: address.countryCode, provinceCode: address.provinceCode, zip: address.zip },
  }, now, ids);
  if (inputs.shopCurrency !== c.currency || inputs.functions.some(fn => fn.target === DELIVERY_CUSTOMIZATION_TARGET || fn.target === DELIVERY_DISCOUNT_TARGET)) {
    throw new WriteError(409, "This subscription requires a custom delivery quote");
  }
  // A renewal's applied line discount can change a price threshold. Never qualify for a cheaper rate from the gross subtotal.
  if (inputs.shipping.zones?.some(z => z.rates.some(r => r.minSubtotalMinor != null || r.maxSubtotalMinor != null || r.freeOverMinor != null)) &&
      await renewalDiscount(tx, orgId, c.id, "preview")) throw new WriteError(409, "A discounted renewal needs a separate shipping quote");

  const rows = await tx.select({ id: variants.id, weight: variants.weightGrams }).from(variants)
    .where(and(eq(variants.orgId, orgId), inArray(variants.id, ids)));
  const weights = new Map(rows.map(r => [r.id, r.weight]));
  const lines = c.lines.map((l, i) => {
    if (!weights.has(l.variantId)) throw new WriteError(409, "A subscription item is no longer available");
    return {
      id: l.lineId ?? String(i), productId: l.productId, quantity: l.quantity, unitMinor: BigInt(l.unitMinor),
      requiresShipping: l.requiresShipping, weightGrams: weights.get(l.variantId) ?? 0,
    };
  });
  const priced = priceCart(lines, [], c.currency, { destination: inputs.destination, shipping: { ...inputs.shipping, pickup: [] }, now });
  const shipping = priced.engine.shipping;
  const selected = shipping.options.find(r => r.id === shipping.selectedId);
  if (!selected || priced.deliveryGroups || (method?.rateId && method.rateId !== selected.id)) {
    throw new WriteError(409, "No compatible shipping rate is available at this address");
  }
  const zone = (priced.resolvedShipping ?? inputs.shipping).zones?.find(z => z.rates.some(r => r.id === selected.id));
  const destinations = await shippingDestinations(tx, orgId, {
    zone, shippingCountries: configuredShippingCountries(settings.checkout.shippingCountries),
    shopCountry: inputs.shopCountry, marketId: origin?.marketId ?? null,
  });
  if (!destinations.shipTo.includes(inputs.destination.country)) throw new WriteError(422, "The shop does not ship to this country");
  const option = {
    __typename: "SubscriptionShippingOption", code: selected.id, title: selected.title, presentmentTitle: selected.title,
    description: null, phoneRequired: false, price: money(selected.discountedMinor, c.currency),
  };
  return {
    address, option, amount: selected.discountedMinor,
    digest: paramsDigest({
      orgId, contractId: c.id, customerId: c.customerId, version: c.version, billingRevision: c.billingRevision,
      address, option, destinations,
    }),
  };
}

function binding(c: ContractRow, supplied: MailingAddress | null) {
  return paramsDigest({ orgId: c.orgId, contractId: c.id, customerId: c.customerId, supplied });
}

export async function deliveryOptions(tx: Tx, c: ContractRow, supplied: MailingAddress | null, secret: string, now: Date) {
  const quote = await quoteShipping(tx, c, supplied, now);
  const token = seal(secret, TOKEN, { binding: binding(c, supplied), digest: quote.digest }, QUOTE_TTL, now.getTime());
  return { __typename: "SubscriptionDeliveryOptionsResultSuccess", deliveryOptions: [quote.option], token };
}

export function deliverySelection(c: ContractRow, address: MailingAddress | null, token: string, secret: string, now: Date) {
  const offer = unseal(secret, TOKEN, token, now.getTime());
  if (offer?.binding !== binding(c, address) || typeof offer.digest !== "string" || typeof offer.exp !== "number") return null;
  return { address, quoteDigest: offer.digest, expiresAt: offer.exp };
}

export async function selectDelivery(tx: Tx, orgId: string, params: Params, _requestId: string, requester: Actor) {
  const customerId = subscriptionCustomerId(requester);
  if (!customerId || requester.orgId !== orgId || params.customerId !== customerId) throw new WriteError(403, "Customer identity required");
  await requireActiveCustomer(tx, orgId, customerId);
  const [c] = await tx.select().from(contracts).where(and(
    eq(contracts.orgId, orgId), eq(contracts.id, params.contractId as string), eq(contracts.customerId, customerId),
  )).for("update");
  if (!c) throw new WriteError(404, "Subscription contract does not exist");
  const now = new Date();
  if (typeof params.expiresAt !== "number" || params.expiresAt <= now.getTime()) throw new WriteError(409, STALE_QUOTE);
  await checkMitEdit(tx, c);
  const quote = await quoteShipping(tx, c, params.address as MailingAddress | null, now);
  if (quote.digest !== params.quoteDigest) throw new WriteError(409, STALE_QUOTE);
  if (c.status === "active") await requireMitMethod(tx, orgId, c, now);
  const [row] = await tx.update(contracts).set({
    deliveryMethod: { address: quote.address, title: quote.option.title }, deliveryPriceMinor: quote.amount,
    updatedAt: now, version: c.version + 1, billingRevision: c.billingRevision + 1,
  }).where(and(eq(contracts.orgId, orgId), eq(contracts.id, c.id))).returning();
  await queueContractEvent(tx, orgId, "subscription_contracts/update", row);
  return summarize(row);
}
