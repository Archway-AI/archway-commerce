// What Stripe Tax knows about this account, read-only: the tax settings (is the account ready to calculate tax) and the tax registrations
// (where the merchant collects tax). Archway does not write either: the merchant sets them in Stripe, and registrations have no screen here.
//
// A port with two adapters, and one contract (status.test.ts runs it against both):
//   stripeTaxStatus(secretKey)  reads GET /v1/tax/settings and GET /v1/tax/registrations through stripe-node
//   notConfigured               the answer when no Stripe key is set: { configured: false }
import type Stripe from "stripe";
import { type CallOptions, loadStripe, stripeOptions, type StripePortOptions } from "../checkout/stripe.ts";

export type TaxRegistration = {
  id: string;
  country: string;
  /** The state, province or similar, when the registration is for part of a country. */
  state: string | null;
  /** Stripe's type for the registration in that country (for example `state_sales_tax`). */
  type: string | null;
  status: string;
  /** Unix seconds. */
  activeFrom: number;
  expiresAt: number | null;
};

export type TaxStatus =
  | { configured: false }
  | {
    configured: true;
    livemode: boolean;
    settings: {
      /** `active`: Stripe has what it needs to calculate tax. `pending`: it does not (see missingFields). */
      status: string;
      missingFields: string[];
      headOffice: { country: string | null; state: string | null } | null;
      defaultTaxBehavior: string | null;
      defaultTaxCode: string | null;
      provider: string | null;
    };
    registrations: TaxRegistration[];
    /** More registrations exist than the list holds (it stops at 100). */
    registrationsTruncated: boolean;
  };

export interface TaxStatusPort {
  read(options?: CallOptions): Promise<TaxStatus>;
}

export const notConfigured: TaxStatusPort = { read: async () => ({ configured: false }) };

/** The Stripe API refused or could not be reached. The message is Stripe's own; it never holds the key. */
export class TaxStatusError extends Error {}

const LIMIT = 100;

/** `overrides` is for tests that point the client at a server of their own. */
export function stripeTaxStatus(secretKey: string, overrides: StripePortOptions = {}): TaxStatusPort {
  const { config, scope } = stripeOptions(overrides);
  let client: Promise<Stripe> | undefined;
  const getStripe = () => client ??= loadStripe().then((StripeCtor) => new StripeCtor(secretKey, config));
  return {
    async read(options) {
      try {
        const stripe = await getStripe();
        const request = { ...scope, ...(options && { timeout: options.timeoutMs, maxNetworkRetries: options.retries }) };
        const [settings, registrations] = await Promise.all([stripe.tax.settings.retrieve({}, request), stripe.tax.registrations.list({ limit: LIMIT }, request)]);
        return {
          configured: true,
          livemode: settings.livemode,
          settings: {
            status: settings.status,
            missingFields: settings.status_details?.pending?.missing_fields ?? [],
            headOffice: settings.head_office ? { country: settings.head_office.address.country ?? null, state: settings.head_office.address.state ?? null } : null,
            defaultTaxBehavior: settings.defaults.tax_behavior ?? null,
            defaultTaxCode: settings.defaults.tax_code ?? null,
            provider: settings.defaults.provider ?? null,
          },
          registrations: registrations.data.map((r) => {
            const options = (r.country_options as unknown as Record<string, { state?: string; type?: string } | undefined>)[r.country.toLowerCase()];
            return {
              id: r.id, country: r.country, state: options?.state ?? null, type: options?.type ?? null,
              status: r.status, activeFrom: r.active_from, expiresAt: r.expires_at ?? null,
            };
          }),
          registrationsTruncated: registrations.has_more,
        };
      } catch (error) {
        throw new TaxStatusError(error instanceof Error ? error.message : "Stripe could not be reached");
      }
    },
  };
}

/** For tests and local runs: answers with what it was given. */
export const stubTaxStatus = (status: TaxStatus): TaxStatusPort => ({ read: async () => status });
