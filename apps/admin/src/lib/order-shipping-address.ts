// The Change shipping address form on Order detail, apart from the form so it can be tested. The engine checks the address and refuses an order that
// will ship nothing more (PATCH /orders/:id shippingAddress, src/orders/update.ts). This builds the request from what staff typed, and says when the new
// address is in another region than the one the order's tax and shipping were charged for (the engine's `region` rule: country, province, postal code).
import type { AddressForm } from "./draft-input.ts";
import type { MailingAddress } from "./engine-types.ts";

/** The form, filled with the order's address as it is now. */
export function orderAddressForm(a: MailingAddress | null, fallbackCountry: string): AddressForm {
  const v = (s: string | null | undefined) => s ?? "";
  return {
    firstName: v(a?.firstName), lastName: v(a?.lastName), company: v(a?.company), address1: v(a?.address1), address2: v(a?.address2), city: v(a?.city),
    provinceCode: v(a?.provinceCode ?? a?.province), countryCode: v(a?.countryCode) || fallbackCountry, zip: v(a?.zip), phone: v(a?.phone),
  };
}

/** The request's shippingAddress: what was filled in, trimmed. A street address and a country are needed; the engine checks the rest. */
export function shippingAddressBody(form: AddressForm): { ok: true; address: Record<string, string> } | { ok: false; error: string } {
  const address = Object.fromEntries(Object.entries(form).map(([k, v]) => [k, v.trim()] as const).filter(([, v]) => v !== ""));
  if (!address.address1) return { ok: false, error: "The shipping address needs a street address." };
  if (!address.countryCode) return { ok: false, error: "The shipping address needs a country." };
  return { ok: true, address };
}

const regionOf = (country: string | null | undefined, province: string | null | undefined, zip: string | null | undefined) =>
  [country, province, zip?.replace(/\s+/g, "")].map((x) => x?.trim().toUpperCase() ?? "").join("|");

/** True when the form's address is in another region than `before`: its tax and shipping, charged for `before`, are not worked out again. */
export function leavesRegion(before: MailingAddress | null, form: AddressForm): boolean {
  if (!before) return true;
  return regionOf(before.countryCode, before.provinceCode ?? before.province, before.zip) !== regionOf(form.countryCode, form.provinceCode, form.zip);
}
