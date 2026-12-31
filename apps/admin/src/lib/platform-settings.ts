// Shared form helpers for Archway Commerce settings.
import type { SettingsSection } from "./settings-types.ts";

export const EXPERIMENTAL_PAYMENT_ADAPTERS: ReadonlySet<string> = new Set(["adyen", "nmi", "authorizenet"]);
export const EXPERIMENTAL_TAX_ADAPTERS: ReadonlySet<string> = new Set(["avalara", "anrok"]);
export const UNIMPLEMENTED_TAX_PROVIDERS: ReadonlySet<string> = new Set(["built_in_rates", "taxjar"]);
export const EXPERIMENTAL_LANDED_COST_ADAPTERS: ReadonlySet<string> = new Set(["zonos"]);
export const EXPERIMENTAL_FRAUD_ADAPTERS: ReadonlySet<string> = new Set(["signifyd", "nofraud"]);

export const EXPERIMENTAL_ADAPTERS_NOTE =
  "Phase 1 supports Stripe, Stripe Tax, PayPal, and Braintree. Experimental BYOK preview adapters (Adyen, NMI, Authorize.Net, Avalara, Anrok, Zonos, Signifyd, NoFraud) are hidden by default. Set ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1 to opt in for sandbox testing.";

export function isExperimentalAdaptersEnabled(status: unknown): boolean {
  return (
    typeof status === "object" &&
    status !== null &&
    (status as { experimentalAdaptersEnabled?: unknown }).experimentalAdaptersEnabled === true
  );
}

export function filterPaymentProviderOptions(
  fieldName: string,
  options: readonly { value: string; label: string }[],
  currentValue: string,
  experimentalEnabled: boolean,
): readonly { value: string; label: string }[] {
  if (fieldName === "tax.provider") {
    return options.filter((o) => {
      if (o.value === currentValue) return true;
      if (UNIMPLEMENTED_TAX_PROVIDERS.has(o.value)) return false;
      if (!experimentalEnabled && EXPERIMENTAL_TAX_ADAPTERS.has(o.value)) return false;
      return true;
    });
  }
  if (experimentalEnabled) return options;
  if (fieldName === "payments.primary") {
    return options.filter((o) => o.value === currentValue || !EXPERIMENTAL_PAYMENT_ADAPTERS.has(o.value));
  }
  if (fieldName === "landedCost.provider") {
    return options.filter((o) => o.value === currentValue || !EXPERIMENTAL_LANDED_COST_ADAPTERS.has(o.value));
  }
  if (fieldName === "fraud.provider") {
    return options.filter((o) => o.value === currentValue || !EXPERIMENTAL_FRAUD_ADAPTERS.has(o.value));
  }
  return options;
}

export function filterPaymentProviderSections(
  sections: readonly SettingsSection[],
  values: Readonly<Record<string, string>>,
  experimentalEnabled: boolean,
): SettingsSection[] {
  if (experimentalEnabled) return [...sections];
  return sections.filter((section) => {
    const names = new Set(section.fields.map((f) => f.name));
    if (names.has("landedCost.provider")) {
      return EXPERIMENTAL_LANDED_COST_ADAPTERS.has(values["landedCost.provider"] ?? "");
    }
    if (names.has("fraud.provider")) {
      return EXPERIMENTAL_FRAUD_ADAPTERS.has(values["fraud.provider"] ?? "");
    }
    return true;
  });
}

/** The cards to show for the values in the form now: a card with `when` shows while any one of its conditions holds. */
export function visibleSections(sections: readonly SettingsSection[], values: Readonly<Record<string, string>>): SettingsSection[] {
  return sections.filter((s) => !s.when || s.when.some((w) => w.is.includes(values[w.name] ?? "")));
}

/**
 * The PATCH /settings body for the changed settings: `email.provider` goes to `{ email: { provider } }`. An emptied field is null, which
 * clears the stored setting back to its default.
 */
export function settingsPatchBody(values: Readonly<Record<string, string>>, changed: readonly string[]): Record<string, Record<string, string | null>> {
  const body: Record<string, Record<string, string | null>> = {};
  for (const name of changed) {
    const [group, field] = name.split(".") as [string, string];
    const value = (values[name] ?? "").trim();
    (body[group] ??= {})[field] = value || null;
  }
  return body;
}
