// The business profile (UCP 2026-08-25 "Profile Structure"), built from the tool table: a service or capability is listed because a tool under it is served,
// so /.well-known/ucp can never advertise what tools/list does not offer. Services and capabilities are arrays, as the specification's examples show.
import { CAP, COMMON, SHOPPING, UCP_VERSION } from "./envelope.ts";
import type { UcpPaymentHandlers } from "./envelope.ts";

const SPEC = `https://ucp.dev/${UCP_VERSION}/specification`;
const SCHEMA = `https://ucp.dev/${UCP_VERSION}/schemas`;

/** Where each capability's human specification and JSON Schema live (every address was fetched on 2026-12-07 and answered 200). */
const DOCS: Record<string, { spec: string; schema: string }> = {
  [CAP.search]: { spec: `${SPEC}/shopping/catalog/search/`, schema: `${SCHEMA}/shopping/catalog_search.json` },
  [CAP.lookup]: { spec: `${SPEC}/shopping/catalog/lookup/`, schema: `${SCHEMA}/shopping/catalog_lookup.json` },
  [CAP.cart]: { spec: `${SPEC}/shopping/cart/`, schema: `${SCHEMA}/shopping/cart.json` },
  [CAP.checkout]: { spec: `${SPEC}/shopping/checkout/`, schema: `${SCHEMA}/shopping/checkout.json` },
  [CAP.order]: { spec: `${SPEC}/shopping/order/`, schema: `${SCHEMA}/shopping/order.json` },
  [CAP.ask]: { spec: `${SPEC}/common/ask/`, schema: `${SCHEMA}/common/ask.json` },
  [CAP.locationSearch]: { spec: `${SPEC}/common/location/search/`, schema: `${SCHEMA}/common/location_search.json` },
  [CAP.locationLookup]: { spec: `${SPEC}/common/location/lookup/`, schema: `${SCHEMA}/common/location_lookup.json` },
};

/** Extensions are no tool of their own: each is listed when every capability it extends is served (agent checkout). */
const EXTENSIONS: { cap: string; extends: string[]; spec: string; schema: string }[] = [
  { cap: CAP.fulfillment, extends: [CAP.checkout], spec: `${SPEC}/shopping/extensions/fulfillment/`, schema: `${SCHEMA}/shopping/fulfillment.json` },
  { cap: CAP.discount, extends: [CAP.checkout, CAP.cart], spec: `${SPEC}/shopping/extensions/discount/`, schema: `${SCHEMA}/shopping/discount.json` },
  { cap: CAP.buyerConsent, extends: [CAP.checkout], spec: `${SPEC}/shopping/extensions/buyer-consent/`, schema: `${SCHEMA}/shopping/buyer_consent.json` },
];

const SERVICE_SCHEMA: Record<string, string> = {
  [SHOPPING]: `https://ucp.dev/${UCP_VERSION}/services/shopping/mcp.openrpc.json`,
  [COMMON]: `https://ucp.dev/${UCP_VERSION}/services/common/mcp.openrpc.json`,
};

export type Served = { cap: string; service: string };

/**
 * `identityLinking` is the capability that tells a platform where to link a buyer; it is listed only when buyer sign-in is configured on this deployment.
 * `paymentHandlers` are the handlers a checkout takes (envelope.ts paymentHandlersFor: Stripe when it is configured, else none and checkouts hand off).
 */
export function businessProfile(publicUrl: string, served: Served[], opts: { identityLinking?: boolean; paymentHandlers?: UcpPaymentHandlers } = {}) {
  const services = [...new Set(served.map((s) => s.service))];
  const caps = [...new Set(served.map((s) => s.cap))];
  return {
    ucp: {
      version: UCP_VERSION,
      services: Object.fromEntries(services.map((name) => [name, [{
        version: UCP_VERSION, spec: `${SPEC}/overview/`, transport: "mcp", endpoint: `${publicUrl.replace(/\/+$/, "")}/api/ucp/mcp`, schema: SERVICE_SCHEMA[name],
      }]])),
      capabilities: {
        ...Object.fromEntries(caps.map((cap) => [cap, [{ version: UCP_VERSION, ...DOCS[cap] }]])),
        ...Object.fromEntries(EXTENSIONS.filter((x) => x.extends.every((c) => caps.includes(c))).map((x) => [x.cap, [{
          version: UCP_VERSION, spec: x.spec, schema: x.schema, extends: x.extends.length === 1 ? x.extends[0] : x.extends,
        }]])),
        // No scope is listed under `config.scopes`: listing one would make the operations it covers require a buyer sign-in, and `get_order` also serves a signed platform.
        ...(opts.identityLinking ? { [CAP.identityLinking]: [{ version: UCP_VERSION, spec: `${SPEC}/common/identity-linking/`, schema: `${SCHEMA}/common/identity_linking.json`, config: { scopes: {} } }] } : {}),
      },
      payment_handlers: opts.paymentHandlers ?? {},
    },
  };
}
