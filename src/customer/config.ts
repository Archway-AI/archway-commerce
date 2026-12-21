// Customer-account settings read from the environment.
//
//   ARCHWAY_CUSTOMER_SECRET   at least 32 characters. Signs the sign-in form state, the order status links and (through a derived key)
//                             the ID tokens. Without it the sign-in, the Customer Account API and the status links answer 503 or are
//                             left out of emails. Change it and every status link and every ID token stops verifying.
//   ARCHWAY_PUBLIC_URL        where shoppers reach this API (already read for the email links); the OAuth issuer and `statusPageUrl` use it.
//
// A bad setting must not take the storefront down, so building the settings never throws: the problem is kept as text and raised as a
// 503 by the route that needs the secret.
import type { EmailDeps } from "../email/config.ts";
import type { GovRuntime } from "../governance/run.ts";
import { settingsFromEnv } from "../shop/settings.ts";

export type CustomerDeps = {
  secret?: string;
  /** Why customer accounts cannot run, when they cannot. Unset means ready. */
  problem?: string;
  email: EmailDeps;
  publicUrl: string;
  /** The storefront's address, for the status page's "back to the shop" link. */
  storefrontUrl: string;
  now: () => Date;
  /** The governance every governed write goes through: what a customer does to their subscription is asked of it (src/subscriptions). Without it those mutations answer a user error. */
  runtime?: GovRuntime;
};

export const MIN_SECRET_LENGTH = 32;

export function customerDepsFromEnv(env: NodeJS.ProcessEnv, email: EmailDeps, settings = settingsFromEnv(env)): CustomerDeps {
  const { customer, urls } = settings;
  const secret = customer.secret?.trim() || undefined;
  const problem = !secret ? "ARCHWAY_CUSTOMER_SECRET is not set"
    : secret.length < MIN_SECRET_LENGTH ? `ARCHWAY_CUSTOMER_SECRET must be at least ${MIN_SECRET_LENGTH} characters` : undefined;
  return {
    secret: problem ? undefined : secret,
    problem,
    email,
    publicUrl: email.publicUrl,
    storefrontUrl: (urls.storefrontUrl ?? "http://127.0.0.1:3000").replace(/\/+$/, ""),
    now: () => new Date(),
  };
}

export class CustomerNotConfigured extends Error {}

/** The secret, or CustomerNotConfigured. */
export function requireSecret(deps: CustomerDeps): string {
  if (!deps.secret) throw new CustomerNotConfigured(deps.problem ?? "customer accounts are not configured");
  return deps.secret;
}
