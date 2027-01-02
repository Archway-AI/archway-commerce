// What Stripe Tax says a set of lines, shipping and a ship-to address owe. One place, used by order edits, draft orders and exchanges, and the same
// calculation call checkout makes (StripePort.calculateTax). A shop that does not calculate tax (shops.tax_mode "none") owes none. `inclusive` is the
// caller's: amounts that hold their tax are sent as such, and the tax is the part of them that is tax (docs/payments-wave3-routing-tax-inclusive-adr.md §2.2).
//
// Amounts are bigint minor units. The calculation's idempotency key is made from what is asked, so a repeat of the same question is Stripe's first answer
// and a changed question is a new calculation (Stripe refuses one key with different parameters).
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type Stripe from "stripe";
import { STRIPE_CLIENT_CALL } from "../checkout/stripe.ts";
import { taxDigest, taxOperation, type TaxClient, type TaxContext } from "./operations.ts";
import type { TaxProviderId } from "./port.ts";
import type { CallOptions } from "../checkout/stripe.ts";
import type { Queryable } from "../db/client.ts";
import { shops } from "../db/schema.ts";
import { minorAsNumber, subtractMinor, sumMinor } from "../money/money.ts";
import { effectiveStripeTaxCode } from "./product-tax-code.ts";

export type TaxMode = "none" | "stripe_tax";

/** The shop's own tax mode, read for the org (never from the environment). */
export async function shopTaxMode(db: Queryable, orgId: string): Promise<TaxMode> {
  const [shop] = await db.select({ taxMode: shops.taxMode }).from(shops).where(eq(shops.orgId, orgId));
  return shop?.taxMode ?? "none";
}

export type TaxAddress = { country: string; state: string | null; postalCode: string | null; city: string | null; line1: string | null; line2: string | null };
/** One line of what is taxed: its amount after discounts for `quantity` units, holding its tax when the quote is `inclusive`. `taxCode` is the product's provider tax code (db/0883); absent means the provider's default. `taxable: false` overrides any product code or account default. */
export type TaxLine = { reference: string; quantity: number; amountMinor: bigint; taxCode?: string | null; taxable?: boolean };
export type TaxQuoteInput = {
  /** Names the thing being quoted (an edit session, a draft, an exchange); part of the idempotency key. */
  scope: string;
  taxDate?: number;
  inclusive?: boolean;
  currency: string;
  lines: TaxLine[];
  shippingMinor: bigint;
  address: TaxAddress | null;
  /** The buyer is tax exempt: nothing is quoted. */
  exempt: boolean;
};
/** `taxMinor` is the whole tax on the input; `calculationId` is null when no calculation was made (no tax mode, exempt, nothing to tax). */
export type TaxQuote = { taxMinor: bigint; calculationId: string | null; lineTaxes?: Record<string, bigint> };

/** Why a quote could not be made. The merchant can act on each: connect Stripe, give an address, or try again. */
export class TaxError extends Error {
  readonly code: "NO_STRIPE" | "NO_ADDRESS" | "STRIPE" | "NOT_RECALCULABLE";
  constructor(code: TaxError["code"], message: string, options?: ErrorOptions) { super(message, options); this.code = code; }
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** An address as Stripe Tax wants it, from the order's own shape (Stripe's: country, state, postal_code, line1…) or Shopify's MailingAddressInput (countryCode, provinceCode, zip, address1…). */
export function addressOf(value: unknown): TaxAddress | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const a = (v.address && typeof v.address === "object" ? v.address : v) as Record<string, unknown>;
  // A MailingAddress (src/orders/address.ts) names the country in `country` and keeps the ISO code in `countryCode`; Stripe's address has the code in `country`.
  const named = text(a.country);
  const country = text(a.countryCode) ?? text(a.country_code) ?? (named && /^[A-Za-z]{2}$/.test(named) ? named : null);
  if (!country) return null;
  return {
    country: country.toUpperCase(), state: text(a.state) ?? text(a.provinceCode) ?? text(a.province_code), postalCode: text(a.postal_code) ?? text(a.zip) ?? text(a.postalCode),
    city: text(a.city), line1: text(a.line1) ?? text(a.address1), line2: text(a.line2) ?? text(a.address2),
  };
}

/** Quotes the tax. Throws TaxError when the shop calculates tax and the quote cannot be made: a missing quote is never read as zero tax. */
export async function quoteTax(mode: TaxProviderId, stripe: TaxClient | undefined, input: TaxQuoteInput, options: CallOptions = STRIPE_CLIENT_CALL, operationKey?: string, context?: TaxContext): Promise<TaxQuote> {
  const lines = input.lines.filter((l) => l.quantity > 0);
  if (mode === "none" || input.exempt || (!lines.length && input.shippingMinor === 0n)) return { taxMinor: 0n, calculationId: null };
  if (!stripe) throw new TaxError("NO_STRIPE", "Stripe is not configured on this server, so tax cannot be calculated");
  if (!input.address) throw new TaxError("NO_ADDRESS", "The order has no shipping address, so tax cannot be calculated");
  if ("commitSaleTax" in stripe) {
    if (stripe.id !== mode) throw new TaxError("NO_STRIPE", "Configured tax provider does not match the quote");
    const key = operationKey ?? `taxcalc-${input.scope}-${taxDigest(input).slice(0, 24)}`;
    const request = { ...input, lines, key };
    try {
      const quote = await taxOperation(context, stripe, "quote", request, input.currency, () => stripe.calculateTax(request, options));
      if (quote.expiresAt && !(Date.parse(quote.expiresAt) > Date.now())) throw new Error("Expired tax quote");
      if (quote.taxMinor < 0n) throw new Error("Negative tax quote");
      return quote;
    } catch (cause) {
      throw new TaxError("STRIPE", "Tax provider could not calculate tax", { cause });
    }
  }
  if (mode !== "stripe_tax" || (context?.taxProvider && context.taxProvider !== "stripe_tax")) {
    throw new TaxError("NO_STRIPE", "Configured tax provider does not match the sale");
  }
  if (context?.taxAccountId) {
    const key = operationKey ?? `taxcalc-${input.scope}-${taxDigest(input).slice(0, 24)}`;
    return taxOperation(context, stripe, "quote", { ...input, key }, input.currency, async () => ({
      ok: true, value: await quoteTax(mode, stripe, input, options, key),
    }));
  }
  const a = input.address;
  const behavior = input.inclusive ? "inclusive" as const : "exclusive" as const;
  const params: Stripe.Tax.CalculationCreateParams = {
    expand: ["line_items"], currency: input.currency.toLowerCase(),
    ...(input.taxDate === undefined ? {} : { tax_date: input.taxDate }),
    customer_details: { address_source: "shipping", address: {
      country: a.country, ...(a.state ? { state: a.state } : {}), ...(a.postalCode ? { postal_code: a.postalCode } : {}),
      ...(a.city ? { city: a.city } : {}), ...(a.line1 ? { line1: a.line1 } : {}), ...(a.line2 ? { line2: a.line2 } : {}),
    } },
    line_items: lines.map((l) => {
      const taxCode = effectiveStripeTaxCode(l);
      return { reference: l.reference, quantity: l.quantity, amount: minorAsNumber(l.amountMinor), tax_behavior: behavior, ...(taxCode ? { tax_code: taxCode } : {}) };
    }),
    shipping_cost: { amount: minorAsNumber(input.shippingMinor), tax_behavior: behavior },
  };
  const key = `taxcalc-${input.scope}-${createHash("sha256").update(JSON.stringify(params)).digest("hex").slice(0, 24)}`;
  const net = sumMinor([...lines.map(l => l.amountMinor), input.shippingMinor]);
  try {
    const quote = await stripe.calculateTax(params, operationKey ?? key, options);
    if (!quote.id) throw new Error("Stripe returned an unsaved tax calculation");
    // Stripe's order-level figure, never the sum of its rounded lines: added on top of the net, or inside the gross.
    if (input.inclusive && (quote.tax_amount_inclusive == null || BigInt(quote.amount_total) !== net)) throw new Error("Stripe Tax did not keep the inclusive total");
    const tax = input.inclusive ? BigInt(quote.tax_amount_inclusive!) : subtractMinor(BigInt(quote.amount_total), net);
    if (tax < 0n) throw new Error("Tax quote is below the taxable total");
    const lineTaxes = Object.fromEntries(lines.map(({ reference }) => {
      const amount = quote.lineTaxes?.[reference];
      if (amount == null) throw new Error(`Stripe returned no tax for ${reference}`);
      return [reference, BigInt(amount)];
    }));
    return { taxMinor: tax, calculationId: quote.id, lineTaxes };
  } catch (error) {
    if (error instanceof TaxError) throw error;
    throw new TaxError("STRIPE", `Stripe Tax did not calculate the tax: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}
