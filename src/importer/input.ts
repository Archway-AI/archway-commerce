// Parsers for the importer's governed writes. Field names follow Shopify's Admin GraphQL input types:
// https://shopify.dev/docs/api/admin-graphql/latest/input-objects/CustomerInput
// https://shopify.dev/docs/api/admin-graphql/latest/input-objects/OrderCreateOrderInput
//   customers  CustomerInput (email, firstName, lastName, phone, addresses: [MailingAddressInput], emailMarketingConsent: CustomerEmailMarketingConsentInput)
//   orders     OrderCreateOrderInput (email, currency, processedAt, financialStatus, lineItems: [OrderCreateLineItemInput], shippingLines, transactions,
//              shippingAddress, billingAddress, note, tags, customer, sourceIdentifier, discountCode), plus `fulfillments` and `refunds` as the
//              Order object's own fields in a bulk export. Money is an integer of minor units (`priceMinor`) as in the rest of /admin/v1.
//   media      CreateMediaInput (originalSource, alt, mediaContentType)
// A bad request is a WriteError (400) naming the field; Shopify's userErrors shape is {field, message, code} in the 4xx body (see routes.ts).
import { object, readers, UserError, uuid, WriteError } from "../admin/input.ts";
import { canonicalLocale, checkProfile, normalizePhone } from "../customer/profile-input.ts";
import { smsConsentInput } from "../customer/sms-consent.ts";
import { parseExemptions } from "../customer/tax-exemptions.ts";
import { tagList } from "../orders/common.ts";
import type { Fields, FieldsOptions } from "../admin/input.ts";

const { fields, optional, nullable, list, oneOf, text, nonempty, int32, minor, bool } = readers;

const email = (value: unknown, field: string) => {
  const v = nonempty(value, field).trim().toLowerCase();
  if (!/^[^\s@<>,;"()[\]\\]+@[^\s@<>,;"()[\]\\]+\.[^\s@<>,;"()[\]\\]+$/.test(v) || v.length > 254) throw new WriteError(400, `${field} must be an email address`);
  return v;
};
const when = (value: unknown, field: string) => {
  const d = typeof value === "string" ? new Date(value) : new Date(Number.NaN);
  if (Number.isNaN(d.getTime())) throw new WriteError(400, `${field} must be an ISO 8601 date and time`);
  return d;
};
/** CreateMediaInput.originalSource: where the image can be fetched from, an http(s) URL. */
const imageSource = (value: unknown, field: string) => {
  const v = nonempty(value, field).trim();
  try {
    if (!/^https?:$/.test(new URL(v).protocol)) throw new Error("scheme");
  } catch {
    throw new WriteError(400, `${field} must be an http or https URL`);
  }
  return v;
};
/** A fulfillment's tracking URL, a link in the admin's order page: an http(s) URL, as the fulfillment API takes (src/fulfillment/service.ts), or blank. */
const trackingUrl = (value: unknown, field: string) => {
  const v = text(value, field);
  if (v.trim() && !/^https?:$/.test(URL.parse(v)?.protocol ?? "")) throw new WriteError(400, `${field} must be an http or https URL`);
  return v;
};
const country = (value: unknown, field: string) => {
  const v = nonempty(value, field).toUpperCase();
  if (!/^[A-Z]{2}$/.test(v)) throw new WriteError(400, `${field} must be a two-letter country code`);
  return v;
};
const currency = (value: unknown, field: string) => {
  const v = nonempty(value, field).toUpperCase();
  if (!/^[A-Z]{3}$/.test(v)) throw new WriteError(400, `${field} must be a three-letter currency code`);
  return v;
};

export const mailingAddress = (value: unknown, at: string) => fields(object(value, at), {
  address1: nonempty, address2: optional(nullable(text)), city: optional(nullable(text)), company: optional(nullable(text)),
  countryCode: country, firstName: optional(nullable(text)), lastName: optional(nullable(text)), phone: optional(nullable(text)),
  provinceCode: optional(nullable(text)), zip: optional(nullable(text)),
}, { prefix: at });

function customerField<T>(read: (value: unknown, field: string) => T) {
  return (value: unknown, field: string): T => {
    try { return read(value, field); }
    catch (error) {
      if (error instanceof WriteError) throw new UserError(error.status, error.message, { field });
      throw error;
    }
  };
}

const NOT_A_DECISION = ["NEVER_SUBSCRIBED", "NOT_SUBSCRIBED", "REDACTED", "INVALID"];
const emailMarketingState = oneOf("SUBSCRIBED", "UNSUBSCRIBED", "NOT_SUBSCRIBED", "PENDING", "REDACTED", "INVALID");
export const customerInput = (input: Fields, opts?: FieldsOptions) => {
  checkProfile(input);
  const consent = input.emailMarketingConsent === undefined ? undefined : object(input.emailMarketingConsent, "emailMarketingConsent");
  const sms = input.smsMarketingConsent === undefined ? undefined : object(input.smsMarketingConsent, "smsMarketingConsent");
  return {
    ...fields(input, {
      email: optional(email), firstName: optional(nullable(text)), lastName: optional(nullable(text)), phone: optional(nullable((v, f) => { const t = text(v, f); return t === "" ? null : normalizePhone(t) ?? t; })),
      locale: optional(nullable((v, f) => canonicalLocale(text(v, f)) ?? nonempty(v, f))), source: optional(oneOf("admin", "import")), liveEvents: optional(bool),
      addresses: optional(list(mailingAddress)), shopifyId: optional(nonempty), tags: optional(customerField((v, f) => tagList(v, f, { control: false }))), note: optional(nullable(customerField(text))), taxExempt: optional(customerField(bool)),
    }, { ...opts, allow: [...(opts?.allow ?? []), "taxExemptions", "emailMarketingConsent", "smsMarketingConsent"] }),
    taxExemptions: input.taxExemptions === undefined ? undefined : parseExemptions(input.taxExemptions),
    smsMarketingConsent: sms === undefined || NOT_A_DECISION.includes(String(sms.marketingState)) ? undefined : smsConsentInput(sms),
    emailMarketingConsent: consent && fields(consent, {
      marketingState: (value, field) => emailMarketingState(value === "NEVER_SUBSCRIBED" ? "NOT_SUBSCRIBED" : value, field),
      consentUpdatedAt: optional(nullable(when)),
    }, { prefix: "emailMarketingConsent" }),
  };
};
export type CustomerPatch = Partial<ReturnType<typeof customerInput>>;

const moneyMinor = (value: unknown, field: string) => minor(value, field);
const decimal = (value: unknown, field: string) => {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new WriteError(400, `${field} must be a finite number`);
  return value;
};
const taxLines = list((value, at) => fields(object(value, at), {
  title: text, rate: optional(nullable(decimal)), amountMinor: moneyMinor,
}));
const presentment = { presentmentCurrency: optional(currency), presentmentAmountMinor: optional(moneyMinor) };
const orderTransaction = (value: unknown, at: string) => fields(object(value, at), {
  sourceId: nonempty, kind: text, gateway: optional(nullable(text)), status: text, amountMinor: moneyMinor, currency, ...presentment,
  processedAt: optional(when), parentSourceId: optional(nullable(text)), paymentId: optional(nullable(text)),
});
const shipment = (value: unknown, at: string) => fields(object(value, at), {
  title: text, priceMinor: moneyMinor, discountedPriceMinor: optional(moneyMinor), taxLines: optional(taxLines),
});
const discountApplication = (value: unknown, at: string) => fields(object(value, at), {
  type: text, title: text, valueType: text, value: text, targetType: optional(nullable(text)), allocationMethod: optional(nullable(text)),
});

const orderLine = (value: unknown, at: string) => fields(object(value, at), {
  title: nonempty, variantTitle: optional(nullable(text)), sku: optional(nullable(text)), quantity: int32, priceMinor: moneyMinor,
  discountMinor: optional(moneyMinor), taxMinor: optional(moneyMinor), taxLines: optional(taxLines), requiresShipping: optional(bool), sourceId: optional(text),
  isGiftCard: optional(bool),
}, { prefix: at, allow: ["fulfillmentStatus"] }); // history-csv.ts reads a line's fulfillmentStatus into the order's fulfillments
// Shopify RefundLineItem and RefundShippingLine: what the refund gave back for each line (its units, their subtotal and tax) and for the shipping.
// A refund with neither is an amount only (goodwill).
const refundLine = (value: unknown, at: string) => fields(object(value, at), {
  lineIndex: int32, quantity: int32, subtotalMinor: moneyMinor, taxMinor: moneyMinor, restockType: optional(oneOf("RETURN", "CANCEL", "NO_RESTOCK")),
}, { prefix: at });
const orderRefund = (value: unknown, at: string) => fields(object(value, at), {
  sourceId: nonempty, amountMinor: moneyMinor, ...presentment, note: optional(nullable(text)), createdAt: optional(when),
  lineItems: optional(list(refundLine)), shippingMinor: optional(moneyMinor), shippingTaxMinor: optional(moneyMinor),
}, { prefix: at });
const orderFulfillment = (value: unknown, at: string) => fields(object(value, at), {
  sourceId: nonempty, status: optional(oneOf("success", "cancelled", "failure")), trackingCompany: optional(nullable(text)),
  trackingNumber: optional(nullable(text)), trackingUrl: optional(nullable(trackingUrl)), createdAt: optional(when),
  lineItems: list((v, f) => fields(object(v, f), { lineIndex: int32, quantity: int32 }, { prefix: f })),
}, { prefix: at });

export const ORDER_FINANCIAL = ["PENDING", "AUTHORIZED", "PAID", "PARTIALLY_PAID", "PARTIALLY_REFUNDED", "REFUNDED", "VOIDED", "EXPIRED"] as const;
export function orderImportInput(input: Fields) {
  const patch = fields(input, {
    sourceIdentifier: nonempty, name: optional(text), number: optional(int32), email: optional(nullable(email)), phone: optional(nullable(text)), currency,
    processedAt: when, financialStatus: oneOf(...ORDER_FINANCIAL), taxesIncluded: optional(bool), pricesHoldTax: optional(bool), cancelledAt: optional(nullable(when)), closedAt: optional(nullable(when)),
    note: optional(nullable(text)), tags: optional(list(nonempty)), fulfillmentStatus: optional(text),
    lineItems: list(orderLine), refunds: optional(list(orderRefund)), fulfillments: optional(list(orderFulfillment)),
    shippingMinor: optional(moneyMinor), taxMinor: optional(moneyMinor), discountMinor: optional(moneyMinor), totalMinor: moneyMinor, outstandingMinor: optional(moneyMinor),
    // Shopify's stated subtotal (a CSV export's Subtotal, a bulk file's subtotalPriceSet), kept when the order's other figures constrain it to that
    // (orders/imported-refunds.ts statedSubtotalOf).
    subtotalMinor: optional(moneyMinor), currentTotalMinor: optional(moneyMinor),
    presentmentCurrency: optional(currency), presentmentTotalMinor: optional(moneyMinor),
    // Archway exports stored allocations. Older exports can include freight in those allocations.
    linesHoldWholeDiscount: optional(bool),
    shippingTitle: optional(nullable(text)), discountCodes: optional(list(nonempty)),
    taxLines: optional(taxLines), shippingLines: optional(list(shipment)), transactions: optional(list(orderTransaction)),
    discountApplications: optional(list(discountApplication)), sourceName: optional(nullable(text)),
    // Live side effects (webhooks, app events) for this one import: unset or false, the import is silent (quiet.ts).
    liveEvents: optional(bool),
    shippingAddress: optional(nullable((v, f) => mailingAddress(v, f))), billingAddress: optional(nullable((v, f) => mailingAddress(v, f))),
  });
  if (!patch.lineItems.length) throw new WriteError(400, "lineItems must not be empty");
  return patch;
}
export type OrderImport = ReturnType<typeof orderImportInput>;

export const mediaInput = (input: Fields) => {
  const read = fields(input, {
    media: list((v, f) => fields(object(v, f), { originalSource: imageSource, alt: optional(nullable(text)), variantSkus: optional(list(nonempty)), variantIds: optional(list(uuid)) }, { prefix: f })),
    replace: optional(bool),
  });
  return { ...read, replace: read.replace ?? false };
};

export const runInput = (input: Fields) => fields(input, {
  source: oneOf("shopify"), format: oneOf("csv", "bulk_jsonl", "mixed"), by: nonempty,
  counts: (v, f) => {
    // Counts only: a run's tallies are shown to an agent without customer_pii (agent-readable.ts), so a value that could be words is refused here.
    const counts = object(v, f);
    const check = (value: unknown, path: string): void => {
      if (value !== null && typeof value === "object" && !Array.isArray(value)) { for (const [name, inner] of Object.entries(value)) check(inner, `${path}.${name}`); return; }
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new WriteError(400, `${path} must be a whole number`);
    };
    check(counts, f);
    return counts;
  },
  report: (v, f) => object(v, f),
});
