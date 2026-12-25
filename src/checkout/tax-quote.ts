// One Stripe Tax quote for an agent checkout. The open view (what the agent is shown) and the completion (what is charged) both ask here,
// so the same calculator, the same lines and the same shipping give the same tax.
import { createHash } from "node:crypto";
import { STRIPE_CLIENT_CALL } from "./stripe.ts";
import type { StripePort } from "./stripe.ts";

export type TaxAddress = { country: string; state?: string | null; postalCode?: string | null; line1?: string | null; line2?: string | null; city?: string | null };
export type TaxQuoteInput = {
  currency: string;
  address: TaxAddress;
  addressSource: "shipping" | "billing";
  lines: { reference: string; quantity: number; amountMinor: bigint; taxCode?: string | null }[];
  shippingMinor: bigint;
};

/** Tax in minor units on top of the lines and shipping, with the calculation id the sale is recorded against. */
export async function quoteStripeTax(stripe: StripePort, input: TaxQuoteInput, key?: string): Promise<{ calculationId: string; taxMinor: bigint }> {
  const params = {
    currency: input.currency.toLowerCase(),
    customer_details: {
      address_source: input.addressSource,
      address: {
        country: input.address.country,
        state: input.address.state ?? undefined,
        postal_code: input.address.postalCode ?? undefined,
        line1: input.address.line1 ?? undefined,
        line2: input.address.line2 ?? undefined,
        city: input.address.city ?? undefined,
      },
    },
    line_items: input.lines.map((l) => ({ reference: l.reference, quantity: l.quantity, amount: Number(l.amountMinor), tax_behavior: "exclusive" as const, ...(l.taxCode ? { tax_code: l.taxCode } : {}) })),
    shipping_cost: { amount: Number(input.shippingMinor), tax_behavior: "exclusive" as const },
  };
  const quote = await stripe.calculateTax(params, key ?? `tax-agent-${createHash("sha256").update(JSON.stringify(params)).digest("hex")}`, STRIPE_CLIENT_CALL);
  if (!quote.id) throw new Error("Stripe returned an unsaved tax calculation");
  const net = input.lines.reduce((sum, l) => sum + l.amountMinor, 0n) + input.shippingMinor;
  const taxMinor = BigInt(quote.amount_total) - net;
  if (taxMinor < 0n) throw new Error("Tax quote is below the taxable order total");
  return { calculationId: quote.id, taxMinor };
}
