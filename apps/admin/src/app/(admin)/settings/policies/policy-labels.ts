import type { PolicyType } from "../../../../lib/settings-form.ts";

/**
 * Labels and display order for written policies, ending with Terms of sale.
 * The engine's own labels (lib/settings-form.ts) keep the older names for other screens.
 */
export const WRITTEN_POLICIES: readonly { type: PolicyType; title: string; help: string }[] = [
  { type: "REFUND_POLICY", title: "Return and refund policy", help: "Tell customers how returns and refunds work." },
  { type: "PRIVACY_POLICY", title: "Privacy policy", help: "Explain what customer data you collect and how you use it." },
  { type: "TERMS_OF_SERVICE", title: "Terms of service", help: "The rules for using your store." },
  { type: "SHIPPING_POLICY", title: "Shipping policy", help: "Delivery times, carriers and costs." },
  { type: "CONTACT_INFORMATION", title: "Contact information", help: "How customers can reach you." },
  { type: "LEGAL_NOTICE", title: "Legal notice", help: "Your company name and registration details." },
  { type: "SUBSCRIPTION_POLICY", title: "Purchase options cancellation policy", help: "How subscriptions and other purchase options renew, change and cancel." },
  { type: "TERMS_OF_SALE", title: "Terms of sale", help: "The terms of each purchase." },
];

/** URL slug for one policy route, e.g. `refund_policy`. */
export function policySlug(type: PolicyType): string {
  return type.toLowerCase();
}

/** Routed editor address for a written policy. */
export function policyHref(type: PolicyType): string {
  return `/settings/policies/${policySlug(type)}`;
}

/** Resolves a route segment back to its PolicyType, or null for unknown segments. */
export function policyFromSlug(slug: string): PolicyType | null {
  const wanted = slug.trim().toUpperCase();
  if (!wanted) return null;
  return WRITTEN_POLICIES.find((p) => p.type === wanted)?.type ?? null;
}

/** The policy a `#policy-privacy_policy` link points at. */
export function policyFromHash(hash: string): PolicyType | null {
  const wanted = hash.replace(/^#policy-/, "").toUpperCase();
  return WRITTEN_POLICIES.find((p) => p.type === wanted)?.type ?? null;
}
