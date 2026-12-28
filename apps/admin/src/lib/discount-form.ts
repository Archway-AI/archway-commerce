// Form state and request bodies for amount off products, buy X get Y, amount off order and free shipping.
// Pure so the page can be tested without a browser. Money is typed in the shop's major unit and sent in minor units.
import type { DiscountView } from "./engine-types.ts";
import { moneyProblem, minorUnits, minorToInput } from "./format.ts";

export type DiscountType = "product" | "bxgy" | "order" | "shipping";
export type Picked = { id: string; label: string };
export type Scope = "products" | "collections";

export type DiscountFormState = {
  type: DiscountType;
  method: "code" | "automatic";
  code: string;
  title: string;
  valueKind: "percentage" | "fixed_amount";
  value: string;
  appliesTo: Scope;
  items: Picked[];
  eligibility: "all" | "customers";
  customers: Picked[];
  minimum: "none" | "amount" | "quantity";
  minAmount: string;
  minQuantity: string;
  limitTotal: boolean;
  usageLimit: string;
  oncePerCustomer: boolean;
  combines: { product: boolean; order: boolean; shipping: boolean };
  startsAt: string;
  hasEnd: boolean;
  endsAt: string;
  // Buy X get Y
  buyQuantity: string;
  buyAppliesTo: Scope;
  buyItems: Picked[];
  getQuantity: string;
  getAppliesTo: Scope;
  getItems: Picked[];
  getValue: "percentage" | "free";
  getPercent: string;
  // Free shipping
  countryMode: "all" | "selected";
  countryCodes: string;
  excludeRates: boolean;
  maxShipping: string;
};

/** The local date and time a datetime-local box takes, now, to the minute. */
export const nowLocal = (now = new Date()) => new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

export function blankDiscount(type: DiscountType): DiscountFormState {
  return {
    type, method: "code", code: "", title: "", valueKind: "percentage", value: "", appliesTo: "products", items: [], eligibility: "all", customers: [],
    minimum: "none", minAmount: "", minQuantity: "", limitTotal: false, usageLimit: "", oncePerCustomer: false,
    combines: { product: false, order: false, shipping: false }, startsAt: nowLocal(), hasEnd: false, endsAt: "",
    buyQuantity: "1", buyAppliesTo: "products", buyItems: [], getQuantity: "1", getAppliesTo: "products", getItems: [], getValue: "free", getPercent: "100",
    countryMode: "all", countryCodes: "", excludeRates: false, maxShipping: "",
  };
}

const ids = (items: Picked[]) => items.map((i) => i.id);
const iso = (local: string) => new Date(local).toISOString();

export function shippingCountryProblem(s: DiscountFormState) {
  if (s.type !== "shipping" || s.countryMode !== "selected") return null;
  const codes = s.countryCodes.split(/[\s,]+/).filter(Boolean);
  return !codes.length || codes.some(code => !/^[a-z]{2}$/i.test(code))
    ? "Enter at least one two-letter country code, such as CA or US."
    : null;
}


export function discountMoneyProblem(s: DiscountFormState, currency: string) {
  const fields: [string, string][] = [];
  if ((s.type === "product" || s.type === "order") && s.valueKind === "fixed_amount") fields.push(["Amount off", s.value]);
  if (s.type !== "bxgy" && s.minimum === "amount") fields.push(["Minimum purchase", s.minAmount]);
  if (s.type === "shipping" && s.excludeRates) fields.push(["Maximum shipping rate", s.maxShipping]);
  for (const [label, value] of fields) {
    const problem = moneyProblem(value, currency);
    if (problem) return label + ". " + problem;
  }
  return null;
}

export function buildDiscountPayload(s: DiscountFormState, currency: string, mode: "create" | "edit"): Record<string, unknown> {
  const isCode = s.method === "code";
  const kind = s.type === "shipping" ? "free_shipping" : s.type === "bxgy" ? "buy_x_get_y" : s.valueKind;
  const body: Record<string, unknown> = {
    title: s.title.trim() || (isCode ? s.code.trim().toUpperCase() : ""),
    combinesWith: s.combines,
    customerIds: s.eligibility === "customers" ? ids(s.customers) : [],
    minSubtotalMinor: s.type !== "bxgy" && s.minimum === "amount" ? minorUnits(s.minAmount.trim(), currency) : 0,
    minQuantity: s.type !== "bxgy" && s.minimum === "quantity" ? Number(s.minQuantity || 0) : 0,
    usageLimit: isCode && s.limitTotal && s.usageLimit.trim() ? Number(s.usageLimit) : null,
    oncePerCustomer: isCode && s.oncePerCustomer,
    startsAt: iso(s.startsAt),
    endsAt: s.hasEnd && s.endsAt ? iso(s.endsAt) : null,
    percentOff: null,
    amountOffMinor: null,
    appliesTo: "all", productIds: [], collectionIds: [],
    getAppliesTo: "all", getProductIds: [], getCollectionIds: [],
    countries: [], maxShippingMinor: null,
  };
  if (s.type === "product") {
    body.appliesTo = s.appliesTo;
    body[s.appliesTo === "products" ? "productIds" : "collectionIds"] = ids(s.items);
  }
  if (s.type === "product" || s.type === "order") {
    if (s.valueKind === "percentage") body.percentOff = Number(s.value);
    else { body.amountOffMinor = minorUnits(s.value.trim(), currency); body.currency = currency; }
  }
  if (s.type === "bxgy") {
    body.buyQuantity = Number(s.buyQuantity);
    body.getQuantity = Number(s.getQuantity);
    body.percentOff = s.getValue === "free" ? 100 : Number(s.getPercent);
    body.appliesTo = s.buyAppliesTo;
    body[s.buyAppliesTo === "products" ? "productIds" : "collectionIds"] = ids(s.buyItems);
    body.getAppliesTo = s.getAppliesTo;
    body[s.getAppliesTo === "products" ? "getProductIds" : "getCollectionIds"] = ids(s.getItems);
  }
  if (s.type === "shipping") {
    body.countries = s.countryMode === "selected" ? s.countryCodes.split(/[\s,]+/).map((c) => c.trim().toUpperCase()).filter(Boolean) : [];
    body.maxShippingMinor = s.excludeRates && s.maxShipping.trim() ? minorUnits(s.maxShipping.trim(), currency) : null;
  }
  if (mode === "create") {
    Object.assign(body, { method: s.method, kind, class: s.type === "bxgy" ? "product" : s.type, code: isCode ? s.code.trim().toUpperCase() : null });
  }
  return body;
}

const scopeOf = (v: string | undefined): Scope => (v === "collections" ? "collections" : "products");
/** A stored discount's ids stand in for names until the page has looked them up. */
const pick = (list: string[] | undefined): Picked[] => (list ?? []).map((id) => ({ id, label: id }));
const local = (isoText: string | null) => (isoText ? nowLocal(new Date(isoText)) : "");

export function discountStateFrom(d: DiscountView, currency: string): DiscountFormState {
  const type: DiscountType = d.kind === "buy_x_get_y" ? "bxgy" : d.kind === "free_shipping" || d.class === "shipping" ? "shipping" : d.class === "order" ? "order" : "product";
  const base = blankDiscount(type);
  const minAmount = Number(d.minSubtotalMinor) > 0;
  return {
    ...base,
    method: d.method, code: d.code ?? "", title: d.title ?? "",
    valueKind: d.kind === "fixed_amount" ? "fixed_amount" : "percentage",
    value: d.kind === "fixed_amount" ? minorToInput(d.amountOffMinor, currency) : d.kind === "percentage" ? String(Number(d.percentOff ?? 0)) : "",
    appliesTo: scopeOf(d.appliesTo),
    items: pick(d.appliesTo === "collections" ? d.collectionIds : d.productIds),
    eligibility: d.customerIds.length ? "customers" : "all", customers: pick(d.customerIds),
    minimum: minAmount ? "amount" : d.minQuantity > 0 ? "quantity" : "none",
    minAmount: minAmount ? minorToInput(d.minSubtotalMinor, currency) : "", minQuantity: d.minQuantity > 0 ? String(d.minQuantity) : "",
    limitTotal: d.usageLimit !== null, usageLimit: d.usageLimit === null ? "" : String(d.usageLimit), oncePerCustomer: d.oncePerCustomer,
    combines: d.combinesWith, startsAt: local(d.startsAt) || base.startsAt, hasEnd: d.endsAt !== null, endsAt: local(d.endsAt),
    buyQuantity: String(d.buyQuantity ?? 1), buyAppliesTo: scopeOf(d.appliesTo), buyItems: pick(d.appliesTo === "collections" ? d.collectionIds : d.productIds),
    getQuantity: String(d.getQuantity ?? 1), getAppliesTo: scopeOf(d.getAppliesTo),
    getItems: pick(d.getAppliesTo === "collections" ? d.getCollectionIds : d.getProductIds),
    getValue: Number(d.percentOff) >= 100 ? "free" : "percentage", getPercent: String(Number(d.percentOff ?? 100)),
    countryMode: d.countries?.length ? "selected" : "all", countryCodes: (d.countries ?? []).join(", "),
    excludeRates: d.maxShippingMinor != null, maxShipping: d.maxShippingMinor != null ? minorToInput(d.maxShippingMinor, currency) : "",
  };
}

export function duplicateDiscountState(d: DiscountView, currency: string): DiscountFormState {
  const copy = discountStateFrom(d, currency);
  const title = copy.title.trim() ? `${copy.title.trim()} (copy)` : "";
  return {
    ...copy,
    code: "",
    title,
    startsAt: nowLocal(),
  };
}

export function discountShareUrl(
  storefrontDomain: string | null | undefined,
  code: string | null | undefined,
  redirectPath = "",
): string | null {
  const host = (storefrontDomain ?? "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const cleanCode = (code ?? "").trim();
  if (!host || !cleanCode) return null;
  const base = `https://${host}/discount/${encodeURIComponent(cleanCode)}`;
  const redirect = redirectPath.trim();
  if (!redirect) return base;
  const safePath = redirect.startsWith("/") ? redirect : `/${redirect}`;
  return `${base}?redirect=${encodeURIComponent(safePath)}`;
}

/** Compare in form units first so an untouched date keeps its server precision. */
export function discountPatch(
  original: DiscountView, saved: DiscountFormState, draft: DiscountFormState,
  currency: string, active: boolean, savedActive: boolean, expectedVersion: number,
) {
  const before = buildDiscountPayload(saved, currency, "edit");
  const after = buildDiscountPayload(draft, currency, "edit");
  const patch: Record<string, unknown> = { expectedVersion };
  for (const [field, value] of Object.entries(after)) {
    if (field === "combinesWith" || !Object.hasOwn(original, field)) continue;
    if (JSON.stringify(value) !== JSON.stringify(before[field])) patch[field] = value;
  }
  const combinations = Object.entries(draft.combines).filter(([kind, value]) =>
    Object.hasOwn(original.combinesWith, kind) && saved.combines[kind as keyof typeof saved.combines] !== value);
  if (combinations.length) patch.combinesWith = Object.fromEntries(combinations);
  if (active !== savedActive && original.active !== undefined) patch.active = active;
  return patch;
}

/** Build the summary card's list of discount details. */
export function discountDetails(s: DiscountFormState, zone: string, currency: string): string[] {
  const out: string[] = [];
  const names = (items: Picked[]) => items.map(item => item.label).join(", ") || "Choose items";
  if (s.type === "bxgy") {
    out.push(`Buy ${s.buyQuantity} (${names(s.buyItems)})`);
    out.push(`Get ${s.getQuantity} (${names(s.getItems)}) ${s.getValue === "free" ? "free" : (s.getPercent || "…") + "% off"}`);
  } else if (s.type === "shipping") {
    if (s.excludeRates) out.push(`Maximum shipping rate: ${currency} ${s.maxShipping || "…"}`);
  } else {
    out.push(!s.value ? "Enter a discount value" : s.valueKind === "percentage" ? `${s.value}% off` : `${currency} ${s.value} off`);
    if (s.type === "product") out.push(names(s.items));
  }
  out.push(s.eligibility === "customers" ? `${s.customers.length || "Specific"} customer${s.customers.length === 1 ? "" : "s"}` : "All customers");
  if (s.type === "shipping") out.push(s.countryMode === "selected" ? `For ${s.countryCodes.toUpperCase() || "selected countries (none chosen)"}` : "For all countries");
  if (s.type !== "bxgy") out.push(s.minimum === "amount" ? `Minimum purchase of ${currency} ${s.minAmount || "…"}` : s.minimum === "quantity" ? `Minimum purchase of ${s.minQuantity || "…"} items` : "No minimum purchase requirement");
  out.push(s.limitTotal && s.usageLimit ? `Limit of ${s.usageLimit} uses per code` : "No total usage limit");
  if (s.oncePerCustomer) out.push("One use per customer");
  const combos = (["product", "order", "shipping"] as const).filter((k) => s.combines[k]);
  out.push(combos.length ? `Combines with ${combos.join(", ")} discounts` : "Can't combine with other discounts");
  const end = s.hasEnd && s.endsAt ? ` to ${s.endsAt.replace("T", " ")}` : "";
  out.push(`Active from ${s.startsAt.replace("T", " ")}${end} (${zone})`);
  return out;
}
