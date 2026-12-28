import { moneyProblem, PRICE_REQUIRED } from "./format.ts";
// The Create order form's request, apart from the form so it can be tested: Shopify's DraftOrderInput (lineItems, purchasingEntity, email, note,
// shippingLine, shippingAddress, billingAddress as MailingAddress) from what the merchant typed. Returns a message instead of a request when it is wrong.

export type DraftLineForm = { kind: "variant" | "custom"; variantId: string; title: string; price: string; quantity: string };
export type AddressForm = { firstName: string; lastName: string; company: string; address1: string; address2: string; city: string; provinceCode: string; countryCode: string; zip: string; phone: string };
export type DraftForm = {
  lines: DraftLineForm[]; customerId: string; email: string; note: string; shippingTitle: string; shippingPrice: string;
  shippingAddress: AddressForm; billingSame: boolean; billingAddress: AddressForm;
};

export const emptyAddress = (countryCode: string): AddressForm => ({ firstName: "", lastName: "", company: "", address1: "", address2: "", city: "", provinceCode: "", countryCode, zip: "", phone: "" });

const decimal = (v: string) => v.trim() !== "" && /^\d+(\.\d{1,2})?$/.test(v.trim());

/** An address as Shopify's MailingAddress: only what was filled in. Null when nothing but the country was touched. */
function mailing(a: AddressForm, which: string): { ok: true; address: Record<string, string> | null } | { ok: false; error: string } {
  const entries = Object.entries(a).map(([k, v]) => [k, v.trim()] as const).filter(([, v]) => v !== "");
  if (!entries.some(([k]) => k !== "countryCode")) return { ok: true, address: null };
  if (!a.address1.trim() || !a.city.trim()) return { ok: false, error: `The ${which} address needs a street address and a city.` };
  return { ok: true, address: Object.fromEntries(entries) };
}

export function buildDraftInput(form: DraftForm, currency = "USD"): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const lineItems: Record<string, unknown>[] = [];
  for (const l of form.lines) {
    const quantity = Number(l.quantity);
    if (!Number.isInteger(quantity) || quantity < 1) return { ok: false, error: "Every quantity must be a whole number of 1 or more." };
    if (l.kind === "variant") {
      if (!l.variantId) return { ok: false, error: "Pick a product for each line, or add a custom item." };
      lineItems.push({ variantId: l.variantId, quantity });
    } else {
      const problem = moneyProblem(l.price, currency);
      if (problem && /^\d*(?:\.\d*)?$/.test(l.price.trim())) return { ok: false, error: `Custom item ${lineItems.length + 1}. ${l.price.trim() ? problem : PRICE_REQUIRED}` };
      if (!l.title.trim() || !decimal(l.price)) return { ok: false, error: "A custom item needs a title and a price such as 12.50." };
      lineItems.push({ title: l.title.trim(), quantity, originalUnitPrice: l.price.trim(), requiresShipping: true });
    }
  }
  const problem = moneyProblem(form.shippingPrice, currency, !form.shippingTitle.trim());
  if (problem) return { ok: false, error: "Shipping price. " + problem };
  if ((form.shippingPrice.trim() !== "" || form.shippingTitle.trim() !== "") && (!decimal(form.shippingPrice) || !form.shippingTitle.trim())) return { ok: false, error: "Shipping needs a name and a price such as 4.00." };
  const shipping = mailing(form.shippingAddress, "shipping");
  if (!shipping.ok) return shipping;
  const billing = form.billingSame ? shipping : mailing(form.billingAddress, "billing");
  if (!billing.ok) return billing;
  return {
    ok: true,
    body: {
      lineItems,
      ...(form.customerId ? { purchasingEntity: { customerId: form.customerId } } : {}),
      ...(form.email.trim() ? { email: form.email.trim() } : {}),
      ...(form.note.trim() ? { note: form.note.trim() } : {}),
      ...(form.shippingPrice.trim() ? { shippingLine: { title: form.shippingTitle.trim(), price: form.shippingPrice.trim() } } : {}),
      ...(shipping.address ? { shippingAddress: shipping.address } : {}),
      ...(billing.address ? { billingAddress: billing.address } : {}),
    },
  };
}
