import { areExperimentalAdaptersEnabled, isExperimentalProvider } from "../payments/experimental.ts";
import type { ShopSettings } from "../shop/settings.ts";
import { preAuthDeadline, type PreAuthPolicy } from "./gate.ts";
import { noFraudFraudProvider } from "./nofraud-adapter.ts";
import type { ActiveFraudProviderId, FraudProviderPort } from "./port.ts";
import { signifydFraudProvider } from "./signifyd-adapter.ts";
import type { Transport } from "./http.ts";

export type FraudPolicy = {
  holdUntilDecision: boolean;
  preAuthEnabled: boolean;
  preAuthTimeoutMs: number;
  preAuthReview: "allow_and_hold" | "decline";
  preAuthFailMode: "open" | "closed";
  declineAction: "hold_only";
};

const flag = (value: string | undefined, fallback: boolean) => value === undefined ? fallback : value === "1" || value === "true";

type FraudSettings = Partial<Record<"holdUntilDecision" | "preAuthEnabled" | "preAuthTimeoutMs" | "preAuthReview" | "preAuthFailMode" | "declineAction", string>>;

export function fraudPolicyOf(settings: Pick<ShopSettings, never> & { fraud?: FraudSettings }): FraudPolicy {
  const f = settings.fraud ?? {};
  const timeout = f.preAuthTimeoutMs === undefined ? undefined : Number(f.preAuthTimeoutMs);
  return {
    holdUntilDecision: flag(f.holdUntilDecision, true),
    preAuthEnabled: flag(f.preAuthEnabled, false),
    preAuthTimeoutMs: preAuthDeadline(timeout),
    preAuthReview: f.preAuthReview === "decline" ? "decline" : "allow_and_hold",
    preAuthFailMode: f.preAuthFailMode === "closed" ? "closed" : "open",
    declineAction: "hold_only",
  };
}

export const preAuthPolicyOf = (p: FraudPolicy): PreAuthPolicy => ({
  timeoutMs: p.preAuthTimeoutMs, failMode: p.preAuthFailMode === "closed" ? "fail_closed" : "fail_open_queue_post_auth",
  reviewAction: p.preAuthReview, holdUntilDecision: p.holdUntilDecision,
});

type ProviderSettings = { signifyd?: { apiKey?: string; environment?: string }; nofraud?: { apiKey?: string; webhookSecret?: string; environment?: string } };
export type FraudAccount = { provider: ActiveFraudProviderId; live: boolean };

/**
 * The port for a frozen fraud route. P7 gate P2-2: Signifyd serves sandbox and production teams from one host, so the environment label alone
 * cannot keep a live key off a test account. The label must agree with the account's `live` flag (fixed at bootstrap), and production also
 * needs the deployment's ARCHWAY_ALLOW_LIVE_PAYMENTS=1 (checked again by the adapter). NoFraud keeps its hosts apart and gets the same rule.
 * Null when the shop has no credentials for the provider: the evaluation stays queued and gating, never silently approved.
 */
export function fraudPortFor(settings: ProviderSettings, account: FraudAccount, opts: { transport?: Transport; env?: NodeJS.ProcessEnv } = {}): FraudProviderPort | null {
  if (isExperimentalProvider(account.provider) && !areExperimentalAdaptersEnabled(opts.env)) return null;
  const group = account.provider === "signifyd" ? settings.signifyd : settings.nofraud;
  const environment = group?.environment;
  if (!group?.apiKey || (environment !== "sandbox" && environment !== "production")) return null;
  if ((environment === "production") !== account.live) return null;
  const env = opts.env ?? process.env;
  if (environment === "production" && env.ARCHWAY_ALLOW_LIVE_PAYMENTS !== "1") return null;
  try {
    return account.provider === "signifyd"
      ? signifydFraudProvider({ apiKey: group.apiKey, environment, transport: opts.transport, env })
      : noFraudFraudProvider({ apiKey: group.apiKey, environment, webhookSecret: settings.nofraud?.webhookSecret, transport: opts.transport, env });
  } catch {
    return null;
  }
}
