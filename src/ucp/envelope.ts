// What every UCP answer carries, and the messages it reports business outcomes with (UCP 2026-08-25: the `ucp` metadata object, `messages`).
export const UCP_VERSION = "2026-08-25";
export const SHOPPING = "dev.ucp.shopping";
export const COMMON = "dev.ucp.common";
export const CAP = {
  search: "dev.ucp.shopping.catalog.search",
  lookup: "dev.ucp.shopping.catalog.lookup",
  cart: "dev.ucp.shopping.cart",
  checkout: "dev.ucp.shopping.checkout",
  fulfillment: "dev.ucp.shopping.fulfillment",
  discount: "dev.ucp.shopping.discount",
  buyerConsent: "dev.ucp.shopping.buyer_consent",
  order: "dev.ucp.shopping.order",
  ask: "dev.ucp.common.ask",
  locationSearch: "dev.ucp.common.location.search",
  locationLookup: "dev.ucp.common.location.lookup",
  identityLinking: "dev.ucp.common.identity_linking",
} as const;
/** Archway's own extension: filter facets with counts alongside a search. Named in our namespace, as the spec requires of vendors. */
export const EXT_FACETS = "com.archway.shopping.catalog.facets";

export const STRIPE_HANDLER_NAMESPACE = "com.stripe.payments";
export const STRIPE_HANDLER_ID = "stripe_payments";

export type UcpPaymentHandlers = Record<string, {
  id: string;
  version: string;
  spec?: string;
  schema?: string;
  available_instruments?: { type: string; constraints?: Record<string, unknown> }[];
  config?: Record<string, unknown>;
}[]>;

/** Payment handlers advertised in `/.well-known/ucp` and checkout responses. Empty when Stripe is not configured (handoff via `continue_url` only). */
export function paymentHandlersFor(opts: { hasStripe: boolean; publishableKey?: string; livemode?: boolean }): UcpPaymentHandlers {
  if (!opts.hasStripe) return {};
  return {
    [STRIPE_HANDLER_NAMESPACE]: [
      {
        id: STRIPE_HANDLER_ID,
        version: "2026-06-25",
        spec: "https://docs.stripe.com/agentic-commerce/ucp/stripe-payments-handler",
        schema: "https://ucp.stripe.com/payments/2026-06-25/schema.json",
        available_instruments: [{ type: "card" }],
        config: {
          environment: opts.livemode ? "production" : "testmode",
          ...(opts.publishableKey ? { publishable_key: opts.publishableKey } : {}),
        },
      },
    ],
  };
}

export const ucpCheckout = (paymentHandlers: UcpPaymentHandlers, status: "success" | "error" = "success") => ({
  version: UCP_VERSION,
  status,
  capabilities: Object.fromEntries(
    [CAP.checkout, CAP.fulfillment, CAP.discount, CAP.buyerConsent].map((c) => [c, [{ version: UCP_VERSION }]]),
  ),
  payment_handlers: paymentHandlers,
});

export type Message =
  | { type: "error"; code: string; content: string; severity: "recoverable" | "requires_buyer_input" | "requires_buyer_review" | "unrecoverable"; path?: string; content_type?: "plain" }
  | { type: "warning"; code: string; content: string; path?: string; presentation?: "notice" | "disclosure" }
  | { type: "info"; code?: string; content: string; path?: string };

export const ucp = (capability: string, extra: { status?: "success" | "error"; also?: string[] } = {}) => ({
  version: UCP_VERSION,
  ...(extra.status ? { status: extra.status } : {}),
  capabilities: Object.fromEntries([capability, ...(extra.also ?? [])].map((c) => [c, [{ version: UCP_VERSION }]])),
});

/** A business outcome that is an error: still a successful JSON-RPC result, with `ucp.status` "error" and the messages that say why. */
export const errorResult = (capability: string, messages: Message[], continueUrl?: string) => ({
  ucp: ucp(capability, { status: "error" }), messages, ...(continueUrl ? { continue_url: continueUrl } : {}),
});

export const notFound = (capability: string, content: string) =>
  errorResult(capability, [{ type: "error", code: "not_found", content, severity: "unrecoverable" }]);

/** A tool that needs an identity refuses an anonymous caller with this: the answer is HTTP 401 with a WWW-Authenticate challenge, and a JSON-RPC error that says what to present. */
export class AuthRequired extends Error {
  challenge: string;
  code: string;
  /** 401 for no or bad credentials; 403 when the credential is good but does not carry what the tool needs (RFC 6750 section 3.1). */
  status: 401 | 403;
  constructor(message: string, challenge: string, code = "unauthorized", status: 401 | 403 = 401) { super(message); this.challenge = challenge; this.code = code; this.status = status; }
}
