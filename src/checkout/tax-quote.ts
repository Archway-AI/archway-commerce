// One Stripe Tax quote for an agent checkout. The open view (what the agent is shown) and the completion (what is charged) both ask here,
// so the same calculator, the same lines and the same shipping give the same tax.
import { createHash } from "node:crypto";
import { fromStripeAmount, subtractMinor, sumMinor } from "../money/money.ts";
import { effectiveStripeTaxCode } from "../tax/product-tax-code.ts";
import { toStripeMinorAmount } from "./start.ts";
import { STRIPE_CLIENT_CALL } from "./stripe.ts";
import type { StripePort } from "./stripe.ts";

export type TaxAddress = { country: string; state?: string | null; postalCode?: string | null; line1?: string | null; line2?: string | null; city?: string | null };
export type TaxQuoteInput = {
  currency: string;
  address: TaxAddress;
  addressSource: "shipping" | "billing";
  lines: { reference: string; quantity: number; amountMinor: bigint; taxCode?: string | null; taxable?: boolean }[];
  shippingMinor: bigint;
};

/** Tax in minor units on top of the lines and shipping, with the calculation id the sale is recorded against. */
export async function quoteStripeTax(stripe: StripePort, input: TaxQuoteInput, key?: string): Promise<{ calculationId: string; taxMinor: bigint; lineTaxes?: Record<string, bigint> }> {
  const lineItems = input.lines.map((l) => {
    const taxCode = effectiveStripeTaxCode(l);
    return {
      reference: l.reference,
      quantity: l.quantity,
      amount: toStripeMinorAmount(l.amountMinor, input.currency),
      tax_behavior: "exclusive" as const,
      ...(taxCode ? { tax_code: taxCode } : {}),
    };
  });
  const shippingAmount = toStripeMinorAmount(input.shippingMinor, input.currency);
  const net = sumMinor([...input.lines.map((l) => l.amountMinor), input.shippingMinor]);
  toStripeMinorAmount(net, input.currency);
  const params = {
    expand: ["line_items"],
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
    line_items: lineItems,
    shipping_cost: { amount: shippingAmount, tax_behavior: "exclusive" as const },
  };
  const quote = await stripe.calculateTax(params, key ?? `tax-agent-${createHash("sha256").update(JSON.stringify(params)).digest("hex")}`, STRIPE_CLIENT_CALL);
  if (!quote.id) throw new Error("Stripe returned an unsaved tax calculation");
  const totalMinor = fromStripeAmount(quote.amount_total, input.currency);
  const taxMinor = subtractMinor(totalMinor, net);
  if (taxMinor < 0n) throw new Error("Tax quote is below the taxable order total");
  const lineTaxes = quote.lineTaxes
    ? Object.fromEntries(Object.entries(quote.lineTaxes).map(([ref, amount]) => [ref, fromStripeAmount(amount, input.currency)]))
    : undefined;
  return { calculationId: quote.id, taxMinor, ...(lineTaxes ? { lineTaxes } : {}) };
}
