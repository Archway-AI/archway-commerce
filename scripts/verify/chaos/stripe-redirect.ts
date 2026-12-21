// Preloaded into the engine by `pnpm verify chaos` (node --import): every TLS connection to a *.stripe.com host goes to the local Stripe stand-in
// (through its Toxiproxy listener) instead. The engine's client is the real stripe-node SDK, unchanged: src/shop/payments.ts builds it with no host
// override (src/checkout/stripe.ts stripePort(secretKey)), and stripe-node uses a private https.Agent that ignores HTTPS_PROXY, so the redirect sits
// one layer lower, at tls.connect. The stand-in's certificate is the only one trusted for these connections, and it is always verified
// (redirectOptions in guard.ts). Fails closed: without a loopback target the engine refuses to start, and nothing addressed to Stripe leaves the host.
import tls from "node:tls";
import { readFileSync } from "node:fs";
import { loopbackAddress, redirectOptions } from "./guard.ts";

const target = process.env.CHAOS_STRIPE_TARGET ?? "";
try { loopbackAddress(target); } catch { throw new Error(`stripe-redirect: CHAOS_STRIPE_TARGET must be <loopback host>:<port>, got ${JSON.stringify(target)}`); }
const ca = readFileSync(process.env.CHAOS_STRIPE_CA ?? "", "utf8");

const original = tls.connect;
(tls as { connect: unknown }).connect = function connect(...args: unknown[]) {
  const at = args.findIndex((a) => typeof a === "object" && a !== null);
  const redirected = at === -1 ? null : redirectOptions(args[at] as Record<string, unknown>, target, ca);
  if (redirected) args[at] = redirected;
  return (original as (...a: unknown[]) => tls.TLSSocket).apply(tls, args);
};
