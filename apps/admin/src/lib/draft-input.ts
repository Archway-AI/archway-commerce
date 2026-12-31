// The Create/Edit draft order form's request, apart from the form so it can be tested: Shopify's DraftOrderInput (lineItems, purchasingEntity,
// email, note, tags, appliedDiscount, shippingLine, shippingAddress, billingAddress as MailingAddress) from what the merchant typed.
// Returns a message instead of a request when it is wrong.
import type { DraftOrderDetail, MailingAddress } from "./engine-types.ts";
import { minorToInput } from "./format.ts";

export type DraftLineForm = { kind: "variant" | "custom"; variantId: string; title: string; price: string; quantity: string };
export type AddressForm = { firstName: string; lastName: string; company: string; address1: string; address2: string; city: string; provinceCode: string; countryCode: string; zip: string; phone: string };
export type DraftForm = {
  lines: DraftLineForm[];
  customerId: string;
  email: string;
  note: string;
  tags?: string;
  discount?: string;
  shippingTitle: string;
  shippingPrice: string;
  shippingAddress: AddressForm;
  billingSame: boolean;
  billingAddress: AddressForm;
  taxExempt?: boolean;
};

export const emptyAddress = (countryCode = "US"): AddressForm => ({ firstName: "", lastName: "", company: "", address1: "", address2: "", city: "", provinceCode: "", countryCode, zip: "", phone: "" });

export function addressFormFrom(address: MailingAddress | null | undefined, fallbackCountry = "US"): AddressForm {
  if (!address) return emptyAddress(fallbackCountry);
  return {
    firstName: address.firstName ?? "",
    lastName: address.lastName ?? "",
    company: address.company ?? "",
    address1: address.address1 ?? "",
    address2: address.address2 ?? "",
    city: address.city ?? "",
    provinceCode: address.provinceCode ?? address.province ?? "",
    countryCode: address.countryCode ?? fallbackCountry,
    zip: address.zip ?? "",
    phone: address.phone ?? "",
  };
}

function sameAddressForm(a: AddressForm, b: AddressForm): boolean {
  return (Object.keys(a) as (keyof AddressForm)[]).every((k) => a[k].trim() === b[k].trim());
}

export function draftFormFromDetail(draft: DraftOrderDetail, fallbackCountry = "US"): DraftForm {
  const shippingAddress = addressFormFrom(draft.shippingAddress, fallbackCountry);
  const billingAddress = addressFormFrom(draft.billingAddress, fallbackCountry);
  const hasBilling = Boolean(draft.billingAddress);
  const hasShipping = Boolean(draft.shippingAddress);
  const billingSame = !hasBilling || (hasShipping && sameAddressForm(shippingAddress, billingAddress));
  const discountMinor = Number(draft.totals.discountMinor ?? "0");
  const shippingMinor = Number(draft.totals.shippingMinor ?? "0");
  const hasShippingLine = Boolean(draft.shippingTitle) || shippingMinor > 0;
  return {
    lines: draft.lines.length > 0
      ? draft.lines.map((l) => (
          l.variantId
            ? { kind: "variant" as const, variantId: l.variantId, title: l.title, price: minorToInput(l.unitPriceMinor, draft.currency), quantity: String(l.quantity) }
            : { kind: "custom" as const, variantId: "", title: l.title, price: minorToInput(l.unitPriceMinor, draft.currency), quantity: String(l.quantity) }
        ))
      : [{ kind: "custom", variantId: "", title: "", price: "", quantity: "1" }],
    customerId: draft.customerId ?? "",
    email: draft.email ?? "",
    note: draft.note ?? "",
    tags: (draft.tags ?? []).join(", "),
    discount: discountMinor > 0 ? minorToInput(discountMinor, draft.currency) : "",
    shippingTitle: hasShippingLine ? (draft.shippingTitle ?? "Shipping") : "",
    shippingPrice: hasShippingLine ? minorToInput(shippingMinor, draft.currency) : "",
    shippingAddress,
    billingSame,
    billingAddress: billingSame ? shippingAddress : billingAddress,
    taxExempt: Boolean(draft.taxExempt),
  };
}

const decimal = (v: string) => v.trim() !== "" && /^\d+(\.\d{1,2})?$/.test(v.trim());

export function parseDraftTags(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const tag = part.trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

/** An address as Shopify's MailingAddress: only what was filled in. Null when nothing but the country was touched. */
function mailing(a: AddressForm, which: string): { ok: true; address: Record<string, string> | null } | { ok: false; error: string } {
  const entries = Object.entries(a).map(([k, v]) => [k, v.trim()] as const).filter(([, v]) => v !== "");
  if (!entries.some(([k]) => k !== "countryCode")) return { ok: true, address: null };
  if (!a.address1.trim() || !a.city.trim()) return { ok: false, error: `The ${which} address needs a street address and a city.` };
  return { ok: true, address: Object.fromEntries(entries) };
}

function buildCore(form: DraftForm):
  | {
      ok: true;
      lineItems: Record<string, unknown>[];
      shipping: Record<string, string> | null;
      billing: Record<string, string> | null;
      shippingLine: { title: string; price: string } | null;
      appliedDiscount: { value: string; valueType: "FIXED_AMOUNT" } | null;
      tags: string[];
    }
  | { ok: false; error: string } {
  const lineItems: Record<string, unknown>[] = [];
  for (const l of form.lines) {
    const quantity = Number(l.quantity);
    if (!Number.isInteger(quantity) || quantity < 1) return { ok: false, error: "Every quantity must be a whole number of 1 or more." };
    if (l.kind === "variant") {
      if (!l.variantId) return { ok: false, error: "Pick a product for each line, or add a custom item." };
      lineItems.push({ variantId: l.variantId, quantity });
    } else {
      if (!l.title.trim() || !decimal(l.price)) return { ok: false, error: "A custom item needs a title and a price such as 12.50." };
      lineItems.push({ title: l.title.trim(), quantity, originalUnitPrice: l.price.trim(), requiresShipping: true });
    }
  }
  if ((form.shippingPrice.trim() !== "" || form.shippingTitle.trim() !== "") && (!decimal(form.shippingPrice) || !form.shippingTitle.trim())) {
    return { ok: false, error: "Shipping needs a name and a price such as 4.00." };
  }
  const discountText = (form.discount ?? "").trim();
  if (discountText !== "" && !decimal(discountText)) {
    return { ok: false, error: "Discount must be a fixed amount such as 5.00." };
  }
  const shipping = mailing(form.shippingAddress, "shipping");
  if (!shipping.ok) return shipping;
  const billing = form.billingSame ? shipping : mailing(form.billingAddress, "billing");
  if (!billing.ok) return billing;
  return {
    ok: true,
    lineItems,
    shipping: shipping.address,
    billing: billing.address,
    shippingLine: form.shippingPrice.trim() ? { title: form.shippingTitle.trim(), price: form.shippingPrice.trim() } : null,
    appliedDiscount: discountText && Number(discountText) > 0 ? { value: discountText, valueType: "FIXED_AMOUNT" } : null,
    tags: parseDraftTags(form.tags),
  };
}

export function buildDraftInput(form: DraftForm): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const core = buildCore(form);
  if (!core.ok) return core;
  return {
    ok: true,
    body: {
      lineItems: core.lineItems,
      ...(form.customerId ? { purchasingEntity: { customerId: form.customerId } } : {}),
      ...(form.email.trim() ? { email: form.email.trim() } : {}),
      ...(form.note.trim() ? { note: form.note.trim() } : {}),
      ...(core.tags.length > 0 ? { tags: core.tags } : {}),
      ...(core.appliedDiscount ? { appliedDiscount: core.appliedDiscount } : {}),
      ...(core.shippingLine ? { shippingLine: core.shippingLine } : {}),
      ...(core.shipping ? { shippingAddress: core.shipping } : {}),
      ...(core.billing ? { billingAddress: core.billing } : {}),
      ...(form.taxExempt ? { taxExempt: true } : {}),
    },
  };
}

/**
 * Builds the PATCH /draft-orders/:id body with `expectedVersion`. Explicitly sends `null` (or `[]` for tags) when cleared so edits can remove
 * an existing shipping line, discount, note, customer, or address cleanly under the engine's strict `optStr` / `shopifyDraftBody` rules.
 */
export function buildDraftPatchInput(
  form: DraftForm,
  expectedVersion: number,
): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const core = buildCore(form);
  if (!core.ok) return core;
  return {
    ok: true,
    body: {
      expectedVersion,
      lineItems: core.lineItems,
      purchasingEntity: form.customerId ? { customerId: form.customerId } : null,
      email: form.email.trim() || null,
      note: form.note.trim() || null,
      tags: core.tags,
      appliedDiscount: core.appliedDiscount,
      shippingLine: core.shippingLine,
      shippingAddress: core.shipping,
      billingAddress: core.billing,
      taxExempt: Boolean(form.taxExempt),
    },
  };
}
