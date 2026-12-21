import type { CallOptions, StripePort } from "../checkout/stripe.ts";
import { supportsCheckoutCurrency } from "../money/currencies.ts";
import { sumMinor, toStripeAmount } from "../money/money.ts";
import type { Failure, Result, Write } from "../payments/port.ts";
import { InvalidStripeResponse, stripeCall, stripeFailure } from "../payments/stripe-adapter.ts";
import { quoteTax, TaxError, type TaxQuote, type TaxQuoteInput } from "./quote.ts";
import type { AddRegistrationInput, RegistrationStatusFilter, TaxRegistrationPort, TaxRegistrationRecord } from "./registrations.ts";
import type { TaxStatusPort } from "./status.ts";

export type TaxProviderId = "none" | "stripe_tax" | "avalara" | "taxjar" | "anrok" | "built_in_rates";
export type TaxReceipt = { transactionId: string | null; taxMinor: bigint; lineTaxes?: Record<string, bigint>; needsReconciliation?: boolean };
export type TaxCreditLine = { lineId: string; netMinor: bigint; ownTaxMinor: bigint; taxMinor: bigint };
export type TaxStatusView = { state: "off" | "ready" | "blocked"; reasonCode: string | null };
type Registration = Write & ({ op: "add"; input: AddRegistrationInput } | { op: "expire"; id: string } | { op: "list"; filter: RegistrationStatusFilter });

export interface TaxProviderPort {
  readonly id: TaxProviderId;
  /** Provider principal, independent of credential rotation when the provider exposes an account ID. */
  readonly accountRef?: string;
  readonly orgId?: string | null;
  taxFor?(id: TaxProviderId): TaxProviderPort | StripePort | undefined;
  /** When specified, the adapter may only service tax accounts in this mode. */
  readonly live?: boolean;
  calculateTax(p: TaxQuoteInput & Write, o: CallOptions): Result<TaxQuote & { expiresAt: string | null }>;
  commitSaleTax(p: Write & { recovering?: boolean; orderId: string; calculationId: string | null; snapshotId: string; quote?: TaxQuoteInput; taxMinor?: bigint }, o: CallOptions): Result<TaxReceipt>;
  reverseTax(p: Write & { recovering?: boolean; transactionId: string; refundId: string; currency: string; lines: TaxCreditLine[]; refundDate?: number; quote?: TaxQuoteInput }, o: CallOptions): Result<TaxReceipt>;
  getTaxStatus(o: CallOptions): Result<TaxStatusView>;
  manageRegistrations?(p: Registration, o: CallOptions): Result<TaxRegistrationRecord[]>;
}

const noReceipt = async (): Result<TaxReceipt> => ({ ok: true, value: { transactionId: null, taxMinor: 0n } });

export const noneTaxProvider: TaxProviderPort = {
  // The inert sandbox identity is also inherited by local in-memory ports.
  id: "none", live: false, accountRef: "test",
  calculateTax: async () => ({ ok: true, value: { calculationId: null, taxMinor: 0n, expiresAt: null } }),
  commitSaleTax: noReceipt,
  reverseTax: noReceipt,
  getTaxStatus: async () => ({ ok: true, value: { state: "off", reasonCode: null } }),
};

function taxFailure(error: unknown): Failure {
  if (error instanceof TaxError) {
    if (error.code === "NO_STRIPE") return { kind: "provider", code: "configuration", unknown: false };
    if (error.code !== "STRIPE") return { kind: "provider", code: "invalid", unknown: false };
    error = error.cause;
  }
  const { statusCode: status, type } = (error ?? {}) as { statusCode?: number; type?: string };
  if (status === 409 || type === "StripeIdempotencyError") return stripeFailure(error);
  if (status === 401 || status === 403 || type === "StripeAuthenticationError" || type === "StripePermissionError") {
    return { kind: "provider", code: "configuration", unknown: false };
  }
  if (typeof status === "number" && status >= 400 && status < 500 && status !== 429) {
    return { kind: "provider", code: "invalid", unknown: false };
  }
  return stripeFailure(error);
}

export function stripeTaxProvider(stripe: StripePort, taxStatus: TaxStatusPort, taxRegistrations: TaxRegistrationPort): TaxProviderPort {
  return {
    id: "stripe_tax",
    async calculateTax(p, options) {
      if (p.exempt || (!p.lines.some(line => line.quantity > 0) && p.shippingMinor === 0n)) return noneTaxProvider.calculateTax(p, options);
      if (!supportsCheckoutCurrency(p.currency)) return { ok: false, error: { kind: "provider", code: "invalid", unknown: false } };
      return stripeCall(options, true, async next => {
        const quote = await quoteTax("stripe_tax", stripe, p, next(), p.key);
        return { ...quote, expiresAt: null };
      }, taxFailure);
    },
    commitSaleTax({ orderId, calculationId }, options) {
      if (calculationId === null) return noReceipt();
      return stripeCall(options, true, async next => {
        // The caller's ledger key is independent of Stripe's legacy tax-sale-${orderId} key.
        const { id } = await stripe.recordTax(calculationId, orderId, next());
        const sale = await stripe.retrieveTaxTransaction(id, next());
        if (!sale || sale.id !== id || sale.type !== "transaction") throw new InvalidStripeResponse();
        return { transactionId: id, taxMinor: sale.taxMinor };
      }, taxFailure);
    },
    async reverseTax({ key, transactionId, refundId, currency, lines }, options) {
      if (!lines.length || !supportsCheckoutCurrency(currency)) return { ok: false, error: { kind: "provider", code: "invalid", unknown: false } };
      return stripeCall(options, true, async next => {
        const amount = sumMinor(lines.flatMap(line => [line.netMinor, line.taxMinor]));
        const credits = lines.map(line => ({
          reference: line.lineId, amountMinor: toStripeAmount(line.netMinor, currency), taxMinor: toStripeAmount(line.taxMinor, currency),
        }));
        const { id } = await stripe.reverseTax(transactionId, toStripeAmount(amount, currency), `refund-${refundId}`, key, next(), credits);
        if (!id) throw new InvalidStripeResponse();
        return { transactionId: id, taxMinor: sumMinor(lines.map(line => line.taxMinor)) };
      }, taxFailure);
    },
    getTaxStatus(options) {
      return stripeCall<TaxStatusView>(options, false, async next => {
        const status = await taxStatus.read(next());
        if (!status.configured) return { state: "blocked", reasonCode: "not_configured" };
        if (status.settings.status !== "active") return { state: "blocked", reasonCode: "settings_incomplete" };
        return { state: "ready", reasonCode: null };
      }, taxFailure);
    },
    manageRegistrations(p, options) {
      return stripeCall(options, p.op !== "list", async next => {
        if (p.op === "add") return [await taxRegistrations.addRegistration(p.input, p.key, next())];
        if (p.op === "expire") return [await taxRegistrations.expireRegistration(p.id, "now", p.key, next())];
        return (await taxRegistrations.listRegistrations({ status: p.filter }, next())).registrations;
      }, taxFailure);
    },
  };
}
