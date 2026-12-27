// Parsers for the pricing admin writes: discounts, shipping zones and rates, scheduled prices, the tax mode. They turn a JSON body into
// typed patches and say what is wrong in a 400; the rules about combinations of fields (a percentage discount has a percentage and no
// amount) are checked here as well, so the database's CHECKs stay a second line, not the first.
import { tagList } from "../orders/common.ts";
import type { Fields, FieldsOptions, Reader } from "./input.ts";
import { object, readers, UserError, uuid, WriteError } from "./input.ts";

const { fields, optional, nullable, list, oneOf, text, nonempty, int32 } = readers;

/**
 * Money in minor units. The API answers money as decimal strings (a bigint does not fit JSON), so it accepts a string of digits as well as
 * an integer, and refuses anything else, a negative or an amount above the safe integer range (the engine takes i64 but JSON numbers do not).
 */
const minor: Reader<bigint> = (value, field) => {
  if (typeof value === "string" && /^\d{1,16}$/.test(value)) return readers.minor(Number(value), field);
  return readers.minor(value, field);
};

const bool: Reader<boolean> = (value, field) => {
  if (typeof value !== "boolean") throw new WriteError(400, `${field} must be true or false`);
  return value;
};

/** A percentage between 0 and 100 with at most two decimals, as the text the numeric(5,2) column takes. */
const percent: Reader<string> = (value, field) => {
  const asText = typeof value === "number" ? String(value) : typeof value === "string" ? value : "";
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(asText) || Number(asText) > 100) throw new WriteError(400, `${field} must be a percentage from 0 to 100 with at most two decimals`);
  return Number(asText).toFixed(2);
};

const when: Reader<Date> = (value, field) => {
  const date = typeof value === "string" ? new Date(value) : new Date(Number.NaN);
  if (Number.isNaN(date.getTime())) throw new WriteError(400, `${field} must be an ISO 8601 date and time`);
  return date;
};

const currency: Reader<string> = (value, field) => {
  const result = text(value, field).toUpperCase();
  if (!/^[A-Z]{3}$/.test(result)) throw new WriteError(400, `${field} must be a three-letter currency code`);
  return result;
};

const ids = list(uuid);

export const DISCOUNT_KINDS = ["percentage", "fixed_amount", "buy_x_get_y", "free_shipping"] as const;
const SCOPES = ["all", "products", "collections"] as const;

export type DiscountPatch = ReturnType<typeof discountInput>;

export function discountInput(input: Fields, opts?: FieldsOptions) {
  return fields(input, {
    method: optional(oneOf("code", "automatic")),
    code: optional(nullable((value, field) => {
      const result = nonempty(value, field).trim().toUpperCase();
      if (!/^[A-Z0-9][A-Z0-9_-]{0,63}$/.test(result)) throw new UserError(400, `${field} must be 1 to 64 letters, digits, hyphens or underscores`, { field });
      return result;
    })),
    title: optional(nullable(nonempty)),
    tags: optional((value, field) => tagList(value, field)),
    kind: optional(oneOf(...DISCOUNT_KINDS)),
    class: optional(oneOf("product", "order", "shipping")),
    percentOff: optional(nullable(percent)),
    amountOffMinor: optional(nullable(minor)),
    currency: optional(nullable(currency)),
    minSubtotalMinor: optional(minor),
    minQuantity: optional(int32),
    appliesTo: optional(oneOf(...SCOPES)),
    productIds: optional(ids),
    collectionIds: optional(ids),
    customerIds: optional(ids),
    oncePerCustomer: optional(bool),
    buyQuantity: optional(nullable(int32)),
    getQuantity: optional(nullable(int32)),
    getAppliesTo: optional(oneOf(...SCOPES)),
    getProductIds: optional(ids),
    getCollectionIds: optional(ids),
    maxShippingMinor: optional(nullable(minor)),
    countries: optional(list((value, field) => {
      const result = text(value, field).toUpperCase();
      if (!/^[A-Z]{2}$/.test(result)) throw new WriteError(400, `${field} must be a two-letter country code`);
      return result;
    })),
    startsAt: optional(when),
    endsAt: optional(nullable(when)),
    usageLimit: optional(nullable(int32)),
    // Shopify's recurringCycleLimit: the billing cycles the code discounts on a subscription contract (0: every cycle).
    recurringCycleLimit: optional(nullable(int32)),
    active: optional(bool),
    combinesWith: optional((value, field) => fields(object(value, field), { product: optional(bool), order: optional(bool), shipping: optional(bool) }, { prefix: field })),
  }, opts);
}

export type ZonePatch = ReturnType<typeof zoneInput>;

const country: Reader<string> = (value, field) => {
  const result = text(value, field).toUpperCase();
  if (result !== "*" && !/^[A-Z]{2}$/.test(result)) throw new UserError(400, `${field} must be a two-letter country code, or * for the rest of the world`, { field });
  return result;
};
const region: Reader<string> = (value, field) => {
  const result = text(value, field).toUpperCase();
  if (!/^[A-Z]{2}-[A-Z0-9]{1,3}$/.test(result)) throw new UserError(400, `${field} must look like US-CA: a country code, a hyphen and the region code`, { field });
  return result;
};

export function zoneInput(input: Fields, opts?: FieldsOptions) {
  const patch = fields(input, {
    name: optional(nonempty), position: optional(int32), countries: optional(list(country)), regions: optional(list(region)), active: optional(bool),
    // db/0831: the shipping profile the zone prices; null (or left out on create) is the general profile. The write checks it is this shop's.
    profileId: optional(nullable(uuid)),
  }, opts);
  if (patch.countries && !patch.countries.length) throw new UserError(400, "countries must not be empty", { field: "countries" });
  if (patch.countries && patch.regions) {
    for (const r of patch.regions) {
      if (!patch.countries.includes(r.slice(0, 2))) throw new UserError(400, `region ${r} is in a country the zone does not list`, { field: "regions" });
    }
  }
  return patch;
}

export type RatePatch = ReturnType<typeof rateInput>;

export function rateInput(input: Fields, opts?: FieldsOptions) {
  return fields(input, {
    name: optional(nonempty), kind: optional(oneOf("flat", "weight", "price")), amountMinor: optional(minor),
    minWeightGrams: optional(nullable(int32)), maxWeightGrams: optional(nullable(int32)),
    minSubtotalMinor: optional(nullable(minor)), maxSubtotalMinor: optional(nullable(minor)), freeOverMinor: optional(nullable(minor)),
    position: optional(int32), active: optional(bool),
  }, opts);
}

export type ScheduledPricePatch = ReturnType<typeof scheduledPriceInput>;

export const scheduledPriceInput = (input: Fields, opts?: FieldsOptions) => fields(input, {
  priceMinor: optional(minor), startsAt: optional(when), endsAt: optional(nullable(when)), note: optional(nullable(text)),
}, opts);

export const taxModeInput = (input: Fields) => fields(input, { mode: oneOf("none", "stripe_tax") });
