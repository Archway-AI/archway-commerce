import { AsyncLocalStorage } from "node:async_hooks";
import { UserError } from "../admin/input.ts";

/** Payment providers still in BYOK preview; Phase 1 defaults to Stripe, PayPal, and Braintree. */
export const EXPERIMENTAL_PAYMENT_PROVIDERS: ReadonlySet<string> = new Set(["adyen", "nmi", "authorizenet"]);

/** Tax providers still in BYOK preview; Phase 1 defaults to Stripe Tax (or none). */
export const EXPERIMENTAL_TAX_PROVIDERS: ReadonlySet<string> = new Set(["avalara", "anrok"]);

export const UNIMPLEMENTED_TAX_PROVIDERS: ReadonlySet<string> = new Set(["built_in_rates", "taxjar"]);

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

const scopedExperimentalEnv = new AsyncLocalStorage<NodeJS.ProcessEnv>();

export function withExperimentalEnv<T>(env: NodeJS.ProcessEnv | undefined, run: () => T): T {
  return env ? scopedExperimentalEnv.run(env, run) : run();
}

export function effectiveExperimentalEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env ?? scopedExperimentalEnv.getStore() ?? process.env;
}

/** Whether experimental BYOK preview adapters are opted in for this deployment (off by default). */
export function areExperimentalAdaptersEnabled(explicitEnv?: NodeJS.ProcessEnv): boolean {
  const env = effectiveExperimentalEnv(explicitEnv);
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

export function unimplementedTaxProviderMessage(provider: string): string {
  return `Tax provider ${provider} is not implemented in this release. Choose stripe_tax or none.`;
}

export function assertExperimentalSettingsAllowed(
  patch: Readonly<Record<string, string | null | undefined>>,
  env?: NodeJS.ProcessEnv,
): void {
  const taxProvider = patch["tax.provider"];
  if (typeof taxProvider === "string" && UNIMPLEMENTED_TAX_PROVIDERS.has(taxProvider)) {
    throw new UserError(422, unimplementedTaxProviderMessage(taxProvider), {
      field: "tax.provider",
      code: "UNIMPLEMENTED_TAX_PROVIDER",
    });
  }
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
  for (const [field, value] of Object.entries(patch)) {
    if (value === null || value === undefined) continue;
    const provider = field.split(".")[0] ?? "";
    if (isExperimentalProvider(provider)) {
      throw new UserError(422, experimentalAdapterMessage(provider), {
        field,
        code: "EXPERIMENTAL_ADAPTER_DISABLED",
      });
    }
  }
}

export function assertExperimentalSecretAllowed(name: string, env?: NodeJS.ProcessEnv): void {
  if (areExperimentalAdaptersEnabled(env)) return;
  const provider = name.split(".")[0] ?? "";
  if (isExperimentalProvider(provider)) {
    throw new UserError(422, experimentalAdapterMessage(provider), {
      field: "name",
      code: "EXPERIMENTAL_ADAPTER_DISABLED",
    });
  }
}

export function assertExperimentalProviderAllowed(provider: string, field: string, env?: NodeJS.ProcessEnv): void {
  if (areExperimentalAdaptersEnabled(env)) return;
  if (isExperimentalProvider(provider)) {
    throw new UserError(422, experimentalAdapterMessage(provider), {
      field,
      code: "EXPERIMENTAL_ADAPTER_DISABLED",
    });
  }
}
