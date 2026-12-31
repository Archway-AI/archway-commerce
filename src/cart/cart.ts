import { createHash, randomBytes, randomUUIDv7 } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { servesShop } from "../ops/payments-shop.ts";
import { isPhone } from "../checkout/consent.ts";
import type { Ctx } from "../context.ts";
import { mailingAddress } from "../orders/address.ts";
import type { MailingAddress } from "../orders/address.ts";
import { validateAddress } from "../customer/addresses.ts";
import { verifiedCustomerSession } from "../customer/store.ts";
import { type Tx, withTx } from "../db/client.ts";
import { carts, checkouts } from "../db/schema.ts";
import type { Attribute, CartMetafield, DeliveryAddress } from "../db/schema.ts";
import { applyCartValidations, applyDiscountFunctions, type CartValidationError, recordFunctionRuns } from "../functions/apply.ts";
import { gid, inboundGid } from "../format.ts";
import { applyGiftCards, giftCardRemovedMessage } from "../giftcards/cart.ts";
import type { GiftCardChange } from "../giftcards/cart.ts";
import { loadPricingInputs } from "../pricing/load.ts";
import type { PricingInputs } from "../pricing/load.ts";
import { adjustedUnit, loadPlans, noPlans, planContext, planIdsOf } from "../subscriptions/plans.ts";
import type { PlanContext, PlanInfo } from "../subscriptions/plans.ts";
import { presentDiscount, presentInputs, presentLine, presentPlan } from "../markets/apply.ts";
import { applyCartMarket, rateMemo, shopMarkets, unmatchedCountry, unpackMarkets } from "../markets/store.ts";
import type { RateMemo } from "../markets/store.ts";
import { mergeCartMetafields, parseCartMetafields, type CartMetafieldInput } from "./metafields.ts";
import { functionInputs, transformSnapshot } from "./transforms.ts";
import { CART_TRANSFORM_TARGET, DELIVERY_CUSTOMIZATION_TARGET, DELIVERY_OPTIONS_TRANSFORM_TARGET, VALIDATION_TARGET } from "../functions/targets.ts";
import { priceCart } from "./pricing.ts";
import type { DiscountRejectionReason, PriceContext, PriceLine } from "./pricing.ts";
import { lockFailure, lockHolders } from "../customer/holders.ts";
import { applyPicks, cartDeliveryGroups, withShippingOption } from "./delivery-groups.ts";
import { loadCart, loadDiscounts, loadCartItems, loadNewCartItems, saveCart } from "./store.ts";
import type { CartRow, Line, PricingVariant, Variant } from "./store.ts";

type BillingInput = Partial<Omit<MailingAddress, "name" | "countryCode" | "provinceCode">>;

type CartPayment = {
  amount: { amount: string | number; currencyCode: string };
  freePaymentMethod?: { billingAddress: BillingInput } | null;
  directPaymentMethod?: object | null;
  walletPaymentMethod?: object | null;
  sourceIdentifier?: string | null;
};

type Buyer = {
  email?: string | null;
  countryCode?: string | null;
  phone?: string | null;
  customerAccessToken?: string | null;
  companyLocationId?: string | null;
  deliveryAddressPreferences?: object[] | null;
  preferences?: object | null;
};

type LineInput = {
  merchandiseId?: string | null;
  quantity?: number | null;
  attributes?: Attribute[] | null;
  sellingPlanId?: string | null;
};
type AddLine = LineInput & { merchandiseId: string; parent?: object | null };
type UpdateLine = LineInput & { id?: string | null; viewKey?: string | null };

type SelectableAddress = {
  address?: { deliveryAddress?: Partial<DeliveryAddress> | null; copyFromCustomerAddressId?: string | null } | null;
  selected?: boolean | null;
  oneTimeUse?: boolean | null;
  validationStrategy?: "COUNTRY_CODE_ONLY" | "STRICT" | null;
};

export type CreateInput = {
  lines?: AddLine[] | null;
  buyerIdentity?: Buyer | null;
  note?: string | null;
  attributes?: Attribute[] | null;
  discountCodes?: string[] | null;
  giftCardCodes?: string[] | null;
  delivery?: { addresses?: SelectableAddress[] | null } | null;
  metafields?: CartMetafieldInput[] | null;
  sourceName?: string | null;
};

export type CartChange =
  | { kind: "create"; input: CreateInput; forCheckout?: boolean }
  | { kind: "add"; lines: AddLine[] }
  | { kind: "update"; lines: UpdateLine[] }
  | { kind: "remove"; lineIds: string[]; viewKeys?: string[] | null }
  | { kind: "discount"; discountCodes: string[] }
  | { kind: "editDiscount"; code: string; remove: boolean }
  | { kind: "buyer"; buyerIdentity: Buyer }
  | { kind: "payment"; payment: CartPayment }
  | { kind: "billing"; billingAddress?: BillingInput | null }
  | { kind: "removePersonalData" }
  | { kind: "note"; note: string }
  | { kind: "attributes"; attributes: Attribute[] }
  | { kind: "giftCards"; change: GiftCardChange }
  | { kind: "addressesAdd"; addresses: SelectableAddress[] }
  | { kind: "addressesReplace"; addresses: SelectableAddress[] }
  | { kind: "addressesUpdate"; addresses: (SelectableAddress & { id: string })[] }
  | { kind: "addressesRemove"; addressIds: string[] }
  | { kind: "deliveryOptions"; selectedDeliveryOptions: { deliveryGroupId: string; deliveryOptionHandle: string }[] };

type CartCredentials = { token: string; key: string };
type UserError = { code: string; message: string; field: string[] };
type Warning = { code: string; message: string; target: string };
type BuyerTokenIntent = { kind: "keep" } | { kind: "clear" } | { kind: "bind"; token: string };

function parseBuyerToken(token: string | null | undefined): BuyerTokenIntent {
  if (token === undefined) return { kind: "keep" };
  if (token === null || token === "") return { kind: "clear" };
  return { kind: "bind", token };
}

const MAX_QUANTITY = 2_147_483_647;
const MAX_INPUT = 250;

export const parseCartId = (gid: string): CartCredentials | null => {
  const match = /^gid:\/\/shopify\/Cart\/([\w-]+)\?key=([\w-]+)$/.exec(inboundGid(gid));
  return match ? { token: match[1], key: match[2] } : null;
};
const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");
export const cartGid = ({ token, key }: CartCredentials) => `gid://shopify/Cart/${token}?key=${key}`;
export const deliveryAddressGid = (cart: CartRow) => `gid://shopify/CartSelectableAddress/${cart.deliveryAddressId ?? cart.token}`;
export const lineGid = (token: string, id: string) => `gid://shopify/CartLine/${id}?cart=${token}`;

export function lineUuid(gid: string | null | undefined, token: string) {
  const match = /^gid:\/\/shopify\/CartLine\/([\da-fA-F]{8}(?:-[\da-fA-F]{4}){3}-[\da-fA-F]{12})\?cart=([\w-]+)$/.exec(inboundGid(gid ?? ""));
  return match?.[2] === token ? match[1].toLowerCase() : undefined;
}

export function variantLegacyId(gid: string | null | undefined) {
  const match = /^gid:\/\/shopify\/ProductVariant\/([1-9]\d{0,18})$/.exec(inboundGid(gid ?? ""));
  return match && BigInt(match[1]) <= 9_223_372_036_854_775_807n ? match[1] : null;
}

function userError(field: string[], message: string, code = "INVALID"): UserError {
  return { field, message, code };
}

function normalizeAttributes(attributes: readonly Attribute[]) {
  return [...new Map(attributes.map(attribute => [attribute.key, attribute])).values()];
}

function sameAttributes(a: readonly Attribute[], b: readonly Attribute[]) {
  const values = new Map(b.map(({ key, value }) => [key, value]));
  return a.length === values.size && a.every(({ key, value }) => values.get(key) === value);
}

function normalizeDiscounts(codes: readonly string[]) {
  const unique = new Map<string, string>();
  for (const typed of codes) {
    const code = typed.trim();
    if (!code) continue;
    const key = code.toLowerCase();
    if (!unique.has(key)) unique.set(key, code);
  }
  return [...unique.values()];
}

let countryCodes: Map<string, string> | undefined;
/** "Canada" or "CA" to "CA". Shopify's MailingAddressInput takes the country by name; the code is accepted too. */
function toCountryCode(value: string): string | null {
  const trimmed = value.trim();
  if (/^[A-Za-z]{2}$/.test(trimmed)) return trimmed.toUpperCase();
  if (!countryCodes) {
    const names = new Intl.DisplayNames(["en"], { type: "region" });
    countryCodes = new Map();
    for (let a = 65; a <= 90; a++) {
      for (let b = 65; b <= 90; b++) {
        const code = String.fromCharCode(a, b);
        const name = names.of(code);
        if (name && name !== code) countryCodes.set(name.toLowerCase(), code);
      }
    }
  }
  return countryCodes.get(trimmed.toLowerCase()) ?? null;
}

/** Normalize country names and region codes for both cart address input forms. */
function readAddress(input: unknown, field: string[]): DeliveryAddress | UserError {
  const raw = (input ?? {}) as Record<string, unknown>;
  const country = raw.countryCode ?? raw.country;
  const countryCode = typeof country === "string" ? toCountryCode(country) : null;
  if (!countryCode) return userError(field, "The delivery address needs a country.", "ADDRESS_FIELD_IS_REQUIRED");
  const text = (value: unknown) => (typeof value === "string" && value ? value.slice(0, 255) : null);
  const province = text(raw.provinceCode ?? raw.province);
  // The checkout page's phone rule (consent.ts isPhone), as at every other door.
  const phone = typeof raw.phone === "string" ? raw.phone.trim() : "";
  if (phone && !isPhone(phone)) return userError([...field, "phone"], "The phone number is not a phone number (at least 7 digits).");
  return {
    countryCode,
    // A region code ("ON"); a province given by name cannot be matched to a shipping region, so only the country prices it.
    provinceCode: province && province.length <= 3 ? province.toUpperCase() : province,
    address1: text(raw.address1), address2: text(raw.address2), city: text(raw.city), zip: text(raw.zip),
    firstName: text(raw.firstName), lastName: text(raw.lastName), company: text(raw.company), phone: phone || null,
  };
}

function setBilling(cart: CartRow, input?: BillingInput | null): UserError | undefined {
  if (input == null) {
    cart.billingAddress = null;
    return;
  }
  for (const [field, value] of Object.entries(input)) {
    if (value && (!value.isWellFormed() || value.includes("\u0000"))) {
      return userError(["billingAddress", field], "Invalid address text.", "ADDRESS_FIELD_DOES_NOT_MATCH_EXPECTED_PATTERN");
    }
  }
  const country = input.country?.trim();
  const countryCode = country ? toCountryCode(country) : null;
  const path = ["billingAddress", "country"];
  if (!country) return userError(path, "A billing country is required.", "ADDRESS_FIELD_IS_REQUIRED");
  if (!countryCode) return userError(path, "Unknown billing country.", "ADDRESS_FIELD_DOES_NOT_MATCH_EXPECTED_PATTERN");
  const region = input.province?.trim() || null;
  const code = region && /^[a-z0-9]{1,3}$/i.test(region) ? region.toUpperCase() : null;
  const [error] = validateAddress({
    address1: input.address1 ?? null, address2: input.address2 ?? null, city: input.city ?? null,
    company: input.company ?? null, countryCode, firstName: input.firstName ?? null,
    lastName: input.lastName ?? null, phoneNumber: input.phone ?? null, zip: input.zip ?? null, zoneCode: code,
  });
  if (error) {
    const key = error.field[1];
    const name = key === "zoneCode" ? "province" : key === "countryCode" ? "country" : key === "phoneNumber" ? "phone" : key;
    const reason = error.code.endsWith("_MISSING") ? "ADDRESS_FIELD_IS_REQUIRED"
      : error.code === "TOO_LONG" ? "ADDRESS_FIELD_IS_TOO_LONG"
      : error.code === "CONTAINS_HTML_TAGS" ? "ADDRESS_FIELD_CONTAINS_HTML_TAGS" : "ADDRESS_FIELD_DOES_NOT_MATCH_EXPECTED_PATTERN";
    return userError(["billingAddress", name], error.message, reason);
  }
  if (region && region.length > 255) return userError(["billingAddress", "province"], "Province is too long.", "ADDRESS_FIELD_IS_TOO_LONG");
  if (region && /<[^>]*>/.test(region)) return userError(["billingAddress", "province"], "Invalid province.", "ADDRESS_FIELD_CONTAINS_HTML_TAGS");
  cart.billingAddress = mailingAddress({ ...input, country: null, countryCode, province: code ? null : region, provinceCode: code });
}

function setDestination(cart: CartRow, address: DeliveryAddress | null, update = false) {
  const previous = cart.deliveryAddress;
  if (!address || !previous || address.countryCode !== previous.countryCode || address.provinceCode !== previous.provinceCode ||
      address.zip !== previous.zip || address.city !== previous.city || address.address1 !== previous.address1 || address.address2 !== previous.address2) {
    cart.selectedDeliveryOptions = null;
  }
  if (!update) cart.deliveryAddressId = address ? randomUUIDv7() : null;
  cart.deliveryAddress = address;
}

const tooManyAddresses = (field: string[]) => userError(field, "Only one delivery address is supported.", "TOO_MANY_DELIVERY_ADDRESSES");
const invalidAddressId = (field: string[]) => userError(field, "Invalid delivery address ID.", "INVALID_DELIVERY_ADDRESS_ID");

function setSelectableAddress(cart: CartRow, entries: SelectableAddress[], field: string[], update = false): UserError | undefined {
  if (entries.length > 1) return tooManyAddresses(field);
  if (!entries.length) {
    if (update) return userError(field, "Give a delivery address to update.", "MINIMUM_NOT_MET");
    setDestination(cart, null);
    return;
  }
  const entry = entries[0];
  const at = [...field, "0"];
  // The cart persists one selected destination. Never silently turn a saved, unselected
  // or one-time address into a normal checkout destination.
  if (entry.selected === false) return userError([...at, "selected"], "This cart requires the delivery address to be selected.");
  if (entry.oneTimeUse) return userError([...at, "oneTimeUse"], "One-time delivery addresses are unavailable.");
  if (entry.address?.copyFromCustomerAddressId != null) {
    return userError([...at, "address", "copyFromCustomerAddressId"], "Enter the delivery address directly.", "INVALID_DELIVERY_ADDRESS_ID");
  }
  const path = [...at, "address", "deliveryAddress"];
  const merged = { ...(update ? cart.deliveryAddress : null), ...entry.address?.deliveryAddress };
  for (const [key, value] of Object.entries(merged)) {
    if (value && value.length > 255) return userError([...path, key], "Address fields cannot exceed 255 characters.", "ADDRESS_FIELD_IS_TOO_LONG");
  }
  if (!merged.countryCode) return userError([...path, "countryCode"], "The delivery address needs a country.", "ADDRESS_FIELD_IS_REQUIRED");
  const address = readAddress(merged, path);
  if ("message" in address) return address;
  if (entry.validationStrategy === "STRICT") {
    const [error] = validateAddress({
      address1: address.address1 ?? null, address2: address.address2 ?? null, city: address.city ?? null,
      company: address.company ?? null, countryCode: address.countryCode, firstName: address.firstName ?? null,
      lastName: address.lastName ?? null, phoneNumber: address.phone ?? null, zip: address.zip ?? null, zoneCode: address.provinceCode ?? null,
    }, { requireZone: true });
    if (error) {
      const name = error.field[1];
      const key = name === "zoneCode" ? "provinceCode" : name === "phoneNumber" ? "phone" : name;
      const code = error.code.endsWith("_MISSING") ? "ADDRESS_FIELD_IS_REQUIRED"
        : error.code === "CONTAINS_HTML_TAGS" ? "ADDRESS_FIELD_CONTAINS_HTML_TAGS" : "ADDRESS_FIELD_DOES_NOT_MATCH_EXPECTED_PATTERN";
      return userError([...path, key], error.message, code);
    }
  }
  setDestination(cart, address, update);
}

function applyBuyer(cart: CartRow, input: Buyer, field: string[]): UserError | undefined {
  for (const name of ["companyLocationId", "preferences"] as const) {
    const value = input[name];
    if (value != null && (!Array.isArray(value) || value.length)) {
      return userError([...field, name], "This buyer identity field is unavailable for guest carts.");
    }
  }
  if (input.deliveryAddressPreferences != null) {
    if (!Array.isArray(input.deliveryAddressPreferences)) return userError([...field, "deliveryAddressPreferences"], "Invalid delivery address preferences.");
    if (input.deliveryAddressPreferences.length > 1) return tooManyAddresses([...field, "deliveryAddressPreferences"]);
    const entry = input.deliveryAddressPreferences[0] as { deliveryAddress?: unknown } | undefined;
    const address = entry ? readAddress(entry.deliveryAddress, [...field, "deliveryAddressPreferences", "0"]) : null;
    if (address && "message" in address) return address;
    setDestination(cart, address);
  }
  // Emails are stored lowercase: the table refuses anything else.
  if (input.email !== undefined) {
    const nextEmail = input.email?.trim().toLowerCase() || null;
    if (nextEmail !== cart.buyerEmail) {
      cart.buyerEmail = nextEmail;
      cart.verifiedCustomerId = null;
      cart.verifiedSessionId = null;
    }
  }
  if (input.phone !== undefined) {
    const phone = input.phone?.trim() || null;
    if (phone && !isPhone(phone)) return userError([...field, "phone"], "The phone number is not a phone number (at least 7 digits).");
    cart.buyerPhone = phone;
  }
  if (input.countryCode !== undefined) cart.buyerCountry = input.countryCode;
}

function applyChange(cart: CartRow, lines: Map<string, Line>, variants: Variant[], change: CartChange, plans: PlanContext, shopCurrency: string): UserError | undefined {
  switch (change.kind) {
    case "create": {
      const { input } = change;
      if (input.sourceName != null) return userError(["input", "sourceName"], "This cart field is unavailable for guest carts.");
      const fields = parseCartMetafields(input.metafields ?? []);
      if (!fields) return userError(["input", "metafields"], "Use up to 25 distinct, valid cart metafields within the size limits.", "INVALID_METAFIELDS");
      cart.cartMetafields = fields;
      for (const name of ["attributes", "discountCodes", "giftCardCodes"] as const) {
        if ((input[name]?.length ?? 0) > MAX_INPUT) {
          return userError(["input", name], "Too many values.", "MAXIMUM_EXCEEDED");
        }
      }
      const buyerError = input.buyerIdentity && applyBuyer(cart, input.buyerIdentity, ["input", "buyerIdentity"]);
      if (buyerError) return buyerError;
      const addresses = input.delivery?.addresses;
      if (addresses) {
        const error = setSelectableAddress(cart, addresses, ["input", "delivery", "addresses"]);
        if (error) return error;
      }
      cart.note = input.note ?? null;
      cart.attributes = normalizeAttributes(input.attributes ?? []);
      cart.discountCodes = normalizeDiscounts(input.discountCodes ?? []);
      return changeLines(cart, lines, variants, { kind: "add", lines: input.lines ?? [] }, ["input", "lines"], plans, shopCurrency);
    }
    case "add":
    case "update":
      return changeLines(cart, lines, variants, change, ["lines"], plans, shopCurrency);
    case "remove": {
      if (change.viewKeys?.length) return userError(["viewKeys"], "Cart line view keys are unavailable.");
      if (change.lineIds.length > MAX_INPUT) return userError(["lineIds"], "Too many line IDs.", "MAXIMUM_EXCEEDED");
      for (const [index, gid] of change.lineIds.entries()) {
        const id = lineUuid(gid, cart.token);
        if (!id) return userError(["lineIds", String(index)], "Invalid cart line ID.", "INVALID_MERCHANDISE_LINE");
        lines.delete(id);
      }
      break;
    }
    case "discount":
    case "editDiscount": {
      const codes = change.kind === "discount" ? change.discountCodes
        : change.remove ? cart.discountCodes.filter(code => code.toLowerCase() !== change.code.toLowerCase())
        : normalizeDiscounts([...cart.discountCodes, change.code]);
      if (codes.length > MAX_INPUT) return userError(["discountCodes"], "Too many codes.", "MAXIMUM_EXCEEDED");
      cart.discountCodes = change.kind === "discount" ? normalizeDiscounts(codes) : codes;
      break;
    }
    case "removePersonalData":
      if (cart.status !== "open" || cart.successUrl || cart.cancelUrl || cart.expiresAt) {
        return userError(["cartId"], "Personal data can only be removed from an open Storefront cart.");
      }
      cart.buyerEmail = null;
      cart.buyerPhone = null;
      cart.buyerCountry = null;
      cart.verifiedCustomerId = null;
      cart.verifiedSessionId = null;
      cart.emailHolderId = null;
      cart.emailWrittenAt = null;
      cart.note = null;
      cart.attributes = [];
      cart.cartMetafields = [];
      cart.billingAddress = null;
      cart.discountCodes = [];
      cart.giftCardKeys = [];
      cart.useStoreCredit = false;
      setDestination(cart, null);
      for (const [id, line] of lines) {
        if (line.attributes.length) lines.set(id, { ...line, attributes: [] });
      }
      break;
    case "payment": {
      const payment = change.payment;
      if (!payment.freePaymentMethod || payment.directPaymentMethod || payment.walletPaymentMethod || payment.sourceIdentifier != null) {
        return userError(["payment"], "Use checkout for this payment method.", "PAYMENT_METHOD_NOT_SUPPORTED");
      }
      const amount = payment.amount.amount;
      if (amount !== 0 && (typeof amount !== "string" || !/^0+(?:\.0+)?$/.test(amount))) {
        return userError(["payment", "amount", "amount"], "A free payment must have a zero amount.", "INVALID_PAYMENT");
      }
      const { billingAddress } = payment.freePaymentMethod;
      for (const field of ["address1", "city"] as const) {
        if (!billingAddress[field]?.trim()) {
          return userError(["payment", "freePaymentMethod", "billingAddress", field], "Enter your billing address.", "ADDRESS_FIELD_IS_REQUIRED");
        }
      }
      const error = setBilling(cart, billingAddress);
      if (error) return { ...error, field: ["payment", "freePaymentMethod", ...error.field] };
      break;
    }
    case "billing":
      return setBilling(cart, change.billingAddress);
    case "buyer":
      return applyBuyer(cart, change.buyerIdentity, ["buyerIdentity"]);
    case "note":
      cart.note = change.note;
      break;
    case "giftCards":
      // Decided in writeCart, which can read the cards.
      break;
    case "addressesAdd":
      if (!change.addresses.length) return userError(["addresses"], "Give a delivery address to add.", "MINIMUM_NOT_MET");
      if (cart.deliveryAddress) return tooManyAddresses(["addresses"]);
      return setSelectableAddress(cart, change.addresses, ["addresses"]);
    case "addressesReplace":
      return setSelectableAddress(cart, change.addresses, ["addresses"]);
    case "addressesUpdate":
      if (change.addresses.length && (!cart.deliveryAddress || inboundGid(change.addresses[0].id) !== deliveryAddressGid(cart))) {
        return invalidAddressId(["addresses", "0", "id"]);
      }
      return setSelectableAddress(cart, change.addresses, ["addresses"], true);
    case "addressesRemove":
      if (!change.addressIds.length) return userError(["addressIds"], "Give a delivery address to remove.", "MINIMUM_NOT_MET");
      if (change.addressIds.length > 1) return tooManyAddresses(["addressIds"]);
      if (!cart.deliveryAddress || inboundGid(change.addressIds[0]) !== deliveryAddressGid(cart)) return invalidAddressId(["addressIds", "0"]);
      setDestination(cart, null);
      break;
    case "deliveryOptions":
      // Decided in writeCart, against the groups the cart is priced into.
      if (change.selectedDeliveryOptions.length > MAX_INPUT) return userError(["selectedDeliveryOptions"], "Too many delivery options.", "MAXIMUM_EXCEEDED");
      break;
    case "attributes":
      if (change.attributes.length > MAX_INPUT) return userError(["attributes"], "Too many attributes.", "MAXIMUM_EXCEEDED");
      cart.attributes = normalizeAttributes(change.attributes);
      break;
  }
}

function changeLines(
  cart: CartRow,
  lines: Map<string, Line>,
  variants: Variant[],
  change: Extract<CartChange, { kind: "add" | "update" }>,
  field: string[],
  plans: PlanContext,
  shopCurrency: string,
): UserError | undefined {
  if (change.lines.length > MAX_INPUT) return userError(field, "Too many cart lines.", "MAXIMUM_EXCEEDED");

  const variantsByLegacyId = new Map(variants.map(variant => [variant.legacyId, variant]));
  let position = Math.max(0, ...[...lines.values()].map(line => line.position));
  for (const [index, input] of change.lines.entries()) {
    const path = [...field, String(index)];
    if ("parent" in input && input.parent != null) {
      return userError([...path, "parent"], "Nested cart lines are unavailable.", "PARENT_LINE_INVALID_REFERENCE");
    }
    if ((input.attributes?.length ?? 0) > MAX_INPUT) {
      return userError([...path, "attributes"], "Too many attributes.", "MAXIMUM_EXCEEDED");
    }

    let current: Line | undefined;
    if (change.kind === "update") {
      const update = change.lines[index];
      if (update.viewKey != null) return userError([...path, "viewKey"], "Cart line view keys are unavailable.");
      const id = lineUuid(update.id, cart.token);
      current = id ? lines.get(id) : undefined;
      if (!current) return userError([...path, "id"], "Invalid cart line ID.", "INVALID_MERCHANDISE_LINE");
      if (input.quantity === 0) {
        lines.delete(current.id);
        continue;
      }
    }

    const quantity = input.quantity ?? current?.quantity ?? 1;
    if (quantity <= 0) return userError([...path, "quantity"], "Quantity must be positive.", "MINIMUM_NOT_MET");

    let variantId = current?.variantId;
    if (input.merchandiseId != null) {
      const legacyId = variantLegacyId(input.merchandiseId);
      const variant = legacyId ? variantsByLegacyId.get(legacyId) : undefined;
      // Shopify answers INVALID for a variant it cannot find or does not sell (the storefront cannot tell those apart).
      if (!variant || variant.status !== "active") {
        return userError([...path, "merchandiseId"], `The merchandise with id ${input.merchandiseId} does not exist.`);
      }
      if (variant.currency !== shopCurrency) {
        return userError([...path, "merchandiseId"], "This merchandise is unavailable for this cart.", "MERCHANDISE_NOT_APPLICABLE");
      }
      variantId = variant.id;
    }
    if (!variantId) return userError([...path, "merchandiseId"], "A merchandise ID is required.");

    // A plan named in the input replaces the line's own (null takes it off); a line that names none keeps what it had. Either way the plan
    // must be offered on the line's variant now, which is also what happens when an update moves the line to another variant.
    let sellingPlanId = current?.sellingPlanId ?? null;
    if (input.sellingPlanId !== undefined) {
      const named = input.sellingPlanId === null ? null : plans.byGid.get(inboundGid(input.sellingPlanId));
      if (named === undefined) return userError([...path, "sellingPlanId"], "The selling plan could not be found.", "SELLING_PLAN_NOT_APPLICABLE");
      sellingPlanId = named?.plan.id ?? null;
    }
    if (sellingPlanId) {
      const info = plans.byId.get(sellingPlanId);
      if (!info || !plans.offered.has(`${info.group.id}:${variantId}`)) {
        return userError([...path, "sellingPlanId"], "Cannot apply selling plan to variant", "SELLING_PLAN_NOT_APPLICABLE");
      }
    }

    const attributes = input.attributes == null ? current?.attributes ?? [] : normalizeAttributes(input.attributes);
    if (change.kind === "add") {
      const matchingLine = [...lines.values()].find(line => line.variantId === variantId && sameAttributes(line.attributes, attributes) && (line.sellingPlanId ?? null) === sellingPlanId && (line.discountable ?? true));
      if (matchingLine) {
        lines.set(matchingLine.id, { ...matchingLine, quantity: matchingLine.quantity + quantity });
        continue;
      }
    }

    const id = current?.id ?? randomUUIDv7();
    lines.set(id, { id, variantId, quantity, attributes, position: current?.position ?? ++position, sellingPlanId, discountable: current?.discountable ?? true });
  }
}

/**
 * Holds each tracked, deny-when-sold-out line to the stock. Shopify keeps a line the shop cannot sell at quantity 0 in the answer to the
 * change that added it, so those lines are returned in `soldOut` (the table of lines holds only quantities above 0, so they are not saved).
 */
function enforceStock(token: string, lines: Map<string, Line>, variants: ReadonlyMap<string, Variant>, expanded: ReadonlySet<string> | null) {
  const remaining = new Map<string, number>();
  const warnings: Warning[] = [];
  const soldOut: Line[] = [];

  for (const [id, line] of lines) {
    const variant = variants.get(line.variantId);
    if (!variant || expanded?.has(id) || !variant.inventoryTracked || variant.inventoryPolicy !== "deny") continue;

    const available = Number(variant.available);
    const allowed = remaining.get(variant.id) ?? available;
    const quantity = Math.min(allowed, line.quantity);
    remaining.set(variant.id, allowed - quantity);
    if (quantity === line.quantity) continue;

    if (quantity > 0) lines.set(id, { ...line, quantity });
    else { lines.delete(id); soldOut.push({ ...line, quantity: 0 }); }

    warnings.push(quantity === 0 ? {
      code: "MERCHANDISE_OUT_OF_STOCK",
      message: `The product '${variant.product.title}${variant.title === "Default Title" ? "" : ` - ${variant.title}`}' is already sold out.`,
      target: lineGid(token, id),
    } : {
      code: "MERCHANDISE_NOT_ENOUGH_STOCK",
      message: `Only ${quantity} items were added to your cart due to availability.`,
      target: lineGid(token, id),
    });
  }
  return { warnings, soldOut };
}

export function priceSnapshot<V extends PricingVariant>(
  cart: CartRow, lines: Line[], variants: ReadonlyMap<string, V>, discounts: Awaited<ReturnType<typeof loadDiscounts>>,
  inputs: PricingInputs, now = new Date(), plans: ReadonlyMap<string, PlanInfo> = new Map(),
) {
  const entries = [...lines].reverse().map(line => {
    const variant = variants.get(line.variantId);
    if (!variant) throw new Error("Missing variant for saved cart line");
    return { line, variant, plan: line.sellingPlanId ? plans.get(line.sellingPlanId) ?? null : null };
  });
  const p = inputs.presentment;
  const market = presentInputs(inputs, p);
  const priceLines: PriceLine[] = entries.map(({ line, variant, plan }) => {
    // The variant's prices are the shop's; in a market they are the market's (a fixed price, or converted at the market's rate and rounding).
    const own = p
      ? presentLine(p, variant.id, { priceMinor: BigInt(variant.priceMinor), compareAtMinor: variant.compareAtMinor === null ? null : BigInt(variant.compareAtMinor), scheduled: variant.scheduled.map(s => ({ ...s, priceMinor: BigInt(s.priceMinor) })) })
      : { unitMinor: BigInt(variant.priceMinor), compareAtMinor: variant.compareAtMinor === null ? null : BigInt(variant.compareAtMinor), scheduled: variant.scheduled.map(s => ({ ...s, priceMinor: BigInt(s.priceMinor) })) };
    const planned = plan ? presentPlan(plan.plan, p) : undefined;
    // A line on a selling plan sells at the plan's price (also while a scheduled sale price is in force); the price it replaces shows as "compare at".
    const full = own.unitMinor;
    const unitMinor = planned ? adjustedUnit(planned, full) : full;
    const compareAt = own.compareAtMinor;
    return {
      id: line.id, quantity: line.quantity, unitMinor,
      compareAtMinor: planned && unitMinor < full ? (compareAt !== null && compareAt > full ? compareAt : full) : compareAt,
      productId: variant.productId, collectionIds: variant.collectionIds, requiresShipping: variant.requiresShipping, weightGrams: variant.weightGrams, giftCard: variant.isGiftCard,
      discountable: variant.discountable && (line.discountable ?? true),
      scheduled: own.scheduled.map(s => ({ priceMinor: planned ? adjustedUnit(planned, s.priceMinor) : s.priceMinor, startsAt: s.startsAt, endsAt: s.endsAt })),
    };
  });
  const priceContext: PriceContext = {
    now, automatic: market.automatic, customer: market.customer, destination: market.destination, shipping: market.shipping,
    // Tax-inclusive prices keep the shown gross as the total; a pending Stripe Tax answer's net is not final, and placement stores the real split.
    tax: { mode: market.taxMode === "stripe_tax" ? "stripe" : "none", ...(inputs.taxInclusive ? { inclusive: true } : {}) },
    giftCards: market.giftCards.map(({ id, balanceMinor }) => ({ id, balanceMinor })),
    deliverySelection: cart.selectedDeliveryOptions,
  };
  const presentedDiscounts = p ? discounts.map(d => ("definition" in d ? { ...d, definition: presentDiscount(d.definition, p) } : d)) : discounts;
  const pricing = priceCart(priceLines, presentedDiscounts, cart.currency, priceContext);
  return { cart, entries, pricing, inputs, priceLines, priceContext, discounts: presentedDiscounts };
}

/** The storefront may complete a one-time, digital, zero-total purchase without a payment provider. */
export function acceptsFreePayment({ cart, entries, inputs }: ReturnType<typeof priceSnapshot>, totalMinor: bigint) {
  return cart.status === "open" && totalMinor === 0n && inputs.taxMode === "none" &&
    !cart.useStoreCredit && !cart.giftCardKeys.length && !inputs.giftCards.length &&
    entries.length > 0 && entries.every(({ line, variant }) => !line.sellingPlanId && !variant.isGiftCard && !variant.requiresShipping);
}

export type CartSnapshot = ReturnType<typeof priceSnapshot<Variant>> & { credentials: CartCredentials };

/**
 * The shop's own tax mode, as the pricing inputs read it: `taxMode` is the cart's effective one, "none" for a tax-exempt buyer, and a buyer is
 * exempted (taxExemptCustomerId) only in a shop on Stripe Tax (src/pricing/load.ts).
 */
export const shopTaxMode = (inputs: Pick<PricingInputs, "taxMode" | "taxExemptCustomerId">): "none" | "stripe_tax" =>
  inputs.taxExemptCustomerId ? "stripe_tax" : inputs.taxMode;

export function applySnapshotDiscountFunctions(orgId: string, snapshot: ReturnType<typeof priceSnapshot>, locale?: Pick<Ctx, "language" | "country">) {
  return applyDiscountFunctions({ ...functionInputs(orgId, snapshot), language: locale?.language, country: locale?.country });
}

async function cartSnapshot(tx: Tx, ctx: Ctx, cart: CartRow, credentials: CartCredentials, now: Date, sessionNow: Date, selectedShippingOptionId?: string | null): Promise<CartSnapshot> {
  // Priced in the market that serves the country now, not the one the cart was made in (it may have been disabled since). Saved by the next write.
  // The shop's markets and rates are read once: the market is chosen on them and the same ones price the cart.
  const [shop] = await shopMarkets(tx, ctx.orgId);
  const markets = shop ? unpackMarkets(shop.markets) : undefined;
  const rates: RateMemo = shop ? rateMemo(shop.currency, shop.rates) : new Map();
  await applyCartMarket(tx, ctx.orgId, cart, shop?.currency, markets, rates);
  const { lines, variants } = await loadCartItems(tx, ctx.orgId, cart.id, []);
  const discounts = await loadDiscounts(tx, ctx.orgId, cart.discountCodes);
  const inputs = await loadPricingInputs(tx, ctx.orgId, cart, now, variants.map(v => v.id), sessionNow, { markets, rates });
  const plans = await loadPlans(tx, ctx.orgId, planIdsOf(lines));
  // Checkout selections affect the price and Function inputs, while the cart retains its own saved picks.
  const selection = withShippingOption(cart.selectedDeliveryOptions, selectedShippingOptionId);
  const pricedCart = selection === cart.selectedDeliveryOptions ? cart : { ...cart, selectedDeliveryOptions: selection };
  const snapshot = priceSnapshot(pricedCart, lines, new Map(variants.map(v => [v.id, v])), discounts, inputs, now, plans);
  return { ...snapshot, cart, credentials };
}

type SetFields = { kind: "set"; fields: CartMetafield[] };
type DeleteField = { kind: "delete"; name: Pick<CartMetafield, "namespace" | "key"> };
type WriteFailure = "INVALID_OWNER" | "BUSY";

// Metafield mutations must not trigger Shopify Functions or rewrite the cart's lines.
export function writeCartMetafields(ctx: Ctx, gid: string, change: SetFields): Promise<CartSnapshot | WriteFailure | "LIMIT">;
export function writeCartMetafields(ctx: Ctx, gid: string, change: DeleteField): Promise<{ deletedFrom: string } | WriteFailure | "MISSING">;
export async function writeCartMetafields(ctx: Ctx, gid: string, change: SetFields | DeleteField) {
  const credentials = parseCartId(gid);
  if (!credentials) return "INVALID_OWNER" as const;
  const { orgId } = ctx;
  return withTx(ctx.db, async tx => {
    const cart = await loadCart(tx, orgId, credentials.token, hashKey(credentials.key), true);
    if (!cart || cart.status === "completed" || (cart.expiresAt && cart.expiresAt <= new Date())) return "INVALID_OWNER" as const;

    let cartMetafields: CartMetafield[];
    if (change.kind === "set") {
      const merged = mergeCartMetafields(cart.cartMetafields, change.fields);
      if (!merged) return "LIMIT" as const;
      cartMetafields = merged;
    } else {
      const { namespace, key } = change.name;
      cartMetafields = cart.cartMetafields.filter(f => f.namespace !== namespace || f.key !== key);
      if (cartMetafields.length === cart.cartMetafields.length) return "MISSING" as const;
    }
    const [saved] = await tx.update(carts).set({
      cartMetafields, version: sql`${carts.version} + 1`, updatedAt: sql`clock_timestamp()`,
    }).where(and(eq(carts.orgId, orgId), eq(carts.id, cart.id))).returning();
    if (change.kind === "delete") return { deletedFrom: cartGid(credentials) };
    const now = new Date();
    return cartSnapshot(tx, ctx, saved, credentials, now, ctx.customerNow?.() ?? now);
  }, { orgId }).catch((error: unknown) => {
    if (!lockFailure(error)) throw error;
    return "BUSY" as const;
  });
}

/** Read the saved cart without running or recording app functions. Prices are provisional if functions are present. */
export async function readSavedCart(ctx: Ctx, gid: string, selectedShippingOptionId?: string | null): Promise<CartSnapshot | null> {
  const credentials = parseCartId(gid);
  if (!credentials) return null;
  const now = new Date();
  const sessionNow = ctx.customerNow?.() ?? now;
  return withTx(ctx.db, async tx => {
    const cart = await loadCart(tx, ctx.orgId, credentials.token, hashKey(credentials.key), false);
    // A paid or expired cart is gone as far as the storefront is concerned, as with Shopify: its cookie then points at nothing and a new cart starts.
    if (!cart || cart.status === "completed" || (cart.expiresAt && cart.expiresAt <= now)) return null;
    return cartSnapshot(tx, ctx, cart, credentials, now, sessionNow, selectedShippingOptionId);
  }, { isolationLevel: "repeatable read", accessMode: "read only", orgId: ctx.orgId });
}

export async function readCart(ctx: Ctx, gid: string, selectedShippingOptionId?: string | null): Promise<CartSnapshot | null> {
  const snapshot = await readSavedCart(ctx, gid, selectedShippingOptionId);
  if (!snapshot || snapshot.inputs.functions.length === 0) return snapshot;
  const transformed = await transformSnapshot(ctx.db, ctx.orgId, snapshot);
  const { pricing, runs } = await applySnapshotDiscountFunctions(ctx.orgId, transformed, ctx);
  await recordFunctionRuns(ctx.db, [...transformed.transformRuns, ...runs]);
  return { ...transformed, credentials: snapshot.credentials, pricing };
}

/** Copy only catalog references and quantities. Free text, codes and buyer credentials never cross carts. */
export async function cloneCart(ctx: Ctx, source: string): Promise<CartWritten> {
  const key = parseCartId(source);
  const input = key && await withTx(ctx.db, async tx => {
    const cart = await loadCart(tx, ctx.orgId, key.token, hashKey(key.key), false);
    if (!cart || cart.status === "completed" || (cart.expiresAt && cart.expiresAt <= new Date())) return null;
    const { lines, variants } = await loadCartItems(tx, ctx.orgId, cart.id, []);
    const merchandise = new Map(variants.map(v => [v.id, gid("ProductVariant", v.legacyId)]));
    const plans = await loadPlans(tx, ctx.orgId, planIdsOf(lines));
    const items: AddLine[] = [];
    for (const line of lines) {
      const merchandiseId = merchandise.get(line.variantId);
      const plan = line.sellingPlanId && plans.get(line.sellingPlanId)?.plan;
      if (!merchandiseId || (line.sellingPlanId && !plan) || line.discountable === false) {
        return userError(["cartId"], "The cart contains an item that cannot be cloned.");
      }
      items.push({ merchandiseId, quantity: line.quantity, sellingPlanId: plan ? gid("SellingPlan", plan.legacyId) : null });
    }
    return { lines: items };
  }, { isolationLevel: "repeatable read", accessMode: "read only", orgId: ctx.orgId });
  if (!input || "message" in input) {
    return { cart: null, warnings: [], userErrors: [input ?? userError(["cartId"], "The specified cart does not exist.")] };
  }
  return writeCart(ctx, { kind: "create", input });
}

const discountWarningMessages: Record<DiscountRejectionReason, string> = {
  DISCOUNT_NOT_FOUND: "Enter a valid discount code",
  DISCOUNT_CURRENTLY_INACTIVE: "This discount code is currently inactive.",
  DISCOUNT_USAGE_LIMIT_REACHED: "This discount code has reached its usage limit.",
  DISCOUNT_PURCHASE_NOT_IN_RANGE: "The cart does not meet the minimum subtotal for this discount code.",
  DISCOUNT_QUANTITY_NOT_IN_RANGE: "The cart does not meet the minimum quantity for this discount code.",
  DISCOUNT_CODE_NOT_HONOURED: "This discount code cannot be used with the cart's other discounts or currency.",
  DISCOUNT_NO_ENTITLED_LINE_ITEMS: "There are no eligible items for this discount code.",
  DISCOUNT_NO_ENTITLED_SHIPPING_LINES: "There is nothing to ship in this cart.",
  DISCOUNT_ELIGIBLE_CUSTOMER_MISSING: "This discount code is for specific customers: sign in first.",
  DISCOUNT_CUSTOMER_NOT_ELIGIBLE: "This discount code is not available for this customer.",
  DISCOUNT_CUSTOMER_USAGE_LIMIT_REACHED: "This customer has already used this discount code.",
};

export type CartWritten = { cart: CartSnapshot | null; userErrors: UserError[]; warnings: Warning[]; validationErrors?: CartValidationError[]; discountRejection?: DiscountRejectionReason };

type OfferGuard = { checkoutId: string; cartVersion: number; unitMinor: string; currency: string };

// Translate edits of projected lines back to saved quantities. A merge consumes
// only the quantities named by the guest. Never persist its parent as merchandise.
function sourceChange(cart: CartRow, change: Extract<CartChange, { kind: "update" | "remove" }>, entries: { line: Line }[]): CartChange | UserError {
  const parents = new Map(entries.filter(e => e.line.transform?.mergedFrom).map(e => [e.line.id, e.line.transform!.mergedFrom!]));
  if (!parents.size) return change;
  const consumed = new Map([...parents.values()].flat().map(p => [p.lineId, p.quantity]));
  const visible = new Map(entries.map(({ line }) => [line.id, line.quantity]));
  const edits: UpdateLine[] = [];
  const inputs: UpdateLine[] = change.kind === "remove" ? change.lineIds.map(id => ({ id, quantity: 0 })) : change.lines;
  const field = change.kind === "remove" ? "lineIds" : "lines";
  if (change.kind === "remove" && change.viewKeys?.length) return userError(["viewKeys"], "Cart line view keys are unavailable.");
  if (inputs.length > MAX_INPUT) return userError([field], "Too many cart lines.", "MAXIMUM_EXCEEDED");
  const seen = new Set<string>();
  for (const [index, input] of inputs.entries()) {
    const id = lineUuid(input.id, cart.token);
    const path = [field, String(index)];
    if (!id || !visible.has(id) || seen.has(id)) return userError(path, "Invalid cart line ID.", "INVALID_MERCHANDISE_LINE");
    seen.add(id);
    const parts = parents.get(id);
    if (parts) {
      if (input.quantity !== 0 || input.viewKey != null) return userError(path, "Remove this bundle to change its components.", "INVALID_MERCHANDISE_LINE");
      for (const part of parts) consumed.set(part.lineId, 0);
    } else if (consumed.has(id)) {
      if (input.quantity == null || input.quantity < 0 || input.merchandiseId != null || input.attributes != null ||
          input.sellingPlanId !== undefined || input.viewKey != null) return userError(path, "Only the remaining quantity can be changed.", "INVALID_MERCHANDISE_LINE");
      visible.set(id, input.quantity);
    } else edits.push(input);
  }
  for (const [id, quantity] of consumed) {
    if (quantity === 0 || seen.has(id)) edits.push({ id: lineGid(cart.token, id), quantity: quantity + (visible.get(id) ?? 0) });
  }
  return { kind: "update", lines: edits };
}

export async function writeCart(ctx: Ctx, change: CartChange, gid?: string, offer?: OfferGuard): Promise<CartWritten> {
  const fail = (error: UserError) => ({ cart: null, userErrors: [error], warnings: [] });
  const missingCart = () => fail(userError(["cartId"], "The specified cart does not exist."));
  if (change.kind === "payment" && (!ctx.completion || !servesShop(ctx.completion.paymentsShop, ctx.orgId))) return missingCart();
  // Shopify: adding to a cart that does not exist makes a new cart with the lines, and says so in userErrors. A storefront holding a stale
  // cart id then switches to the cart in the answer.
  const replaceMissing = async (): Promise<CartWritten> => {
    if (offer) return missingCart();
    const made = await writeCart(ctx, { kind: "create", input: { lines: change.kind === "add" ? change.lines : [] } });
    return { ...made, userErrors: [userError(["cartId"], "The specified cart does not exist."), ...made.userErrors] };
  };
  const credentials = change.kind === "create"
    ? { token: "c1-" + randomBytes(16).toString("hex"), key: randomBytes(16).toString("hex") }
    : parseCartId(gid ?? "");
  if (!credentials) return change.kind === "add" ? replaceMissing() : missingCart();

  const written = await withTx(ctx.db, async tx => {
    const { orgId } = ctx;
    const now = new Date();
    const sessionNow = ctx.customerNow?.() ?? now;
    const hash = hashKey(credentials.key);
    let cart: CartRow | undefined;
    // What this write puts on the cart about a person: an address given as the buyer's, or the customer a sign-in token binds (whose address it then takes).
    const buyer = change.kind === "create" ? change.input.buyerIdentity : change.kind === "buyer" ? change.buyerIdentity : null;
    const tokenChange = change.kind === "buyer"
      ? { intent: parseBuyerToken(change.buyerIdentity.customerAccessToken), field: ["buyerIdentity", "customerAccessToken"] }
      : change.kind === "create"
        ? { intent: parseBuyerToken(change.input.buyerIdentity?.customerAccessToken), field: ["input", "buyerIdentity", "customerAccessToken"] }
        : undefined;
    // The customers the cart will be stamped with are taken before the cart's row, in id order (src/customer/holders.ts): an erasure of that person holds their row until it commits, so a cart
    // written meanwhile either commits before it reads (and is erased) or waits and is written after it, when nobody holds the address any more.
    const bound = tokenChange?.intent.kind === "bind" ? (await verifiedCustomerSession(tx, orgId, tokenChange.intent.token, sessionNow))?.customerId : undefined;
    await lockHolders(tx, orgId, { ids: [bound], emails: [buyer?.email] });
    if (change.kind !== "create") cart = await loadCart(tx, orgId, credentials.token, hash, true);
    // The currency the shop's prices are in (the cart's own `currency` is the market's, and may differ) and the shop's markets, read once the cart is
    // locked: a market changed while this write waited for the cart is the one it prices in. The rates are read once too: the cart's market is chosen
    // on them and the same ones price it.
    const [shop] = await shopMarkets(tx, orgId);
    if (!shop) return fail(userError(change.kind === "create" ? ["input"] : ["cartId"], "The shop could not be found."));
    const shopCurrency = shop.currency;
    const markets = unpackMarkets(shop.markets);
    const rates = rateMemo(shopCurrency, shop.rates);
    if (change.kind === "create") {
      cart = {
        orgId, id: randomUUIDv7(), token: credentials.token, keySha256: hash, currency: shopCurrency, marketId: null, version: 0,
        status: "open", createdAt: now, updatedAt: now, buyerEmail: null, buyerPhone: null, buyerCountry: ctx.country,
        verifiedCustomerId: null, verifiedSessionId: null, emailHolderId: null, emailWrittenAt: null,
        note: null, attributes: [], cartMetafields: [], discountCodes: [], giftCardKeys: [], useStoreCredit: false, billingAddress: null, deliveryAddressId: null, deliveryAddress: null, selectedDeliveryOptions: null,
        successUrl: null, cancelUrl: null, expiresAt: null, freePaymentVersion: null, completionAttemptSha256: null,
      };
    } else {
      if (!cart) return "missing" as const;
      if (cart.expiresAt && cart.expiresAt <= now) {
        return fail(userError(["cartId"], "This checkout session has expired.", "EXPIRED"));
      }
      // A cart in checkout stays editable (the shopper may come back from the payment page); only a paid cart is closed.
      if (offer) {
        // Only the first add from this rendered cart can win. In particular, a stale page
        // must not silently create a fresh cart after payment.
        if (cart.version !== offer.cartVersion || cart.status !== "checking_out") return missingCart();
        const [live] = await tx.select({ id: checkouts.id }).from(checkouts)
          .where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, offer.checkoutId),
            eq(checkouts.cartId, cart.id), eq(checkouts.status, "open"))).for("update");
        if (!live) return missingCart();
      }
      if (cart.status === "completed") {
        // The storefront keeps the id of a paid cart in its cookie and sends the shopper's next add to it. Answer with a fresh cart that
        // holds those lines: the storefront sees another cart id in the answer and switches its cookie to it.
        if (change.kind === "add") return "paid" as const;
        return fail(userError(["cartId"], "The cart is no longer open."));
      }
    }

    const inputLines = change.kind === "create" ? change.input.lines ?? []
      : change.kind === "add" || change.kind === "update" ? change.lines : [];
    if (inputLines.length > MAX_INPUT) {
      return fail(userError(change.kind === "create" ? ["input", "lines"] : ["lines"], "Too many cart lines.", "MAXIMUM_EXCEEDED"));
    }
    const requested = inputLines.flatMap(({ merchandiseId }) => variantLegacyId(merchandiseId) ?? []);
    const { lines: before, variants } = change.kind === "create"
      ? await loadNewCartItems(tx, orgId, cart.id, requested)
      : await loadCartItems(tx, orgId, cart.id, requested);
    const lines = new Map(before.map(line => [line.id, line]));
    const requestedPlans = inputLines.flatMap(({ sellingPlanId }) => sellingPlanId == null ? [] : inboundGid(sellingPlanId));
    const plans = requestedPlans.length || before.some(line => line.sellingPlanId)
      ? await planContext(tx, orgId, planIdsOf(before), requestedPlans, variants.map(v => v.id)) : noPlans();
    const previousEmail = cart.buyerEmail;
    const previousCustomer = cart.verifiedCustomerId;
    const previousCodeCount = cart.discountCodes.length;
    let editInputs: PricingInputs | undefined;
    let edit: CartChange = change;
    if (change.kind === "update" || change.kind === "remove") {
      const byId = new Map(variants.map(v => [v.id, v]));
      // Editing lines cannot move the buyer, but the merchant may have changed the market.
      await applyCartMarket(tx, orgId, cart, shopCurrency, markets, rates);
      editInputs = await loadPricingInputs(tx, orgId, cart, now, [...byId.keys()], sessionNow, { markets, rates });
      if (editInputs.functions.some(f => f.target === CART_TRANSFORM_TARGET)) {
        const previous = priceSnapshot(cart, before, byId, await loadDiscounts(tx, orgId, cart.discountCodes), editInputs, now, plans.byId);
        const projection = await transformSnapshot(tx, orgId, previous);
        const translated = sourceChange(cart, change, projection.entries);
        if ("message" in translated) return fail(translated);
        edit = translated;
      }
    }
    const error = applyChange(cart, lines, variants, edit, plans, shopCurrency);
    if (error) return fail(error);
    if (tokenChange?.intent.kind === "clear") {
      cart.verifiedCustomerId = null;
      cart.verifiedSessionId = null;
    } else if (tokenChange?.intent.kind === "bind") {
      const principal = await verifiedCustomerSession(tx, orgId, tokenChange.intent.token, sessionNow);
      const givenEmail = buyer?.email?.trim().toLowerCase() || null;
      if (!principal || (givenEmail != null && givenEmail !== principal.email)) {
        return fail(userError(tokenChange.field, "Invalid customer access token.", "INVALID"));
      }
      cart.verifiedCustomerId = principal.customerId;
      cart.verifiedSessionId = principal.sessionId;
      cart.buyerEmail = principal.email;
    }
    // An address entered by one buyer must not follow a cart into another account.
    if (previousEmail !== cart.buyerEmail || previousCustomer !== cart.verifiedCustomerId) cart.billingAddress = null;
    // A buy link spends a use on redirect. Refuse an unsupported destination before the cart is saved.
    if (change.kind === "create" && change.forCheckout &&
        unmatchedCountry(markets, cart.deliveryAddress?.countryCode || cart.buyerCountry || shop.country)) {
      return fail(userError(["input", "buyerIdentity", "countryCode"], "Choose a country served by this shop to check out."));
    }
    // Every write puts the cart in the market that serves its country now: a new cart, a changed country, or a market that was disabled since.
    if (!editInputs) await applyCartMarket(tx, orgId, cart, shopCurrency, markets, rates);
    const giftChange: { change: GiftCardChange; field: string[] } | undefined = change.kind === "giftCards" ? { change: change.change, field: ["giftCardCodes"] }
      : change.kind === "create" && change.input.giftCardCodes?.length ? { change: { kind: "set", codes: change.input.giftCardCodes }, field: ["input", "giftCardCodes"] } : undefined;
    if (giftChange) {
      const decided = await applyGiftCards(tx, orgId, cart, giftChange.change, giftChange.field, { client: ctx.clientIp, relay: ctx.relayIp }, change.kind === "create");
      if ("message" in decided) return fail(decided);
      cart.giftCardKeys = decided.keys;
    }

    const variantsById = new Map(variants.map(v => [v.id, v]));
    const discounts = await loadDiscounts(tx, orgId, cart.discountCodes);
    const inputs = editInputs ?? await loadPricingInputs(tx, orgId, cart, now, [...variantsById.keys()], sessionNow, { markets, rates });
    if (inputs.revokedGiftCardKeys.size) {
      cart.giftCardKeys = cart.giftCardKeys.filter(key => !inputs.revokedGiftCardKeys.has(key));
    }

    const proposed = [...lines.values()];
    const shownPlans = planIdsOf(proposed);
    const shownPlanInfo = shownPlans.every(id => plans.byId.has(id)) ? plans.byId : await loadPlans(tx, orgId, shownPlans);
    const project = (items: Line[]) => transformSnapshot(tx, orgId, priceSnapshot(cart, items, variantsById, discounts, inputs, now, shownPlanInfo));
    // An expanded parent sells its components. The parent's own stock can be zero.
    // Evaluate the guest before clamping stock, then reprice only if quantities changed.
    const transforms = inputs.functions.some(f => f.target === CART_TRANSFORM_TARGET);
    const tooLarge = () => fail(userError(["lines"], "The cart quantity is too large.", "CART_TOO_LARGE"));
    if (transforms && proposed.reduce((sum, l) => sum + l.quantity, 0) > MAX_QUANTITY) return tooLarge();
    const projected = transforms ? await project(proposed) : null;
    const expanded = projected && new Set(projected.entries.flatMap(({ line }) =>
      line.transform?.components && !line.transform.mergedFrom ? [line.id] : []));
    const { warnings, soldOut } = enforceStock(cart.token, lines, variantsById, expanded);
    const after = [...lines.values()];
    if (after.reduce((sum, line) => sum + line.quantity, 0) > MAX_QUANTITY) return tooLarge();
    // A sold-out line appears at zero in this response only.
    const shown = [...after, ...soldOut];
    const snapshot = projected && !warnings.length ? projected : await project(shown);
    if (projected && snapshot !== projected) snapshot.transformRuns.unshift(...projected.transformRuns);
    if (inputs.revokedGiftCardKeys.size) {
      warnings.push({ code: "PAYMENTS_GIFT_CARDS_UNAVAILABLE", message: giftCardRemovedMessage, target: cartGid(credentials) });
    }
    const checkRate = change.kind === "deliveryOptions" && inputs.functions.some(fn =>
      fn.target === DELIVERY_OPTIONS_TRANSFORM_TARGET || fn.target === DELIVERY_CUSTOMIZATION_TARGET);
    if (change.kind === "deliveryOptions") {
      const pick = (pricing: typeof snapshot.pricing) => applyPicks(
        cartDeliveryGroups(cart.token, pricing, cart.selectedDeliveryOptions), cart.selectedDeliveryOptions, change.selectedDeliveryOptions);
      let picked = pick(snapshot.pricing);
      if ("error" in picked && checkRate) {
        // Hiding a shipment can replace split profiles with one whole-order pickup group.
        // Retry against the buyer's view before validating the proposed cart below.
        const shown = await applySnapshotDiscountFunctions(orgId, snapshot, ctx);
        snapshot.transformRuns.push(...shown.runs);
        picked = pick(shown.pricing);
        if ("error" in picked) return { kind: "invalidRate" as const, error: picked.error, runs: snapshot.transformRuns };
      }
      if ("error" in picked) return fail(picked.error);
      cart.selectedDeliveryOptions = picked.selection;
      snapshot.priceContext.deliverySelection = picked.selection;
      snapshot.pricing = priceCart(snapshot.priceLines, snapshot.discounts, cart.currency, snapshot.priceContext);
    }

    if (offer) {
      const variant = variants.find(v => v.legacyId === requested[0]);
      const line = after.find(l => l.variantId === variant?.id);
      const pricedLine = snapshot.pricing.lines.find(l => l.id === line?.id);
      if (!variant || !line || line.quantity !== 1 || before.some(l => l.variantId === variant.id)
        || cart.currency !== offer.currency || pricedLine?.unitMinor.toString() !== offer.unitMinor || warnings.length) {
        return fail(userError(["lines"], "Offer changed. Refresh to see the current price and availability."));
      }
    }
    const unchanged = change.kind === "editDiscount" && cart.discountCodes.length === previousCodeCount;
    const addedCode = change.kind === "editDiscount" && !change.remove && !unchanged ? change.code : null;
    // A guest may refuse a proposed cart, but can never prevent the buyer from clearing personal data.
    const validate = change.kind !== "removePersonalData" && inputs.functions.some(fn => fn.target === VALIDATION_TARGET);
    const priced = validate || checkRate || addedCode || change.kind === "payment"
      ? await applySnapshotDiscountFunctions(orgId, snapshot, ctx) : null;
    // A syntactically valid rate can be hidden by a merchant rule on the proposed cart.
    // Check the final, transformed options before persisting any part of this selection.
    if (checkRate && priced) {
      const groups = cartDeliveryGroups(cart.token, priced.pricing, cart.selectedDeliveryOptions);
      const picked = applyPicks(groups, cart.selectedDeliveryOptions, change.selectedDeliveryOptions);
      if ("error" in picked) {
        return { kind: "invalidRate" as const, error: picked.error, runs: [...snapshot.transformRuns, ...priced.runs] };
      }
    }
    if (change.kind === "payment") {
      if (!shown.length) return fail(userError(["payment"], "Your cart is empty.", "INVALID_PAYMENT_EMPTY_CART"));
      if (change.payment.amount.currencyCode !== cart.currency) {
        return fail(userError(["payment", "amount", "currencyCode"], "Use the cart currency.", "INVALID_PAYMENT"));
      }
      if (warnings.length || snapshot.transformBlocked || !priced || !acceptsFreePayment(snapshot, priced.pricing.totalMinor)) {
        return fail(userError(["payment"], "Review the cart and continue in checkout.", "PAYMENT_METHOD_NOT_APPLICABLE"));
      }
    }
    if (priced && addedCode) {
      const applied = priced.pricing.discountCodes.find(d => d.code.toLowerCase() === addedCode.toLowerCase());
      if (!applied?.applicable) {
        const reason: DiscountRejectionReason = applied?.reason ?? "DISCOUNT_NOT_FOUND";
        return { kind: "refused" as const, reason, runs: [...snapshot.transformRuns, ...priced.runs] };
      }
    }

    if (validate && priced) {
      const { errors, runs } = await applyCartValidations({
        ...functionInputs(orgId, snapshot), pricing: priced.pricing, step: "CART_INTERACTION",
        language: ctx.language, country: ctx.country,
      });
      priced.runs.push(...runs);
      if (errors.length) {
        return {
          kind: "invalid" as const,
          validationErrors: errors,
          runs: [...snapshot.transformRuns, ...priced.runs],
        };
      }
    }
    if (change.kind === "create") {
      await tx.insert(carts).values({ orgId, id: cart.id, token: cart.token, keySha256: hash, currency: cart.currency, marketId: cart.marketId, cartMetafields: cart.cartMetafields, version: 0 });
    }
    const mode = change.kind === "removePersonalData" ? "clear" : change.kind === "payment" ? "payment"
      : tokenChange?.intent.kind === "bind" ? "bind" : "normal";
    const saved = unchanged ? cart : await saveCart(tx, orgId, cart, before, lines, mode);
    // These runs observed the proposed cart under this write's lock. Bind their
    // guest diagnostics to the revision just saved so a later clear wins.
    for (const run of [...snapshot.transformRuns, ...(priced?.runs ?? [])]) {
      if (run.cartBuyer?.version !== undefined) run.cartBuyer.version = saved.version;
    }
    return { kind: "saved" as const, cart: { ...snapshot, cart: saved, credentials }, warnings, priced };
  }, { orgId: ctx.orgId }).catch((error: unknown) => {
    // A row this write needs is held by another request (an erasure of the buyer, say) and the wait ran out, or the two deadlocked, or the address changed hands while the write took its rows: nothing was
    // saved. Shopify's answer for a cart that cannot be written now is a user error the storefront shows and the shopper retries, never an error of the whole request.
    if (!lockFailure(error)) throw error;
    return fail(userError(change.kind === "create" ? ["input"] : ["cartId"], "The cart could not be updated right now. Please try again in a moment.", "SERVICE_UNAVAILABLE"));
  });
  if (written === "paid") return writeCart(ctx, { kind: "create", input: { lines: change.kind === "add" ? change.lines : [] } });
  if (written === "missing") return change.kind === "add" ? replaceMissing() : missingCart();
  if (!("kind" in written)) return written;
  if (written.kind === "refused" || written.kind === "invalid" || written.kind === "invalidRate") {
    await recordFunctionRuns(ctx.db, written.runs, { metadataOnly: true });
    if (written.kind === "invalidRate") return fail(written.error);
    if (written.kind === "invalid") {
      const { validationErrors } = written;
      // The Storefront API uses path segments, while checkout extensions use the original JSON path.
      const userErrors = validationErrors.map(({ message, target }) => userError(target.match(/[\w-]+/g) ?? ["cart"], message, "VALIDATION_CUSTOM"));
      return { cart: null, userErrors, warnings: [], validationErrors };
    }
    return { cart: null, discountRejection: written.reason, userErrors: [], warnings: [] };
  }

  let snapshot = written.cart;
  if (written.priced || snapshot.inputs.functions.length > 0) {
    const { pricing, runs } = written.priced ?? await applySnapshotDiscountFunctions(ctx.orgId, snapshot, ctx);
    await recordFunctionRuns(ctx.db, [...snapshot.transformRuns, ...runs]);
    snapshot = { ...snapshot, pricing };
  }

  const warnings = [...written.warnings];
  for (const discount of snapshot.pricing.discountCodes) {
    if (!discount.applicable) {
      warnings.push({ code: discount.reason, message: discountWarningMessages[discount.reason], target: cartGid(credentials) });
    }
  }
  return { cart: snapshot, userErrors: [], warnings };
}
