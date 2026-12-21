// The loopback-only rules of `pnpm verify chaos`: every Toxiproxy listener, upstream and stand-in is on this host.
import { isIP } from "node:net";

/** True for 127.0.0.0/8, ::1 and "localhost". 0.0.0.0, :: and every other name are refused. */
export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const h = host.replace(/^\[|\]$/g, "");
  if (h === "localhost") return true;
  if (isIP(h) === 4) return h.startsWith("127.") && h !== "127.0.0.0";
  if (isIP(h) === 6) return h === "::1";
  return false;
}

/** "host:port" with a loopback host and a port in 1-65535; throws otherwise. */
export function loopbackAddress(address: string): string {
  const cut = address.lastIndexOf(":");
  const host = address.slice(0, cut);
  const port = Number(address.slice(cut + 1));
  if (cut < 1 || !isLoopbackHost(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`chaos: ${address} is not a loopback address (only 127.0.0.0/8, ::1 and localhost may be proxied or listened on)`);
  }
  return address;
}

/** The proxy Toxiproxy is asked to create: both ends must be loopback addresses (throws otherwise). */
export function proxySpec(name: string, listen: string, upstream: string) {
  return { name, listen: loopbackAddress(listen), upstream: loopbackAddress(upstream), enabled: true };
}

const isStripeHost = (name: unknown) => typeof name === "string" && (name === "stripe.com" || name.endsWith(".stripe.com"));

/**
 * The tls.connect options stripe-redirect.ts uses: a connection to a *.stripe.com host goes to `target` (loopback only), keeps Stripe's name for
 * SNI and certificate checks, trusts only `ca`, and always verifies the certificate. Any other connection is returned unchanged (null).
 */
export function redirectOptions(options: Record<string, unknown>, target: string, ca: string): Record<string, unknown> | null {
  if (!isStripeHost(options.host) && !isStripeHost(options.servername)) return null;
  const [host, port] = loopbackAddress(target).split(/:(?=\d+$)/);
  return { ...options, host, port: Number(port), servername: options.servername ?? options.host, ca, path: undefined, rejectUnauthorized: true };
}
