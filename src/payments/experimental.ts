import { UserError } from "../admin/input.ts";

/** Payment providers still in BYOK preview; Phase 1 defaults to Stripe, PayPal, and Braintree. */
export const EXPERIMENTAL_PAYMENT_PROVIDERS: ReadonlySet<string> = new Set(["adyen", "nmi", "authorizenet"]);

/** Tax providers still in BYOK preview; Phase 1 defaults to Stripe Tax (or none). */
export const EXPERIMENTAL_TAX_PROVIDERS: ReadonlySet<string> = new Set(["avalara", "anrok"]);

/** Landed-cost providers still in BYOK preview. */
export const EXPERIMENTAL_LANDED_COST_PROVIDERS: ReadonlySet<string> = new Set(["zonos"]);

/** Fraud providers still in BYOK preview. */
export const EXPERIMENTAL_FRAUD_PROVIDERS: ReadonlySet<string> = new Set(["signifyd", "nofraud"]);

const EXPERIMENTAL_SELECTION_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  "payments.primary": EXPERIMENTAL_PAYMENT_PROVIDERS,
  "tax.provider": EXPERIMENTAL_TAX_PROVIDERS,
  "landedCost.provider": EXPERIMENTAL_LANDED_COST_PROVIDERS,
  "fraud.provider": EXPERIMENTAL_FRAUD_PROVIDERS,
};

/** Whether experimental BYOK preview adapters are opted in for this deployment (off by default). */
export function areExperimentalAdaptersEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export function isExperimentalProvider(provider: string): boolean {
  return (
    EXPERIMENTAL_PAYMENT_PROVIDERS.has(provider) ||
    EXPERIMENTAL_TAX_PROVIDERS.has(provider) ||
    EXPERIMENTAL_LANDED_COST_PROVIDERS.has(provider) ||
    EXPERIMENTAL_FRAUD_PROVIDERS.has(provider)
  );
}

export function experimentalAdapterMessage(provider: string): string {
  return `Provider ${provider} is an experimental BYOK preview adapter. Phase 1 defaults to Stripe, Stripe Tax, PayPal, and Braintree. Set ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1 to enable preview adapters for sandbox testing.`;
}

/** Refuses selecting an experimental BYOK preview adapter in a settings patch unless opted in via deployment env. */
export function assertExperimentalSettingsAllowed(
  patch: Readonly<Record<string, string | null | undefined>>,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (areExperimentalAdaptersEnabled(env)) return;
  for (const [field, providers] of Object.entries(EXPERIMENTAL_SELECTION_FIELDS)) {
    const value = patch[field];
    if (typeof value === "string" && providers.has(value)) {
      throw new UserError(422, experimentalAdapterMessage(value), {
        field,
        code: "EXPERIMENTAL_ADAPTER_DISABLED",
      });
    }
  }
}
