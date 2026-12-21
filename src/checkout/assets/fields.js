// Contact and Delivery are fields of the page itself (src/checkout/address-format.ts renders them). This module holds what checkout.js does with their
// values, with no DOM in it: what is missing, what to say, and what to hand to the Checkout Session (actions.updateEmail, updateShippingAddress,
// updatePhoneNumber). A value is checked here before it is given to Stripe, so a mistyped field is answered on the page, in the field.

export const isEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(value ?? "").trim());

const MISSING = {
  firstName: "Enter a first name", company: "Enter a company", address2: "Enter the second address line",
  email: "Enter an email", phone: "Enter a phone number", lastName: "Enter a last name", address1: "Enter an address", city: "Enter a city",
  province: "Select a state or province", postalCode: "Enter a postal code", country: "Select a country",
};
const INVALID = { email: "Enter a valid email", postalCode: "Enter a valid postal code", phone: "Enter a valid phone number" };

const text = (v) => String(v ?? "").trim();

/**
 * The problem with one field, or "". `pattern` is the layout's postal-code pattern (a regular expression source), if it has one.
 * An optional field (phone, company, first name, apartment) is never a problem.
 */
export function problem(key, value, { required, pattern } = {}) {
  const v = text(value);
  if (key === "email") return !v ? MISSING.email : isEmail(v) ? "" : INVALID.email;
  if (!v) return required ? MISSING[key] ?? "Enter a value" : "";
  if (key === "postalCode" && pattern && !new RegExp(pattern).test(v)) return INVALID.postalCode;
  if (key === "phone" && v.replace(/\D/g, "").length < 7) return INVALID.phone;
  return "";
}

/** Every problem of the delivery fields, by key: `values` by field name, `required` the layout's required keys, `patterns` by key. */
export function deliveryProblems(values, required, patterns = {}) {
  const found = {};
  for (const key of ["country", ...required]) {
    const message = problem(key, values[key], { required: true, pattern: patterns[key] });
    if (message) found[key] = message;
  }
  for (const key of Object.keys(patterns)) {
    if (!(key in found)) { const message = problem(key, values[key], { required: false, pattern: patterns[key] }); if (message) found[key] = message; }
  }
  // An optional phone (Settings > Checkout OPTIONAL) may be left blank, but one that is typed must look like a phone number.
  if (!("phone" in found)) { const message = problem("phone", values.phone, { required: false }); if (message) found.phone = message; }
  return found;
}

/** The shipping address Stripe takes: { name, address }. Names are as typed; blank parts are left out. */
export function stripeAddress(values) {
  const name = [text(values.firstName), text(values.lastName)].filter(Boolean).join(" ");
  const part = (v) => (text(v) ? text(v) : undefined);
  return {
    name,
    address: {
      country: text(values.country).toUpperCase(),
      line1: part(values.address1), line2: part(values.address2), city: part(values.city),
      postal_code: part(values.postalCode), state: part(values.province),
    },
  };
}

/**
 * The phone as typed, or null when there is none. When the shop requires it, the Session collects one (phone_number_collection) and Stripe's confirm
 * answers "A phone number is required to confirm this Checkout Session" without it, so the page requires it. When it is optional, this server keeps it.
 */
export const phoneOf = (values) => text(values.phone) || null;
